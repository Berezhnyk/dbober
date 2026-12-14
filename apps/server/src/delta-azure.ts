import { ClientSecretCredential, DefaultAzureCredential, type AccessToken, type TokenCredential } from "@azure/identity";
import { AnonymousCredential, BlobServiceClient, StorageSharedKeyCredential, type ContainerClient } from "@azure/storage-blob";
import { DbError } from "./mysql.ts";
import type { DeltaLakeOptions } from "./types.ts";

/**
 * Lists files in an Azure Delta lake with the Azure SDK for JavaScript, for table discovery and the
 * transaction log. DuckDB's Azure extension lists Data Lake folders through the DFS API, and its
 * parser fails on what OneLake (Microsoft Fabric) answers ("type must be string, but is number").
 * The Blob API works for both Azure Storage and OneLake, so listing goes through it.
 */
export interface AzureLister {
  /** Paths (in the location's own URI form) matching a glob whose segments are literal or "*". */
  glob(pattern: string): Promise<string[]>;
}

interface Root {
  /** The location's URI up to and including the container, e.g. abfss://c@a.dfs.core.windows.net */
  prefix: string;
  container: string;
  /** https://<account>.blob.<suffix>, when the URI names the host. */
  blobUrl?: string;
}

/** Splits an az:// or abfss:// URI into its container part and the path inside the container. */
export function azureRoot(uri: string): { root: Root; path: string } {
  const abfss = /^(abfss?):\/\/([^@/]+)@([^/]+)(\/.*)?$/i.exec(uri);
  if (abfss) {
    const host = abfss[3]!.toLowerCase();
    const blobHost = host.replace(/\.dfs\./, ".blob.");
    return {
      root: { prefix: `${abfss[1]}://${abfss[2]}@${abfss[3]}`, container: abfss[2]!, blobUrl: `https://${blobHost}` },
      path: (abfss[4] ?? "").replace(/^\/+/, ""),
    };
  }
  const az = /^(az|azure):\/\/([^/]+)(\/.*)?$/i.exec(uri);
  if (az) return { root: { prefix: `${az[1]}://${az[2]}`, container: az[2]! }, path: (az[3] ?? "").replace(/^\/+/, "") };
  throw new DbError(`${uri} is not an az:// or abfss:// location.`);
}

/** A fixed token, from the Azure CLI. */
function staticCredential(token: string, expiresAt: number): TokenCredential {
  return { getToken: async (): Promise<AccessToken> => ({ token, expiresOnTimestamp: expiresAt }) };
}

export function createAzureLister(
  options: DeltaLakeOptions,
  location: string,
  secret: string | undefined,
  cliToken?: { token: string; expiresAt: number },
): AzureLister {
  const { root } = azureRoot(location);
  const account = options.accountName;
  const url = root.blobUrl ?? (account ? `https://${account}.blob.core.windows.net` : undefined);
  const sdk = { retryOptions: { maxTries: 3, tryTimeoutInMs: 30_000 } };
  let service: BlobServiceClient;
  switch (options.auth) {
    case "connectionString":
      if (!secret) throw new DbError("Enter the connection string.");
      service = root.blobUrl
        ? // The location names the account: keep the connection string's key or SAS, use the location's host.
          withHost(BlobServiceClient.fromConnectionString(secret, sdk), root.blobUrl)
        : BlobServiceClient.fromConnectionString(secret, sdk);
      break;
    case "accountKey":
      if (!account || !secret || !url) throw new DbError("Enter the storage account name and key.");
      service = new BlobServiceClient(url, new StorageSharedKeyCredential(account, secret), sdk);
      break;
    case "servicePrincipal":
      if (!options.tenantId || !options.clientId || !secret || !url) throw new DbError("Enter the account name, tenant id, client id and client secret.");
      service = new BlobServiceClient(url, new ClientSecretCredential(options.tenantId, options.clientId, secret), sdk);
      break;
    case "credentialChain":
      if (!url) throw new DbError("Enter the storage account name.");
      service = new BlobServiceClient(url, cliToken ? staticCredential(cliToken.token, cliToken.expiresAt) : new DefaultAzureCredential(), sdk);
      break;
    default:
      if (!url) throw new DbError("Enter the storage account name.");
      service = new BlobServiceClient(url, new AnonymousCredential(), sdk);
  }
  const container = service.getContainerClient(root.container);
  return { glob: (pattern) => globBlobs(container, root, pattern) };
}

/** The same credential pointed at another host (OneLake's blob endpoint for an abfss:// location). */
function withHost(client: BlobServiceClient, blobUrl: string): BlobServiceClient {
  const current = new URL(client.url);
  const next = new URL(blobUrl);
  current.protocol = next.protocol;
  current.host = next.host;
  current.pathname = "/";
  return new BlobServiceClient(current.toString(), client.credential, { retryOptions: { maxTries: 3, tryTimeoutInMs: 30_000 } });
}

/**
 * Walks the container one folder level at a time: a "*" segment lists the folders (or, last, the
 * files) under the current prefix; a literal segment is appended. A missing folder matches nothing.
 */
async function globBlobs(container: ContainerClient, root: Root, pattern: string): Promise<string[]> {
  const { path } = azureRoot(pattern);
  const segments = path.split("/").filter(Boolean);
  let prefixes = [""];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const last = i === segments.length - 1;
    const next: string[] = [];
    for (const prefix of prefixes) {
      if (segment !== "*") {
        next.push(`${prefix}${segment}${last ? "" : "/"}`);
        continue;
      }
      try {
        for await (const item of container.listBlobsByHierarchy("/", { prefix })) {
          if (item.kind === "prefix" && !last) next.push(item.name.endsWith("/") ? item.name : `${item.name}/`);
          if (item.kind === "blob" && last) next.push(item.name);
        }
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) continue;
        throw toListError(error);
      }
    }
    prefixes = next;
    if (!prefixes.length) break;
  }
  return prefixes.filter((p) => p && !p.endsWith("/")).map((p) => `${root.prefix}/${p}`);
}

function toListError(error: unknown): DbError {
  const e = error as { statusCode?: number; message?: string; code?: string };
  const message = (e.message ?? String(error)).split("\n")[0];
  if (e.statusCode === 403 || e.statusCode === 401) {
    return new DbError(`Azure refused to list the lake (${e.statusCode}): ${message} Check that the identity can read this location.`, { code: "azure_forbidden" });
  }
  return new DbError(`Could not list the lake in Azure Storage: ${message}`, { code: e.code ?? "azure_error" });
}
