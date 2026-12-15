#!/usr/bin/env node
// Prepares what the Tauri shell bundles next to itself:
//   src-tauri/binaries/node-<target triple>[.exe]  a pinned Node.js runtime (Tauri's externalBin)
//   src-tauri/resources/server/main.mjs           the DBober server, bundled into one file
//   src-tauri/resources/server/node_modules/      DuckDB's native binding for the target (Delta Lake)
//   src-tauri/resources/web/                      the built web UI
//
// Usage: node scripts/prepare-sidecar.mjs [--target <rust target triple>] [--skip-web]
// The target defaults to the one `tauri build --target` sets, else this machine's.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { duckdbBindingPlatform, nodeDist } from "./targets.mjs";

/** The Node.js release the desktop app ships. Upgrade on purpose: node:sqlite is still experimental in 22. */
export const NODE_VERSION = "22.24.0";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "..");
const root = resolve(desktop, "../..");
const tauriDir = join(desktop, "src-tauri");
const cacheDir = join(desktop, ".cache");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const target = option("--target") ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple();
const dist = nodeDist(target, NODE_VERSION);

function hostTriple() {
  const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const line = out.split("\n").find((l) => l.startsWith("host:"));
  if (!line) throw new Error("Could not read the host target from `rustc -vV`.");
  return line.slice(5).trim();
}

function run(command, commandArgs, cwd = root) {
  execFileSync(command, commandArgs, { cwd, stdio: "inherit", shell: process.platform === "win32" });
}

/** nodejs.org sometimes times out from CI runners, so each request is tried a few times. */
async function fetchBytes(url, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= attempts) throw new Error(`Download failed after ${attempts} tries: ${url} (${error.cause?.code ?? error.message})`);
      const wait = 2 ** attempt * 1000;
      console.warn(`Download of ${url} failed (${error.cause?.code ?? error.message}), retrying in ${wait / 1000} s…`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** Downloads once into the cache folder; later builds reuse the file. */
async function cached(url, file) {
  if (!existsSync(file)) writeFileSync(file, await fetchBytes(url));
  return file;
}

async function prepareNode() {
  const outName = `node-${target}${dist.exe ? ".exe" : ""}`;
  const out = join(tauriDir, "binaries", outName);
  const stamp = `${out}.version`;
  if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, "utf8") === `${NODE_VERSION} ${dist.archive}`) {
    console.log(`Node ${NODE_VERSION} for ${target} is ready.`);
    return;
  }
  mkdirSync(cacheDir, { recursive: true });
  const archive = join(cacheDir, dist.archive);
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  if (!existsSync(archive)) console.log(`Downloading ${dist.archive}…`);
  await cached(`${base}/${dist.archive}`, archive);
  const sums = readFileSync(await cached(`${base}/SHASUMS256.txt`, join(cacheDir, `SHASUMS256-v${NODE_VERSION}.txt`)), "utf8");
  const expected = sums.split("\n").find((l) => l.endsWith(`  ${dist.archive}`))?.split(" ")[0];
  const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (!expected || expected !== actual) {
    rmSync(archive, { force: true });
    throw new Error(`Checksum mismatch for ${dist.archive}. Deleted it; run again.`);
  }

  const extractDir = join(cacheDir, `${dist.folder}-extract`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  // bsdtar on Windows and macOS reads .zip too; GNU tar on Linux reads .tar.xz.
  run("tar", ["-xf", archive, "-C", extractDir, `${dist.folder}/${dist.binary}`], cacheDir);

  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(join(extractDir, dist.folder, dist.binary), out);
  if (!dist.exe) chmodSync(out, 0o755);
  writeFileSync(stamp, `${NODE_VERSION} ${dist.archive}`);
  rmSync(extractDir, { recursive: true, force: true });
  console.log(`Node ${NODE_VERSION} for ${target} → ${out}`);
}

async function bundleServer() {
  const outDir = join(tauriDir, "resources", "server");
  rmSync(outDir, { recursive: true, force: true });
  await build({
    entryPoints: [join(root, "apps/server/src/main.ts")],
    outfile: join(outDir, "main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    sourcemap: "linked",
    legalComments: "linked",
    // CommonJS dependencies call require(); give the ESM bundle one.
    banner: { js: "import { createRequire as __dbCreateRequire } from 'node:module'; const require = __dbCreateRequire(import.meta.url);" },
    // DuckDB loads a native .node file per platform; it ships beside the bundle (see prepareDuckdb).
    external: ["@duckdb/node-bindings"],
    logLevel: "warning",
  });
  console.log(`Server bundled → ${join(outDir, "main.mjs")}`);
}

function copyWeb() {
  const web = join(root, "apps/web/dist");
  if (!flag("--skip-web")) run("pnpm", ["--filter", "web", "build"]);
  if (!existsSync(join(web, "index.html"))) throw new Error("apps/web/dist is missing. Build the web UI first.");
  const outDir = join(tauriDir, "resources", "web");
  rmSync(outDir, { recursive: true, force: true });
  cpSync(web, outDir, { recursive: true });
  console.log(`Web UI copied → ${outDir}`);
}

/** Reads an npm package's tarball, checking it against the registry's integrity hash. */
async function npmPackage(name, version) {
  const meta = JSON.parse((await fetchBytes(`https://registry.npmjs.org/${name.replace("/", "%2F")}/${version}`)).toString("utf8"));
  const { tarball, integrity } = meta.dist;
  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, tarball.split("/").pop());
  await cached(tarball, file);
  const [algo, expected] = integrity.split(/-(.*)/s);
  const actual = createHash(algo).update(readFileSync(file)).digest("base64");
  if (actual !== expected) {
    rmSync(file, { force: true });
    throw new Error(`Integrity mismatch for ${name}@${version}. Deleted it; run again.`);
  }
  return { file, meta };
}

