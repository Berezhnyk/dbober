# Changelog

## Unreleased

### Added

- **Paste an address to connect.** Paste a `mysql://` URL, an Azure Storage connection string or address, a lake location or a Fabric SQL server into the new connection window, and DBober picks the type and fills in everything the text holds: server, database, user, password, encryption settings or service principal. ADO.NET, ODBC, JDBC and URL formats work.
- **A warning on Delta tables that are misread.** In a partitioned Delta table where a column was renamed, DuckDB can show the partition columns empty or with wrong values, and gives no error. DBober now says so in table data, queries and reports, and tells the assistant.

### Fixed

- A Delta table whose log has no row counts no longer shows a total of 18 quintillion rows or more.

### Changed

- **A new connection window, ready for more types.** You pick the type first, from a list you can search. Every type then has the same three sections: where it is, sign in, and how it shows in DBober. Settings few people change fold into one line that says what they are set to, and the result of **Test connection** stays in view next to the button.
- When a Delta Lake location is in Microsoft Fabric, the window recommends Fabric SQL and says why. One click switches and takes the sign-in with it.
- A Delta Lake's storage is read from its location, so there is no separate choice for it, and the ways to sign in follow from it.
- When you edit a connection and choose another way to sign in, DBober asks for its secret instead of keeping the old one.

## 0.4.12

### Fixed

- **Edit widget dialog.** Long names in the "Based on" list no longer overlap, and the list is taller. Clicking its heading no longer ticks or unticks the first item. The KPI and chart options line up in columns, and the "Verified query" icon sits next to its label.

## 0.4.11

### Added

- **Protected data.** Keep sensitive fields away from the assistants, MCP clients and reports while you still see everything yourself. Right-click a column, table, container or queue and choose **Protect from agents**, or open **Protected data** in a connection's menu. A field can be hidden, partly masked (`a***@example.com`), cut to the year, or replaced by a code that can still be counted and joined. Works on MySQL, Fabric, Delta Lake and Azure Storage. See the README's Protected data section.
- **Clear blocked widgets.** A report widget that uses a hidden field says which field and why, with buttons to edit the widget or see the rule. The report shows how many widgets are blocked, report lists mark it, and so does the PDF. Before you save a rule, DBober lists the reports it affects and offers to delete chats that worked with the data.
- **Suggested rules.** Ask the assistant what should be protected and approve its list, or let DBober find fields whose names look sensitive. MCP clients can suggest rules too, which wait until you accept them. Neither can loosen a rule.
- **MySQL can enforce it as well** (optional): DBober writes the `GRANT` statements for a second MySQL user that agents and reports read with, and tests that MySQL refuses every hidden field.

### Changed

- When any connection is kept from agents, or has protected data, connections that an MCP client creates start with assistant access off, so they can't be used to get around it.

## 0.4.10

### Added

- **Easier Azure Table filters.** You no longer need to know OData. **Filter** opens rows where you pick a property, an operator in plain words ("is at least", "starts with") and a value, and DBober writes the filter. The filter line now suggests properties, operators with their meaning, and values from the loaded entities as you type, and it explains common mistakes (`=` instead of `eq`, missing quotes, a wrong value type, `contains`), most with a **Fix it** button.
- **Filter history for Azure tables.** DBober remembers the last 50 filters that worked on each table. The clock button next to the filter line lists them; pick one to run it again.

## 0.4.9

### Added

- **Microsoft Fabric connections.** The new **Fabric SQL** connection type reads a lakehouse through its SQL analytics endpoint, or a warehouse, in T-SQL. Fabric's own engine does the work, so a lakehouse table that takes minutes as Delta files (many files, many deletion vectors) opens like any other. Sign in with the Azure CLI or a service principal. It is read-only, and works in queries, projects, reports, the assistant and the MCP server. See the README's Microsoft Fabric section.

## 0.4.8

### Added

- **MCP server.** Claude Code, Claude Desktop and other MCP clients can use DBober: connections, queries, projects, semantic models, knowledge and reports. It is off until you turn it on with the plug button at the top right, has its own token, and lets you choose whether clients may only read, also change what DBober stores (on by default), and also change data in your databases (off by default). In the desktop app it answers on `http://127.0.0.1:17423/mcp`; elsewhere on `/mcp`. Connections with assistant access off stay closed to it. See the README's MCP server section.

### Fixed

- In project conversations, the assistant could query a connection with assistant access off by naming its id instead of its alias.

## 0.4.7

### Added

- **Logs.** The new **Logs** button in the top bar (also in Cmd/Ctrl+K) shows slow queries, failed ones, exceptions, errors in the page, and errors DBober works around without a message. **Export logs** saves all of them as one text file, with the slowest queries on top; in the desktop app it includes the end of `server.log`. Values in queries and errors are replaced by `?`, and passwords, keys and tokens are left out. Slow means 1 second or more; change it with `DBOBER_SLOW_QUERY_MS`.

