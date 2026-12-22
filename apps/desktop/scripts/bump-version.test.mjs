import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FILES, needsPatch, nextVersion, setVersion } from "./bump-version.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("the next version", () => {
  assert.equal(nextVersion("0.4.9", "patch"), "0.4.10");
  assert.equal(nextVersion("0.4.9", "minor"), "0.5.0");
  assert.equal(nextVersion("0.4.9", "major"), "1.0.0");
  assert.equal(nextVersion("0.4.9", "0.6.1"), "0.6.1");
  assert.throws(() => nextVersion("0.4.9", "pathc"), /Expected a version/);
});

test("a merge gets a patch version unless it raised the version itself", () => {
  assert.equal(needsPatch("0.4.2", "0.4.2", "0.4.2"), true);
  assert.equal(needsPatch("0.4.2", "0.5.0", "0.5.0"), false);
  assert.equal(needsPatch("0.4.9", "1.0.0", "1.0.0"), false);
  assert.equal(needsPatch("0.4.2", "0.4.3", "0.4.3"), false);
});

test("a merge that landed in the meantime is taken into account", () => {
  assert.equal(needsPatch("0.4.2", "0.4.2", "0.4.3"), true);
  assert.equal(needsPatch("0.4.2", "0.4.2", "0.5.0"), false);
});

test("every file gets the version, and nothing else changes", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "dbober-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of Object.keys(FILES)) cpSync(path.join(repo, file), path.join(root, file));
  writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n- New.\n\n## 0.0.1\n");

  setVersion(root, "98.7.6");

  for (const file of Object.keys(FILES)) {
    const before = readFileSync(path.join(repo, file), "utf8").split("\n");
    const after = readFileSync(path.join(root, file), "utf8").split("\n");
    assert.equal(after.length, before.length, file);
    const changed = after.filter((line, i) => line !== before[i]);
    assert.equal(changed.length, 1, file);
    assert.match(changed[0], /98\.7\.6/, file);
  }
  assert.equal(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"), "# Changelog\n\n## 98.7.6\n\n- New.\n\n## 0.0.1\n");
});
