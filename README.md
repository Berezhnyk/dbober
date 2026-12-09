# DBober

A lightweight web client for MySQL, with an AI assistant built in.

- **Connections**: save as many MySQL servers as you like. Passwords are encrypted on the server (AES-256-GCM) and never sent back to the browser or the assistant. Colour-tag them, and mark production as read-only.
- **Browse and edit**: a schema tree, a fast data grid with filters, sorting and paging, inline editing, and structure editing (columns, indexes, foreign keys, create/rename/drop) that always shows the SQL before it runs.
- **Query**: a CodeMirror editor with MySQL highlighting and schema autocomplete, multiple result sets, cancel, history, saved queries, CSV/JSON export.
- **Relations**: an ER diagram of each database from its foreign keys, with focus on one table and its neighbours.
- **Assistant**: [klymbak](https://github.com/klymbak/klymbak) runs an agent with database tools. It reads your schema, writes and explains queries, fixes failing ones, and can change data, but every change waits for you to approve the exact SQL (which you can edit first). It never writes to read-only connections.

![Query editor, dark theme](docs/screenshots/query-dark.png)
![Relations diagram](docs/screenshots/relations.png)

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

Query results go to your screen as tables; the model reads a compact text version. "Explain", "Fix with AI" and "Ask AI" buttons around the app send it the right context.

## Development

Requirements: Node 22.19+ and pnpm 10.

```bash
pnpm install
pnpm dev        # API on :8080 (node --watch), UI on :5173 with a proxy to the API
pnpm test       # unit tests; set DBOBER_TEST_MYSQL=root:dbober@127.0.0.1:3307 to also run the MySQL tests
pnpm typecheck
pnpm build      # the web UI into apps/web/dist, which the API serves
```

```
apps/server   Node 22 + Hono API, mysql2, SQLite (node:sqlite) for DBober's own data, the klymbak agent
apps/web      Vue 3 + Vite UI: CodeMirror 6, Vue Flow + dagre, @klymbak/vue
demo/         the sample "shop" schema for the demo MySQL
docs/         the design system
```

The server runs TypeScript directly with Node's type stripping, so there is no build step for it. The design tokens and component rules are in [docs/design-system.md](docs/design-system.md).

## License

Apache 2.0, see [LICENSE](LICENSE).
