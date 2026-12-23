import { DbError } from "../errors.ts";
import type { DeltaAuth, DeltaStorage, DeltaTableRef } from "../types.ts";
import { commonSettings, text } from "./common.ts";
import { filled, SECRET, type ConnectionType, type FormValues, type SignInMethod } from "./type.ts";

const STORAGES: DeltaStorage[] = ["local", "s3", "azure", "gcs"];
/** The first one is used when a client sends none that fits. */
const AUTH: Record<DeltaStorage, DeltaAuth[]> = {
  local: ["none"],
  s3: ["keys", "anonymous"],
  azure: ["connectionString", "accountKey", "servicePrincipal", "credentialChain", "anonymous"],
  gcs: ["hmac"],
};
const SCHEMES: Record<Exclude<DeltaStorage, "local">, RegExp> = {
  s3: /^s3:\/\/[^/]+/i,
  gcs: /^(gs|gcs):\/\/[^/]+/i,
  azure: /^(az|azure|abfss):\/\/[^/]+/i,
};

/** Where a lake is stored, read from its location. Null while there is none. */
export function storageOf(location: string): DeltaStorage | null {
  const scheme = /^\s*([a-z][a-z0-9]+):/i.exec(location)?.[1]?.toLowerCase();
  if (scheme === "s3") return "s3";
  if (scheme === "gs" || scheme === "gcs") return "gcs";
  if (scheme === "az" || scheme === "azure" || scheme === "abfss") return "azure";
  return location.trim() ? "local" : null;
}

const storage = (v: FormValues) => storageOf(String(v.location ?? ""));

/** The account in an abfss:// location (`onelake` for Microsoft Fabric), so the field can stay empty. */
const accountInLocation = (v: FormValues) => /^abfss:\/\/[^@/]+@([a-z0-9]+)\.(dfs|blob)\./i.exec(String(v.location ?? "").trim())?.[1]?.toLowerCase();

/** OneLake, where Microsoft Fabric keeps its lakehouses: the shared host, a regional one or a workspace's own. */
const inFabric = (v: FormValues) =>
  storage(v) === "azure" && (/^abfss:\/\/[^@/]+@[a-z0-9.-]+\.(dfs|blob)\.fabric\.microsoft\.com(\/|$)/i.test(String(v.location).trim()) || filled(v, "accountName")?.toLowerCase() === "onelake");

const lastPart = (location: string) => location.replace(/[/\\]+$/, "").split(/[/\\]/).filter(Boolean).at(-1);

/** Hand-listed tables as text: one "name = path" (or "schema.name = path") per line. */
export function tablesText(tables: DeltaTableRef[]): string {
  return tables.map((t) => `${t.schema && t.schema !== "main" ? `${t.schema}.` : ""}${t.name} = ${t.path}`).join("\n");
}

export function parseTables(value: string): DeltaTableRef[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const eq = line.indexOf("=");
      const left = (eq < 0 ? (line.split("/").filter(Boolean).at(-1) ?? line) : line.slice(0, eq)).trim();
      const path = (eq < 0 ? line : line.slice(eq + 1)).trim();
      const dot = left.indexOf(".");
      return dot > 0 ? { schema: left.slice(0, dot), name: left.slice(dot + 1), path } : { name: left, path };
    });
}

const accountName = {
  key: "accountName",
  label: "Storage account name",
  mono: true,
  optional: (v: FormValues) => Boolean(accountInLocation(v)),
  placeholder: (v: FormValues) => accountInLocation(v) ?? "mystorageaccount",
  hint: (v: FormValues) => (accountInLocation(v) ? "Taken from the location when left empty." : ""),
};

