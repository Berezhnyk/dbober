import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context } from "hono";

const COOKIE = "dbober_session";

/**
 * Optional single-password login (DBOBER_PASSWORD). The session cookie is an HMAC of the
 * password under a per-process key, so changing the password or restarting signs everyone out.
 */
export class PasswordAuth {
  readonly enabled: boolean;
  private readonly password?: string;
  private readonly key = randomBytes(32);

  constructor(password?: string) {
    this.password = password;
    this.enabled = Boolean(password);
  }

  private token(): string {
    return createHmac("sha256", this.key).update(this.password ?? "").digest("base64url");
  }

  isAuthenticated(request: Request | Context): boolean {
    if (!this.enabled) return true;
    const value = request instanceof Request ? readCookie(request.headers.get("cookie"), COOKIE) : getCookie(request, COOKIE);
    return Boolean(value) && safeEqual(value!, this.token());
  }

  login(c: Context, password: string): boolean {
    if (!this.enabled) return true;
    if (!safeEqual(password, this.password!)) return false;
    setCookie(c, COOKIE, this.token(), {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      secure: new URL(c.req.url).protocol === "https:",
      maxAge: 60 * 60 * 24 * 30,
    });
    return true;
  }

  logout(c: Context) {
    deleteCookie(c, COOKIE, { path: "/" });
  }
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
