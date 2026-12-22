import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { serve, type ServerType } from "@hono/node-server";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Hono, type Context } from "hono";
import { MCP_INSTRUCTIONS, type McpTool } from "./mcp-tools.ts";
import { requestGuard } from "./security.ts";
import type { Store } from "./store.ts";
import type { McpStatus } from "./types.ts";

const SETTINGS = "mcp";
const TOKEN_HASH = "mcp-token-hash";

/** The desktop app's fixed MCP port: below the ranges systems pick free ports from. */
export const DEFAULT_MCP_PORT = 17423;

interface Settings {
  enabled: boolean;
  manage: boolean;
  writeData: boolean;
  port: number;
}

const DEFAULTS: Settings = { enabled: false, manage: true, writeData: false, port: DEFAULT_MCP_PORT };

export interface McpServiceOptions {
  store: Store;
  tools: McpTool[];
  version: string;
  /**
   * The desktop app's own address changes at every start, so there MCP listens on its own localhost
   * port. Elsewhere it is /mcp on DBober's port.
   */
  ownPort: boolean;
  publicUrl?: string;
}

export class McpSettingsError extends Error {}

/**
 * DBober's MCP server (Streamable HTTP, stateless), for clients such as Claude Code. Off until a
 * person turns it on. It has its own token, of which only a hash is kept: DBober's sign-in does not
 * open it, and its token does not sign in to DBober.
 */
export class McpService {
  /** Goes up with every change a client makes to what DBober stores, so an open UI knows to reload. */
  changes = 0;
  private readonly o: McpServiceOptions;
  private settings: Settings;
  private listener?: ServerType;
  private error: string | null = null;
  private lastClient: string | null = null;
  private lastUsedAt: string | null = null;
  /** Port changes run one after another. */
  private queue: Promise<void> = Promise.resolve();

  constructor(options: McpServiceOptions) {
    this.o = options;
    let saved: Partial<Settings> = {};
    try {
      saved = JSON.parse(options.store.getSetting(SETTINGS) ?? "{}") as Partial<Settings>;
    } catch {
      /* damaged settings: start from the defaults, which are off */
    }
    this.settings = { ...DEFAULTS, ...saved };
  }

  status(): McpStatus {
    const { enabled, manage, writeData, port } = this.settings;
    return {
      enabled,
      manage,
      writeData,
      url: this.o.ownPort ? `http://127.0.0.1:${port}/mcp` : this.o.publicUrl ? `${this.o.publicUrl}/mcp` : null,
      port: this.o.ownPort ? port : null,
      hasToken: Boolean(this.o.store.getSetting(TOKEN_HASH)),
      lastClient: this.lastClient,
      lastUsedAt: this.lastUsedAt,
      error: this.error,
    };
  }

