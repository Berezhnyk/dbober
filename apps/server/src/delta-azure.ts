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
  /**
   * Folders under the location (up to `depth` levels down) that hold a _delta_log, without
   * descending into tables: one listing per folder, a few at a time.
   */
  findTables(location: string, depth: number): Promise<string[]>;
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

/** The Azure CLI's token. The lake replaces it in the same object before it runs out. */
function cliCredential(cli: { token: string; expiresAt: number }): TokenCredential {
  return { getToken: async (): Promise<AccessToken> => ({ token: cli.token, expiresOnTimestamp: cli.expiresAt }) };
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
      service = new BlobServiceClient(url, cliToken ? cliCredential(cliToken) : new DefaultAzureCredential(), sdk);
      break;
    default:
      if (!url) throw new DbError("Enter the storage account name.");
      service = new BlobServiceClient(url, new AnonymousCredential(), sdk);
  }
  const container = service.getContainerClient(root.container);
  return {
    glob: (pattern) => globBlobs(container, root, pattern),
    findTables: (loc, depth) => findTables(container, root, loc, depth),
  };
}

async function findTables(container: ContainerClient, root: Root, location: string, depth: number): Promise<string[]> {
  const { path } = azureRoot(location);
  let level = [path ? `${path.replace(/\/+$/, "")}/` : ""];
  const found: string[] = [];
  for (let d = 0; d <= depth && level.length; d++) {
    const next: string[] = [];
    await eachLimited(level, 16, async (prefix) => {
      const children: string[] = [];
      try {
        // Ask for the log folder by name first. Listing a table's own folder instead would page
        // through all its data files, 5,000 at a time, only to find the log among them.
        if (await hasAny(container, `${prefix}_delta_log/`)) {
          found.push(prefix);
          return;
        }
        if (d === depth) return;
        for await (const item of container.listBlobsByHierarchy("/", { prefix })) {
          if (item.kind === "prefix") children.push(item.name.endsWith("/") ? item.name : `${item.name}/`);
        }
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) return;
        throw toListError(error);
      }
      next.push(...children);
    });
    level = next;
  }
  return found.map((p) => (p ? `${root.prefix}/${p.replace(/\/+$/, "")}` : root.prefix)).sort();
}

/** Whether anything is stored under a prefix. A missing folder holds nothing. */
async function hasAny(container: ContainerClient, prefix: string): Promise<boolean> {
  try {
    // A service may answer with an empty page and more to come, so go on until there is an item.
    for await (const page of container.listBlobsFlat({ prefix }).byPage({ maxPageSize: 1 })) {
      if (page.segment.blobItems.length) return true;
    }
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 404) throw error;
  }
  return false;
}

/** Runs fn over items, at most `limit` at a time. */
export async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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
