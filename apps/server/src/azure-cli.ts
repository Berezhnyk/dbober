import { execFile } from "node:child_process";
import { DbError } from "./mysql.ts";

export interface CliToken {
  token: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

/**
 * Gets an Azure Storage access token from the Azure CLI (`az login`). DuckDB's Azure extension can
 * ask the CLI itself, but its parser fails on the output of current CLI versions ("type must be
 * string, but is number"), so DBober runs the CLI and hands DuckDB the token.
 */
export function azureCliToken(resource = "https://storage.azure.com", run = execFile): Promise<CliToken> {
  const args = ["account", "get-access-token", "--resource", resource, "--output", "json"];
  return new Promise((resolvePromise, reject) => {
    run(
      process.platform === "win32" ? "az.cmd" : "az",
      args,
      { timeout: 30_000, windowsHide: true, shell: process.platform === "win32", encoding: "utf8", maxBuffer: 1 << 20 },
      (error, stdout, stderr) => {
        if (error) {
          const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
          const detail = String(stderr || "").trim().split("\n").find((l) => l.trim()) ?? error.message;
          reject(
            new DbError(
              missing
                ? "The Azure CLI (az) was not found on this computer. Install it and run `az login`, or use a service principal."
                : `The Azure CLI has no token for Azure Storage: ${detail} Run \`az login\` and try again.`,
              { code: "azure_sign_in" },
            ),
          );
          return;
        }
        try {
          resolvePromise(parseCliToken(String(stdout)));
        } catch (e) {
          reject(new DbError(`Could not read the Azure CLI's token: ${(e as Error).message}`, { code: "azure_sign_in" }));
        }
      },
    );
  });
}

/** Reads `az account get-access-token` output: `expires_on` (seconds, newer CLIs) or `expiresOn` (local time). */
export function parseCliToken(stdout: string): CliToken {
  const out = JSON.parse(stdout) as { accessToken?: unknown; expires_on?: unknown; expiresOn?: unknown };
  if (typeof out.accessToken !== "string" || !out.accessToken) throw new Error("no accessToken in the output");
  let expiresAt = Number.NaN;
  if (out.expires_on !== undefined) expiresAt = Number(out.expires_on) * 1000;
  if (Number.isNaN(expiresAt) && typeof out.expiresOn === "string") expiresAt = Date.parse(out.expiresOn.replace(" ", "T"));
  if (Number.isNaN(expiresAt)) expiresAt = Date.now() + 30 * 60_000;
  return { token: out.accessToken, expiresAt };
}
