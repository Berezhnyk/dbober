# DBober

A lightweight web client for MySQL, Azure Storage, Delta Lake and Microsoft Fabric, with an AI assistant built in.

- **Connections**: save as many MySQL servers, Azure Storage accounts, Delta lakes and Fabric lakehouses as you like. Passwords are encrypted on the server (AES-256-GCM) and never sent back to the browser or the assistant. Give them a colour, group them in the sidebar by tags of your own (`production`, `client A`, ...), and mark production as read-only. To add one, pick its type or paste its address, such as `mysql://user@host/shop`.
- **Browse and edit**: a schema tree, a fast data grid with filters, sorting and paging, inline editing, and structure editing (columns, indexes, foreign keys, create/rename/drop) that always shows the SQL before it runs.
- **Query**: a CodeMirror editor with MySQL highlighting and schema autocomplete, multiple result sets, cancel, history, saved queries, CSV/JSON export.
- **Relations**: an ER diagram of each database from its foreign keys, with focus on one table and its neighbours.
- **Azure Storage**: connect with a connection string, an account key, a SAS token or Microsoft Entra ID. Browse and edit **Tables** (filters built in rows or typed with suggestions, typed properties), **Blobs** (folders, preview, upload, download) and **Queues** (peek, send, dequeue, clear).
- **Delta Lake** (read-only): point DBober at a folder or bucket of Delta tables (local, S3, MinIO, R2, Azure, Google Cloud Storage) and query them with SQL through an embedded DuckDB. Browse rows, see each table's commit history, and read any earlier version (time travel).
- **Microsoft Fabric** (read-only): query a lakehouse through its SQL analytics endpoint, or a warehouse, in T-SQL. Fabric's engine does the work, so it suits very large tables.
- **Projects**: group connections into a project, describe what the data means in a versioned YAML **semantic model**, ask questions in project **conversations**, and keep the answers as **reports**: standalone pages of KPI labels, charts, tables and text that re-run their queries when opened.
- **Assistant**: [klymbak](https://github.com/klymbak/klymbak) runs an agent with database tools. It reads your schema, writes and explains queries, fixes failing ones, and can change data, but every change waits for you to approve the exact SQL (which you can edit first). It never writes to read-only connections. A long query can be stopped on its own while the assistant carries on.
- **MCP server**: let Claude Code, Claude Desktop and other AI tools work with your connections, projects, semantic models, knowledge and reports.

![A report made of KPI labels and charts](docs/screenshots/project-report.png)
![Query editor, dark theme](docs/screenshots/query-dark.png)
![Relations diagram](docs/screenshots/relations.png)
![An Azure table with the entity editor](docs/screenshots/azure-table.png)
![The blob browser with a JSON preview](docs/screenshots/azure-blobs.png)

## Run it with Docker

The quickest way is the published image:

```bash
docker run -d --name dbober -p 127.0.0.1:8080:8080 -v dbober-data:/data \
  -e ANTHROPIC_API_KEY=sk-...   `# optional, for the assistant` \
  ghcr.io/berezhnyk/dbober:latest
docker logs dbober            # prints the sign-in link, http://localhost:8080/#token=...
```

Or build it from this repository with Compose:

```bash
cp .env.example .env          # optional: add a model key for the assistant, a password, etc.
docker compose up -d --build
docker compose logs dbober    # prints the sign-in link
```

DBober always asks you to sign in. Without `DBOBER_PASSWORD` it creates a random access token in its data volume and prints a sign-in link in its log; opening it once keeps you signed in for 30 days, across restarts. See [Security](#security) before you make it reachable from other machines.

To try it against sample data, start the demo MySQL too:

```bash
docker compose --profile demo up -d --build
```

This also adds two sample projects (see Projects in the sidebar): **Shop analytics**, with a semantic model and a sales report on the demo MySQL, and **Sensor fleet**, with a model and a fleet health report on the Azurite `Devices` table. For your own connection, add one with host `mysql-demo`, port `3306`, user `root`, password `dbober` (or user `reader` / `reader` for a read-only one). The `shop` database has customers, products, orders, reviews and a view.

A MySQL on your own machine is reachable from the container as `host.docker.internal` (not `localhost`, which is DBober's own container). The connection dialog suggests it, and a refused `localhost` says so.

**Back up and restore** (the disk icon at the top right) saves connections, saved queries and projects, with their models, reports and knowledge, to a JSON file. Passwords and keys go in only if you choose a passphrase, which seals them, so the file can move to another DBober. Restoring adds what is missing and leaves the rest alone.

The demo profile also starts [Azurite](https://github.com/Azure/Azurite), the Azure Storage emulator, and fills it with sample tables (`Customers`, `Devices`), blob containers (`invoices`, `assets`) and queues (`orders-to-ship`, `emails`). Add an **Azure Storage** connection, choose **Connection string** and press **Fill in Azurite**.

## Desktop app

DBober also runs as a desktop app for macOS (Apple Silicon and Intel), Windows and Linux, with no Docker. Download it from [GitHub Releases](https://github.com/Berezhnyk/dbober/releases). It runs the same server on your computer, keeps its data in your user folder, reaches a MySQL on your machine as `localhost`, and updates itself when a new release is published. Add a model key for the assistant under **AI models** (the key button at the top right). A report's **Open as a standalone page** opens it in a new DBober window, and links to other sites open in your browser.

On Linux there are an `.AppImage`, a `.deb`, an `.rpm` and, for Arch Linux, a `dbober-bin` package (`sudo pacman -U dbober-bin-<version>-1-x86_64.pkg.tar.zst`, or `dbober-bin` from the AUR). pacman updates the Arch package; the app's own updater is off there.

How it is built and released: [apps/desktop/README.md](apps/desktop/README.md).

## Delta Lake

A **Delta Lake** connection reads [Delta tables](https://delta.io) through an embedded [DuckDB](https://duckdb.org) and its `delta` extension. It is read-only: DBober never writes to the lake.

- **Location**: a folder that holds Delta tables (DBober finds every folder with a `_delta_log`, up to 3 levels deep), or one table, or a list you type as `name = path`. Tables one level down are in the `main` schema; deeper ones are grouped by their first folder (`sales/orders` becomes `sales.orders`).
- **Storage and sign-in**:

| Storage | Location | Sign in with |
| --- | --- | --- |
| Local folder | `/lake/shop` | nothing. In Docker, mount the lake under `/lake` (`-v /path/to/lake:/lake:ro`); other folders are refused unless listed in `DBOBER_DELTA_LOCAL_ROOTS`. |
| Amazon S3, MinIO, Cloudflare R2 | `s3://bucket/path` | access key id and secret (with region, endpoint and path-style addressing for MinIO and R2), or no sign-in for public buckets |
| Azure Data Lake / Blob | `abfss://container@account.dfs.core.windows.net/path` or `az://container/path` | connection string (a SAS one works), account key, service principal, the Azure CLI (or a managed identity or `AZURE_*` environment variables), or no sign-in for public containers |
| Google Cloud Storage | `gs://bucket/path` | HMAC key id and secret |

**Microsoft Fabric**: a lakehouse's tables are Delta tables in OneLake. Use the **ABFS path** from the lakehouse's *Tables › Properties* as the location (`abfss://<workspace>@onelake.dfs.fabric.microsoft.com/<lakehouse>/Tables`), and sign in with a service principal or the Azure CLI (`az login` on your computer for the desktop app). The account name `onelake` is filled in from the location. A [Fabric SQL](#microsoft-fabric) connection usually suits a lakehouse better, and the form says so when it sees a Fabric address.

- **Known problem**: in a table that is partitioned and has renamed columns (Delta's column mapping), DuckDB can read the partition column as empty, so a filter on it finds no rows and gives no error. DBober warns on these tables, in table data, queries, reports and to the assistant. For a lakehouse in Fabric, use Fabric SQL.
- **Querying**: DuckDB SQL in the query tab (`SELECT`, `DESCRIBE`, `SUMMARIZE`, `PIVOT`, `EXPLAIN`). Each table is a view, so `SELECT * FROM orders` and `FROM sales.orders` work. Writes, `ATTACH`, `COPY`, `INSTALL` and reading files outside the lake are refused.
- **History and time travel**: the **History** tab lists each commit (operation, who, when, rows added and removed). Open any version's data, a query for it, or a comparison with the version before. In a query, `delta_scan('<table path>', version => 3)` reads an earlier version.
- **Projects and assistants**: Delta connections work in semantic models, reports and conversations like MySQL ones, in DuckDB SQL. The assistant also has a `delta_history` tool.

![The History tab of a Delta table, with buttons to open each version](docs/screenshots/delta-history.png)

The Docker image includes the DuckDB extensions and a demo lake: add a Delta Lake connection and press **Use the demo lake**. The desktop app downloads the extensions (about 45 MB) the first time you open a Delta connection.

| Setting | Default | |
| --- | --- | --- |
| `DBOBER_DELTA_LOCAL_ROOTS` | `/lake` in Docker, anywhere elsewhere | Folders local lakes may live in, comma-separated; `off` turns local lakes off. DBober's data folder is always refused. |
| `DBOBER_DUCKDB_MEMORY_LIMIT` | `1GB` | Memory one lake may use. |
| `DBOBER_DUCKDB_THREADS` | 4 | Threads one lake may use. |

## Microsoft Fabric

Which one to use:

| Your data | Connection |
| --- | --- |
| A lakehouse or warehouse in Microsoft Fabric (its address has `fabric.microsoft.com`) | **Fabric SQL** |
| The history of a lakehouse's tables, or earlier versions of them | **Delta Lake** |
| Delta tables in Azure Data Lake Storage, outside Fabric (`….dfs.core.windows.net`) | **Delta Lake** |
| Azure tables, blobs and queues | **Azure Storage** |

A **Fabric SQL** connection reads a lakehouse through its SQL analytics endpoint, or a warehouse. Fabric runs the queries, so a table with many files, or with many deletion vectors from frequent updates, opens much faster than through a Delta Lake connection. It has no commit history or time travel; use a Delta Lake connection for those.

- **Server**: in Fabric, open the SQL analytics endpoint (or warehouse), then *Settings › SQL connection string*. It ends in `.datawarehouse.fabric.microsoft.com`. DBober connects on TCP port 1433, which some firewalls and VPNs block.
- **Database**: the name of the lakehouse or warehouse.
- **Sign-in**: the Azure CLI (`az login` on the machine running DBober), `AZURE_*` environment variables, a managed identity, or a service principal. Fabric has no user names and passwords. Set the tenant id when the workspace is in another tenant than your default one.
- **Querying**: T-SQL. Tables outside the `dbo` schema are written `schema.table`. DBober runs only `SELECT`, `WITH` and `DECLARE`; everything else is refused, also on a warehouse. Decimals with more than 15 digits are shown exactly in a table's data, but rounded in query results unless you cast them to `varchar`.
- New rows can take a moment to appear: Fabric syncs the endpoint with the lakehouse in the background.
| `DBOBER_AZURE_CREDENTIAL_CHAIN` | `cli;env` in the desktop app | DuckDB's chain for Azure lakes that use the default credential chain, such as `cli;env;managed_identity`. |
| `DBOBER_DUCKDB_DOWNLOAD` | `1` in the desktop app | `1` downloads missing DuckDB extensions from PyPI on first use. |

## Projects, semantic models and reports

Switch the sidebar to **Projects** and press **+**. A project groups saved connections; each one gets an **alias** (such as `shop`) that the semantic model, conversations and reports use to refer to it, and optionally a default database.

### Semantic model

Each project has one semantic model, written in YAML. It tells the assistant what the data means, so "revenue" is computed the way your team defines it:

```yaml
version: 1
name: Shop analytics
entities:
  orders:
    connection: shop            # a project alias
    table: orders               # or database.table
    description: One row per order
    primary_key: id
    dimensions:
      - { name: status, column: status, type: string }
      - { name: placed_at, column: placed_at, type: time }
    measures:
      - { name: revenue, sql: "SUM(CASE WHEN status NOT IN ('cancelled','refunded') THEN total END)", format: currency }
      - { name: order_count, sql: COUNT(*) }
    joins:
      - { entity: customers, on: orders.customer_id = customers.id, type: many_to_one }
metrics:
  - { name: average_order_value, sql: revenue / NULLIF(order_count, 0), format: currency }
glossary:
  - { term: active customer, definition: Ordered in the last 90 days }
```

The full sample is [demo/projects/shop-model.yaml](demo/projects/shop-model.yaml). **Draft from schema** writes entities from the tables you pick, with their columns and foreign keys: a first model, or more entities for the one you have.

- The editor checks the YAML as you type (structure, unknown aliases, duplicate names, joins to missing entities) and **Check against data** also verifies tables and columns on the live schema (for Azure tables, against a sample of entities). Problems are marked on their lines.
- **Outline** lists the model's entities, metrics, terms and concepts with their problem counts, and filters them by name or column. Pick one to edit just its YAML; **Whole model** goes back. **Find** (Cmd/Ctrl+F) searches the text.
- **Large models** (over about 24,000 characters) stay one YAML, but the assistant gets an index of them: a line per entity, plus the metrics, glossary and concepts. It reads the entities a question needs, and each question points it at likely ones. The index and its search work from names and descriptions, so a clear one-line `description` per entity matters.
- **Every save is a new version** with an optional note; nothing is overwritten. Open an older version to see its changes against the editor, or restore it (which saves it as a new version).
- A version with errors can still be saved as a draft, but conversations keep using the **latest valid** version. Each conversation remembers the version it started with.

#### Azure tables in the model

Entities can also live on an **Azure Storage** connection of the project. Azure Table storage has no SQL (the service can only filter, with OData), so these entities name **properties** instead of columns and use **agg** instead of SQL, and DBober does the grouping and arithmetic itself:

```yaml
  devices:
    connection: iot             # an Azure Storage alias
    table: Devices
    filter: PartitionKey ne 'test'   # optional OData filter applied to every query
    dimensions:
      - { name: city, property: PartitionKey, type: string }
      - { name: last_seen, property: LastSeen, type: time }
    measures:
      - { name: sensors, agg: count }
      - { name: avg_temperature, agg: avg, property: Temperature }
```

- `agg` is one of `count`, `count_distinct`, `sum`, `avg`, `min`, `max`; all but `count` need a `property`. `PartitionKey`, `RowKey` and `Timestamp` work as properties.
- Azure entities can't be joined with other entities (joins are ignored with a warning), and the model's `metrics` stay SQL. Ask the assistant to combine numbers from two sources instead.
- Azure tables have no fixed schema, so **Check against data** reads the first 200 entities: a missing table or a filter the service rejects is an error, a property it did not see is a warning.
- **Draft from schema** adds an entity per Azure table from a sample of its entities.
- Each query reads the matching entities, up to `DBOBER_AZURE_SCAN_LIMIT` (50,000 by default). A result that stopped at the limit is marked **partial**; narrow it with a filter on `PartitionKey` or `Timestamp`, which the service answers from its index.

The full sample is [demo/projects/fleet-model.yaml](demo/projects/fleet-model.yaml).

### Concepts (ontology)

Entities say where data lives; **concepts** say what it means. Under `concepts:` in the same model YAML (so they are versioned and checked with it), each concept names the entities that hold it, the words people use for it, how it relates to other concepts, and what coded values mean:

```yaml
concepts:
  Order:
    synonyms: [purchase, sale]
    represented_by: [{ entity: orders, key: id }]
    attributes:
      status: { entity: orders, dimension: status }
    relations:
      - { name: placed_by, concept: Customer, cardinality: many_to_one, via: orders.customer_id = customers.id }
    values:
      status: { cancelled: Cancelled before shipping; not revenue, refunded: Money returned; not revenue }
    units: { revenue: USD }
```

- Switch the model editor from **YAML** to **Concepts** to see them as a graph and edit them in a form: drag from a concept's bottom edge to another to relate them, and **Draft concepts** adds one per entity that has none, with relations from the joins and values from MySQL `ENUM` columns. The graph writes the YAML, keeping your comments; node positions stay in your browser.
- Checks cover unknown entities, dimensions and concepts, a synonym used by two concepts, hierarchy levels that are not attributes, and (with **Check against data**) keys that are not columns.
- In conversations, a question that names a concept (or a synonym, such as "clients") brings that concept's entities and coded values along. Optional `hierarchies` (`location: [sensor, city]`) describe drill paths.

### Knowledge

The **Knowledge** section of a project holds what the team knows about the data and a new analyst would get wrong:

| Kind | Use it for | How it is used |
| --- | --- | --- |
| Rule | Something every answer must follow ("revenue leaves out cancelled orders") | Optionally checked: queries on chosen entities (that use a given column) must contain a text, or the assistant gets a warning |
| Definition | What a term means here ("active customer") | Found by search |
| Caveat | A known gap or quirk ("order dates are in UTC") | Found by search; shown under report widgets |
| Verified query | A checked query for a common question, with its parameters | Reused by the assistant; a report widget that uses it as is shows **Verified** |
| Note | Background | Found by search |

- Only **approved** items reach conversations and reports. **Pinned** items go into every conversation; the rest are found by full-text search (SQLite FTS5) over titles, text, tags and the linked concepts' synonyms, and up to five matching items are added to each question.
- Answers cite what they used as links that open the item. When you correct the assistant, it can **propose** a rule, definition or caveat; approving it in the chat (you can edit it first) saves it. After a query, **Save as verified query** opens it as a new item for you to name.
- Report widgets record what they are **based on**; the report lists those items under "How to read this report" and warns when one changed after the report was saved.
- Every edit keeps a revision with an optional note, and each item shows the reports that use it. The samples are [demo/projects/shop-knowledge.json](demo/projects/shop-knowledge.json) and [demo/projects/fleet-knowledge.json](demo/projects/fleet-knowledge.json).

![The concept graph of the sample shop model](docs/screenshots/project-concepts.png)
![A rule in the Knowledge section, with its query check](docs/screenshots/project-knowledge.png)

### Conversations

Each project has its own conversations with the insights assistant (klymbak). It gets the project's latest valid semantic model, uses its measures, metrics and glossary, and runs **read-only** SQL on the project's MySQL connections, or table queries (filter, group by, aggregates) on its Azure Storage connections. It follows the project's concepts and approved knowledge (see above), cites the items it used, can chart results inline, propose a new model version (you review and can edit the YAML before it is saved), and create or update reports. Conversations need a model key, as for the assistant.

### Reports

A report is a page of widgets, each backed by one read-only query on a project connection: SQL on MySQL, or on Azure Storage a table query with an optional OData filter, group by (with `:hour`, `:day`, `:week`, `:month` or `:year` buckets for time properties) and measures:

| Widget | Shows |
| --- | --- |
| KPI label | One value, formatted as a number, currency or percent, optionally compared with another (▲ 12% vs last month) |
| Chart | Line, bar (stacked or horizontal), area, pie or donut, from a query's columns; a series column splits long data into series |
| Table | The query's rows, paged |
| Text | Markdown, with `{{column}}` values from its query |

Reports can have **parameters** (dates, text, numbers or a list) used in queries as `{{name}}`; viewers change them in a filter bar and the values are escaped. Reports store queries, not data, so they are always current. Every edit, by hand or by the assistant, is a new **version** you can view and restore. Open a report in a tab, or on its own page at `/r/<id>` (behind the same password as the app). Opening a report again, or pressing **Refresh**, loads its latest version (a draft you are editing is kept), and a report on its own page loads a newer version when you come back to it. **Export PDF**, in the tab or on that page, downloads the report as an A4 PDF with its charts, laid out at a fixed width and broken between widgets; **Print** on that page uses the browser instead. The sample reports are [demo/projects/shop-report.json](demo/projects/shop-report.json) and [demo/projects/fleet-report.json](demo/projects/fleet-report.json). In an Azure filter, `{{name}}` becomes an OData literal (`'text'`, a number, or `datetime'…'` for dates).

![The semantic model editor comparing two versions](docs/screenshots/project-model-diff.png)
![A report on its own page, dark theme](docs/screenshots/report-standalone-dark.png)
![A report on the Azurite Devices table](docs/screenshots/azure-report.png)
![Editing a widget backed by an Azure table query](docs/screenshots/azure-widget-editor.png)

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

To filter a table, press **Filter** and pick a property, an operator and a value, or type OData in the filter line, which suggests properties, operators and values (Ctrl+Space shows the suggestions again). Both edit the same filter. The clock button lists the last 50 filters used on that table, to run again or remove. Tables have no fixed schema, so the properties offered are those of the entities loaded so far. Azure Tables compares text exactly, including case, and can't search inside it; "starts with" is written as a range (`Name ge 'Ol' and Name lt 'Om'`).

Editing entities sends only the properties you changed (a merge), so the others keep their exact types. Removing or renaming a property replaces the whole entity; Azure doesn't report the type of whole-valued `Double`s, so they show as `Int32` and the editor asks you to check them first.

Everything DBober stores (connections, history, saved queries, projects, semantic model versions, reports, the encryption key and assistant chats) lives in the `dbober-data` volume, so it survives restarts and upgrades.

### Settings

All settings are environment variables; see [.env.example](.env.example).

| Variable | Default | |
| --- | --- | --- |
| `DBOBER_SECRET` | generated | Key for encrypting saved passwords. Without it a random key is created once in the data volume. |
| `DBOBER_PASSWORD` | none | Sign in with this password (12+ characters) instead of the generated access token. |
| `DBOBER_AUTH` | on | `off` turns sign-in off, for a machine nobody else can reach. Cross-site and DNS-rebinding checks stay on. |
| `DBOBER_PUBLIC_URL` | `http://localhost:8080` | The address people open, for the sign-in link in the log. |
| `DBOBER_TRUST_PROXY` | false | Behind a reverse proxy: trust `X-Forwarded-For`, `-Proto` and `-Host` (secure cookies, per-client sign-in limits). |
| `DBOBER_ALLOWED_HOSTS` | none | Host names DBober answers to besides `localhost`, IP addresses and single-label names. Needed with `DBOBER_AUTH=off` when you use a domain; `.example.com` allows its subdomains. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, … | none | Any provider klymbak supports. The assistant lists every model whose key is set. |
| `LMSTUDIO_URL`, `OLLAMA_URL` | none | A local model server instead, e.g. `http://host.docker.internal:1234/v1`. |
| `DBOBER_MODEL` | Claude Sonnet 5.5 if available | Preferred model, `provider/model-id`. |
| `DBOBER_MAX_ROWS` | 5000 | Rows a query returns to the UI. |
| `DBOBER_AGENT_MAX_ROWS` | 200 | Rows the assistant can fetch per query. |
| `DBOBER_QUERY_TIMEOUT_MS` | 60000 | Query timeout. |
| `DBOBER_SLOW_QUERY_MS` | 1000 | Queries and calls that take at least this long are logged as slow. `0` logs every one. |
| `DBOBER_AZURE_SCAN_LIMIT` | 50000 | Azure Table entities one report widget or insights query reads before it stops and marks the result partial. |

### Logs

**Logs** in the top bar shows what went wrong or took long: slow queries, failed ones, exceptions, errors in the page, and errors DBober works around without a message. **Export logs** saves everything as one text file to read or attach to an issue.

The log is in `logs/` in the data folder, 6 MB at most. Values in queries and error messages are replaced by `?`, and passwords, keys and tokens are left out, before a line is written. Names of servers, connections, databases, tables and columns stay, so check the file before you share it.

## Security

DBober holds credentials to your databases, so it is locked down by default:

- **Sign-in is always on**: a generated access token (in the log and in `/data/access-token`), or `DBOBER_PASSWORD`. Wrong attempts are limited to 10 per 15 minutes per client. Delete `access-token` and restart to sign everyone out.
- **Cross-site requests are refused.** A change must come from DBober's own pages (checked with `Sec-Fetch-Site` and `Origin`) and carry a JSON body, so another website you visit can't use your session. With sign-in off, requests for unknown host names are refused too, which blocks DNS rebinding.
- **Saved passwords and keys** are encrypted with AES-256-GCM and never sent to the browser or the assistant.
- **A strict Content-Security-Policy**: only DBober's own scripts run, and pages can't load images from or connect to other hosts, so text from a database or an AI answer can't carry data out.
- **Read-only connections** refuse writes from you and the assistant, and run in a `READ ONLY` MySQL session. For real protection, also connect with a database user that only has `SELECT`.
- **The assistant** sends your messages, and the schemas and rows it reads, to the model provider you configured (the chat says which). Turn off **Let the assistant and MCP clients use this connection** to keep a connection out of both entirely; new connections tagged red (production) start with it off. With `LMSTUDIO_URL` or `OLLAMA_URL`, nothing leaves your network.
- **The MCP server is off** until you turn it on, and then needs its own token (see [MCP server](#mcp-server)).
- **Protected data** hides or masks single fields, tables, containers and queues for the assistants, MCP clients and reports (see [Protected data](#protected-data)).

To reach DBober from other machines, put it behind a reverse proxy with HTTPS (Caddy, nginx, Traefik), set `DBOBER_TRUST_PROXY=true` and `DBOBER_PUBLIC_URL`, and keep the container port bound to `127.0.0.1`. A minimal Caddyfile:

```
dbober.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Protected data

Rules that keep data from the assistants, MCP clients and reports. You still see everything in your own tables and queries. Reports follow the rules for everyone who opens them, you included.

Right-click a column in a table's data, use the shield in its **Structure**, or right-click a table, container or queue. **Protected data** in a connection's menu lists the rules, finds fields whose names look sensitive, and can hide a whole connection.

| Level | Agents and reports get | |
| --- | --- | --- |
| Hidden | nothing | `SELECT *` leaves the field out; a query that names it is refused |
| Partly masked | `a***@example.com`, or the last 4 characters | filters and joins see the masked value too |
| Year only | `1984` | for dates |
| Code | the same code for the same value | can be counted, grouped and joined, not read |

Tables, containers, queues and connections can only be hidden. Agents still see the names of protected things, so they can tell you why something is missing.

- **Reports**: a widget that uses a hidden field shows which field it is instead of its data. DBober lists the affected reports before you save a rule.
- **Suggestions**: the assistant can propose rules, which you approve in the chat. Those from an MCP client wait in **Protected data**. Agents can only add protection, never change or remove a rule.
- **How it is enforced**: DBober swaps protected tables for a safe version in each query, and refuses what it can't follow for certain, such as views, functions and procedures that read a protected table. On MySQL you can also have the database enforce it: DBober writes the `GRANT` statements for a second user and tests that MySQL refuses every hidden field.
- **Limits**: chats and knowledge from before a rule keep the values they hold (DBober offers to delete the chats). Table definitions stay visible, including default values and the members of an `ENUM`. Partly masked values and years can still narrow down who someone is, so hide what must not be guessed. Masking on MySQL needs MySQL 8 or MariaDB 10.2 and newer.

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

Query results go to your screen as tables; the model reads a compact text version. While a query runs, a bar above the message box shows it (connection, elapsed time, SQL) with a **Stop query** button: the query stops, the assistant is told and carries on, for example with a narrower query. The chat's own **Stop** stops the running query too. This works in project conversations as well. "Explain", "Fix with AI" and "Ask AI" buttons around the app send it the right context.

Project conversations use a second agent, mounted at `/api/insights`, whose tools only reach the project's own connections:

| Tool | Approval |
| --- | --- |
| `get_semantic_model` (all of it, or some parts), `search_semantic_model`, `list_project_connections`, `list_tables`, `describe_table` | No |
| `run_query`: one read-only statement on a project connection, optionally drawn as a chart | No |
| `create_report`, `update_report`: run every widget query once, then save (a new version for updates) | No; refused with the failing widgets when a query does not run |
| `list_reports`, `get_report` | No |
| `propose_model_edit`: changes some entities, metrics, terms or concepts and saves a new version | Always: the card shows the changed lines, and the changed parts are editable; refused before you are asked when the result has errors |
| `propose_model_change`: saves a whole new model (a first one, or a small one rewritten) | Always, with the YAML editable on the card; refused before you are asked when the YAML has errors |

## MCP server

DBober can serve its features to AI tools over [MCP](https://modelcontextprotocol.io) (Streamable HTTP). It is off by default. Turn it on with the plug button at the top right: DBober makes a token, shows it once, and gives you the setup for Claude Code, Claude Desktop or another client. For example:

```bash
claude mcp add --transport http --scope user dbober http://localhost:8080/mcp --header "Authorization: Bearer <token>"
```

- **Address**: `/mcp` on DBober's own address, or `http://127.0.0.1:17423/mcp` in the desktop app (you can change the port), which answers while the app is open.
- **Token**: separate from DBober's sign-in, and only a hash of it is stored. A new token replaces the old one.

You choose what clients may do:

| Permission | Default | Tools |
| --- | --- | --- |
| Read | always on | `list_connections`, `list_databases`, `list_tables`, `describe_table`, `get_relations`, `run_query`, `test_connection`, `delta_history`, the Azure read tools, `list_saved_queries`, `list_projects`, `get_project`, `get_semantic_model`, `search_semantic_model`, `list_semantic_model_versions`, `draft_semantic_model`, `get_ontology`, `list_knowledge`, `search_knowledge`, `get_knowledge`, `run_project_query`, `list_reports`, `get_report`, `get_report_data`, `get_guide` |
| Change what DBober stores | on | `create_`, `update_` and `delete_connection`; `create_`, `update_` and `delete_project`; `write_semantic_model`, `edit_semantic_model`, `restore_semantic_model_version`; `create_`, `update_` and `delete_knowledge`; `create_`, `update_` and `delete_report`; `save_query`, `delete_saved_query` |
| Change data in databases and storage | off | `execute_statement` and the Azure write tools |

There are no approval cards here as there are in DBober's own assistant: a change is saved when the client calls the tool, so what asks you first is the client. These limits hold whatever the client does:

- A connection with assistant access off can't be read, changed or deleted, and read-only connections refuse writes. Clients can make a connection read-only, but not undo that or change assistant access.
- Saved passwords are never shown. Changing a connection's host, user, TLS or account needs its password again, so a saved one can't be sent to another server.
- New knowledge is a draft for you to review, unless the client marks it approved. Models, knowledge and reports keep their older versions. Deleting a connection or project needs its exact name.

AI model keys, backups and DBober's own settings are not available over MCP.

## Development

Requirements: Node 22.19+ and pnpm 10.

```bash
pnpm install
pnpm dev        # API on :8080 (node --watch), UI on :5173 with a proxy to the API;
                # sign in at http://localhost:5173/#token=<the token in apps/server/data/access-token>
pnpm test       # unit tests; set DBOBER_TEST_MYSQL=root:dbober@127.0.0.1:3307 to also run the MySQL tests,
                # and DBOBER_TEST_AZURITE=127.0.0.1 for the Azure Storage tests (start Azurite with
                # `cd apps/server && npx azurite --inMemoryPersistence`, seed it with `node scripts/seed-azurite.ts`)
                # and DBOBER_TEST_MSSQL=sa:<password>@127.0.0.1:1433 for the Fabric SQL tests, which run on a SQL Server container
                # The Delta Lake tests need the DuckDB extensions: `pnpm --filter server fetch-duckdb-extensions`
node apps/server/scripts/seed-demo-project.ts   # add the sample project to a running DBober
                # (DBOBER_URL, DEMO_MYSQL_HOST, DEMO_MYSQL_PORT, DEMO_MYSQL_ROOT_PASSWORD)
pnpm typecheck
pnpm build      # the web UI into apps/web/dist, which the API serves
```

```
apps/server   Node 22 + Hono API, mysql2, tedious (Fabric SQL), the Azure Storage SDKs, DuckDB (Delta Lake), SQLite (node:sqlite) for DBober's own data, the klymbak agent
apps/web      Vue 3 + Vite UI: CodeMirror 6, Vue Flow + dagre, ECharts, @klymbak/vue
demo/         the sample "shop" schema for the demo MySQL, the sample project's model and report, and a
              demo Delta lake (demo/delta, made by generate.py)
docs/         the design system and the screenshots in this README
```

The server runs TypeScript directly with Node's type stripping, so there is no build step for it. Each connection type is one file in `apps/server/src/connections`: its name, icon, form, ways to sign in, and the check on what a client sends. The server and the web UI both read it. To add a type:

1. Add its kind to `ConnectionKind` in `types.ts`, its definition to `connections/`, and list it in `connections/index.ts`. The type picker, the form, the store, the API and the icons follow. If it has settings of its own, the type checker asks for their MCP schema in `connections/mcp-settings.ts`.
2. For a SQL database, write a service that implements `ReadEngine` and register it in `engines.ts`. An SQL dialect DBober doesn't know yet also needs its rules in `sql.ts` and `sql-guard.ts`.
3. Describe it to the assistant in `agent.ts`, and add tests.

The design tokens and component rules are in [docs/design-system.md](docs/design-system.md).

## License

Apache 2.0, see [LICENSE](LICENSE).
