import { Hono } from "hono";
import { log } from "./log.ts";
import { DbError, errorBody, toDbError } from "./mysql.ts";
import { parseChange } from "./protection.ts";
import type { ProtectionAdmin } from "./protection-admin.ts";
import { blockedReports } from "./protection-impact.ts";
import type { ProjectService } from "./projects.ts";
import type { Store } from "./store.ts";

/**
 * Protected data, for the web UI only: this is the one place that can loosen a rule, so agents and
 * MCP clients have no way to it. Mounted under /api, behind sign-in.
 */
export function createProtectionApi({ store, admin, projects }: { store: Store; admin: ProtectionAdmin; projects: ProjectService }) {
  const api = new Hono();

  api.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    const e = error instanceof DbError ? error : toDbError(error);
    if (!(error instanceof DbError) && !(error as { sqlMessage?: string }).sqlMessage && !(error as { code?: string }).code) log.exception(error);
    else log.failed(error);
    return c.json(errorBody(e), e.status as 400);
  });

  const base = "/connections/:id/protection";
  const changesOf = (id: string, body: { changes?: unknown }) => {
    if (!Array.isArray(body.changes)) throw new DbError("changes must be a list.");
    const { kind } = admin.connection(id);
    return body.changes.map((c) => parseChange(c, kind));
  };

  api.get(base, (c) => c.json(admin.state(c.req.param("id"))));

  /** Adds, changes and (level null) removes rules, all or none. Also how a suggestion is accepted. */
  api.post(base, async (c) => {
    const id = c.req.param("id");
    return c.json(admin.change(id, changesOf(id, await c.req.json())));
  });

  api.post(`${base}/decline`, async (c) => {
    const id = c.req.param("id");
    return c.json(admin.decline(id, changesOf(id, await c.req.json())));
  });

  api.post(`${base}/impact`, async (c) => {
    const id = c.req.param("id");
    return c.json(await admin.impact(id, changesOf(id, await c.req.json())));
  });

  api.get(`${base}/candidates`, async (c) => c.json(await admin.candidates(c.req.param("id"), c.req.query("database") || undefined)));

  api.post(`${base}/delete-chats`, async (c) => {
    admin.connection(c.req.param("id"));
    const { chats } = (await c.req.json()) as { chats?: { id?: unknown; projectId?: unknown }[] };
    if (!Array.isArray(chats)) throw new DbError("chats must be a list.");
    return c.json({ deleted: await admin.deleteChats(chats.map((x) => ({ id: String(x.id), projectId: typeof x.projectId === "string" ? x.projectId : null }))) });
  });

  api.put(`${base}/sign-in`, async (c) => {
    const { user, password } = (await c.req.json()) as { user?: unknown; password?: unknown };
    return c.json(await admin.setSignIn(c.req.param("id"), { user: String(user ?? ""), password: typeof password === "string" ? password : undefined }));
  });
  api.delete(`${base}/sign-in`, async (c) => c.json(await admin.setSignIn(c.req.param("id"), null)));
  api.post(`${base}/sign-in/test`, async (c) => c.json(await admin.testSignIn(c.req.param("id"))));
  api.get(`${base}/grants`, async (c) => c.json(await admin.grants(c.req.param("id"), c.req.query("user") || "dbober_agents")));

  api.get("/projects/:id/blocked-reports", (c) => c.json(blockedReports(store, projects.project(c.req.param("id")))));

  return api;
}
