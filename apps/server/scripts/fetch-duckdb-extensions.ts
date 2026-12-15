#!/usr/bin/env node
// Downloads the DuckDB extensions Delta Lake connections need (delta, httpfs, azure) for one
// platform from DuckDB's official wheels on PyPI, checks their SHA-256 and unpacks them into
// <dir>/v<version>/<platform>/<name>.duckdb_extension, where DuckDB looks for them.
//
// Usage: node scripts/fetch-duckdb-extensions.ts [--platform linux_amd64] [--dir ./duckdb-extensions]
// Platforms: linux_amd64, linux_arm64, osx_amd64, osx_arm64, windows_amd64. Default: this machine's.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { duckPlatform, fetchExtensions } from "../src/duckdb-extensions.ts";

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const here = dirname(fileURLToPath(import.meta.url));
await fetchExtensions({
  platform: option("--platform") ?? duckPlatform(),
  dir: resolve(option("--dir") ?? process.env.DBOBER_DUCKDB_EXTENSIONS ?? join(here, "..", "duckdb-extensions")),
});
