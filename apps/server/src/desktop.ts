import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import { Hono } from "hono";

/**
 * Pieces only the desktop app uses. Webviews handle `<a download>` differently on each platform, so
 * in the desktop app the UI hands files to the server, which saves them in the Downloads folder.
 */
export function createDesktopApi(downloadsDir = defaultDownloadsDir()) {
  const api = new Hono();
  api.post("/desktop/save", async (c) => {
    const { name, content } = (await c.req.json().catch(() => ({}))) as { name?: unknown; content?: unknown };
    if (typeof name !== "string" || typeof content !== "string") return c.json({ error: "Send a file name and its content." }, 400);
    mkdirSync(downloadsDir, { recursive: true });
    const path = freePath(downloadsDir, safeName(name));
    writeFileSync(path, content, { flag: "wx" });
    return c.json({ path });
  });
  return api;
}

export function defaultDownloadsDir(): string {
  if (process.env.DBOBER_DOWNLOADS_DIR) return process.env.DBOBER_DOWNLOADS_DIR;
  const home = homedir();
  if (process.platform === "linux") {
    const xdg = process.env.XDG_DOWNLOAD_DIR?.replace(/^\$HOME/, home);
    if (xdg) return xdg;
  }
  return join(home, "Downloads");
}

/** A plain file name: no folders, no characters Windows refuses. */
export function safeName(name: string): string {
  const cleaned = basename(name.replaceAll("\\", "/"))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 200);
  return cleaned || "download";
}

/** "report.csv", then "report (1).csv", and so on, so nothing is overwritten. */
export function freePath(dir: string, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = join(dir, name);
  for (let i = 1; existsSync(candidate); i++) candidate = join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

/**
 * The shell starts DBober with a pipe on stdin. When the shell exits, even after a crash, the pipe
 * closes and DBober stops too, so no server is left running in the background.
 */
export function exitWithParent(stop: () => void) {
  process.stdin.on("end", stop);
  process.stdin.on("error", stop);
  process.stdin.resume();
}

/**
 * The first line on stdin: how the desktop shell hands over the encryption key from the OS
 * keychain. An environment variable would be visible to other processes; a pipe is not.
 */
export function readFirstLine(input: NodeJS.ReadableStream = process.stdin, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const done = (error?: Error) => {
      clearTimeout(timer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.pause();
      if (error) reject(error);
      else resolve(buffer.slice(0, buffer.indexOf("\n")).trim());
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes("\n")) done();
    };
    const onEnd = () => done(new Error("stdin closed before the encryption key arrived"));
    const timer = setTimeout(() => done(new Error("no encryption key on stdin")), timeoutMs);
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}

/** A 32-byte key from its base64 form, or an error that says what is wrong. */
export function keyFromBase64(text: string): Buffer {
  const key = Buffer.from(text, "base64");
  if (key.length !== 32) throw new Error(`The encryption key must be 32 bytes, got ${key.length}.`);
  return key;
}

/**
 * An app started from the Finder or a desktop launcher gets a bare PATH (/usr/bin:/bin:...), so
 * tools installed with Homebrew or pipx, such as the Azure CLI that "default credential chain"
 * sign-in runs, are not found. This adds the PATH of the user's login shell, and the usual install
 * folders, to this process's PATH. Child processes, DuckDB's included, inherit it.
 */
export function addLoginShellPath(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform === "win32") return;
  const extra: string[] = [];
  const shell = env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  try {
    const out = execFileSync(shell, ["-ilc", 'printf "\n__DBOBER_PATH__%s\n" "$PATH"'], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, TERM: "dumb" },
    });
    const line = out.split("\n").find((l) => l.startsWith("__DBOBER_PATH__"));
    if (line) extra.push(...line.slice("__DBOBER_PATH__".length).split(delimiter));
  } catch {
    // A slow or broken shell profile: fall back to the usual folders below.
  }
  extra.push("/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"));
  const parts = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of extra) if (dir && !parts.includes(dir)) parts.push(dir);
  env.PATH = parts.join(delimiter);
}
