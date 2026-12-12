// Which Node.js download fits each Rust target triple the desktop app is built for.

const TARGETS = {
  "aarch64-apple-darwin": { platform: "darwin-arm64", kind: "tar.gz" },
  "x86_64-apple-darwin": { platform: "darwin-x64", kind: "tar.gz" },
  "x86_64-pc-windows-msvc": { platform: "win-x64", kind: "zip" },
  "aarch64-pc-windows-msvc": { platform: "win-arm64", kind: "zip" },
  "x86_64-unknown-linux-gnu": { platform: "linux-x64", kind: "tar.xz" },
  "aarch64-unknown-linux-gnu": { platform: "linux-arm64", kind: "tar.xz" },
};

/** The archive, its top folder and the node binary inside it, for a target triple. */
export function nodeDist(target, version) {
  const t = TARGETS[target];
  if (!t) throw new Error(`No Node.js build for target ${target}. Known: ${Object.keys(TARGETS).join(", ")}`);
  const folder = `node-v${version}-${t.platform}`;
  const exe = t.platform.startsWith("win-");
  return { folder, archive: `${folder}.${t.kind}`, binary: exe ? "node.exe" : "bin/node", exe };
}

/** The @duckdb/node-bindings-<platform> package for a target triple (Node's process.platform-arch). */
export function duckdbBindingPlatform(target) {
  const t = TARGETS[target];
  if (!t) throw new Error(`No DuckDB binding for target ${target}.`);
  return t.platform.replace(/^win-/, "win32-");
}
