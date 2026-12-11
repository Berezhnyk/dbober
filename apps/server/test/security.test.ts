import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { connectionAccessHook, projectAccessHook } from "../src/assistant-access.ts";
import { PasswordAuth } from "../src/auth.ts";
import { SecretBox } from "../src/crypto.ts";
import { dockerHostHint, DbError, missingPasswordHint } from "../src/mysql.ts";
import { hostAllowed, LoginLimiter, requestGuard } from "../src/security.ts";
import { Store } from "../src/store.ts";

function guarded(checkHost = true, allowedHosts: string[] = []) {
  const app = new Hono();
  app.use("*", requestGuard({ allowedHosts, checkHost, trustProxy: false }));
  app.get("/api/x", (c) => c.json({ ok: true }));
  app.post("/api/x", (c) => c.json({ ok: true }));
  return app;
}

const json = { "content-type": "application/json" };

test("host names: local, IP, single-label and allowed names pass; others don't", () => {
  for (const h of ["localhost:8080", "127.0.0.1:8080", "[::1]:8080", "192.168.1.20", "dbober:8080", "nas", "app.localhost"]) assert.ok(hostAllowed(h, []), h);
  for (const h of ["evil.example", "evil.example:8080", "localhost.evil.example", undefined]) assert.ok(!hostAllowed(h, []), String(h));
  assert.ok(hostAllowed("db.example.com", ["db.example.com"]));
  assert.ok(hostAllowed("a.example.com:443", [".example.com"]));
  assert.ok(hostAllowed("example.com", [".example.com"]));
  assert.ok(!hostAllowed("badexample.com", [".example.com"]));
  assert.ok(hostAllowed("anything.test", ["*"]));
});

test("a rebound host name is refused when host checks are on", async () => {
  const app = guarded();
  assert.equal((await app.request("http://evil.example/api/x")).status, 403);
  assert.equal((await app.request("http://localhost:8080/api/x")).status, 200);
  assert.equal((await guarded(false).request("http://evil.example/api/x")).status, 200);
  assert.equal((await guarded(true, ["evil.example"]).request("http://evil.example/api/x")).status, 200);
});

