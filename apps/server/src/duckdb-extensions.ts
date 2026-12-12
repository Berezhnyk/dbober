/**
 * The DuckDB extensions Delta Lake connections need (delta, httpfs, azure). The Docker image ships
 * them; the desktop app downloads them on first use, outside its signed bundle.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

/** DuckDB release of the extensions; @duckdb/node-api must be the same release. */
export const DUCKDB_VERSION = "2.0.0";
export const EXTENSIONS = ["delta", "httpfs", "azure"];

const WHEEL_TAGS: Record<string, string> = {
  linux_amd64: "manylinux2014_x86_64",
  linux_arm64: "manylinux2014_aarch64",
  osx_amd64: "macosx_11_0_x86_64",
  osx_arm64: "macosx_11_0_arm64",
  windows_amd64: "win_amd64",
};

/** DuckDB's name for a platform, as used in the extension folder. */
export function duckPlatform(platform: string = process.platform, arch: string = process.arch): string {
  const cpu = arch === "arm64" ? "arm64" : "amd64";
  if (platform === "darwin") return `osx_${cpu}`;
  if (platform === "win32") return `windows_${cpu}`;
  return `linux_${cpu}`;
}

async function fetchWithRetry(url: string, attempts = 4): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (e) {
      const error = e as Error & { cause?: { code?: string } };
      if (attempt >= attempts) throw new Error(`Download failed after ${attempts} tries: ${url} (${error.cause?.code ?? error.message})`);
      const wait = 2 ** attempt * 1000;
      console.warn(`Download of ${url} failed (${error.cause?.code ?? error.message}), retrying in ${wait / 1000} s…`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** One file out of a zip archive (a wheel), by a test on its name. */
function unzipEntry(zip: Buffer, test: (name: string) => boolean): { name: string; data: Buffer } | undefined {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a zip archive.");
  const entries = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error("Broken zip central directory.");
    const method = zip.readUInt16LE(p + 10);
    const compressedSize = zip.readUInt32LE(p + 20);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const name = zip.toString("utf8", p + 46, p + 46 + nameLength);
    if (test(name)) {
      const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return { name, data };
      if (method === 8) return { name, data: inflateRawSync(data) };
      throw new Error(`Unsupported zip compression ${method} for ${name}.`);
    }
    p += 46 + nameLength + extraLength + commentLength;
  }
  return undefined;
}

interface WheelFile {
  filename: string;
  url: string;
  size: number;
  packagetype: string;
  digests: { sha256: string };
}

/** True when every extension is in `dir` for the platform. */
export function haveExtensions(dir: string, platform = duckPlatform()): boolean {
  return EXTENSIONS.every((ext) => existsSync(join(dir, `v${DUCKDB_VERSION}`, platform, `${ext}.duckdb_extension`)));
}

/**
 * Downloads the extensions for a platform from DuckDB's wheels on PyPI (duckdb-extension-<name>),
 * checks their SHA-256 and unpacks them where DuckDB looks: <dir>/v<version>/<platform>/.
 */
export async function fetchExtensions({ platform = duckPlatform(), dir, quiet = false }: { platform?: string; dir: string; quiet?: boolean }): Promise<string> {
  const tag = WHEEL_TAGS[platform];
  if (!tag) throw new Error(`No DuckDB extensions for platform "${platform}". Use one of: ${Object.keys(WHEEL_TAGS).join(", ")}.`);
  const outDir = join(dir, `v${DUCKDB_VERSION}`, platform);
  mkdirSync(outDir, { recursive: true });
  for (const ext of EXTENSIONS) {
    const out = join(outDir, `${ext}.duckdb_extension`);
    const stamp = `${out}.sha256`;
    const meta = (await (await fetchWithRetry(`https://pypi.org/pypi/duckdb-extension-${ext}/${DUCKDB_VERSION}/json`)).json()) as { urls: WheelFile[] };
    const wheel = meta.urls.find((u) => u.packagetype === "bdist_wheel" && u.filename.includes(tag));
    if (!wheel) throw new Error(`PyPI has no ${ext} ${DUCKDB_VERSION} wheel for ${platform}.`);
    if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === wheel.digests.sha256) {
      if (!quiet) console.log(`${ext} ${DUCKDB_VERSION} (${platform}) is up to date`);
      continue;
    }
    if (!quiet) console.log(`Downloading ${wheel.filename} (${(wheel.size / 1e6).toFixed(0)} MB)…`);
    const bytes = Buffer.from(await (await fetchWithRetry(wheel.url)).arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== wheel.digests.sha256) throw new Error(`Checksum mismatch for ${wheel.filename}.`);
    const entry = unzipEntry(bytes, (name) => name.endsWith(`/extensions/v${DUCKDB_VERSION}/${ext}.duckdb_extension`));
    if (!entry) throw new Error(`${wheel.filename} holds no ${ext}.duckdb_extension for DuckDB ${DUCKDB_VERSION}.`);
    writeFileSync(`${out}.part`, entry.data);
    renameSync(`${out}.part`, out);
    writeFileSync(stamp, `${wheel.digests.sha256}\n`);
    if (!quiet) console.log(`${ext} → ${out}`);
  }
  return outDir;
}
