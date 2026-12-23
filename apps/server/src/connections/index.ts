import type { ConnectionInput, ConnectionKind } from "../types.ts";
import { azureStorageType } from "./azure-storage.ts";
import { deltaType } from "./delta.ts";
import { fabricType } from "./fabric.ts";
import { mysqlType } from "./mysql.ts";
import type { ConnectionType, SettingsKey } from "./type.ts";

export type * from "./type.ts";
export { parseTags } from "./common.ts";
export { SECRET } from "./type.ts";

/** Every type of connection, in the order the picker shows them. */
export const CONNECTION_TYPES: Record<ConnectionKind, ConnectionType> = {
  mysql: mysqlType,
  delta: deltaType,
  fabric: fabricType,
  "azure-storage": azureStorageType,
};

export const CONNECTION_KINDS = Object.keys(CONNECTION_TYPES) as ConnectionKind[];

export const SETTINGS_KEYS = CONNECTION_KINDS.map((k) => CONNECTION_TYPES[k].settings).filter((k): k is SettingsKey => k !== null);

export function isKind(value: unknown): value is ConnectionKind {
  return typeof value === "string" && Object.hasOwn(CONNECTION_TYPES, value);
}

/** MySQL when omitted: connections had no type at first. */
export function typeOf(kind: ConnectionKind | undefined): ConnectionType {
  return CONNECTION_TYPES[kind ?? "mysql"];
}

/** A connection from the UI, an MCP client or a backup, checked and with its defaults. */
export function parseConnection(value: unknown): ConnectionInput {
  const v = (value ?? {}) as Record<string, unknown>;
  return (isKind(v.kind) ? CONNECTION_TYPES[v.kind] : CONNECTION_TYPES.mysql).parse(v);
}
