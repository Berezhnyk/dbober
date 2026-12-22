/** Shown in place of the token when it can't be read any more. */
export const TOKEN_PLACEHOLDER = "YOUR_MCP_TOKEN";

export type McpClient = "claude-code" | "claude-desktop" | "other";

/** What to paste into an MCP client so it can reach DBober at `url`. */
export function clientSetup(client: McpClient, url: string, token: string | null): string {
  const bearer = `Bearer ${token ?? TOKEN_PLACEHOLDER}`;
  if (client === "claude-code") return `claude mcp add --transport http --scope user dbober ${url} --header "Authorization: ${bearer}"`;
  if (client === "claude-desktop") {
    // Claude Desktop starts local servers as commands; mcp-remote passes them on to a URL. The header
    // goes through env because some clients break arguments with spaces.
    const { protocol, hostname } = new URL(url);
    const plain = protocol === "http:" && !["localhost", "127.0.0.1"].includes(hostname);
    return JSON.stringify(
      {
        mcpServers: {
          dbober: {
            command: "npx",
            args: ["-y", "mcp-remote", url, "--transport", "http-only", ...(plain ? ["--allow-http"] : []), "--header", "Authorization:${DBOBER_AUTH_HEADER}"],
            env: { DBOBER_AUTH_HEADER: bearer },
          },
        },
      },
      null,
      2,
    );
  }
  return JSON.stringify({ mcpServers: { dbober: { type: "http", url, headers: { Authorization: bearer } } } }, null, 2);
}