const SIGN_IN: Record<DeltaStorage, SignInMethod[]> = {
  local: [{ value: "none", label: "No sign-in", items: [{ note: "A folder needs no sign-in." }] }],
  s3: [
    {
      value: "keys",
      label: "Access key",
      items: [
        { key: "keyId", label: "Access key id", mono: true, width: "half" },
        { key: SECRET, label: "Secret access key", input: "password", mono: true, width: "half" },
      ],
    },
    { value: "anonymous", label: "No sign-in", items: [{ note: "For a public bucket." }] },
  ],
  azure: [
    {
      value: "credentialChain",
      label: "Azure CLI",
      items: [{ note: "Uses az login, a managed identity or AZURE_* environment variables on the machine running DBober." }, accountName],
    },
    { value: "connectionString", label: "Connection string", items: [{ key: SECRET, label: "Connection string", input: "password", mono: true }] },
    { value: "accountKey", label: "Account key", items: [accountName, { key: SECRET, label: "Account key", input: "password", mono: true }] },
    {
      value: "servicePrincipal",
      label: "Service principal",
      items: [
        accountName,
        { key: "tenantId", label: "Tenant id", mono: true, width: "half" },
        { key: "clientId", label: "Client id", mono: true, width: "half" },
        { key: SECRET, label: "Client secret", input: "password", mono: true },
      ],
    },
    { value: "anonymous", label: "No sign-in", items: [{ note: "For a public container." }, accountName] },
  ],
  gcs: [
    {
      value: "hmac",
      label: "HMAC key",
      items: [
        { key: "keyId", label: "HMAC key id", mono: true, width: "half" },
        { key: SECRET, label: "HMAC secret", input: "password", mono: true, width: "half" },
      ],
    },
  ],
};

