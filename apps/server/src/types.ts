/** Types shared by the API and the web UI (imported there with `import type`). */

export type ConnectionColor = "none" | "green" | "blue" | "violet" | "amber" | "red";

export interface SslOptions {
  enabled: boolean;
  /** Verify the server certificate. */
  rejectUnauthorized?: boolean;
  /** PEM text of a CA certificate. */
  ca?: string;
  /**
   * Let the client fetch the server's RSA key for caching_sha2_password logins without TLS
   * (MySQL 8's default). Convenient on a trusted network, unsafe on an untrusted one.
   */
  allowPublicKeyRetrieval?: boolean;
}

/** What a saved connection talks to. */
export type ConnectionKind = "mysql" | "azure-storage" | "delta" | "fabric";

/** How DBober signs in to an Azure Storage account. */
export type AzureAuth = "connectionString" | "accountKey" | "sas" | "entra";

/**
 * Microsoft Entra ID credential types: `default` is DefaultAzureCredential (environment
 * variables, workload identity, managed identity, Azure CLI, ...).
 */
export type EntraMethod = "default" | "clientSecret" | "managedIdentity";

/**
 * Azure Storage settings. The secret (connection string, account key, SAS token or client
 * secret) travels in ConnectionInput.password and is stored encrypted like a MySQL password.
 */
export interface AzureStorageOptions {
  auth: AzureAuth;
  /** Needed for every method but a connection string. */
  accountName?: string;
  /** DNS suffix of the storage endpoints; "core.windows.net" unless set (sovereign clouds differ). */
  endpointSuffix?: string;
  entraMethod?: EntraMethod;
  tenantId?: string;
  /** App (client) id of a service principal, or of a user-assigned managed identity. */
  clientId?: string;
}

/** Where a Delta Lake lives. */
export type DeltaStorage = "local" | "s3" | "azure" | "gcs";

/**
 * How DBober signs in to the lake's storage. The secret (S3 secret access key, Azure connection
 * string, account key or client secret, GCS HMAC secret) travels in ConnectionInput.password.
 * - s3: "keys" (access key id + secret) or "anonymous" (public buckets)
 * - azure: "connectionString", "accountKey", "servicePrincipal", "credentialChain" (Azure CLI,
 *   managed identity, environment) or "anonymous"
 * - gcs: "hmac"
 */
export type DeltaAuth =
  | "none"
  | "keys"
  | "anonymous"
  | "connectionString"
  | "accountKey"
  | "servicePrincipal"
  | "credentialChain"
  | "hmac";

/** A Delta table listed by hand: shown as `schema.name` (schema "main" unless set). */
export interface DeltaTableRef {
  name: string;
  /** Full URI or path, or a path relative to the lake location. */
  path: string;
  schema?: string;
}

/** Delta Lake settings. Delta connections are always read-only. */
export interface DeltaLakeOptions {
  storage: DeltaStorage;
  /**
   * The lake root: a folder on the DBober machine, s3://bucket/prefix, gs://bucket/prefix,
   * az://container/prefix or abfss://container@account.dfs.core.windows.net/prefix.
   */
  location: string;
  /** Look for tables (folders with a _delta_log) under the location. Default true. */
  discover?: boolean;
  /** Folder levels below the location searched for tables, 0 to 3. Default 2. */
  depth?: number;
  tables?: DeltaTableRef[];
  auth: DeltaAuth;
  /** S3: region, e.g. eu-central-1. */
  region?: string;
  /** S3-compatible stores (MinIO, R2, ...): host[:port] of the endpoint. */
  endpoint?: string;
  /** S3: "path" for most S3-compatible stores, "vhost" (default) for AWS. */
  urlStyle?: "vhost" | "path";
  /** S3: false for a plain http endpoint. Default true. */
  useSsl?: boolean;
  /** S3 access key id, or GCS HMAC key id. */
  keyId?: string;
  /** Azure: storage account name (all methods but a connection string). */
  accountName?: string;
  tenantId?: string;
  clientId?: string;
}

/**
 * Microsoft Fabric over SQL (T-SQL on port 1433): a lakehouse's SQL analytics endpoint or a
 * warehouse. The server is ConnectionInput.host. Always read-only.
 */