/** Unpacks an npm tarball (its files sit under package/) into node_modules/<name>. */
function unpack(file, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run("tar", ["-xzf", file, "-C", dest, "--strip-components=1"], cacheDir);
}

/**
 * The server bundle leaves @duckdb/node-bindings out, because it loads a native library. This puts
 * the target's copy (and its one dependency) in resources/server/node_modules. The DuckDB
 * extensions (delta, httpfs, azure) are not bundled: the app downloads them on first use into its
 * data folder, since signing would change their bytes and DuckDB checks those.
 */
async function prepareDuckdb() {
  const api = JSON.parse(readFileSync(join(root, "node_modules/.pnpm/node_modules/@duckdb/node-api/package.json"), "utf8"));
  const version = api.dependencies["@duckdb/node-bindings"];
  const modules = join(tauriDir, "resources", "server", "node_modules");
  const bindings = await npmPackage("@duckdb/node-bindings", version);
  unpack(bindings.file, join(modules, "@duckdb", "node-bindings"));
  for (const [dep, range] of Object.entries(bindings.meta.dependencies ?? {})) {
    const installed = JSON.parse(readFileSync(join(root, "node_modules/.pnpm/node_modules", dep, "package.json"), "utf8"));
    if (!installed.version) throw new Error(`Could not find ${dep} (${range}) in node_modules.`);
    unpack((await npmPackage(dep, installed.version)).file, join(modules, dep));
  }
  const platformName = `@duckdb/node-bindings-${duckdbBindingPlatform(target)}`;
  const platformDir = join(modules, ...platformName.split("/"));
  unpack((await npmPackage(platformName, version)).file, platformDir);
  if (target.endsWith("-apple-darwin")) signMacLibraries(platformDir);
  console.log(`DuckDB ${version} binding for ${target} → ${modules}`);
}

/**
 * Tauri signs the app and its sidecar but not files under Resources, and notarization rejects an
 * unsigned library anywhere in the app. So the DuckDB libraries are signed here, with the
 * Developer ID certificate from APPLE_CERTIFICATE (in a throwaway keychain) or ad hoc for "-".
 */
function signMacLibraries(dir) {
  const files = ["duckdb.node", "libduckdb.dylib"].map((f) => join(dir, f)).filter((f) => existsSync(f));
  const identity = process.env.APPLE_SIGNING_IDENTITY;
  if (!identity) {
    console.warn("APPLE_SIGNING_IDENTITY is not set: the DuckDB libraries stay unsigned.");
    return;
  }
  if (process.platform !== "darwin") throw new Error("Signing the macOS DuckDB libraries needs a Mac.");
  const certificate = process.env.APPLE_CERTIFICATE;
  if (identity === "-" || !certificate) {
    run("codesign", ["--force", "--sign", identity, ...files], dir);
    return;
  }
  const keychain = join(tmpdir(), `dbober-sign-${process.pid}.keychain-db`);
  const p12 = join(tmpdir(), `dbober-sign-${process.pid}.p12`);
  const password = createHash("sha256").update(`${process.pid}${Date.now()}${Math.random()}`).digest("hex");
  const listed = execFileSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8" })
    .split("\n").map((l) => l.trim().replace(/^"|"$/g, "")).filter(Boolean);
  try {
    writeFileSync(p12, Buffer.from(certificate, "base64"));
    run("security", ["create-keychain", "-p", password, keychain]);
    run("security", ["set-keychain-settings", "-lut", "3600", keychain]);
    run("security", ["unlock-keychain", "-p", password, keychain]);
    run("security", ["import", p12, "-k", keychain, "-P", process.env.APPLE_CERTIFICATE_PASSWORD ?? "", "-T", "/usr/bin/codesign"]);
    run("security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain]);
    run("security", ["list-keychains", "-d", "user", "-s", keychain, ...listed]);
    run("codesign", ["--force", "--options", "runtime", "--timestamp", "--keychain", keychain, "--sign", identity, ...files], dir);
  } finally {
    rmSync(p12, { force: true });
    try {
      execFileSync("security", ["list-keychains", "-d", "user", "-s", ...listed]);
      execFileSync("security", ["delete-keychain", keychain]);
    } catch {}
  }
}

copyWeb();
await bundleServer();
await prepareDuckdb();
await prepareNode();
