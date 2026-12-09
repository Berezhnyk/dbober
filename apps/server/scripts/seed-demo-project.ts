/**
 * Adds the "Shop analytics" sample project to a running DBober: a connection to the demo MySQL,
 * the semantic model in demo/projects/shop-model.yaml and the report in demo/projects/shop-report.json.
 * Run by the `demo-seed` service of the compose demo profile, or locally:
 *   node scripts/seed-demo-project.ts
 *   DBOBER_URL=http://localhost:8080 DEMO_MYSQL_HOST=127.0.0.1 DEMO_MYSQL_PORT=3307 node scripts/seed-demo-project.ts
 * It does nothing when a project with that name already exists.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const base = (process.env.DBOBER_URL || "http://localhost:8080").replace(/\/$/, "");
const env = process.env;
const NAME = "Shop analytics";

const dir = [new URL("../../../demo/projects/", import.meta.url), new URL("file:///app/demo/projects/")]
  .map((u) => fileURLToPath(u))
  .find((d) => existsSync(`${d}shop-model.yaml`));
if (!dir) throw new Error("demo/projects not found");

let cookie = "";
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function waitForDbober() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`DBober did not answer at ${base} within a minute.`);
}

await waitForDbober();
if (env.DBOBER_PASSWORD) await call("POST", "/auth/login", { password: env.DBOBER_PASSWORD });

const projects = await call<{ name: string }[]>("GET", "/projects");
if (projects.some((p) => p.name === NAME)) {
  console.log(`"${NAME}" already exists; nothing to do.`);
  process.exit(0);
}

const connections = await call<{ id: string; name: string }[]>("GET", "/connections");
const connection =
  connections.find((c) => c.name === "Shop demo") ??
  (await call<{ id: string }>("POST", "/connections", {
    name: "Shop demo",
    host: env.DEMO_MYSQL_HOST || "mysql-demo",
    port: Number(env.DEMO_MYSQL_PORT || 3306),
    user: "root",
    password: env.DEMO_MYSQL_ROOT_PASSWORD || "dbober",
    database: "shop",
    color: "green",
    readOnly: false,
    ssl: { enabled: false, allowPublicKeyRetrieval: true },
  }));

const project = await call<{ id: string }>("POST", "/projects", {
  name: NAME,
  description: "Orders, customers and products of the demo outdoor shop.",
  color: "blue",
  connections: [{ connectionId: connection.id, alias: "shop", database: "shop" }],
});
const model = await call<{ version: number; valid: boolean }>("POST", `/projects/${project.id}/model`, {
  yaml: readFileSync(`${dir}shop-model.yaml`, "utf8"),
  message: "Sample model for the demo shop",
});
const report = await call<{ id: string }>("POST", `/projects/${project.id}/reports`, { spec: JSON.parse(readFileSync(`${dir}shop-report.json`, "utf8")) });
console.log(`Created "${NAME}": semantic model v${model.version}${model.valid ? "" : " (with errors)"} and a report at ${base}/r/${report.id}`);
