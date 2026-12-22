import type { Hook } from "@klymbak/server";
import type { Store } from "./store.ts";
import type { Connection, Project } from "./types.ts";

/**
 * Per-connection "assistant access". Whatever an assistant reads (schemas, rows, blobs) goes to the
 * model provider, so a person can keep a connection out of it entirely. This is enforced here, on
 * every tool call, not only by leaving the connection out of the prompt.
 */
export function blockedReason(conn: Pick<Connection, "name" | "assistant"> | undefined): string | undefined {
  if (!conn || conn.assistant) return undefined;
  return `The person turned off assistant access for "${conn.name}", so you can't read or change it. They can turn it on in the connection settings (Let the assistant and MCP clients use this connection).`;
}

/** Main assistant: tools take a connection_id. */
export function connectionAccessHook(store: Store): Hook {
  return {
    name: "assistant-access",
    preToolUse: ({ args }) => {
      const id = (args as { connection_id?: unknown } | undefined)?.connection_id;
      if (typeof id !== "string") return undefined;
      const reason = blockedReason(store.getConnection(id));
      return reason ? { decision: "deny", reason } : undefined;
    },
  };
}

/** Insights assistant: tools name project aliases, in "connection" anywhere in their arguments (queries, report widgets). */
export function projectAccessHook(store: Store, projectOf: (user: { projectId?: unknown }) => Project | undefined): Hook {
  return {
    name: "assistant-access",
    preToolUse: ({ args, ctx }) => {
      const project = projectOf(ctx.user as { projectId?: unknown });
      if (!project) return undefined;
      for (const ref of aliasesIn(args)) {
        const reason = projectBlockedReason(store, project, ref);
        if (reason) return { decision: "deny", reason };
      }
      return undefined;
    },
  };
}

/** Like blockedReason, for a project connection named by its alias or, as queries also allow, its connection id. */
export function projectBlockedReason(store: Store, project: Project, ref: string): string | undefined {
  const pc = project.connections.find((c) => c.alias === ref) ?? project.connections.find((c) => c.connectionId === ref);
  return pc ? blockedReason(store.getConnection(pc.connectionId)) : undefined;
}

function aliasesIn(value: unknown, found = new Set<string>(), depth = 0): Set<string> {
  if (depth > 8 || value === null || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (const v of value) aliasesIn(v, found, depth + 1);
    return found;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === "connection" && typeof v === "string") found.add(v);
    else aliasesIn(v, found, depth + 1);
  }
  return found;
}
