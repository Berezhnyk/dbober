// Sets DBober's version in every file that carries it, and gives the changelog's Unreleased section
// that version.
//
//   node apps/desktop/scripts/bump-version.mjs patch|minor|major|<x.y.z>
//   node apps/desktop/scripts/bump-version.mjs auto <before> <after>
//
// "auto" is for the Version workflow: it raises the patch version unless the push from commit
// <before> to commit <after> already raised the version. It prints the new version, or nothing when
// there is nothing to do.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const packageJson = /^(  "version": ")[^"]+/m;
export const FILES = {
  "package.json": packageJson,
  "apps/desktop/package.json": packageJson,
  "apps/server/package.json": packageJson,
  "apps/web/package.json": packageJson,
  "apps/server/src/main.ts": /^(const VERSION = ")[^"]+/m,
  "apps/desktop/src-tauri/Cargo.toml": /^(version = ")[^"]+/m,
  "apps/desktop/src-tauri/Cargo.lock": /^(name = "dbober-desktop"\nversion = ")[^"]+/m,
  "apps/desktop/packaging/arch/PKGBUILD": /^(pkgver=).+/m,
};

function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Expected a version like 1.2.3, got "${version}"`);
  return match.slice(1).map(Number);
}

export function nextVersion(current, change) {
  const [major, minor, patch] = parse(current);
  if (change === "major") return `${major + 1}.0.0`;
  if (change === "minor") return `${major}.${minor + 1}.0`;
  if (change === "patch") return `${major}.${minor}.${patch + 1}`;
  return parse(change).join(".");
}

function isNewer(a, b) {
  const [x, y] = [parse(a), parse(b)];
  const i = x.findIndex((part, index) => part !== y[index]);
  return i !== -1 && x[i] > y[i];
}

// before and after: the version on each side of the push. current: the version on main now, which is
// newer than after when another merge landed in the meantime.
export function needsPatch(before, after, current) {
  if (isNewer(after, before)) return false;
  // That other merge started a new minor or major version, which includes this change.
  return parse(after).slice(0, 2).join(".") === parse(current).slice(0, 2).join(".");
}

export function setVersion(root, version) {
  const updates = Object.entries(FILES).map(([file, pattern]) => {
    const full = path.join(root, file);
    const text = readFileSync(full, "utf8");
    if (!pattern.test(text)) throw new Error(`No version found in ${file}`);
    return [full, text.replace(pattern, (_, prefix) => prefix + version)];
  });
  const changelog = path.join(root, "CHANGELOG.md");
  updates.push([changelog, readFileSync(changelog, "utf8").replace(/^## Unreleased[ \t]*$/m, `## ${version}`)]);
  for (const [full, text] of updates) writeFileSync(full, text);
}

function main([change, before, after]) {
  if (!change || (change === "auto" && !(before && after))) {
    throw new Error("Usage: bump-version.mjs patch|minor|major|<x.y.z>, or auto <before> <after>");
  }
  const current = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  if (change === "auto") {
    const versionAt = (commit) =>
      JSON.parse(execFileSync("git", ["show", `${commit}:package.json`], { cwd: ROOT, encoding: "utf8" })).version;
    if (!needsPatch(versionAt(before), versionAt(after), current)) return;
    change = "patch";
  }
  const version = nextVersion(current, change);
  setVersion(ROOT, version);
  console.log(version);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
