import { DbError } from "../errors.ts";
import type { AzureAuth, EntraMethod } from "../types.ts";
import { commonSettings, text } from "./common.ts";
import { filled, SECRET, type ConnectionType } from "./type.ts";

const AUTH: AzureAuth[] = ["connectionString", "accountKey", "sas", "entra"];
const ENTRA_METHODS: EntraMethod[] = ["default", "clientSecret", "managedIdentity"];

/** The account key every Azurite has: it is public. */
const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

function azurite(host: string): string {
  return [
    "DefaultEndpointsProtocol=http",
    "AccountName=devstoreaccount1",
    `AccountKey=${AZURITE_KEY}`,
    `BlobEndpoint=http://${host}:10000/devstoreaccount1`,
    `QueueEndpoint=http://${host}:10001/devstoreaccount1`,
    `TableEndpoint=http://${host}:10002/devstoreaccount1`,
  ].join(";");
}

export const azureStorageType: ConnectionType = {
  kind: "azure-storage",
  label: "Azure Storage",
  article: "an Azure Storage",
  hint: "Tables, Blobs and Queues",
  group: "Storage",
  icon: "cloud",
  dialect: null,
  readOnly: false,
  defaultSchema: null,
  settings: "azure",
  address: (c) => c.azure?.accountName ?? "from connection string",

  parse(v) {
    const a = (v.azure ?? {}) as Record<string, unknown>;
    const auth = a.auth as AzureAuth;
    if (!AUTH.includes(auth)) throw new DbError("Choose how to sign in to the storage account.");
    const accountName = text(a.accountName);
    if (auth !== "connectionString" && !accountName) throw new DbError("Enter the storage account name.");
    if (accountName && !/^[a-z0-9]{3,24}$/.test(accountName)) throw new DbError("A storage account name is 3 to 24 lowercase letters and digits.");
    const endpointSuffix = text(a.endpointSuffix);
    if (endpointSuffix && !/^[a-z0-9.-]+$/i.test(endpointSuffix)) throw new DbError("The endpoint suffix is a DNS suffix such as core.windows.net.");
    const entraMethod = ENTRA_METHODS.includes(a.entraMethod as EntraMethod) ? (a.entraMethod as EntraMethod) : "default";
    const name = String(v.name ?? "").trim() || accountName || "";
    if (!name) throw new DbError("Give the connection a name.");
    return {
      ...commonSettings(v),
      kind: "azure-storage",
      name,
      host: "",
      port: 0,
      user: "",
      ssl: { enabled: false },
      azure: {
        auth,
        accountName,
        endpointSuffix,
        ...(auth === "entra" ? { entraMethod, tenantId: text(a.tenantId), clientId: text(a.clientId) } : {}),
      },
    };
  },

  form: {
    defaults: () => ({ auth: "connectionString", accountName: "", endpointSuffix: "", entraMethod: "default", tenantId: "", clientId: "" }),
    read: (c) => ({
      auth: c.azure?.auth ?? "connectionString",
      accountName: c.azure?.accountName ?? "",
      endpointSuffix: c.azure?.endpointSuffix ?? "",
      entraMethod: c.azure?.entraMethod ?? "default",
      tenantId: c.azure?.tenantId ?? "",
      clientId: c.azure?.clientId ?? "",
    }),
    where: [
      { note: "The connection string below names the account and its endpoints.", show: (v) => v.auth === "connectionString" },
      { key: "accountName", label: "Storage account name", mono: true, placeholder: "mystorageaccount", show: (v) => v.auth !== "connectionString" },
      {
        fold: "Endpoint suffix",
        summary: (v) => filled(v, "endpointSuffix") ?? "core.windows.net",
        show: (v) => v.auth !== "connectionString",
        items: [{ key: "endpointSuffix", label: "Endpoint suffix", mono: true, optional: true, placeholder: "core.windows.net", hint: "For sovereign clouds, such as core.chinacloudapi.cn." }],
      },
    ],
    signIn: () => [
      { value: "connectionString", label: "Connection string", items: [{ key: SECRET, label: "Connection string", input: "password", mono: true }] },
      { value: "accountKey", label: "Account key", items: [{ key: SECRET, label: "Account key", input: "password", mono: true }] },
      { value: "sas", label: "SAS token", items: [{ key: SECRET, label: "SAS token", input: "password", mono: true }] },
      {
        value: "entra",
        label: "Entra ID",
        items: [
          {
            key: "entraMethod",
            label: "Credential",
            input: "select",
            options: [
              { value: "default", label: "Default credential chain" },
              { value: "clientSecret", label: "Service principal (client secret)" },
              { value: "managedIdentity", label: "Managed identity" },
            ],
            hint: (v) =>
              v.entraMethod === "clientSecret"
                ? "An app registration with a Storage Data role on the account."
                : v.entraMethod === "managedIdentity"
                  ? "When DBober runs in Azure. Leave the client id empty for the system-assigned identity."
                  : "Tries AZURE_* environment variables, workload identity, managed identity, then Azure CLI and Azure Developer CLI sign-ins on the machine running DBober.",
          },
          { key: "tenantId", label: "Tenant id", mono: true, width: "half", optional: (v) => v.entraMethod !== "clientSecret", show: (v) => v.entraMethod !== "managedIdentity" },
          { key: "clientId", label: "Client id", mono: true, width: "half", show: (v) => v.entraMethod === "clientSecret" },
          { key: "clientId", label: "Managed identity client id", mono: true, width: "half", optional: true, show: (v) => v.entraMethod !== "clientSecret" },
          { key: SECRET, label: "Client secret", input: "password", mono: true, show: (v) => v.entraMethod === "clientSecret" },
        ],
      },
    ],
    suggestName: (v) => (v.auth === "connectionString" ? (accountIn(String(v[SECRET] ?? "")) ?? "Azure Storage") : (filled(v, "accountName") ?? "Azure Storage")),
    write: (v) => {
      const entra = v.auth === "entra";
      return {
        host: "",
        port: 0,
        user: "",
        ssl: { enabled: false },
        azure: {
          auth: v.auth as AzureAuth,
          accountName: v.auth === "connectionString" ? undefined : filled(v, "accountName"),
          endpointSuffix: filled(v, "endpointSuffix"),
          entraMethod: entra ? (v.entraMethod as EntraMethod) : undefined,
          tenantId: entra ? filled(v, "tenantId") : undefined,
          clientId: entra ? filled(v, "clientId") : undefined,
        },
      };
    },
    detect(input) {
      if (/(?:^|;)\s*(?:AccountName|SharedAccessSignature|(?:Blob|Queue|Table)Endpoint)\s*=/i.test(input)) {
        const account = accountIn(input);
        return { values: { auth: "connectionString", [SECRET]: input }, summary: account ? `Account ${account}, from its connection string` : "From its connection string" };
      }
      const url = /^https:\/\/([a-z0-9]{3,24})\.(?:blob|queue|table)\.(core\.[a-z0-9.-]+)(?:\/[^?\s]*)?(?:\?(\S+))?$/i.exec(input);
      if (!url) return null;
      const [, account = "", suffix = "", query] = url;
      const sas = query && /(?:^|&)sig=/.test(query) ? query : undefined;
      return {
        values: {
          auth: sas ? "sas" : "entra",
          accountName: account.toLowerCase(),
          endpointSuffix: suffix.toLowerCase() === "core.windows.net" ? "" : suffix.toLowerCase(),
          ...(sas ? { [SECRET]: sas } : {}),
        },
        summary: `Account ${account.toLowerCase()}${sas ? ", with a SAS token" : ""}`,
      };
    },
    sample: {
      label: "Fill in Azurite",
      name: "Azurite (local)",
      show: () => true,
      values: (ctx) => ({ auth: "connectionString", [SECRET]: azurite(ctx.inDocker ? "azurite" : "127.0.0.1") }),
    },
  },
};

function accountIn(connectionString: string): string | undefined {
  return /(?:^|;)\s*AccountName\s*=\s*([^;]+)/i.exec(connectionString)?.[1]?.trim();
}
