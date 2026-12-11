import assert from "node:assert/strict";
import { test } from "node:test";
import { nodeDist } from "./targets.mjs";

test("maps target triples to Node.js downloads", () => {
  assert.deepEqual(nodeDist("aarch64-apple-darwin", "22.24.0"), {
    folder: "node-v22.24.0-darwin-arm64",
    archive: "node-v22.24.0-darwin-arm64.tar.gz",
    binary: "bin/node",
    exe: false,
  });
  assert.equal(nodeDist("x86_64-pc-windows-msvc", "22.24.0").binary, "node.exe");
  assert.equal(nodeDist("x86_64-unknown-linux-gnu", "22.24.0").archive, "node-v22.24.0-linux-x64.tar.xz");
  assert.throws(() => nodeDist("riscv64gc-unknown-linux-gnu", "22.24.0"), /No Node.js build/);
});
