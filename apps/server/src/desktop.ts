import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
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
