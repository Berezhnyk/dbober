#!/usr/bin/env node
// Prepares what the Tauri shell bundles next to itself:
//   src-tauri/binaries/node-<target triple>[.exe]  a pinned Node.js runtime (Tauri's externalBin)
//   src-tauri/resources/server/main.mjs           the DBober server, bundled into one file
//   src-tauri/resources/web/                      the built web UI
//
// Usage: node scripts/prepare-sidecar.mjs [--target <rust target triple>] [--skip-web]
// The target defaults to the one `tauri build --target` sets, else this machine's.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { nodeDist } from "./targets.mjs";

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

async function download(url, file) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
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
  if (!existsSync(archive)) {
    console.log(`Downloading ${dist.archive}…`);
    await download(`${base}/${dist.archive}`, archive);
  }
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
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

copyWeb();
await bundleServer();
await prepareNode();
