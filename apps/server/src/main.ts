import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { createAgent } from "./agent.ts";
import { createInsightsAgent } from "./agent-insights.ts";
import { AzureStorageService } from "./azure.ts";
import { PasswordAuth } from "./auth.ts";
import { config } from "./config.ts";
import { SecretBox } from "./crypto.ts";
import { MySqlService } from "./mysql.ts";
import { KnowledgeService } from "./knowledge.ts";
import { ProjectService } from "./projects.ts";
import { createApi } from "./routes.ts";
import { createProjectsApi } from "./routes-projects.ts";
import { Store } from "./store.ts";
import type { AppInfo } from "./types.ts";

const VERSION = "0.1.0";

const store = new Store(config.dataDir, SecretBox.fromDataDir(config.dataDir, config.secret));
const db = new MySqlService(store);
const azure = new AzureStorageService(store);
const auth = new PasswordAuth(config.password);
const agent = createAgent({ store, db, azure, auth, ...config });
const projects = new ProjectService(store, db, azure, { maxRows: config.maxRows, queryTimeoutMs: config.queryTimeoutMs, azureScanLimit: config.azureScanLimit });
const knowledge = new KnowledgeService(store, projects);
projects.onModelSaved = (project) => knowledge.reindex(project);
const insights = createInsightsAgent({ store, db, projects, knowledge, auth, ...config });

const app = new Hono();
app.use("*", secureHeaders({ crossOriginEmbedderPolicy: false, contentSecurityPolicy: undefined }));

app.get("/healthz", (c) => c.json({ ok: true }));

app.get("/api/info", async (c) => {
  const agentConfig = auth.isAuthenticated(c) ? await agent.runtime.configInfo({ id: "local", name: "You", roles: ["admin"] }).catch(() => undefined) : undefined;
  const info: AppInfo = {
    version: VERSION,
    authRequired: auth.enabled,
    authenticated: auth.isAuthenticated(c),
    aiConfigured: Boolean(agentConfig?.models.length),
  };
  return c.json(info);
});

app.post("/api/auth/login", async (c) => {
  const { password } = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (auth.login(c, String(password ?? ""))) return c.json({ ok: true });
  await new Promise((r) => setTimeout(r, 600));
  return c.json({ error: "That password is not right." }, 401);
});

app.post("/api/auth/logout", (c) => {
  auth.logout(c);
  return c.json({ ok: true });
});

// The agent checks the session itself through its auth option.
app.route("/api/agent", agent.app);
app.route("/api/insights", insights.app);

app.use("/api/*", async (c, next) => {
  if (!auth.isAuthenticated(c)) return c.json({ error: "Sign in first.", code: "unauthorized" }, 401);
  await next();
});
app.route("/api", createProjectsApi({ store, projects, knowledge }));
app.route("/api", createApi({ store, db, azure, maxRows: config.maxRows, queryTimeoutMs: config.queryTimeoutMs }));

// The built web UI, served from the same origin.
if (existsSync(config.webDist)) {
  const root = relative(process.cwd(), config.webDist) || ".";
  const index = readFileSync(`${config.webDist}/index.html`, "utf8");
  app.use("/*", serveStatic({ root }));
  app.get("*", (c) => c.html(index));
} else {
  app.get("/", (c) => c.text("DBober API is running. Start the web UI with `pnpm dev`, or build it with `pnpm build`."));
}

await agent.start();
await insights.start();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
  console.log(`DBober ${VERSION} on http://localhost:${config.port}${auth.enabled ? " (password required)" : ""}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    server.close();
    await agent.stop().catch(() => {});
    await insights.stop().catch(() => {});
    await db.closeAll();
    store.close();
    process.exit(0);
  });
}
