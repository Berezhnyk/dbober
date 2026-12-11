import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context } from "hono";

const COOKIE = "dbober_session";

/**
 * - "password": DBOBER_PASSWORD is asked for.
 * - "token": the default. A random access token is created once in the data directory and printed
 *   in the log as a sign-in link, so DBober is never open by accident.
 * - "off": DBOBER_AUTH=off, for a machine only you can reach.
 */
export type AuthMode = "password" | "token" | "off";

export interface AuthOptions {
  password?: string;
  /** "off" turns sign-in off. Anything else (or unset) keeps it on. */
  setting?: string;
  dataDir?: string;
  /** A token given from outside (the desktop shell), used instead of the generated, saved one. */
  token?: string;
  /** Secure cookies when a proxy says the request came over HTTPS. */
  trustProxy?: boolean;
}

/**
 * Single-secret sign-in. The session cookie is an HMAC of the secret under a key kept in the data
 * directory, so sessions survive restarts, and changing the password or token signs everyone out.
 */
export class PasswordAuth {
  readonly mode: AuthMode;
  readonly enabled: boolean;
  /** Where the generated token lives, in token mode. */
  readonly tokenFile?: string;
  private readonly secret?: string;
  private readonly key: Buffer;
  private readonly trustProxy: boolean;

  constructor(options: AuthOptions | string = {}) {
    const o: AuthOptions = typeof options === "string" ? { password: options } : options;
    this.trustProxy = Boolean(o.trustProxy);
    if (o.password) {
      this.mode = "password";
      this.secret = o.password;
    } else if (o.setting?.toLowerCase() === "off" || !o.dataDir) {
      this.mode = "off";
    } else if (o.token) {
      this.mode = "token";
      this.secret = o.token;
    } else {
      this.mode = "token";
      this.tokenFile = join(o.dataDir, "access-token");
      this.secret = readOrCreate(this.tokenFile, () => randomBytes(24).toString("base64url"));
    }
    this.enabled = this.mode !== "off";
    this.key = o.dataDir ? Buffer.from(readOrCreate(join(o.dataDir, "session.key"), () => randomBytes(32).toString("base64")), "base64") : randomBytes(32);
  }

  /** The access token, for the sign-in link in the log. */
  get token(): string | undefined {
    return this.mode === "token" ? this.secret : undefined;
  }

  private session(): string {
    return createHmac("sha256", this.key).update(`${this.mode}:${this.secret ?? ""}`).digest("base64url");
  }

  isAuthenticated(request: Request | Context): boolean {
    if (!this.enabled) return true;
    const value = request instanceof Request ? readCookie(request.headers.get("cookie"), COOKIE) : getCookie(request, COOKIE);
    return Boolean(value) && safeEqual(value!, this.session());
  }

  /** Checks the secret without signing in. */
  verify(secret: string): boolean {
    return !this.enabled || safeEqual(secret.trim(), this.secret!);
  }

  login(c: Context, secret: string): boolean {
    if (!this.enabled) return true;
    if (!this.verify(secret)) return false;
    setCookie(c, COOKIE, this.session(), {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      secure: isHttps(c, this.trustProxy),
      maxAge: 60 * 60 * 24 * 30,
    });
    return true;
  }

  logout(c: Context) {
    deleteCookie(c, COOKIE, { path: "/" });
  }
}

export function isHttps(c: Context, trustProxy: boolean): boolean {
  if (new URL(c.req.url).protocol === "https:") return true;
  return trustProxy && c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase() === "https";
}

function readOrCreate(file: string, make: () => string): string {
  if (!existsSync(file)) writeFileSync(file, make(), { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(header: string | null, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}
