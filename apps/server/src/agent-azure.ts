import { defineTool, StringEnum, Type, ui, type Hook } from "@klymbak/server";
import { EDM_TYPES, toAzureError } from "./azure.ts";
import { noteText, type GuardedAzure } from "./guarded.ts";
import { log } from "./log.ts";
import { DbError } from "./mysql.ts";
import type { EdmType, EntityProperty, QueueMessage } from "./types.ts";

/** Azure Storage tools for the assistant: Tables, Blobs and Queues. Writes wait for approval. */
export function createAzureTools({ azure, agentMaxRows }: { azure: GuardedAzure; agentMaxRows: number }) {
  const connectionArgs = {
    connection_id: Type.String({ description: "Id of a saved Azure Storage connection, from list_connections or the screen context." }),
  };

  const label = (id: string) => {
    try {
      return azure.connection(id).name;
    } catch {
      return id;
    }
  };

  const fail = (error: unknown) => {
    const e = toAzureError(error);
    if (e.code === "protected") {
      log.failed(error);
      return { text: `Protected data: ${e.message}`, isError: true };
    }
    return { text: `Azure Storage error${e.code ? ` ${e.code}` : ""}: ${e.message}`, isError: true };
  };

  const listStorage = defineTool({
    name: "list_storage",
    label: "List storage",
    description: "List the tables, blob containers and queues in an Azure Storage connection's account.",
    readOnly: true,
    parameters: Type.Object(connectionArgs),
    execute: async ({ connection_id }) => {
      try {
        const r = await azure.resources(connection_id);
        const closed = azure.closed(connection_id);
        const part = (title: string, list: string[] | { error: string }) =>
          `${title}: ${Array.isArray(list) ? list.join(", ") || "none" : `error: ${list.error}`}`;
        return {
          text: [`Account ${r.account}`, part("Tables", r.tables), part("Blob containers", r.containers), part("Queues", r.queues), ...(closed.length ? [`Protected, so you can't use: ${closed.map((c) => `${c.scope} ${c.name}`).join(", ")}`] : [])].join("\n"),
          data: r,
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const queryEntities = defineTool({
    name: "query_entities",
    label: "Query table",
    description: `Read entities from an Azure Table with an optional OData filter (e.g. "PartitionKey eq 'eu' and Age ge 30", strings in single quotes, datetime'2026-01-01T00:00:00Z' for dates, 123L for Int64). Returns at most ${agentMaxRows} entities; a continuation token means there are more. Property types are shown as name:Type.`,
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      table: Type.String(),
      filter: Type.Optional(Type.String({ description: "OData $filter expression." })),
      select: Type.Optional(Type.Array(Type.String(), { description: "Only these properties." })),
      top: Type.Optional(Type.Number({ description: `How many entities, at most ${agentMaxRows}.` })),
      continuation_token: Type.Optional(Type.String()),
    }),
    execute: async ({ connection_id, table, filter, select, top, continuation_token }) => {
      try {
        const page = await azure.queryEntities(connection_id, table, {
          filter,
          select,
          top: Math.min(top ?? 50, agentMaxRows),
          continuationToken: continuation_token,
        });
        const columns = page.columns.map((c) => c.name);
        const lines: string[] = [];
        let size = 0;
        for (const e of page.entities) {
          const props = Object.entries(e.properties).map(([k, p]) => `${k}:${p.type}=${short(p.value)}`);
          const line = `PartitionKey=${e.partitionKey} RowKey=${e.rowKey} ${props.join(" ")}`;
          size += line.length;
          if (size > 12_000) {
            lines.push(`… ${page.entities.length - lines.length} more entities not shown to you (the person sees them).`);
            break;
          }
          lines.push(line);
        }
        const keys = ["PartitionKey", "RowKey", ...columns];
        return {
          text: `${page.entities.length} entities${page.continuationToken ? ` (more available, continuation_token ${page.continuationToken})` : ""}.\n${lines.join("\n")}${noteText(page.protection)}`,
          ui: ui.table({
            title: `${table}${filter ? ` where ${filter}` : ""}`,
            columns: keys.map((k, i) => ({ key: `c${i}`, label: k })),
            rows: page.entities.map((e) =>
              Object.fromEntries(keys.map((k, i) => [`c${i}`, i === 0 ? e.partitionKey : i === 1 ? e.rowKey : (e.properties[k]?.value ?? "")])),
            ),
          }),
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const saveEntity = defineTool({
    name: "save_entity",
    label: "Save entity",
    description:
      'Insert or change one Azure Table entity. properties_json is a JSON object of property name to value: plain strings, numbers and booleans, or {"type":"Int64|Double|DateTime|Guid|Binary|...","value":"..."} to set a type. mode "insert" fails if the entity exists; "merge" changes only the given properties; "replace" overwrites the whole entity. The person approves (and may edit the JSON) first.',
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      table: Type.String(),
      partition_key: Type.String(),
      row_key: Type.String(),
      properties_json: Type.String({ description: "JSON object of properties." }),
      mode: StringEnum(["insert", "merge", "replace"]),
      summary: Type.String({ description: "One sentence for the approval card." }),
    }),
    approval: ({ connection_id, table, partition_key, row_key, mode, summary }) => ({
      title: `${mode === "insert" ? "Insert" : mode === "merge" ? "Merge into" : "Replace"} entity (${partition_key}, ${row_key}) in ${table} on ${label(connection_id)}`,
      description: summary,
      risk: mode === "replace" ? "medium" : "low",
      edit: [{ name: "properties_json", label: "Properties (JSON)" }],
    }),
    execute: async ({ connection_id, table, partition_key, row_key, properties_json, mode }) => {
      try {
        const properties = parseProperties(properties_json);
        const entity = { partitionKey: partition_key, rowKey: row_key, properties };
        await azure.applyEntityChanges(
          connection_id,
          table,
          mode === "insert" ? [{ kind: "insert", entity }] : [{ kind: "upsert", entity, mode: mode === "merge" ? "merge" : "replace" }],
        );
        return { text: `Saved (${partition_key}, ${row_key}) in ${table}.`, ui: refresh(connection_id, "table", table) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const deleteEntity = defineTool({
    name: "delete_entity",
    label: "Delete entity",
    description: "Delete one Azure Table entity by PartitionKey and RowKey. The person approves first.",
    sequential: true,
    parameters: Type.Object({ ...connectionArgs, table: Type.String(), partition_key: Type.String(), row_key: Type.String() }),
    approval: ({ connection_id, table, partition_key, row_key }) => ({
      title: `Delete entity (${partition_key}, ${row_key}) from ${table} on ${label(connection_id)}`,
      risk: "medium",
    }),
    execute: async ({ connection_id, table, partition_key, row_key }) => {
      try {
        await azure.applyEntityChanges(connection_id, table, [{ kind: "delete", partitionKey: partition_key, rowKey: row_key }]);
        return { text: `Deleted (${partition_key}, ${row_key}) from ${table}.`, ui: refresh(connection_id, "table", table) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const listBlobs = defineTool({
    name: "list_blobs",
    label: "List blobs",
    description: "List blobs in a container. By default one folder level under the prefix (folders end in /); recursive lists every blob under the prefix.",
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      container: Type.String(),
      prefix: Type.Optional(Type.String({ description: 'Folder path such as "logs/2026/", or the start of a name.' })),
      recursive: Type.Optional(Type.Boolean()),
    }),
    execute: async ({ connection_id, container, prefix, recursive }) => {
      try {
        const r = await azure.listBlobs(connection_id, container, { prefix, flat: recursive, pageSize: Math.max(agentMaxRows, 100) });
        const lines = [
          ...r.prefixes.map((p) => `${p} (folder)`),
          ...r.blobs.map((b) => `${b.name}  ${formatBytes(b.size)}  ${b.contentType ?? ""}  ${b.lastModified ?? ""}`),
        ];
        return {
          text: `${r.prefixes.length} folders, ${r.blobs.length} blobs${r.continuationToken ? " (more not listed)" : ""}.\n${lines.join("\n")}`,
          ui: ui.table({
            title: `${container}/${prefix ?? ""}`,
            columns: [
              { key: "name", label: "Name" },
              { key: "size", label: "Size", align: "right" },
              { key: "type", label: "Content type" },
              { key: "modified", label: "Modified" },
            ],
            rows: [
              ...r.prefixes.map((p) => ({ name: p, size: "", type: "folder", modified: "" })),
              ...r.blobs.map((b) => ({ name: b.name, size: formatBytes(b.size), type: b.contentType ?? "", modified: b.lastModified ?? "" })),
            ],
          }),
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const readBlob = defineTool({
    name: "read_blob",
    label: "Read blob",
    description: "Read the start of a blob as UTF-8 text (JSON, CSV, logs, ...). At most 64 KB; says when the blob is longer. Not for binary files.",
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      container: Type.String(),
      name: Type.String({ description: "Full blob name, including folders." }),
      max_bytes: Type.Optional(Type.Number({ description: "Up to 65536." })),
    }),
    execute: async ({ connection_id, container, name, max_bytes }) => {
      try {
        const r = await azure.readBlobText(connection_id, container, name, Math.min(Math.max(max_bytes ?? 65_536, 1), 65_536));
        if (/[\u0000-\u0008\u000e-\u001f]/.test(r.text.slice(0, 2000))) {
          return { text: `${name} looks binary (${r.contentType ?? "unknown type"}, ${formatBytes(r.size)}), so it is not shown.` };
        }
        return {
          text: `${name} (${r.contentType ?? "unknown type"}, ${formatBytes(r.size)})${r.truncated ? `, first ${r.text.length} characters` : ""}:\n${r.text}`,
          ui: ui.actions([{ label: "Open the container", kind: "event", event: "open-azure", payload: { connectionId: connection_id, kind: "container", name: container } }]),
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const writeBlob = defineTool({
    name: "write_blob",
    label: "Write blob",
    description: "Create or overwrite a text blob (JSON, CSV, config, ...). The person approves and may edit the content first.",
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      container: Type.String(),
      name: Type.String({ description: "Full blob name, including folders." }),
      content: Type.String(),
      content_type: Type.Optional(Type.String({ description: "Guessed from the name when left out." })),
      summary: Type.String({ description: "One sentence for the approval card." }),
    }),
    approval: ({ connection_id, container, name, summary }) => ({
      title: `Write ${container}/${name} on ${label(connection_id)}`,
      description: summary,
      risk: "medium",
      edit: [{ name: "content", label: "Content" }],
    }),
    execute: async ({ connection_id, container, name, content, content_type }) => {
      try {
        const b = await azure.uploadBlob(connection_id, container, name, content, content_type);
        return { text: `Wrote ${container}/${name} (${formatBytes(b.size)}).`, ui: refresh(connection_id, "container", container) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const deleteBlob = defineTool({
    name: "delete_blob",
    label: "Delete blob",
    description: "Delete one blob (and its snapshots). The person approves first.",
    sequential: true,
    parameters: Type.Object({ ...connectionArgs, container: Type.String(), name: Type.String() }),
    approval: ({ connection_id, container, name }) => ({ title: `Delete ${container}/${name} on ${label(connection_id)}`, risk: "high" }),
    execute: async ({ connection_id, container, name }) => {
      try {
        await azure.deleteBlob(connection_id, container, name);
        return { text: `Deleted ${container}/${name}.`, ui: refresh(connection_id, "container", container) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const peekMessages = defineTool({
    name: "peek_messages",
    label: "Peek messages",
    description: "Look at up to 32 messages at the front of a queue without removing them or changing their visibility. Base64 bodies are decoded when they hold text.",
    readOnly: true,
    parameters: Type.Object({ ...connectionArgs, queue: Type.String(), count: Type.Optional(Type.Number({ description: "1 to 32." })) }),
    execute: async ({ connection_id, queue, count }) => {
      try {
        const [info, messages] = await Promise.all([azure.queue(connection_id, queue), azure.peekMessages(connection_id, queue, count ?? 32)]);
        return {
          text: `About ${info.approximateMessagesCount ?? "?"} messages in ${queue}. First ${messages.length}:\n${messages.map(messageLine).join("\n")}`,
          ui: ui.table({
            title: `${queue}: ${info.approximateMessagesCount ?? "?"} messages`,
            columns: [
              { key: "inserted", label: "Inserted" },
              { key: "dequeues", label: "Dequeues", format: "integer", align: "right" },
              { key: "body", label: "Body" },
            ],
            rows: messages.map((m) => ({ inserted: m.insertedOn ?? "", dequeues: m.dequeueCount, body: short(m.decoded ?? m.messageText, 300) })),
          }),
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const sendMessage = defineTool({
    name: "send_message",
    label: "Send message",
    description: "Add a message to a queue. Set base64 when the consumer expects base64-encoded bodies (Azure Functions queue triggers do by default). The person approves and may edit the text first.",
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      queue: Type.String(),
      text: Type.String(),
      base64: Type.Optional(Type.Boolean()),
      summary: Type.String({ description: "One sentence for the approval card." }),
    }),
    approval: ({ connection_id, queue, summary }) => ({
      title: `Send a message to ${queue} on ${label(connection_id)}`,
      description: summary,
      risk: "low",
      edit: [{ name: "text", label: "Message" }],
    }),
    execute: async ({ connection_id, queue, text, base64 }) => {
      try {
        const m = await azure.sendMessage(connection_id, queue, text, { base64 });
        return { text: `Sent message ${m.messageId} to ${queue}.`, ui: refresh(connection_id, "queue", queue) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const removeMessages = defineTool({
    name: "remove_messages",
    label: "Remove messages",
    description: 'Remove messages from a queue: "dequeue" receives and deletes up to count messages from the front (as a consumer would); "clear" deletes every message. The person approves first.',
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      queue: Type.String(),
      action: StringEnum(["dequeue", "clear"]),
      count: Type.Optional(Type.Number({ description: "For dequeue: 1 to 32." })),
    }),
    approval: ({ connection_id, queue, action, count }) => ({
      title: action === "clear" ? `Clear every message in ${queue} on ${label(connection_id)}` : `Dequeue ${count ?? 1} message(s) from ${queue} on ${label(connection_id)}`,
      risk: action === "clear" ? "high" : "medium",
    }),
    execute: async ({ connection_id, queue, action, count }) => {
      try {
        if (action === "clear") {
          await azure.clearQueue(connection_id, queue);
          return { text: `Cleared ${queue}.`, ui: refresh(connection_id, "queue", queue) };
        }
        const removed = await azure.dequeueMessages(connection_id, queue, count ?? 1);
        return { text: `Removed ${removed.length} message(s):\n${removed.map(messageLine).join("\n")}`, ui: refresh(connection_id, "queue", queue) };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const manageStorage = defineTool({
    name: "manage_storage",
    label: "Create or delete storage",
    description: "Create or delete a table, blob container or queue. Deleting removes everything in it. The person approves first.",
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      action: StringEnum(["create", "delete"]),
      resource: StringEnum(["table", "container", "queue"]),
      name: Type.String(),
    }),
    approval: ({ connection_id, action, resource, name }) => ({
      title: `${action === "create" ? "Create" : "Delete"} ${resource} ${name} on ${label(connection_id)}`,
      description: action === "delete" ? `Deletes the ${resource} and everything in it.` : undefined,
      risk: action === "delete" ? "high" : "low",
    }),
    execute: async ({ connection_id, action, resource, name }) => {
      try {
        if (resource === "table") await (action === "create" ? azure.createTable(connection_id, name) : azure.deleteTable(connection_id, name));
        else if (resource === "container") await (action === "create" ? azure.createContainer(connection_id, name) : azure.deleteContainer(connection_id, name));
        else await (action === "create" ? azure.createQueue(connection_id, name) : azure.deleteQueue(connection_id, name));
        return {
          text: `${action === "create" ? "Created" : "Deleted"} ${resource} ${name}.`,
          ui: ui.actions([{ label: "Refresh the sidebar", kind: "event", event: "refresh-schema", payload: { connectionId: connection_id } }]),
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const writeTools = ["save_entity", "delete_entity", "write_blob", "delete_blob", "send_message", "remove_messages", "manage_storage"];

  /** Read-only connections refuse every write, whatever was approved. */
  const readOnlyGuard: Hook = {
    name: "read-only-azure-connections",
    tools: writeTools,
    preToolUse: ({ args }) => {
      try {
        const conn = azure.connection(String(args.connection_id));
        if (conn.readOnly) return { decision: "deny", reason: `"${conn.name}" is marked read-only in DBober, so it cannot be changed. The person can turn that off in the connection settings.` };
      } catch (error) {
        if (error instanceof DbError) return { decision: "deny", reason: error.message };
        throw error;
      }
      return undefined;
    },
  };

  return {
    tools: [listStorage, queryEntities, saveEntity, deleteEntity, listBlobs, readBlob, writeBlob, deleteBlob, peekMessages, sendMessage, removeMessages, manageStorage],
    hooks: [readOnlyGuard],
  };
}

/** Turns the assistant's JSON into typed properties: plain JSON values get the obvious type. */
export function parseProperties(json: string): Record<string, EntityProperty> {
  let value: unknown;
  try {
    value = JSON.parse(json || "{}");
  } catch (error) {
    throw new DbError(`properties_json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DbError("properties_json must be a JSON object.");
  const out: Record<string, EntityProperty> = {};
  for (const [name, v] of Object.entries(value)) {
    if (["PartitionKey", "RowKey", "Timestamp", "partitionKey", "rowKey", "timestamp", "etag"].includes(name)) continue;
    if (v && typeof v === "object" && "value" in v) {
      const type = String((v as { type?: unknown }).type ?? "String") as EdmType;
      if (!EDM_TYPES.includes(type)) throw new DbError(`${name}: unknown type "${type}". Use one of ${EDM_TYPES.join(", ")}.`);
      out[name] = { type, value: String((v as { value: unknown }).value) };
    } else if (typeof v === "boolean") out[name] = { type: "Boolean", value: String(v) };
    else if (typeof v === "number") out[name] = { type: Number.isInteger(v) && Math.abs(v) <= 2147483647 ? "Int32" : Number.isInteger(v) ? "Int64" : "Double", value: String(v) };
    else if (v === null) continue;
    else if (typeof v === "object") out[name] = { type: "String", value: JSON.stringify(v) };
    else out[name] = { type: "String", value: String(v) };
  }
  return out;
}

function refresh(connectionId: string, kind: "table" | "container" | "queue", name: string) {
  return ui.actions([{ label: `Open the ${kind}`, kind: "event", event: "open-azure", payload: { connectionId, kind, name } }]);
}

function messageLine(m: QueueMessage) {
  return `- ${m.messageId} inserted ${m.insertedOn ?? "?"}, dequeued ${m.dequeueCount}x: ${short(m.decoded ?? m.messageText, 500)}${m.decoded ? " (decoded from base64)" : ""}`;
}

function short(s: string, max = 200) {
  const flat = s.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function formatBytes(n: number | null) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
