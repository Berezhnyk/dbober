# Security policy

## Reporting a vulnerability

Please don't open a public issue. Use GitHub's **Report a vulnerability** button on the [Security tab](../../security/advisories/new) of this repository, which opens a private advisory. Include what you found, how to reproduce it and the DBober version (shown in the server log).

You'll get an answer within a week. Fixes are released as a new version and noted in [CHANGELOG.md](CHANGELOG.md).

## Supported versions

Only the latest release gets security fixes. Update with `docker pull ghcr.io/berezhnyk/dbober:latest` (or `git pull && docker compose up -d --build`); your data stays in the `dbober-data` volume. The desktop app offers updates itself; the `.deb`, `.rpm` and Arch packages update through your package manager or by installing the new release.

## What DBober protects, and how

DBober is a single-user tool that holds credentials to your databases and storage accounts.

| Threat | Protection |
| --- | --- |
| Someone else on the network opens DBober | Sign-in is always on: a generated access token, or `DBOBER_PASSWORD`. 10 wrong attempts per 15 minutes per client. Compose binds to `127.0.0.1`. |
| A website you visit sends requests to your DBober (CSRF) | Changes must come from DBober's own origin (`Sec-Fetch-Site`, `Origin`) with a JSON or binary body; the session cookie is `SameSite=Strict` and `HttpOnly`. |
| DNS rebinding | With sign-in off, unknown `Host` names are refused (`DBOBER_ALLOWED_HOSTS` to add yours). With sign-in on, a rebound page has no session. |
| Stolen data volume or backup | Saved passwords and keys are AES-256-GCM encrypted. Backups include them only sealed with a passphrase (scrypt + AES-256-GCM). Set `DBOBER_SECRET` to keep the key outside the volume. |
| Script injection through data or AI answers | Vue escapes text; Markdown is rendered by an escaping renderer; a strict Content-Security-Policy allows only DBober's own scripts and no remote images or connections. |
| The assistant changes or leaks data | Every write needs your approval on the exact SQL. Read-only connections refuse writes and run in a `READ ONLY` session. Connections with assistant access off can't be read by the assistant at all. |
| Agents or reports read sensitive fields | Protected data rules hide or mask them on the server, for every query of the assistants, MCP clients and reports. Queries DBober can't follow for certain are refused. Only the web app can loosen a rule. On MySQL a second user without rights to the fields can enforce it in the database too. |

## Running it safely

- Keep the published port on `127.0.0.1`, and put a reverse proxy with HTTPS in front for remote access (`DBOBER_TRUST_PROXY=true`).
- Use a long `DBOBER_PASSWORD` (12+ characters), or the generated token.
- Connect with database users that have only the privileges you need; a `SELECT`-only user for anything sensitive.
- Turn off assistant access for connections whose data must not reach an AI provider, or use a local model (`LMSTUDIO_URL`, `OLLAMA_URL`).
- Exported logs have query values, passwords and tokens masked, but they name your servers, tables and columns. Check a log before you share it.
- Treat backup files as sensitive: they name your servers and hold your queries.
