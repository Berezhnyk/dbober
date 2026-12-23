import { StringEnum, Type, type TSchema } from "@klymbak/server";
import type { SettingsKey } from "./type.ts";

/** Each type's own settings as an MCP client sends them: what `parse` of the type reads, with nothing required. */
export const CONNECTION_SETTINGS = {
  azure: Type.Optional(
    Type.Object(
      {
        auth: Type.Optional(StringEnum(["connectionString", "accountKey", "sas", "entra"])),
        accountName: Type.Optional(Type.String()),
        endpointSuffix: Type.Optional(Type.String()),
        entraMethod: Type.Optional(StringEnum(["default", "clientSecret", "managedIdentity"])),
        tenantId: Type.Optional(Type.String()),
        clientId: Type.Optional(Type.String()),
      },
      { description: "Azure Storage connections." },
    ),
  ),
  delta: Type.Optional(
    Type.Object(
      {
        storage: Type.Optional(StringEnum(["local", "s3", "azure", "gcs"])),
        location: Type.Optional(Type.String({ description: "Folder on DBober's machine, s3://bucket/path, gs://bucket/path, az://container/path or abfss://container@account.dfs.core.windows.net/path." })),
        auth: Type.Optional(
          Type.String({ description: "local: none. s3: keys or anonymous. azure: connectionString, accountKey, servicePrincipal, credentialChain or anonymous. gcs: hmac." }),
        ),
        discover: Type.Optional(Type.Boolean({ description: "Find tables under the location. Default true." })),
        depth: Type.Optional(Type.Integer({ description: "Folder levels searched, 0 to 3." })),
        tables: Type.Optional(Type.Array(Type.Object({ name: Type.String(), path: Type.String(), schema: Type.Optional(Type.String()) }))),
        region: Type.Optional(Type.String()),
        endpoint: Type.Optional(Type.String()),
        urlStyle: Type.Optional(StringEnum(["vhost", "path"])),
        useSsl: Type.Optional(Type.Boolean()),
        keyId: Type.Optional(Type.String()),
        accountName: Type.Optional(Type.String()),
        tenantId: Type.Optional(Type.String()),
        clientId: Type.Optional(Type.String()),
      },
      { description: "Delta Lake connections." },
    ),
  ),
  fabric: Type.Optional(
    Type.Object(
      {
        database: Type.Optional(Type.String({ description: "The lakehouse or warehouse name." })),
        auth: Type.Optional(StringEnum(["credentialChain", "servicePrincipal"])),
        tenantId: Type.Optional(Type.String()),
        clientId: Type.Optional(Type.String()),
      },
      { description: "Fabric SQL connections. credentialChain (the default) uses the Azure sign-in on DBober's machine; servicePrincipal needs tenantId, clientId and the client secret as password." },
    ),
  ),
} satisfies Record<SettingsKey, TSchema>;