## 0.4.6

### Changed

- **Large MySQL tables open faster.** The rows show right away instead of waiting for MySQL to count the whole table. The footer says "counting…" and then shows the exact total. Changing page or sorting no longer counts again, and a count stops when you close the table or it reaches the query timeout.

## 0.4.4

### Changed

- **Delta Lake tables open faster**, most of all large ones in the cloud. A table's first rows no longer download whole row groups of its large files, only the first pages of each column. The rows no longer wait for the table's view, its column details or a count: details load when Structure, History or DDL opens, and a count that has to read data (with a filter, or at an older version) runs after the rows show and stops when you move on.
- **Delta Lakes on Azure and OneLake connect faster.** Finding the tables no longer lists every data file in them. Connections opened together share one Azure CLI sign-in, and when it runs out it is renewed in place instead of reopening the lake.
- Opening a lake or a table that takes over 2 seconds is noted in the server log, with how long each step took.

## 0.4.3

### Added

- **Large semantic models.** The model stays one versioned YAML, and you and the assistant work on parts of it:
  - The model editor has an **Outline** of entities, metrics, terms and concepts with problem counts and a filter (by name or column). Picking one opens just its YAML. **Find** (Cmd/Ctrl+F) searches the text.
  - Conversations get an index of a large model instead of all of it, and the assistant reads the entities a question needs (`get_semantic_model` with parts, `search_semantic_model`). Small models are sent whole, as before.
  - The assistant changes single entities, metrics, terms or concepts (`propose_model_edit`) instead of sending the whole YAML again. The approval card shows the changed lines, and every other line stays as it was.
  - **Draft from schema** lets you pick the tables, can add them to the model you have, and writes one line per column.

### Changed

- The connection and project dialogs call the colour setting **Colour** instead of "Colour tag", so it isn't mixed up with **Tags**, which group connections in the sidebar.

### Fixed

- The assistant only saw the first 24,000 characters when it read a longer semantic model again.
- Comparing two versions of a model with thousands of lines could take hundreds of megabytes of memory.
- **Check against data** right after typing could lose its result to the check that runs while you type.
- A connection you just added stayed on "Connecting…" in the sidebar until you closed and reopened it. It now loads right away, for every connection type. The same goes for a restored Azure Storage connection that was open before it was deleted.

## 0.4.2

### Added

