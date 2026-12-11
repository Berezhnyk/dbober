import { isIP } from "node:net";
import type { MiddlewareHandler } from "hono";

/**
 * Cross-site request protection for an app that holds database credentials.
 *
 * - Host check (against DNS rebinding): a page on attacker.example that re-points its DNS to
 *   127.0.0.1 talks to DBober with "Host: attacker.example". Only names a person chose are let in:
 *   localhost, IP addresses, single-label names (Docker services, LAN hosts) and DBOBER_ALLOWED_HOSTS.
 * - Origin check (against CSRF): a request that changes something must come from DBober's own pages.
 *   Browsers say so with Sec-Fetch-Site; older ones with Origin.
 * - Content type: bodies must be JSON or binary uploads, which a plain HTML form or a "simple"
 *   cross-site fetch cannot send.
 */
export interface RequestGuardOptions {
  /** Extra host names: "db.example.com", ".example.com" for a domain and its subdomains, or "*" for any. */
  allowedHosts: string[];
  /**
   * Check the Host header. Needed when sign-in is off: with a password or token, a rebound page
   * has no session cookie, so the check only runs then if DBOBER_ALLOWED_HOSTS is set.
   */
  checkHost: boolean;
  /** Behind a reverse proxy: read X-Forwarded-Host for the origin comparison. */
  trustProxy: boolean;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BODY_TYPES = ["application/json", "application/octet-stream"];

export function hostAllowed(hostHeader: string | undefined, allowed: string[]): boolean {
  if (!hostHeader) return false;
  const host = hostName(hostHeader);
  if (!host) return false;
  if (allowed.includes("*")) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host)) return true;
  // A single label (dbober, mysql-demo, nas) can't be a public name an attacker controls.
  if (!host.includes(".")) return true;
  return allowed.some((entry) => {
    const e = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!e) return false;
    if (e.startsWith(".")) return host.endsWith(e) || host === e.slice(1);
    return host === e;
  });
}

/** "Example.com:8080" → "example.com", "[::1]:8080" → "::1". */
export function hostName(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(1, h.indexOf("]") > 0 ? h.indexOf("]") : undefined);
  return h.replace(/:\d+$/, "").replace(/\.$/, "");
}

export function requestGuard(options: RequestGuardOptions): MiddlewareHandler {
  return async (c, next) => {
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (options.checkHost && !hostAllowed(host, options.allowedHosts)) {
      const name = host ? hostName(host) : "(none)";
      return c.text(
        `DBober does not answer to the host name "${name}". If that is how you reach it, add it to DBOBER_ALLOWED_HOSTS (comma-separated) and restart DBober.`,
        403,
      );
    }
    if (SAFE_METHODS.has(c.req.method)) return next();

    const site = c.req.header("sec-fetch-site");
    if (site) {
      if (site !== "same-origin" && site !== "none") return forbidden(c, "Requests from other sites are not allowed.");
    } else {
      const origin = c.req.header("origin");
      if (origin !== undefined) {
        const own = (options.trustProxy && c.req.header("x-forwarded-host")?.split(",")[0]?.trim()) || host;
        let originHost: string | undefined;
        try {
          originHost = origin === "null" ? undefined : new URL(origin).host.toLowerCase();
        } catch {
          originHost = undefined;
        }
        if (!originHost || !own || originHost !== own.toLowerCase()) return forbidden(c, "Requests from other sites are not allowed.");
      }
    }

    if (await hasBody(c.req.raw)) {
      const type = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (!BODY_TYPES.includes(type)) return c.json({ error: "Send the request body as JSON.", code: "unsupported_media_type" }, 415);
    }
    return next();
  };
}

/**
 * Whether a request carries a body. The Node adapter gives every non-GET request a body stream, even a
 * browser's DELETE that sends nothing, so without a length or chunked encoding we look at what is there.
 */
async function hasBody(request: Request): Promise<boolean> {
  const length = request.headers.get("content-length");
  if (length !== null) return Number(length) > 0;
  if (request.headers.get("transfer-encoding") !== null) return true;
  if (request.body === null) return false;
  return (await request.clone().arrayBuffer()).byteLength > 0;
}

function forbidden(c: Parameters<MiddlewareHandler>[0], message: string) {
  return c.json({ error: message, code: "cross_site" }, 403);
}

/** One sliding window of failed sign-ins per client, so a password can't be guessed quickly. */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max = 10, windowMs = 15 * 60_000) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** Milliseconds until this client may try again, or 0. */
  retryAfter(client: string, now = Date.now()): number {
    const list = this.recent(client, now);
    if (list.length < this.max) return 0;
    return Math.max(0, list[0]! + this.windowMs - now);
  }

  fail(client: string, now = Date.now()) {
    const list = this.recent(client, now);
    list.push(now);
    this.failures.set(client, list);
    if (this.failures.size > 10_000) this.prune(now);
  }

  succeed(client: string) {
    this.failures.delete(client);
  }

  private recent(client: string, now: number): number[] {
    return (this.failures.get(client) ?? []).filter((t) => now - t < this.windowMs);
  }

  private prune(now: number) {
    for (const [k, v] of this.failures) if (!v.some((t) => now - t < this.windowMs)) this.failures.delete(k);
  }
}

/** Content-Security-Policy for the web UI: only DBober's own scripts, and no images or connections to other hosts. */
export const CONTENT_SECURITY_POLICY = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  // Vue style bindings, ECharts and CodeMirror set inline styles.
  styleSrc: ["'self'", "'unsafe-inline'"],
  // No remote images: a picture URL in an AI answer could otherwise carry data out.
  imgSrc: ["'self'", "data:", "blob:"],
  fontSrc: ["'self'", "data:"],
  connectSrc: ["'self'"],
  workerSrc: ["'self'", "blob:"],
  mediaSrc: ["'self'", "blob:"],
  frameSrc: ["'self'", "blob:"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
};
