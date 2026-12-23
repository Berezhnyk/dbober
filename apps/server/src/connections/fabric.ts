import { DbError } from "../errors.ts";
import type { FabricOptions } from "../types.ts";
import { checkPort, commonSettings, TENANT, text } from "./common.ts";
import { filled, SECRET, type ConnectionType } from "./type.ts";

/** A token is only ever sent to Fabric: these servers get the person's own Azure SQL sign-in. */
export const FABRIC_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.fabric\.microsoft\.com$/i;

/** Reads the server from what Fabric's settings show as the SQL connection string: a bare host, or a whole string. */
function fabricServer(input: string): { host: string; port?: number } {
  const server = /(?:^|;)\s*(?:data source|server|address)\s*=\s*([^;]+)/i.exec(input)?.[1] ?? input;
  const [host = "", port] = server.trim().replace(/^tcp:/i, "").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "").split(/[,:]/);
  return { host: host.trim().toLowerCase(), port: port ? Number(port) : undefined };
}

export const fabricType: ConnectionType = {
  kind: "fabric",
  label: "Fabric SQL",
  article: "a Fabric SQL",
  hint: "Lakehouses and warehouses in Microsoft Fabric",
  keywords: "onelake azure data lake sql analytics endpoint",
  group: "Warehouses and lakes",
  icon: "warehouse",
  dialect: "tsql",
  readOnly: true,
  defaultSchema: "dbo",
  settings: "fabric",
  address: (c) => c.fabric?.database ?? c.host,

  parse(v) {
    const f = (v.fabric ?? {}) as Record<string, unknown>;
    const { host, port = Number(v.port) || 1433 } = fabricServer(String(v.host ?? ""));
    if (!host) throw new DbError("Enter the server: the SQL connection string from the endpoint's settings in Fabric.");
    if (!FABRIC_HOST.test(host)) throw new DbError("That is not a Fabric SQL endpoint. Its name ends in .fabric.microsoft.com.");
    checkPort(port);
    const database = text(f.database);
    if (!database) throw new DbError("Enter the database: the name of the lakehouse or warehouse.");
    const auth = f.auth === "servicePrincipal" ? "servicePrincipal" : "credentialChain";
    const tenantId = text(f.tenantId);
    const clientId = auth === "servicePrincipal" ? text(f.clientId) : undefined;
    if (tenantId && !TENANT.test(tenantId)) throw new DbError("The tenant id is a GUID or a domain name.");
    if (auth === "servicePrincipal" && (!tenantId || !clientId)) throw new DbError("A service principal needs its tenant id and client id.");
    const common = commonSettings(v);
    return {
      ...common,
      kind: "fabric",
      name: String(v.name ?? "").trim() || database,
      host,
      port,
      user: "",
      password: auth === "credentialChain" ? "" : common.password,
      readOnly: true,
      ssl: { enabled: true },
      fabric: { database, auth, tenantId, clientId },
    };
  },

  form: {
    defaults: () => ({ server: "", database: "", auth: "credentialChain", tenantId: "", clientId: "" }),
    read: (c) => ({
      server: c.port === 1433 ? c.host : `${c.host},${c.port}`,
      database: c.fabric?.database ?? "",
      auth: c.fabric?.auth ?? "credentialChain",
      tenantId: c.fabric?.tenantId ?? "",
      clientId: c.fabric?.clientId ?? "",
    }),
    where: [
      {
        key: "server",
        label: "Server",
        mono: true,
        placeholder: "….datawarehouse.fabric.microsoft.com",
        hint: "In Fabric, open the SQL analytics endpoint or warehouse, then Settings › SQL connection string.",
      },
      { key: "database", label: "Database", mono: true, placeholder: "my_lakehouse", hint: "The name of the lakehouse or warehouse." },
    ],
    signIn: () => [
      {
        value: "credentialChain",
        label: "Azure CLI",
        items: [
          { note: "Uses az login on the machine running DBober, or AZURE_* environment variables." },
          { key: "tenantId", label: "Tenant id", mono: true, optional: true },
        ],
      },
      {
        value: "servicePrincipal",
        label: "Service principal",
        items: [
          { note: "Your Fabric admin has to allow service principals, and it needs access to the workspace." },
          { key: "tenantId", label: "Tenant id", mono: true, width: "half" },
          { key: "clientId", label: "Client id", mono: true, width: "half" },
          { key: SECRET, label: "Client secret", input: "password" },
        ],
      },
    ],
    suggestName: (v) => filled(v, "database") ?? "",
    write: (v) => ({
      host: filled(v, "server") ?? "",
      port: 1433,
      user: "",
      ssl: { enabled: true },
      fabric: {
        database: filled(v, "database") ?? "",
        auth: v.auth as FabricOptions["auth"],
        tenantId: filled(v, "tenantId"),
        clientId: v.auth === "servicePrincipal" ? filled(v, "clientId") : undefined,
      },
    }),
    detect(input) {
      const { host, port } = fabricServer(input);
      // Other hosts there, such as onelake.dfs or app, do not speak SQL.
      if (!FABRIC_HOST.test(host) || !host.includes(".datawarehouse.")) return null;
      const database = /(?:^|;)\s*(?:initial catalog|database)\s*=\s*([^;]+)/i.exec(input)?.[1]?.trim();
      return {
        values: { server: port && port !== 1433 ? `${host},${port}` : host, ...(database ? { database } : {}) },
        summary: database ? `${database} on ${host}` : host,
      };
    },
  },
};
