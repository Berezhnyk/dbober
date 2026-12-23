import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { createAgent } from "./agent.ts";
import { createInsightsAgent } from "./agent-insights.ts";
import { AiKeys, createAiKeysApi } from "./ai-keys.ts";
import { AzureStorageService } from "./azure.ts";
import { PasswordAuth } from "./auth.ts";
import { config } from "./config.ts";
import { SecretBox } from "./crypto.ts";
import { DeltaService } from "./delta.ts";
import { FabricService } from "./fabric.ts";
import { SqlEngines } from "./engines.ts";
import { log } from "./log.ts";
import { createLogsApi, describeAzureCall, describeSqlCall } from "./log-export.ts";
import { KnowledgeService } from "./knowledge.ts";
import { createMcpApi, McpService } from "./mcp.ts";
import { createMcpTools } from "./mcp-tools.ts";
import { ProjectService } from "./projects.ts";
import { ProtectionAdmin } from "./protection-admin.ts";
import { createProtectionApi } from "./routes-protection.ts";
import { createBackupApi } from "./backup.ts";
import { addLoginShellPath, createDesktopApi, exitWithParent, keyFromBase64, readFirstLine } from "./desktop.ts";
import { createApi } from "./routes.ts";
import { createProjectsApi } from "./routes-projects.ts";
import { CONTENT_SECURITY_POLICY, LoginLimiter, requestGuard } from "./security.ts";
import { Store } from "./store.ts";
import type { AppInfo } from "./types.ts";

if (config.desktop) addLoginShellPath();

const VERSION = "0.4.13";

log.open(join(config.dataDir, "logs"), { slowMs: config.slowQueryMs });
log.captureConsole();
log.captureCrashes();
log.server(`DBober ${VERSION} starting`);

// In the desktop app the key comes from the OS keychain through the shell; otherwise from
// DBOBER_SECRET or the secret.key file in the data folder.
const box = config.keyFromStdin ? new SecretBox(keyFromBase64(await readFirstLine())) : SecretBox.fromDataDir(config.dataDir, config.secret);
const store = new Store(config.dataDir, box);
const delta = new DeltaService(store, {
  extensionDir: config.duckdbExtensions,
  download: config.duckdbDownload,
  dataDir: config.dataDir,
  localRoots: config.deltaLocalRoots,
  memoryLimit: config.duckdbMemoryLimit,
  threads: config.duckdbThreads,
  inDocker: config.inDocker,
  azureChain: config.azureCredentialChain,
});
const connection = (id: string) => store.getConnection(id);
const db = log.watch(new SqlEngines(store, delta, new FabricService(store, { azureChain: config.azureCredentialChain })), describeSqlCall(connection));
const azure = log.watch(new AzureStorageService(store), describeAzureCall(connection));
db.inDocker = config.inDocker;
const auth = new PasswordAuth({
  password: config.password,
  setting: config.authSetting,
  dataDir: config.dataDir,
  token: config.accessToken,
  trustProxy: config.trustProxy,
});
// Before the agents start, so saved model keys are in the environment they read.
const aiKeys = new AiKeys(store);
const agent = createAgent({ store, db, azure, auth, ...config });
const projects = new ProjectService(store, db, azure, { maxRows: config.maxRows, queryTimeoutMs: config.queryTimeoutMs, azureScanLimit: config.azureScanLimit });
const knowledge = new KnowledgeService(store, projects);
projects.onModelSaved = (project) => knowledge.reindex(project);
const insights = createInsightsAgent({ store, db, projects, knowledge, auth, ...config });
const mcp = new McpService({
  store,
  tools: createMcpTools({ store, db, azure, projects, knowledge, agentMaxRows: config.agentMaxRows, queryTimeoutMs: config.queryTimeoutMs }),
  version: VERSION,
  ownPort: config.desktop,
  publicUrl: config.publicUrl,
});
// klymbak caches which models have a key for a few seconds; a changed key should show at once.
aiKeys.onChange = async () => {
  await Promise.all([agent.runtime.models.refresh(), insights.runtime.models.refresh()]);
};

const app = new Hono();
app.onError((error, c) => {
  log.exception(error);
  return c.json({ error: "Something went wrong in DBober. The log has the details." }, 500);
});
app.use("*", secureHeaders({ crossOriginEmbedderPolicy: false, contentSecurityPolicy: CONTENT_SECURITY_POLICY }));
app.use("*", requestGuard({ allowedHosts: config.allowedHosts, checkHost: !auth.enabled || config.allowedHosts.length > 0, trustProxy: config.trustProxy }));