test("cross-site writes are refused, same-origin and non-browser writes pass", async () => {
  const app = guarded();
  const post = (headers: Record<string, string>, body = "{}") => app.request("http://localhost:8080/api/x", { method: "POST", headers, body });
  assert.equal((await post({ ...json, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post({ ...json, "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await post({ ...json, "sec-fetch-site": "same-origin" })).status, 200);
  assert.equal((await post({ ...json, origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ ...json, origin: "null" })).status, 403);
  assert.equal((await post({ ...json, origin: "http://localhost:8080" })).status, 200);
  // curl, scripts and the demo seed send neither header.
  assert.equal((await post(json)).status, 200);
});

test("a body must be JSON or binary, not what a form or simple fetch can send", async () => {
  const app = guarded();
  const post = (type?: string) =>
    app.request("http://localhost:8080/api/x", { method: "POST", headers: type ? { "content-type": type } : {}, body: '{"sql":"DROP TABLE x"}' });
  assert.equal((await post("text/plain")).status, 415);
  assert.equal((await post("application/x-www-form-urlencoded")).status, 415);
  assert.equal((await post("multipart/form-data; boundary=x")).status, 415);
  assert.equal((await post("application/json; charset=utf-8")).status, 200);
  assert.equal((await post("application/octet-stream")).status, 200);
  assert.equal((await app.request("http://localhost:8080/api/x", { method: "POST" })).status, 200);
});

test("a browser DELETE with no body passes the body check on the real Node server", async () => {
  const app = new Hono();
  app.use("*", requestGuard({ allowedHosts: [], checkHost: true, trustProxy: false }));
  app.delete("/api/x", (c) => c.body(null, 204));
  app.post("/api/x", (c) => c.json({ ok: true }));
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as import("node:net").AddressInfo;
  try {
    const url = `http://127.0.0.1:${port}/api/x`;
    const site = { "sec-fetch-site": "same-origin" };
    assert.equal((await fetch(url, { method: "DELETE", headers: site })).status, 204);
    assert.equal((await fetch(url, { method: "POST", headers: site })).status, 200);
    assert.equal((await fetch(url, { method: "POST", headers: { ...site, "content-type": "text/plain" }, body: "{}" })).status, 415);
    assert.equal((await fetch(url, { method: "DELETE", headers: { ...site, "content-type": "text/plain" }, body: "{}" })).status, 415);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("login limiter blocks a client after repeated failures, and only that client", () => {
  const limiter = new LoginLimiter(3, 60_000);
  for (let i = 0; i < 3; i++) limiter.fail("a", 1000 + i);
  assert.ok(limiter.retryAfter("a", 2000) > 0);
  assert.equal(limiter.retryAfter("b", 2000), 0);
  assert.equal(limiter.retryAfter("a", 1000 + 60_001), 0);
  limiter.fail("c", 0);
  limiter.succeed("c");
  assert.equal(limiter.retryAfter("c", 1), 0);
});

test("without a password, sign-in uses a generated token that survives restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-auth-"));
  const a = new PasswordAuth({ dataDir: dir });
  assert.equal(a.mode, "token");
  assert.ok(a.token && a.token.length >= 32);
  assert.ok(a.verify(a.token!));
  assert.ok(!a.verify("wrong"));
  const b = new PasswordAuth({ dataDir: dir });
  assert.equal(b.token, a.token);

  const app = new Hono();
  app.post("/login", (c) => c.json({ ok: a.login(c, a.token!) }));
  const response = await app.request("/login", { method: "POST" });
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  // A restarted server (same data dir) accepts the old session; another install does not.
  assert.ok(b.isAuthenticated(new Request("http://localhost/", { headers: { cookie } })));
  assert.ok(!new PasswordAuth({ dataDir: mkdtempSync(join(tmpdir(), "dbober-auth-")) }).isAuthenticated(new Request("http://localhost/", { headers: { cookie } })));
});

test("password and off modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-auth-"));
  const p = new PasswordAuth({ password: "correct horse", dataDir: dir });
  assert.equal(p.mode, "password");
  assert.equal(p.token, undefined);
  assert.ok(p.verify("correct horse"));
  const off = new PasswordAuth({ setting: "off", dataDir: dir });
  assert.equal(off.mode, "off");
  assert.ok(off.isAuthenticated(new Request("http://localhost/")));
});

test("assistant access off blocks every tool call on that connection", async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), "dbober-ai-")), SecretBox.fromSecret("k"));
  const base = { host: "db", port: 3306, user: "u", color: "none" as const, readOnly: false, ssl: { enabled: false } };
  const open = s.createConnection({ ...base, name: "Dev" });
  const closed = s.createConnection({ ...base, name: "Prod", assistant: false });
  assert.equal(open.assistant, true);
  assert.equal(closed.assistant, false);
  assert.equal(s.updateConnection(closed.id, { ...base, name: "Prod", assistant: true })!.assistant, true);
  s.updateConnection(closed.id, { ...base, name: "Prod", assistant: false });

  const hook = connectionAccessHook(s);
  const call = (args: unknown) => hook.preToolUse!({ args, tool: {} as never, toolCallId: "t", ctx: {} as never });
  assert.equal(await call({ connection_id: open.id, sql: "SELECT 1" }), undefined);
  assert.equal(((await call({ connection_id: closed.id })) as { decision: string }).decision, "deny");

  const project = s.createProject({ name: "P", description: "", color: "none" });
  s.setProjectConnections(project.id, [
    { connectionId: open.id, alias: "dev", database: null },
    { connectionId: closed.id, alias: "prod", database: null },
  ]);
  const ph = projectAccessHook(s, () => s.getProject(project.id));
  const pcall = (args: unknown) => ph.preToolUse!({ args, tool: {} as never, toolCallId: "t", ctx: { user: { projectId: project.id } } as never });
  assert.equal(await pcall({ connection: "dev", sql: "SELECT 1" }), undefined);
  assert.equal(((await pcall({ connection: "prod", sql: "SELECT 1" })) as { decision: string }).decision, "deny");
  // Nested in a report spec.
  assert.equal(((await pcall({ spec: { widgets: [{ query: { connection: "prod", sql: "SELECT 1" } }] } })) as { decision: string }).decision, "deny");
});

test("a refused localhost in Docker gets a host.docker.internal hint", () => {
  const refused = new DbError("connect ECONNREFUSED 127.0.0.1:3306", { code: "ECONNREFUSED" });
  assert.match(dockerHostHint(refused, "localhost", true)!, /host\.docker\.internal/);
  assert.equal(dockerHostHint(refused, "localhost", false), undefined);
  assert.equal(dockerHostHint(refused, "db.internal", true), undefined);
  assert.equal(dockerHostHint(new DbError("Access denied", { code: "ER_ACCESS_DENIED_ERROR" }), "127.0.0.1", true), undefined);
});

test("access denied on a connection with no saved password says how to fix it", () => {
  const denied = new DbError("Access denied for user 'app'@'10.0.0.2' (using password: NO)", { code: "ER_ACCESS_DENIED_ERROR" });
  assert.match(missingPasswordHint(denied, false).message, /no saved password\. Edit it to add one\.$/);
  assert.equal(missingPasswordHint(denied, true), denied);
  const other = new DbError("Unknown database", { code: "ER_BAD_DB_ERROR" });
  assert.equal(missingPasswordHint(other, false), other);
});