export interface FabricOptions {
  /** The lakehouse or warehouse name. */
  database: string;
  /**
   * "credentialChain": the Azure CLI's sign-in in the desktop app; elsewhere environment
   * variables, managed identity, Azure CLI. "servicePrincipal": the client secret travels in
   * ConnectionInput.password. Fabric has no user names and passwords.
   */
  auth: "credentialChain" | "servicePrincipal";
  tenantId?: string;
  clientId?: string;
}

export interface ConnectionInput {
  /** "mysql" when omitted. */
  kind?: ConnectionKind;
  name: string;
  host: string;
  port: number;
  user: string;
  /** Omitted on update keeps the saved password; "" clears it. */
  password?: string;
  database?: string;
  color: ConnectionColor;
  /** Free-form labels; the sidebar groups connections by them. Omitted means none. */
  tags?: string[];
  readOnly: boolean;
  /** The assistants may read this connection (and so send what they read to the model provider). Default true. */
  assistant?: boolean;
  ssl: SslOptions;
  /** Set for Azure Storage connections. host, port and user are unused for them. */
  azure?: AzureStorageOptions;
  /** Set for Delta Lake connections. host, port and user are unused for them. */
  delta?: DeltaLakeOptions;
  /** Set for Fabric SQL connections. user is unused for them. */
  fabric?: FabricOptions;
}

