/**
 * Adds the sample projects to a running DBober:
 * - "Shop analytics": a connection to the demo MySQL, demo/projects/shop-model.yaml, shop-knowledge.json
 *   and shop-report.json.
 * - "Sensor fleet": a connection to Azurite, demo/projects/fleet-model.yaml, fleet-knowledge.json and fleet-report.json
 *   (skipped when DEMO_AZURITE_HOST is set to "none").
 * - "Shop lake": a Delta Lake connection to demo/delta/shop (skipped when DEMO_DELTA_LAKE is "none").
 * Run by the `demo-seed` service of the compose demo profile, or locally:
 *   node scripts/seed-demo-project.ts
 *   DBOBER_URL=http://localhost:8080 DEMO_MYSQL_HOST=127.0.0.1 DEMO_MYSQL_PORT=3307 DEMO_AZURITE_HOST=127.0.0.1 node scripts/seed-demo-project.ts
 * It signs in with DBOBER_PASSWORD, or the access token in DBOBER_TOKEN_FILE (default ./data/access-token).
 * A project that already exists is left alone.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { azuriteConnectionString } from "../src/azure.ts";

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
// Sign in with DBOBER_PASSWORD, or with the access token DBober wrote to its data directory
// (the compose demo mounts DBober's volume read-only for this).
const tokenFile = env.DBOBER_TOKEN_FILE || `${env.DBOBER_DATA_DIR || "./data"}/access-token`;
const secret = env.DBOBER_PASSWORD || (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "");
if (secret) await call("POST", "/auth/login", { password: secret });

const projects = await call<{ name: string }[]>("GET", "/projects");
const connections = await call<{ id: string; name: string }[]>("GET", "/connections");

/** Creates a project with its model, knowledge and report from demo/projects, unless one with that name exists. */
async function seedProject(name: string, project: Record<string, unknown>, files: { model: string; knowledge: string; report: string }) {
  if (projects.some((p) => p.name === name)) {
    console.log(`"${name}" already exists; nothing to do.`);
    return;
  }
  const created = await call<{ id: string }>("POST", "/projects", { name, ...project });
  const model = await call<{ version: number; valid: boolean }>("POST", `/projects/${created.id}/model`, {
    yaml: readFileSync(`${dir}${files.model}`, "utf8"),
    message: "Sample model",
  });
  // Knowledge items have a "key"; the report cites them as "@key" in basedOn and verifiedQuery.
  const ids = new Map<string, string>();
  for (const { key, ...item } of JSON.parse(readFileSync(`${dir}${files.knowledge}`, "utf8")) as { key: string }[]) {
    ids.set(key, (await call<{ id: string }>("POST", `/projects/${created.id}/knowledge`, item)).id);
  }
  const spec = JSON.parse(readFileSync(`${dir}${files.report}`, "utf8"), (_key, v) => (typeof v === "string" && v.startsWith("@") && ids.has(v.slice(1)) ? ids.get(v.slice(1)) : v));
  const report = await call<{ id: string }>("POST", `/projects/${created.id}/reports`, { spec });
  console.log(`Created "${name}": semantic model v${model.version}${model.valid ? "" : " (with errors)"}, ${ids.size} knowledge items and a report at ${base}/r/${report.id}`);
}

if (!projects.some((p) => p.name === NAME)) {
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
  await seedProject(
    NAME,
    { description: "Orders, customers and products of the demo outdoor shop.", color: "blue", connections: [{ connectionId: connection.id, alias: "shop", database: "shop" }] },
    { model: "shop-model.yaml", knowledge: "shop-knowledge.json", report: "shop-report.json" },
  );
} else console.log(`"${NAME}" already exists; nothing to do.`);

const azuriteHost = env.DEMO_AZURITE_HOST || "azurite";
if (azuriteHost !== "none") {
  const connection =
    connections.find((c) => c.name === "Azurite demo") ??
    (await call<{ id: string }>("POST", "/connections", {
      kind: "azure-storage",
      name: "Azurite demo",
      host: "",
      port: 0,
      user: "",
      password: azuriteConnectionString(azuriteHost),
      color: "violet",
      readOnly: true,
      ssl: { enabled: false },
      azure: { auth: "connectionString" },
    }));
  await seedProject(
    "Sensor fleet",
    { description: "Sensors in three cities, read from Azure Table storage (Azurite).", color: "violet", connections: [{ connectionId: connection.id, alias: "iot", database: null }] },
    { model: "fleet-model.yaml", knowledge: "fleet-knowledge.json", report: "fleet-report.json" },
  );
}

// A Delta Lake connection to the sample lake baked into the image (or this checkout's demo/delta/shop).
const lake = env.DEMO_DELTA_LAKE || [fileURLToPath(new URL("../../../demo/delta/shop", import.meta.url)), "/app/demo/delta/shop"].find((d) => existsSync(d));
if (lake && lake !== "none") {
  if (connections.some((c) => c.name === "Shop lake")) console.log(`"Shop lake" already exists; nothing to do.`);
  else {
    await call("POST", "/connections", { kind: "delta", name: "Shop lake", color: "green", delta: { storage: "local", location: lake } });
    console.log(`Created the Delta Lake connection "Shop lake" (${lake}).`);
  }
}