  /** Saves settings and applies them at once. */
  async update(patch: Record<string, unknown>): Promise<McpStatus> {
    const next = { ...this.settings };
    for (const key of ["enabled", "manage", "writeData"] as const) {
      if (patch[key] === undefined) continue;
      if (typeof patch[key] !== "boolean") throw new McpSettingsError(`${key} must be true or false.`);
      next[key] = patch[key];
    }
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new McpSettingsError("The port must be a number from 1024 to 65535.");
      next.port = port;
    }
    // Clients keep their connections open, so the port is only touched when it has to be.
    const moved = next.enabled !== this.settings.enabled || next.port !== this.settings.port || this.error !== null;
    this.settings = next;
    this.o.store.setSetting(SETTINGS, JSON.stringify(next));
    if (moved) await this.listen();
    return this.status();
  }

  /** Makes a new token and forgets the old one. This is the only time it can be read. */
  newToken(): string {
    const token = `dbober_mcp_${randomBytes(32).toString("base64url")}`;
    this.o.store.setSetting(TOKEN_HASH, hash(token));
    return token;
  }

  /** Opens, moves or closes the desktop app's MCP port to match the settings. */
  listen(): Promise<void> {
    if (!this.o.ownPort) return Promise.resolve();
    this.queue = this.queue.then(async () => {
      await this.close();
      this.error = null;
      if (!this.settings.enabled) return;
      const app = new Hono();
      app.use("*", requestGuard({ allowedHosts: [], checkHost: true, trustProxy: false }));
      app.all("/mcp", (c) => this.handle(c));
      const { port } = this.settings;
      await new Promise<void>((resolve) => {
        const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => resolve());
        server.on("error", (error: NodeJS.ErrnoException) => {
          this.error = error.code === "EADDRINUSE" ? `Port ${port} is used by another program. Choose another port.` : `Could not listen on port ${port}: ${error.message}`;
          console.error(`MCP server: ${this.error}`);
          resolve();
        });
        this.listener = server;
      });
    });
    return this.queue;
  }

  async close(): Promise<void> {
    const server = this.listener;
    this.listener = undefined;
    if (!server?.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  }

  /** The /mcp endpoint. */
  async handle(c: Context): Promise<Response> {
    if (!this.settings.enabled) return c.json({ error: "DBober's MCP server is off. Turn it on in DBober (the plug button at the top right)." }, 404);
    if (!this.authorized(c.req.header("authorization"))) {
      c.header("WWW-Authenticate", 'Bearer realm="DBober MCP"');
      return c.json({ error: "Send the MCP token from DBober as an Authorization: Bearer header." }, 401);
    }
    // No server-initiated messages and no sessions, so there is nothing to stream or end.
    if (c.req.method !== "POST") {
      c.header("Allow", "POST");
      return c.json({ error: "Method not allowed." }, 405);
    }
    this.lastUsedAt = new Date().toISOString();
    const server = this.server(c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(c.req.raw);
      const client = server.getClientVersion();
      if (client) this.lastClient = `${client.title ?? client.name} ${client.version}`.slice(0, 80);
      return response;
    } finally {
      await server.close();
    }
  }

  private authorized(header: string | undefined): boolean {
    const saved = this.o.store.getSetting(TOKEN_HASH);
    const token = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "")?.[1];
    if (!saved || !token) return false;
    return timingSafeEqual(Buffer.from(hash(token), "hex"), Buffer.from(saved, "hex"));
  }

  private available(): McpTool[] {
    const { manage, writeData } = this.settings;
    return this.o.tools.filter((t) => t.access === "read" || (t.access === "manage" ? manage : writeData));
  }

  private server(signal: AbortSignal): Server {
    const server = new Server({ name: "dbober", title: "DBober", version: this.o.version }, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.available().map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema as { type: "object" },
        annotations: { title: t.title, readOnlyHint: t.access === "read", destructiveHint: t.destructive, openWorldHint: false },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = this.available().find((t) => t.name === params.name);
      if (!tool) {
        const off = this.o.tools.find((t) => t.name === params.name);
        if (!off) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
        return { content: [{ type: "text", text: `${params.name} is turned off in DBober's MCP server settings.` }], isError: true };
      }
      const result = await tool.call(params.arguments ?? {}, { id: randomUUID(), signal });
      if (tool.access === "manage" && !result.isError) this.changes++;
      return { content: [{ type: "text", text: result.text }], isError: result.isError };
    });
    return server;
  }
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Mounted under /api, behind DBober's sign-in. */
export function createMcpApi(mcp: McpService) {
  const api = new Hono();
  api.onError((error, c) => {
    if (error instanceof McpSettingsError) return c.json({ error: error.message }, 400);
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    throw error;
  });
  api.get("/settings/mcp", (c) => c.json(mcp.status()));
  api.put("/settings/mcp", async (c) => c.json(await mcp.update((await c.req.json()) as Record<string, unknown>)));
  api.post("/settings/mcp/token", (c) => c.json({ token: mcp.newToken(), status: mcp.status() }));
  api.get("/settings/mcp/changes", (c) => c.json({ changes: mcp.changes }));
  return api;
}