export const deltaType: ConnectionType = {
  kind: "delta",
  label: "Delta Lake",
  article: "a Delta Lake",
  hint: "Delta tables in Azure Data Lake, S3, GCS or a folder",
  keywords: "adls blob google cloud storage minio r2 duckdb onelake",
  group: "Warehouses and lakes",
  icon: "layers",
  dialect: "duckdb",
  readOnly: true,
  defaultSchema: "main",
  settings: "delta",
  address: (c) => c.delta?.location ?? "",

  parse(v) {
    const d = (v.delta ?? {}) as Record<string, unknown>;
    const where = d.storage as DeltaStorage;
    if (!STORAGES.includes(where)) throw new DbError("Choose where the lake is stored.");
    const location = text(d.location);
    if (!location) throw new DbError(where === "local" ? "Enter the lake's folder." : "Enter the lake's location.");
    if (where !== "local" && !SCHEMES[where].test(location)) {
      const example = { s3: "s3://bucket/path", gcs: "gs://bucket/path", azure: "abfss://container@account.dfs.core.windows.net/path or az://container/path" }[where];
      throw new DbError(`The location looks like ${example}.`);
    }
    if (where === "local" && /^[a-z][a-z0-9+.-]*:\/\//i.test(location)) throw new DbError("A local lake is a folder path, such as /lake or C:\\lake.");
    const auth = (AUTH[where].includes(d.auth as DeltaAuth) ? d.auth : AUTH[where][0]) as DeltaAuth;
    const depth = d.depth === undefined ? 2 : Number(d.depth);
    if (!Number.isInteger(depth) || depth < 0 || depth > 3) throw new DbError("The search depth is 0 to 3 folder levels.");
    const tables: DeltaTableRef[] = [];
    for (const raw of Array.isArray(d.tables) ? (d.tables as Record<string, unknown>[]) : []) {
      const name = text(raw?.name);
      const path = text(raw?.path);
      if (!name && !path) continue;
      if (!name || !path) throw new DbError("Each listed table needs a name and a path.");
      const schema = text(raw.schema);
      tables.push({ name, path, ...(schema ? { schema } : {}) });
    }
    const discover = d.discover === undefined ? true : Boolean(d.discover);
    if (!discover && !tables.length) throw new DbError("Turn on table discovery or list at least one table.");
    const endpoint = text(d.endpoint)?.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const name = String(v.name ?? "").trim() || lastPart(location);
    if (!name) throw new DbError("Give the connection a name.");
    return {
      ...commonSettings(v),
      kind: "delta",
      name,
      host: "",
      port: 0,
      user: "",
      readOnly: true,
      ssl: { enabled: false },
      delta: {
        storage: where,
        location,
        discover,
        depth,
        ...(tables.length ? { tables } : {}),
        auth,
        ...(where === "s3"
          ? {
              region: text(d.region),
              endpoint,
              urlStyle: d.urlStyle === "path" ? ("path" as const) : d.urlStyle === "vhost" ? ("vhost" as const) : undefined,
              useSsl: d.useSsl === false ? false : undefined,
              keyId: auth === "keys" ? text(d.keyId) : undefined,
            }
          : {}),
        ...(where === "gcs" ? { keyId: text(d.keyId) } : {}),
        ...(where === "azure"
          ? {
              accountName: text(d.accountName),
              ...(auth === "servicePrincipal" ? { tenantId: text(d.tenantId), clientId: text(d.clientId) } : {}),
            }
          : {}),
      },
    };
  },

  form: {
    defaults: () => ({
      location: "",
      discover: true,
      depth: 2,
      tables: "",
      region: "",
      endpoint: "",
      pathStyle: false,
      https: true,
      auth: "none",
      keyId: "",
      accountName: "",
      tenantId: "",
      clientId: "",
    }),
    read: (c) => ({
      location: c.delta?.location ?? "",
      discover: c.delta?.discover ?? true,
      depth: c.delta?.depth ?? 2,
      tables: tablesText(c.delta?.tables ?? []),
      region: c.delta?.region ?? "",
      endpoint: c.delta?.endpoint ?? "",
      pathStyle: c.delta?.urlStyle === "path",
      https: c.delta?.useSsl ?? true,
      auth: c.delta?.auth ?? "none",
      keyId: c.delta?.keyId ?? "",
      accountName: c.delta?.accountName ?? "",
      tenantId: c.delta?.tenantId ?? "",
      clientId: c.delta?.clientId ?? "",
    }),
    where: [
      {
        key: "location",
        label: "Location",
        mono: true,
        placeholder: "s3://bucket/lake, abfss://…, gs://… or a folder",
        hint: (v, ctx) => {
          switch (storage(v)) {
            case "s3":
              return "Amazon S3, or a compatible store such as MinIO or Cloudflare R2.";
            case "azure":
              return inFabric(v) ? "Microsoft Fabric OneLake: the ABFS path from the lakehouse's Properties." : "Azure Data Lake or Blob Storage.";
            case "gcs":
              return "Google Cloud Storage.";
            case "local":
              return ctx.inDocker
                ? "A folder inside DBober's container: mount your lake under /lake (see docker-compose.yml)."
                : "A folder on the machine running DBober, holding Delta tables or being one.";
            default:
              return "A folder that holds Delta tables, or one table. The address says where it is stored.";
          }
        },
      },
      { key: "region", label: "Region", mono: true, optional: true, placeholder: "us-east-1", show: (v) => storage(v) === "s3" },
      {
        fold: "S3-compatible endpoint",
        summary: (v) => filled(v, "endpoint") ?? "Amazon S3",
        show: (v) => storage(v) === "s3",
        items: [
          { key: "endpoint", label: "Endpoint", mono: true, optional: true, placeholder: "minio:9000" },
          { key: "pathStyle", label: "Path-style URLs", input: "checkbox", hint: "MinIO needs them.", show: (v) => Boolean(filled(v, "endpoint")) },
          { key: "https", label: "HTTPS", input: "checkbox", show: (v) => Boolean(filled(v, "endpoint")) },
        ],
      },
      {
        fold: "Tables",
        summary: (v) => {
          const listed = parseTables(String(v.tables ?? "")).length;
          const found = v.discover ? `Found automatically, ${v.depth} ${Number(v.depth) === 1 ? "level" : "levels"} deep` : "";
          return [found, listed && `${listed} added by hand`].filter(Boolean).join(", ") || "None";
        },
        items: [
          { key: "discover", label: "Find tables automatically", input: "checkbox", hint: "Every folder with a _delta_log becomes a table." },
          {
            key: "depth",
            label: "Folder levels to search",
            input: "select",
            options: [0, 1, 2, 3].map((n) => ({ value: n, label: String(n) })),
            show: (v) => Boolean(v.discover),
          },
          {
            key: "tables",
            label: "Tables to add by hand",
            input: "textarea",
            optional: true,
            placeholder: "orders = sales/orders_v2\nfinance.ledger = s3://other-bucket/ledger",
            hint: "One per line: name = path. A path may be relative to the location. Prefix the name with a schema, like finance.ledger.",
          },
        ],
      },
    ],
    signIn: (v) => {
      const where = storage(v);
      return where ? SIGN_IN[where] : [{ value: "none", label: "No sign-in", items: [{ note: "The choices depend on the location: enter it first." }] }];
    },
    suggestName: (v) => lastPart(String(v.location ?? "").trim()) ?? "Delta Lake",
    write: (v) => {
      const where = storage(v) ?? "local";
      const auth = v.auth as DeltaAuth;
      const s3 = where === "s3";
      const principal = auth === "servicePrincipal";
      const tables = parseTables(String(v.tables ?? ""));
      return {
        host: "",
        port: 0,
        user: "",
        ssl: { enabled: false },
        delta: {
          storage: where,
          location: filled(v, "location") ?? "",
          discover: Boolean(v.discover),
          depth: Number(v.depth),
          tables: tables.length ? tables : undefined,
          auth,
          region: s3 ? filled(v, "region") : undefined,
          endpoint: s3 ? filled(v, "endpoint") : undefined,
          urlStyle: s3 && v.pathStyle ? "path" : undefined,
          useSsl: s3 && !v.https ? false : undefined,
          keyId: auth === "keys" || auth === "hmac" ? filled(v, "keyId") : undefined,
          accountName: where === "azure" && auth !== "connectionString" ? filled(v, "accountName") : undefined,
          tenantId: principal ? filled(v, "tenantId") : undefined,
          clientId: principal ? filled(v, "clientId") : undefined,
        },
      };
    },
    better(v) {
      if (!inFabric(v)) return null;
      const principal = v.auth === "servicePrincipal";
      // A path holds the lakehouse's name (shop.Lakehouse) or only its id, which does not work as a database.
      const database = /\/([^/]+)\.Lakehouse(\/|$)/i.exec(String(v.location))?.[1];
      return {
        kind: "fabric",
        title: "This is a Microsoft Fabric lakehouse. Fabric SQL suits it better.",
        why: "Fabric runs the queries itself, so large tables open faster. Delta Lake connections can also show empty values in tables with renamed columns. Stay with Delta Lake if you need a table's history.",
        values: {
          ...(database ? { database } : {}),
          auth: principal ? "servicePrincipal" : "credentialChain",
          ...(principal ? { tenantId: v.tenantId ?? "", clientId: v.clientId ?? "", [SECRET]: v[SECRET] ?? "" } : {}),
        },
      };
    },
    detect(input) {
      // The https address of the same folder, which Fabric and the Azure portal show too.
      const https = /^https:\/\/([a-z0-9.-]+\.dfs\.(?:fabric\.microsoft\.com|core\.[a-z0-9.-]+))\/([^/?\s]+)\/?([^?\s]*)$/i.exec(input);
      if (https) {
        const location = `abfss://${https[2]}@${https[1]}/${https[3]}`;
        return { values: { location }, summary: location };
      }
      if (/\s/.test(input) || !Object.values(SCHEMES).some((s) => s.test(input))) return null;
      return { values: { location: input }, summary: input };
    },
    sample: {
      label: "Use the demo lake",
      name: "Shop lake (demo)",
      show: (ctx) => ctx.inDocker,
      values: () => ({ location: "/app/demo/delta/shop" }),
    },
  },
};