app.use("/api/*", (c, next) => {
  const path = c.req.path;
  if (path.startsWith("/api/agent/")) return log.withSource("the assistant", next);
  if (path.startsWith("/api/insights/")) return log.withSource("a project's assistant", next);
  return log.withSource(`${c.req.method} ${path}`, async () => {
    const started = performance.now();
    await next();
    // Slow work that is not one watched call, such as a report or a backup.
    if (!log.noted) log.slow("Slow request", { durationMs: performance.now() - started });
  });
});

app.get("/healthz", (c) => c.json({ ok: true }));

app.get("/api/info", async (c) => {
  const agentConfig = auth.isAuthenticated(c) ? await agent.runtime.configInfo({ id: "local", name: "You", roles: ["admin"] }).catch((error: unknown) => void log.silent("list the AI models", error)) : undefined;
  const info: AppInfo = {
    version: VERSION,
    authRequired: auth.enabled,
    authMode: auth.mode,
    authenticated: auth.isAuthenticated(c),
    aiConfigured: Boolean(agentConfig?.models.length),
    inDocker: config.inDocker,
    desktop: config.desktop,
  };
  return c.json(info);
});

const limiter = new LoginLimiter();
app.post("/api/auth/login", async (c) => {
  const forwarded = config.trustProxy ? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() : undefined;
  const client = forwarded || getConnInfo(c).remote.address || "unknown";
  const wait = limiter.retryAfter(client);
  if (wait > 0) {
    c.header("Retry-After", String(Math.ceil(wait / 1000)));
    return c.json({ error: `Too many wrong attempts. Try again in ${Math.ceil(wait / 60_000)} min.`, code: "rate_limited" }, 429);
  }
  const { password } = (await c.req.json().catch(() => ({}))) as { password?: string };
  if (auth.login(c, String(password ?? ""))) {
    limiter.succeed(client);
    return c.json({ ok: true });
  }
  limiter.fail(client);
  await new Promise((r) => setTimeout(r, 600));
  return c.json({ error: auth.mode === "token" ? "That access token is not right." : "That password is not right." }, 401);
});

app.post("/api/auth/logout", (c) => {
  auth.logout(c);
  return c.json({ ok: true });
});

// The agent checks the session itself through its auth option.
app.route("/api/agent", agent.app);
app.route("/api/insights", insights.app);

// MCP clients send their own token; the desktop app serves MCP on its own port instead.
if (!config.desktop) app.all("/mcp", (c) => mcp.handle(c));

app.use("/api/*", async (c, next) => {
  if (!auth.isAuthenticated(c)) return c.json({ error: "Sign in first.", code: "unauthorized" }, 401);
  await next();
});
app.route("/api", createAiKeysApi(aiKeys));
app.route("/api", createMcpApi(mcp));
if (config.desktop) app.route("/api", createDesktopApi());
app.route("/api", createLogsApi({ log, store, version: VERSION, desktop: config.desktop, inDocker: config.inDocker, shellLog: config.shellLog }));
app.route("/api", createProjectsApi({ store, projects, knowledge }));
app.route("/api", createProtectionApi({ store, projects, admin: new ProtectionAdmin({ store, db, azure, chats: { main: agent.runtime, projects: insights.runtime } }) }));
app.route(
  "/api",
  createBackupApi({
    store,
    knowledge,
    version: VERSION,
    forget: async (id) => {
      await db.forget(id);
      azure.forget(id);
    },
  }),
);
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
await mcp.listen();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
  const url = config.publicUrl ?? `http://localhost:${config.port}`;
  console.log(`DBober ${VERSION} on ${url}`);
  if (config.desktop) {
    // The shell opens the window itself and waits for /healthz; nothing to print.
  } else if (auth.mode === "token") {
    console.log(`Sign in with this link (the access token is also in ${auth.tokenFile}):`);
    console.log(`  ${url}/#token=${auth.token}`);
    if (!config.publicUrl && config.inDocker) console.log("  (Change the port if you mapped DBober to another one, or set DBOBER_PUBLIC_URL.)");
  } else if (auth.mode === "password") {
    console.log("Sign-in: the password in DBOBER_PASSWORD.");
    if (config.password!.length < 12) console.warn("Warning: DBOBER_PASSWORD is shorter than 12 characters. Use a longer one before exposing DBober.");
  } else {
    console.warn("Warning: sign-in is off (DBOBER_AUTH=off). Anyone who can reach this port can use your saved connections.");
  }
});

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  log.server("DBober stopping");
  server.close();
  await mcp.close();
  await agent.stop().catch(() => {});
  await insights.stop().catch(() => {});
  await db.closeAll();
  store.close();
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
if (config.desktop) exitWithParent(shutdown);
