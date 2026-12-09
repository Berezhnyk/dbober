# DBober

A lightweight web client for MySQL and Azure Storage, with an AI assistant built in.

- **Connections**: save as many MySQL servers and Azure Storage accounts as you like. Passwords are encrypted on the server (AES-256-GCM) and never sent back to the browser or the assistant. Colour-tag them, and mark production as read-only.
- **Browse and edit**: a schema tree, a fast data grid with filters, sorting and paging, inline editing, and structure editing (columns, indexes, foreign keys, create/rename/drop) that always shows the SQL before it runs.
- **Query**: a CodeMirror editor with MySQL highlighting and schema autocomplete, multiple result sets, cancel, history, saved queries, CSV/JSON export.
- **Relations**: an ER diagram of each database from its foreign keys, with focus on one table and its neighbours.
- **Azure Storage**: connect with a connection string, an account key, a SAS token or Microsoft Entra ID. Browse and edit **Tables** (OData filters, typed properties), **Blobs** (folders, preview, upload, download) and **Queues** (peek, send, dequeue, clear).
- **Assistant**: [klymbak](https://github.com/klymbak/klymbak) runs an agent with database tools. It reads your schema, writes and explains queries, fixes failing ones, and can change data, but every change waits for you to approve the exact SQL (which you can edit first). It never writes to read-only connections.

![Query editor, dark theme](docs/screenshots/query-dark.png)
![Relations diagram](docs/screenshots/relations.png)
![An Azure table with the entity editor](docs/screenshots/azure-table.png)
![The blob browser with a JSON preview](docs/screenshots/azure-blobs.png)

## Run it with Docker

```bash
cp .env.example .env          # optional: add a model key for the assistant, a password, etc.
docker compose up -d --build  # http://localhost:8080
```

To try it against sample data, start the demo MySQL too:

```bash
docker compose --profile demo up -d --build
```

Then add a connection with host `mysql-demo`, port `3306`, user `root`, password `dbober` (or user `reader` / `reader` for a read-only one). The `shop` database has customers, products, orders, reviews and a view.

A MySQL on your own machine is reachable from the container as `host.docker.internal`.

The demo profile also starts [Azurite](https://github.com/Azure/Azurite), the Azure Storage emulator, and fills it with sample tables (`Customers`, `Devices`), blob containers (`invoices`, `assets`) and queues (`orders-to-ship`, `emails`). Add an **Azure Storage** connection, choose **Connection string** and press **Fill in Azurite** (host `azurite`).

## Azure Storage

| Sign in with | What you enter | Notes |
| --- | --- | --- |
| Connection string | The account's connection string | Works with Azurite and custom endpoints. `UseDevelopmentStorage=true` means Azurite on 127.0.0.1. |
| Account name and key | Account name, account key | |
| SAS token | Account name, SAS token | An account SAS covering the services you want to use. |
| Microsoft Entra ID | Account name, plus the credential below | Needs a data role on the account, such as *Storage Table Data Contributor*, *Storage Blob Data Contributor* and *Storage Queue Data Contributor*. |

Entra ID credentials:

- **Default credential chain** (`DefaultAzureCredential`): environment variables (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`), workload identity, managed identity, then Azure CLI and Azure Developer CLI sign-ins. In Docker, the Azure CLI on your machine is not visible to the container, so use the environment variables in `.env` (a service principal) or a managed identity.
- **Service principal**: tenant id, client id and client secret, saved with the connection.
- **Managed identity**: when DBober runs in Azure; give a client id for a user-assigned identity.

Keys, SAS tokens, connection strings and client secrets are encrypted like MySQL passwords. Sovereign clouds work by setting the endpoint suffix under **Advanced**.

Editing entities sends only the properties you changed (a merge), so the others keep their exact types. Removing or renaming a property replaces the whole entity; Azure doesn't report the type of whole-valued `Double`s, so they show as `Int32` and the editor asks you to check them first.

Everything DBober stores (connections, history, saved queries, the encryption key and assistant chats) lives in the `dbober-data` volume, so it survives restarts and upgrades.

### Settings

All settings are environment variables; see [.env.example](.env.example).

| Variable | Default | |
| --- | --- | --- |
| `DBOBER_SECRET` | generated | Key for encrypting saved passwords. Without it a random key is created once in the data volume. |
| `DBOBER_PASSWORD` | none | Require a password to use DBober. Compose binds to 127.0.0.1; set this before exposing it further. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, … | none | Any provider klymbak supports. The assistant lists every model whose key is set. |
| `LMSTUDIO_URL`, `OLLAMA_URL` | none | A local model server instead, e.g. `http://host.docker.internal:1234/v1`. |
| `DBOBER_MODEL` | Claude Sonnet 5.5 if available | Preferred model, `provider/model-id`. |
| `DBOBER_MAX_ROWS` | 5000 | Rows a query returns to the UI. |
| `DBOBER_AGENT_MAX_ROWS` | 200 | Rows the assistant can fetch per query. |
| `DBOBER_QUERY_TIMEOUT_MS` | 60000 | Query timeout. |

## The assistant

The assistant sees what you have open (connection, database, table, or the SQL in the editor), so "why is this slow?" or "what references this table?" just work. It has these tools:

| Tool | Approval |
| --- | --- |
| `list_connections`, `list_databases`, `list_tables`, `describe_table`, `get_relations` | No |
| `run_query`: one read-only statement, row-capped, run in a `READ ONLY` session | No |
| `execute_statement`: one write (DML or DDL) | Always, with the SQL editable on the card; denied on read-only connections |
| `open_in_editor`: hands you a query in a new tab | No |
| Azure: `list_storage`, `query_entities`, `list_blobs`, `read_blob` (text, up to 64 KB), `peek_messages` | No |
| Azure: `save_entity`, `delete_entity`, `write_blob`, `delete_blob`, `send_message`, `remove_messages`, `manage_storage` | Always; entity JSON, blob content and message text are editable on the card; denied on read-only connections |

Query results go to your screen as tables; the model reads a compact text version. "Explain", "Fix with AI" and "Ask AI" buttons around the app send it the right context.

## Development

Requirements: Node 22.19+ and pnpm 10.

```bash
pnpm install
pnpm dev        # API on :8080 (node --watch), UI on :5173 with a proxy to the API
pnpm test       # unit tests; set DBOBER_TEST_MYSQL=root:dbober@127.0.0.1:3307 to also run the MySQL tests,
                # and DBOBER_TEST_AZURITE=127.0.0.1 for the Azure Storage tests (start Azurite with
                # `cd apps/server && npx azurite --inMemoryPersistence`, seed it with `node scripts/seed-azurite.ts`)
pnpm typecheck
pnpm build      # the web UI into apps/web/dist, which the API serves
```

```
apps/server   Node 22 + Hono API, mysql2, the Azure Storage SDKs, SQLite (node:sqlite) for DBober's own data, the klymbak agent
apps/web      Vue 3 + Vite UI: CodeMirror 6, Vue Flow + dagre, @klymbak/vue
demo/         the sample "shop" schema for the demo MySQL
docs/         the design system
```

The server runs TypeScript directly with Node's type stripping, so there is no build step for it. The design tokens and component rules are in [docs/design-system.md](docs/design-system.md).

## License

Apache 2.0, see [LICENSE](LICENSE).
