import { expect, test } from "vitest";
import { clientSetup, TOKEN_PLACEHOLDER } from "./mcp.ts";

test("Claude Code gets a command with the token as a header", () => {
  expect(clientSetup("claude-code", "http://127.0.0.1:17423/mcp", "t0k")).toBe(
    'claude mcp add --transport http --scope user dbober http://127.0.0.1:17423/mcp --header "Authorization: Bearer t0k"',
  );
});

test("Claude Desktop goes through mcp-remote, with plain http allowed only where it is needed", () => {
  const args = (url: string) => JSON.parse(clientSetup("claude-desktop", url, "t0k")).mcpServers.dbober.args as string[];
  expect(args("http://localhost:8080/mcp")).not.toContain("--allow-http");
  expect(args("https://db.example.com/mcp")).not.toContain("--allow-http");
  expect(args("http://nas:8080/mcp")).toContain("--allow-http");
  expect(args("http://localhost:8080/mcp").some((a) => a.includes(" "))).toBe(false);
});

test("without the token, the config shows where it goes", () => {
  const { headers } = JSON.parse(clientSetup("other", "http://localhost:8080/mcp", null)).mcpServers.dbober;
  expect(headers.Authorization).toBe(`Bearer ${TOKEN_PLACEHOLDER}`);
});