/** A saved connection as the API returns it: never with its password. */
export interface Connection extends Omit<ConnectionInput, "password" | "kind" | "assistant" | "tags"> {
  kind: ConnectionKind;
  tags: string[];
  assistant: boolean;
  id: string;
  hasPassword: boolean;
  /** How many protection rules are active, and how many suggestions wait. */
  protectedCount: number;
  suggestedCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * What agents and reports get of a protected field: nothing, a***@x.cz or the last 4 characters,
 * only the year of a date, or the same code for the same value. Whole tables, containers, queues
 * and connections can only be hidden.
 */
export type ProtectionLevel = "hidden" | "partial" | "year" | "code";

/** "table" also stands for an Azure table. */
export type ProtectionScope = "connection" | "table" | "field" | "container" | "queue";

export interface ProtectionTarget {
  scope: ProtectionScope;
  /** The database or schema; "" for Azure Storage and whole connections. */
  database: string;
  /** The table, container or queue; "" for a whole connection. */
  item: string;
  /** "" unless scope is "field". */
  field: string;
}

export interface ProtectionRule extends ProtectionTarget {
  id: string;
  connectionId: string;
  level: ProtectionLevel;
  /** A suggestion does nothing until a person accepts it. */
  status: "active" | "suggested";
  /** Why, in the words of whoever suggested it. */
  reason: string;
  author: "person" | "assistant" | "mcp";
  createdAt: string;
}

/** A null level takes the rule away. */
export interface ProtectionChange extends ProtectionTarget {
  level: ProtectionLevel | null;
}

/** A field whose name looks like it holds personal or secret data. */
export interface SensitiveField extends ProtectionTarget {
  level: ProtectionLevel;
  reason: string;
}

/** MySQL: the second sign-in agents and reports read with. */
export interface AgentSignIn {
  user: string | null;
  hasPassword: boolean;
  /** When the last test proved that MySQL refuses every hidden field, for the rules as they are now. */
  provenAt: string | null;
}

export interface ProtectionState {
  rules: ProtectionRule[];
  /** "database": MySQL itself refuses hidden fields. "dbober": DBober checks each query. */
  enforcement: "database" | "dbober";
  signIn: AgentSignIn | null;
}

/** What a set of rules does to a report's widget. "partial": the widget loads without the field, or with masked values. */
export type WidgetEffect = "blocked" | "partial";

export interface ProtectedChat {
  id: string;
  title: string;
  /** Null for a chat with the main assistant. */
  projectId: string | null;
}

export interface ProtectionImpact {
  reports: { id: string; title: string; projectId: string; project: string; widgets: { id: string; title: string; effect: WidgetEffect; fields: string[] }[] }[];
  queries: { id: string; title: string; projectId: string; project: string; effect: WidgetEffect; fields: string[] }[];
  /** Text a person may want to read through, because it names the field and could quote values. */
  mentions: { kind: "saved query" | "knowledge" | "semantic model"; id: string; title: string; projectId: string | null }[];
  /** Saved chats that worked with the data, and may hold values from before. */
  conversations: ProtectedChat[];
}

/** Which reports have widgets that can't load, for the marks in lists. */
export interface BlockedReport {
  reportId: string;
  widgets: { id: string; title: string; fields: string[] }[];
}

/** The outcome of checking the agents' own MySQL sign-in. */
export interface SignInTest {
  ok: boolean;
  /** Protected things this sign-in can still read. */
  readable: string[];
  /** Rules for things that are not there any more. */
  missing: string[];
  message: string;
}

/** What the rules did to a result. */
export interface ProtectionNote {
  /** Left out of the result: "customers.email". */
  hidden: string[];
  masked: { field: string; level: ProtectionLevel }[];
}

export interface ColumnInfo {
  /** Set for agents and in drafts, when a rule covers the field. */
  protected?: ProtectionLevel;
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  key: "PRI" | "UNI" | "MUL" | "";
  extra: string;
  comment: string;
  position: number;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  columns: string[];
  type: string;
}

export interface ForeignKey {
  name: string;
  table: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
  onUpdate: string;
  onDelete: string;
}

export interface TableSummary {
  /** Set for agents when the whole table is hidden from them. */
  protected?: boolean;
  name: string;
  type: "table" | "view";
  engine: string | null;
  rows: number | null;
  dataBytes: number | null;
  comment: string;
}

export interface TableDetails extends TableSummary {
  schema: string;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKey[];
  /** Foreign keys in other tables that point at this one. */
  referencedBy: ForeignKey[];
  primaryKey: string[];
  ddl: string;
  /** Set for Delta tables. */
  delta?: DeltaTableInfo;
  /** What not to trust in this table's values. */
  warnings?: string[];
}

export interface Relations {
  schema: string;
  tables: { name: string; type: "table" | "view"; columns: Pick<ColumnInfo, "name" | "type" | "key" | "nullable" | "protected">[]; protected?: boolean }[];
  foreignKeys: ForeignKey[];
}

export interface ResultField {
  name: string;
  type: string;
  table?: string;
  /** Set for table data: whether the column accepts NULL. */
  nullable?: boolean;
  /** Set for reports: the values are masked. */
  masked?: ProtectionLevel;
}

export interface ResultSet {
  /** A SELECT-like result. */
  fields?: ResultField[];
  rows?: unknown[][];
  /** True when more rows existed than were returned. */
  truncated?: boolean;
  /** An INSERT/UPDATE/DDL result. */
  affectedRows?: number;
  insertId?: number;
  info?: string;
}

export interface QueryResult {
  results: ResultSet[];
  durationMs: number;
  /** Why values in the results may be wrong. */
  warnings?: string[];
  /** Set for agents and reports when protected tables were read. */
  protection?: ProtectionNote;
}

export interface QueryError {
  /** With code "protected": what the query may not use, e.g. "shop.customers.email". */
  protectedTargets?: string[];
  error: string;
  code?: string;
  sqlState?: string;
  position?: number;
}

export interface RowsPage {
  fields: ResultField[];
  rows: unknown[][];
  total: number | null;
  /** The total was not known yet: ask for it with the table's rows/count endpoint. */
  countLater?: boolean;
  primaryKey: string[];
  sql: string;
}

export interface RowsQuery {
  /** Delta Lake time travel: read the table as of this version, or as of this time (ISO 8601). */
  asOf?: { version?: number; timestamp?: string };
  offset?: number;
  limit?: number;
  orderBy?: string;
  orderDir?: "asc" | "desc";
  /** Simple column filters, ANDed. */
  filters?: { column: string; op: FilterOp; value?: string }[];
}

export type FilterOp = "=" | "!=" | "<" | ">" | "<=" | ">=" | "like" | "not like" | "is null" | "is not null";

/** A change to one row, addressed by its primary key. */
export type RowChange =
  | { kind: "update"; key: Record<string, unknown>; values: Record<string, unknown> }
  | { kind: "insert"; values: Record<string, unknown> }
  | { kind: "delete"; key: Record<string, unknown> };

export interface HistoryEntry {
  id: number;
  connectionId: string;
  database: string | null;
  sql: string;
  durationMs: number | null;
  rows: number | null;
  error: string | null;
  createdAt: string;
}

export interface SavedQuery {
  id: string;
  connectionId: string | null;
  name: string;
  sql: string;
  createdAt: string;
  updatedAt: string;
}

export type LogLevel = "info" | "warn" | "error";

/**
 * - "slow": a query or call over the limit. "failed": one that failed, with a message shown.
 * - "stopped": a query someone stopped, or a count nobody waited for.
 * - "exception": a bug or crash. "silent": an error DBober worked around without saying so.
 * - "ui": an error in the page. "server": what the server printed.
 */
export type LogKind = "slow" | "failed" | "stopped" | "exception" | "silent" | "ui" | "server";

/** One event in DBober's log. Values and credentials are masked before it is written. */
export interface LogEntry {
  at: string;
  level: LogLevel;
  kind: LogKind;
  message: string;
  code?: string;
  /** The request it happened in, or the assistant. */
  source?: string;
  connection?: string;
  action?: string;
  sql?: string;
  durationMs?: number;
  rows?: number;
  stack?: string;
}

export interface LogsPage {
  /** The latest events, newest first. */
  entries: LogEntry[];
  /** How many there are on disk; the export has them all. */
  total: number;
  slowMs: number;
}

export interface AppInfo {
  version: string;
  authRequired: boolean;
  /** "token": a generated access token from the log; "password": DBOBER_PASSWORD; "off": no sign-in. */
  authMode: "password" | "token" | "off";
  authenticated: boolean;
  aiConfigured: boolean;
  /** DBober runs in a container, so "localhost" means the container itself. */
  inDocker: boolean;
  /** Running inside the desktop app. */
  desktop: boolean;
}

/** A model provider's API key, as the AI models dialog shows it. The key itself never leaves the server. */
export interface AiKeyStatus {
  id: string;
  name: string;
  env: string;
  /** Where to create a key. */
  url: string;
  /** "environment": set where DBober was started, read-only here. "saved": saved from the dialog. */
  source: "environment" | "saved" | null;
  /** The key's last four characters. */
  hint: string | null;
}

/** The MCP server's settings and state, as its dialog shows them. The token itself is shown once, when it is made. */
export interface McpStatus {
  enabled: boolean;
  /** Clients may add, change and delete connections, projects, semantic models, knowledge and reports. */
  manage: boolean;
  /** Clients may change data and schema in databases and storage accounts that are not read-only. */
  writeData: boolean;
  /** Where clients connect. Null: /mcp on the address the UI is open at. */
  url: string | null;
  /** Desktop app: the localhost port the MCP server listens on. Null when it shares DBober's own port. */
  port: number | null;
  hasToken: boolean;
  /** The client that connected or called last, since DBober started. */
  lastClient: string | null;
  lastUsedAt: string | null;
  /** Why the MCP server is on but not listening, such as a port that is taken. */
  error: string | null;
}

export type ColumnDraft = {
  name: string;
  type: string;
  nullable: boolean;
  default?: string | null;
  autoIncrement?: boolean;
  comment?: string;
};

/** Structure edits are turned into DDL on the server and previewed before they run. */
export type StructureChange =
  | { kind: "createTable"; table: string; columns: ColumnDraft[]; primaryKey: string[]; engine?: string; comment?: string }
  | { kind: "dropTable"; table: string }
  | { kind: "truncateTable"; table: string }
  | { kind: "renameTable"; table: string; to: string }
  | { kind: "addColumn"; table: string; column: ColumnDraft; after?: string | null }
  | { kind: "modifyColumn"; table: string; column: string; to: ColumnDraft }
  | { kind: "dropColumn"; table: string; column: string }
  | { kind: "addIndex"; table: string; name: string; columns: string[]; unique: boolean }
  | { kind: "dropIndex"; table: string; name: string }
  | {
      kind: "addForeignKey";
      table: string;
      name: string;
      columns: string[];
      refTable: string;
      refColumns: string[];
      onDelete?: string;
      onUpdate?: string;
    }
  | { kind: "dropForeignKey"; table: string; name: string };

export interface ConnectionTestResult {
  /** Server version for MySQL; account name for Azure Storage. */
  version: string;
  latencyMs: number;
  /** A sentence for the connection dialog. */
  summary: string;
  /** Azure: services that answered with an error (others worked). */
  warnings?: string[];
}

// Delta Lake -------------------------------------------------------------------------

/** One commit from a Delta table's transaction log. */
export interface DeltaCommit {
  version: number;
  /** ISO 8601. */
  timestamp: string | null;
  operation: string | null;
  parameters: Record<string, unknown>;
  metrics: Record<string, unknown>;
  /** Writer, e.g. "delta-rs.0.25" or "Apache-Spark/3.5 Delta-Lake/3.2". */
  engine: string | null;
  user: string | null;
}

export interface DeltaHistory {
  commits: DeltaCommit[];
  /** True when the log holds more commits than were read. */
  more: boolean;
  /** Oldest version still in the JSON log (older ones were cleaned up after a checkpoint). */
  oldestAvailable: number | null;
}

/** What TableDetails.delta holds for a Delta table. */
export interface DeltaTableInfo {
  path: string;
  version: number | null;
  partitionColumns: string[];
  description: string | null;
  properties: Record<string, string>;
  minReaderVersion: number | null;
  minWriterVersion: number | null;
  readerFeatures: string[];
  writerFeatures: string[];
  files: number | null;
  createdAt: string | null;
  lastCommitAt: string | null;
}

// Azure Storage ----------------------------------------------------------------------

export type ListOrError<T> = T[] | { error: string };

export interface AzureResources {
  account: string;
  tables: ListOrError<string>;
  containers: ListOrError<string>;
  queues: ListOrError<string>;
}

/** Entity property types of Azure Table storage (Edm.*). */
export type EdmType = "String" | "Int32" | "Int64" | "Double" | "Boolean" | "DateTime" | "Guid" | "Binary";

/** A property value as text, exactly as the service sent it (Binary is base64). */
export interface EntityProperty {
  type: EdmType;
  value: string;
}

export interface AzureEntity {
  partitionKey: string;
  rowKey: string;
  timestamp?: string;
  etag?: string;
  properties: Record<string, EntityProperty>;
}

/** An OData filter that worked on an Azure table, newest use first in lists. */
export interface FilterHistoryEntry {
  filter: string;
  usedAt: string;
}

export interface EntityQuery {
  /** OData filter, e.g. PartitionKey eq 'a' and Age gt 30. */
  filter?: string;
  select?: string[];
  /** Page size, 1 to 1000. */
  top?: number;
  continuationToken?: string;
}

export interface EntitiesPage {
  entities: AzureEntity[];
  /** Property names seen on this page, with the first type seen for each. */
  columns: { name: string; type: EdmType }[];
  continuationToken?: string;
}

export type EntityChange =
  | { kind: "insert"; entity: Omit<AzureEntity, "timestamp" | "etag"> }
  /** Replace overwrites the whole entity; merge keeps properties that are not sent. */
  | { kind: "update"; entity: Omit<AzureEntity, "timestamp">; mode: "replace" | "merge" }
  | { kind: "upsert"; entity: Omit<AzureEntity, "timestamp" | "etag">; mode: "replace" | "merge" }
  | { kind: "delete"; partitionKey: string; rowKey: string; etag?: string };

export interface BlobInfo {
  name: string;
  size: number | null;
  contentType: string | null;
  lastModified: string | null;
  accessTier: string | null;
  blobType: string | null;
}

export interface BlobList {
  /** "Folders": name prefixes ending in "/". */
  prefixes: string[];
  blobs: BlobInfo[];
  continuationToken?: string;
}

export interface BlobDetails extends BlobInfo {
  etag: string | null;
  contentMd5: string | null;
  contentEncoding: string | null;
  createdOn: string | null;
  metadata: Record<string, string>;
  url: string;
}

export interface BlobText {
  text: string;
  /** True when the blob is longer than what was read. */
  truncated: boolean;
  size: number | null;
  contentType: string | null;
}

export interface QueueInfo {
  name: string;
  approximateMessagesCount: number | null;
  metadata: Record<string, string>;
}

export interface QueueMessage {
  messageId: string;
  insertedOn: string | null;
  expiresOn: string | null;
  dequeueCount: number;
  /** The message text as stored. */
  messageText: string;
  /** The text decoded from base64, when it was valid base64 of UTF-8 text. */
  decoded?: string;
}

// Projects, semantic models and reports ----------------------------------------------

export interface ProjectConnection {
  connectionId: string;
  /** Short name used in the semantic model and in report queries, e.g. "shop". Unique in a project. */
  alias: string;
  /** Default database (schema) for MySQL connections. */
  database: string | null;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  color: ConnectionColor;
  connections: ProjectConnection[];
  /** Latest semantic model version number, 0 when there is none. */
  modelVersion: number;
  reportCount: number;
  /** Approved knowledge items. */
  knowledgeCount: number;
  /** Knowledge drafts waiting for review (mostly proposed by the assistant). */
  knowledgeDrafts: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectInput {
  name: string;
  description?: string;
  color?: ConnectionColor;
  connections?: ProjectConnection[];
}

/** A problem in a semantic model. line/column are 1-based when known. */
export interface ModelProblem {
  severity: "error" | "warning";
  message: string;
  path: string;
  line?: number;
  column?: number;
}

/** A table picked for a model draft. */
export interface DraftTable {
  /** Project alias. */
  connection: string;
  /** Null for Azure tables. */
  database: string | null;
  table: string;
}

/** The tables of one project connection a draft can describe. */
export interface DraftSource {
  connection: string;
  kind: ConnectionKind;
  /** `entity`: the entity of the current model that already uses the table. */
  tables: { name: string; database: string | null; rows: number | null; entity: string | null }[];
  /** Why the tables could not be listed. */
  error?: string;
}

export interface ModelVersionSummary {
  version: number;
  message: string;
  valid: boolean;
  errorCount: number;
  createdAt: string;
}

export interface ModelVersion extends ModelVersionSummary {
  projectId: string;
  yaml: string;
  problems: ModelProblem[];
}

export type ValueFormatName = "number" | "integer" | "currency" | "percent" | "text" | "date";

export type AzureAgg = "count" | "count_distinct" | "sum" | "avg" | "min" | "max";

/** One aggregate over an Azure table: count needs no property. */
export interface AzureMeasure {
  /** Output column name. */
  name: string;
  agg: AzureAgg;
  property?: string;
}

/**
 * A query on a project connection. MySQL connections take `sql`; Azure Storage connections take
 * `table` plus an optional OData `filter`, and either `groupBy`/`measures` (aggregated in DBober)
 * or `select` (plain entities).
 */
export interface ReportQuery {
  /** Project connection alias (or connection id). */
  connection: string;
  database?: string;
  /** One read-only statement. {{param}} placeholders are filled from report parameters. */
  sql?: string;
  /** Azure: the table. */
  table?: string;
  /** Azure: an OData filter run by the service, e.g. PartitionKey eq 'eu'. {{param}} placeholders are filled as OData literals. */
  filter?: string;
  /** Azure: properties to group by. "LastSeen:day" buckets a DateTime by hour, day, week, month or year. */
  groupBy?: string[];
  /** Azure: aggregates per group (or over everything when groupBy is empty). */
  measures?: AzureMeasure[];
  /** Azure: properties to return when there are no measures (PartitionKey, RowKey and Timestamp work too). */
  select?: string[];
  /** Azure: "column" or "column desc". */
  orderBy?: string;
  /** Azure: rows to return after grouping and sorting. */
  limit?: number;
}

export interface ReportParam {
  name: string;
  label?: string;
  type: "date" | "text" | "number" | "select";
  default?: string;
  options?: string[];
}

interface WidgetBase {
  id: string;
  title?: string;
  /** Grid columns out of 12. */
  width?: number;
  query?: ReportQuery;
  /** Knowledge items (rules, definitions, caveats) the widget relies on. */
  basedOn?: string[];
  /** The verified query (a knowledge item id) this widget's query comes from. */
  verifiedQuery?: string;
}

export interface TextWidget extends WidgetBase {
  type: "text";
  /** Markdown. {{column}} placeholders take values from the first row of the query, if any. */
  markdown: string;
}

export interface KpiWidget extends WidgetBase {
  type: "kpi";
  query: ReportQuery;
  /** Column with the value; the first column when omitted. */
  value?: string;
  /** Column with a value to compare against (e.g. last period). */
  compare?: string;
  compareLabel?: string;
  format?: ValueFormatName;
  currency?: string;
  /** True when a lower value is better (refunds, churn). */
  invert?: boolean;
}

export interface ChartWidget extends WidgetBase {
  type: "chart";
  query: ReportQuery;
  kind: "line" | "bar" | "area" | "pie" | "donut";
  /** Category or time column. */
  x: string;
  /** One or more numeric columns. */
  y: string[];
  /** Long-format data: a column whose values become series (with a single y). */
  series?: string;
  stacked?: boolean;
  horizontal?: boolean;
  format?: ValueFormatName;
  currency?: string;
}

export interface TableWidget extends WidgetBase {
  type: "table";
  query: ReportQuery;
  pageSize?: number;
}

export type ReportWidget = TextWidget | KpiWidget | ChartWidget | TableWidget;

export interface ReportSpec {
  title: string;
  description?: string;
  params?: ReportParam[];
  widgets: ReportWidget[];
}

export interface Report {
  id: string;
  projectId: string;
  version: number;
  spec: ReportSpec;
  /** The conversation that created it, if any. */
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReportVersionSummary {
  version: number;
  message: string;
  createdAt: string;
}

export interface WidgetData {
  fields: ResultField[];
  rows: unknown[][];
  truncated: boolean;
  durationMs: number;
  /** What ran: the SQL, or a description of the Azure table query. */
  sql: string;
  /** Azure: entities read to compute the result. */
  scanned?: number;
  /** Azure: true when the scan stopped at the entity limit, so aggregates cover only part of the table. */
  partial?: boolean;
  /** Why values may be wrong. */
  warnings?: string[];
  protection?: ProtectionNote;
}

export interface ConversationMeta {
  sessionId: string;
  projectId: string;
  modelVersion: number | null;
  createdAt: string;
}

// Knowledge ---------------------------------------------------------------------------------

export type KnowledgeKind = "rule" | "definition" | "caveat" | "query" | "note";
export type KnowledgeStatus = "draft" | "approved" | "archived";

/**
 * A rule's check: queries on these entities' tables should contain this text (e.g. a filter).
 * With `when`, only queries that also contain that text are checked (e.g. ones that sum `total`).
 */
export interface KnowledgeEnforce {
  entities: string[];
  contains: string;
  when?: string;
}

export interface KnowledgeInput {
  kind: KnowledgeKind;
  title: string;
  /** Markdown. For a verified query, the question it answers. */
  body: string;
  tags?: string[];
  /** Concept names from the semantic model. */
  concepts?: string[];
  /** Entity names from the semantic model. */
  entities?: string[];
  status?: KnowledgeStatus;
  /** Pinned rules and caveats go into every conversation. */
  pinned?: boolean;
  /** Verified queries: the query and the parameters its placeholders use. */
  query?: ReportQuery;
  params?: ReportParam[];
  /** Rules: what a query must contain when it reads these entities. */
  enforce?: KnowledgeEnforce;
}

export interface KnowledgeItem extends Required<Pick<KnowledgeInput, "kind" | "title" | "body" | "tags" | "concepts" | "entities" | "status" | "pinned">> {
  id: string;
  projectId: string;
  query?: ReportQuery;
  params?: ReportParam[];
  enforce?: KnowledgeEnforce;
  author: "person" | "assistant";
  /** The conversation that proposed it. */
  sessionId: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeRevision {
  revision: number;
  note: string;
  item: KnowledgeItem;
  changedAt: string;
}

export interface KnowledgeHit {
  item: KnowledgeItem;
  /** A short excerpt of the body; matched words sit between \u0001 and \u0002. */
  snippet: string;
}