- **Group connections by tags.** Give a connection one or more tags (such as `production`, `staging` or a client's name) in its dialog, and the sidebar groups connections under their tags, A to Z, with **Untagged** last. A connection with several tags shows in each group. Groups fold away and stay folded; a group's **+** adds a connection that starts with its tag. Tags travel in backups and the assistant sees them in its connection list.

## 0.4.1

### Added

- **Stop one query without stopping the assistant.** While an assistant runs a query, a bar above the message box shows it (connection, elapsed time, SQL) with its own **Stop query** button. The assistant is told you stopped it and carries on, for example with a narrower query. Works in the connection assistant and in project conversations.
- **Arch Linux package** for the desktop app: every release gets a `dbober-bin-<version>-1-x86_64.pkg.tar.zst` (install with `pacman -U`) and a PKGBUILD, which the new `AUR` workflow publishes to the AUR as `dbober-bin` once its SSH key is set up. pacman updates it; the app's own updater stays off in this package. The bundled Node.js lives in `/usr/lib/DBober`, so the package installs next to `nodejs`.

### Fixed

- The assistant's **Stop** did nothing while a query ran: it waited for the query to finish. It now stops the query too and answers at once.
- A Delta Lake query could run far past its time limit (40 minutes and more on OneLake): DuckDB only stops between chunks of work, and the limit was only armed after every table's view was ready. The limit now covers that wait, the caller stops waiting a few seconds after the limit whatever the engine does, and a query only waits for the views of the tables it names.
- The query editor's Cancel answers right away, too.
- **Desktop app**: links that open in a new tab did nothing. A report's "Open as a standalone page" now opens the report in a new DBober window (signed in, so no access token needed), and links to other sites, such as an AI provider's key page, open in the default browser.
- Opening a report that is already open in a tab (from a conversation, the sidebar or the project) now loads its latest version and runs its widgets again, so changes from a conversation show. Refresh does the same. While the report is being edited, the draft is kept.
- A report on its own page (a browser tab or a desktop window) loads a newer version when you come back to it.

## 0.4.0

### Added

- **Delta Lake connections** (read-only), through an embedded DuckDB and its `delta` extension. Point one at a folder or bucket of Delta tables on a local disk, S3, MinIO, R2, Azure Data Lake/Blob or Google Cloud Storage; DBober finds the tables and shows them as views you can browse, filter and query in DuckDB SQL.
- A **History** tab for Delta tables: every commit with its operation, author, time and metrics, with buttons to open that version's data, a query for it, or what changed since the version before.
- **Time travel**: read a Delta table "as of" a version or a time, in the data grid or with `delta_scan(..., version => N)`.
- Delta connections in projects: semantic models, reports and conversations run DuckDB SQL on them. Both assistants know the dialect; the connection assistant gets a `delta_history` tool.
- Microsoft Fabric lakehouses (OneLake): the storage account comes from an `abfss://` location, and the desktop app signs in with `az login`: DBober asks the Azure CLI for a token itself (found through your login shell's PATH) and refreshes it before it expires.
- A demo lake (customers, products, orders with four commits) in the Docker image and the sample project. Press **Use the demo lake** in the connection dialog.

### Notes

- The Docker image includes the DuckDB extensions. The desktop app downloads them (about 45 MB, from PyPI, checked by SHA-256) the first time a Delta connection opens.
- In Docker, local lakes must be mounted under `/lake`. Set `DBOBER_DELTA_LOCAL_ROOTS` to allow other folders.
- Writing to Delta tables is not supported yet.

## 0.3.1

### Security

- **Desktop app**: the key that encrypts saved passwords and AI keys moves from a `secret.key` file in the data folder into the OS keychain (Keychain, Credential Manager, Secret Service). Existing installs move it on first launch; saved connections keep working. Linux without a Secret Service keeps the file.

### Added

- Windows release builds are signed with Azure Artifact Signing once its repository variables and secrets are set. See `apps/desktop/README.md`.

## 0.3.0

### Added

- A desktop app for macOS (Apple Silicon and Intel), Windows and Linux, built with Tauri. It runs DBober without Docker, signs in by itself, and updates from GitHub Releases after asking. See `apps/desktop/README.md`.
- **AI models**: add API keys for Anthropic, OpenAI, Google Gemini, OpenRouter, Mistral or Groq from the UI. They are stored encrypted and work without a restart. Keys set in the environment still win.

### Fixed

- Report titles and descriptions were squeezed into a narrow column when the header's buttons took the room; the buttons now move to their own row. Widget titles in edit mode no longer squeeze either.
- Exporting a report as PDF no longer shows the page jumping to paper width while it is drawn.

## 0.2.1

### Fixed

- Delete buttons (connections, history, saved queries, projects, reports, knowledge, Azure items) failed with "Send the request body as JSON." because a browser DELETE without a body was treated as having one.
- Restoring a backup that includes passwords without its passphrase no longer drops them silently: DBober asks for the passphrase, or restores without passwords when you choose so.
- Restoring again with the passphrase adds the passwords a first restore left out, without changing anything else.
- "Access denied" on a MySQL connection with no saved password says to edit the connection and add one.

## 0.2.0

Ready for a public release: safer by default and easier to start with.

### Security

- Sign-in is on by default. Without `DBOBER_PASSWORD`, DBober creates an access token and prints a sign-in link in its log. `DBOBER_AUTH=off` turns it off.
- Cross-site requests are refused: changes must come from DBober's own pages with a JSON body. With sign-in off, unknown host names are refused (DNS rebinding); `DBOBER_ALLOWED_HOSTS` adds yours.
- Wrong sign-ins are limited to 10 per 15 minutes per client. Sessions survive restarts.
- `DBOBER_TRUST_PROXY` for a reverse proxy with HTTPS (secure cookies, real client addresses).
- A strict Content-Security-Policy.
- Per-connection **assistant access**: off keeps a connection out of both assistants. New connections tagged red (production) start with it off.
- The assistant shows which provider receives your messages and data.
- [SECURITY.md](SECURITY.md) with how to report a vulnerability.

### Usability

- A published image: `ghcr.io/berezhnyk/dbober` for amd64 and arm64.
- **Back up and restore** connections, saved queries and projects, with passwords sealed by a passphrase.
- In Docker, new connections suggest `host.docker.internal`, and a refused `localhost` explains why.
- A first-run screen with tips for Docker, sample data and the assistant, and a way to restore a backup.

## 0.1.0

The first version, built in seven pull requests:

- MySQL client: connections (encrypted passwords, colour tags, read-only), a schema tree, a data grid with inline editing and NULLs, structure editing, a query editor with autocomplete, history and export, and an ER diagram.
- Azure Storage: Tables, Blobs and Queues, with connection strings, account keys, SAS tokens or Microsoft Entra ID, and Azurite in the demo.
- An AI assistant (klymbak) that reads schemas, writes and explains queries, and changes data only after approval.
- Projects with versioned YAML semantic models (MySQL and Azure Tables), concepts and a knowledge library, insight conversations and reports with charts, parameters and PDF export.
- Duplicate connections and projects.
