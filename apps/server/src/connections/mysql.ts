import { DbError } from "../errors.ts";
import { checkPort, commonSettings } from "./common.ts";
import { decode, firstOf, pairsIn } from "./pasted.ts";
import { filled, SECRET, type ConnectionType, type FormValues } from "./type.ts";

export const mysqlType: ConnectionType = {
  kind: "mysql",
  label: "MySQL",
  article: "a MySQL",
  hint: "MySQL or MariaDB server",
  group: "Databases",
  icon: "database",
  dialect: "mysql",
  readOnly: false,
  defaultSchema: null,
  settings: null,
  address: (c) => `${c.host}:${c.port}`,

  parse(v) {
    const name = String(v.name ?? "").trim();
    const host = String(v.host ?? "").trim();
    const user = String(v.user ?? "").trim();
    if (!name) throw new DbError("Give the connection a name.");
    if (!host) throw new DbError("Enter a host.");
    if (!user) throw new DbError("Enter a user name.");
    const port = checkPort(Number(v.port ?? 3306));
    const ssl = (v.ssl ?? {}) as Record<string, unknown>;
    return {
      ...commonSettings(v),
      kind: "mysql",
      name,
      host,
      port,
      user,
      database: v.database ? String(v.database).trim() : undefined,
      ssl: {
        enabled: Boolean(ssl.enabled),
        rejectUnauthorized: ssl.rejectUnauthorized === undefined ? true : Boolean(ssl.rejectUnauthorized),
        ca: ssl.ca ? String(ssl.ca) : undefined,
        allowPublicKeyRetrieval: Boolean(ssl.allowPublicKeyRetrieval),
      },
    };
  },

  form: {
    // In Docker, "localhost" is DBober's own container: a MySQL on this machine is host.docker.internal.
    defaults: (ctx) => ({ host: ctx.inDocker ? "host.docker.internal" : "localhost", port: 3306, user: "root", database: "", tls: false, verify: true, ca: "", publicKey: true }),
    read: (c) => ({
      host: c.host,
      port: c.port,
      user: c.user,
      database: c.database ?? "",
      tls: c.ssl.enabled,
      verify: c.ssl.rejectUnauthorized ?? true,
      ca: c.ssl.ca ?? "",
      publicKey: Boolean(c.ssl.allowPublicKeyRetrieval),
    }),
    where: [
      {
        key: "host",
        label: "Host",
        width: "rest",
        hint: (_, ctx) => (ctx.inDocker ? "DBober runs in Docker: a MySQL on this machine is host.docker.internal, not localhost." : "For a MySQL on this machine, use localhost."),
      },
      { key: "port", label: "Port", input: "number", width: "small" },
      { key: "database", label: "Default database", optional: true },
      {
        fold: "Encryption (TLS)",
        summary: (v) => (!v.tls ? "Off" : v.verify ? "On, certificate verified" : "On, certificate not verified"),
        items: [
          { key: "tls", label: "Connect with TLS", input: "checkbox" },
          { key: "verify", label: "Verify the server certificate", input: "checkbox", show: (v) => Boolean(v.tls) },
          { key: "ca", label: "CA certificate (PEM)", input: "textarea", optional: true, placeholder: "-----BEGIN CERTIFICATE-----", show: (v) => Boolean(v.tls) },
          { key: "publicKey", label: "Allow public key retrieval", input: "checkbox", hint: "Needed for MySQL 8 logins without TLS. Only use it on a network you trust." },
        ],
      },
    ],
    signIn: () => [
      {
        value: "password",
        label: "Password",
        items: [
          { key: "user", label: "User", width: "half" },
          { key: SECRET, label: "Password", input: "password", width: "half", optional: true, verbatim: true },
        ],
      },
    ],
    suggestName: (v) => `${filled(v, "user") ?? ""}@${filled(v, "host") ?? ""}`,
    write: (v) => ({
      host: filled(v, "host") ?? "",
      port: Number(v.port),
      user: filled(v, "user") ?? "",
      database: filled(v, "database"),
      ssl: { enabled: Boolean(v.tls), rejectUnauthorized: Boolean(v.verify), ca: filled(v, "ca"), allowPublicKeyRetrieval: Boolean(v.publicKey) },
    }),
    detect(input) {
      const found = fromUrl(input) ?? fromPairs(input);
      if (!found) return null;
      const { host, port, database, user } = found;
      const shown = String(host).includes(":") ? `[${host}]` : host;
      return {
        values: found,
        summary: [`${shown}${port ? `:${port}` : ""}`, database && `database ${database}`, user && `user ${user}`].filter(Boolean).join(", "),
      };
    },
  },
};

/** mysql://user:password@host:3306/database?ssl-mode=REQUIRED, also as JDBC and SQLAlchemy write it. */
function fromUrl(input: string): FormValues | null {
  const m = /^(?:jdbc:)?(?:mysql|mariadb)(?:\+\w+)?:\/\/(?:([^:@/]*)(?::([^/]*))?@)?(\[[^\]]+\]|[^:/?#\s]+)(?::(\d+))?(?:\/([^?#\s]*))?(?:\?([^#\s]*))?(?:#\S*)?$/i.exec(input);
  if (!m) return null;
  const options = new Map<string, string>();
  for (const part of (m[6] ?? "").split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) options.set(part.slice(0, eq).toLowerCase().replace(/[_-]/g, ""), decode(part.slice(eq + 1)));
  }
  return formValues({
    host: m[3]!.replace(/^\[|\]$/g, ""),
    port: m[4],
    database: decode(m[5] ?? ""),
    user: decode(m[1] ?? "") || options.get("user"),
    password: decode(m[2] ?? "") || options.get("password"),
    options,
  });
}

/** Server=host;Port=3306;Database=shop;Uid=app;Pwd=x */
function fromPairs(input: string): FormValues | null {
  const options = pairsIn(input);
  const host = firstOf(options, "server", "host", "datasource", "address");
  if (!host || !isMySql(options, host)) return null;
  return formValues({
    host,
    port: options.get("port"),
    database: firstOf(options, "database", "initialcatalog"),
    user: firstOf(options, "uid", "userid", "user", "username"),
    password: firstOf(options, "pwd", "password"),
    options,
  });
}

/** Other databases write such strings too, so one has to say it is MySQL's or look like nobody else's. */
function isMySql(options: Map<string, string>, host: string): boolean {
  const driver = firstOf(options, "driver", "provider");
  if (driver) return /mysql|mariadb/i.test(driver);
  if (options.get("port")) return options.get("port") === "3306" || /mysql|mariadb/i.test(host);
  return /mysql|mariadb/i.test(host) || (options.has("uid") && options.has("server") && !/[,\\]|^tcp:/i.test(host) && !["encrypt", "trustservercertificate", "authentication"].some((k) => options.has(k)));
}

function formValues(p: { host: string; port?: string; database?: string; user?: string; password?: string; options: Map<string, string> }): FormValues {
  const { options } = p;
  const values: FormValues = { host: p.host };
  if (p.port) values.port = Number(p.port);
  if (p.database) values.database = p.database;
  if (p.user) values.user = p.user;
  if (p.password) values[SECRET] = p.password;

  const mode = options.get("sslmode")?.toLowerCase().replace(/[_-]/g, "");
  const ssl = firstOf(options, "ssl", "usessl", "requiressl")?.toLowerCase();
  if (mode === "required" || mode === "require") Object.assign(values, { tls: true, verify: false });
  else if (mode?.startsWith("verify")) Object.assign(values, { tls: true, verify: true });
  else if (!mode && ssl && !["false", "0", "none"].includes(ssl)) {
    const unverified = options.get("verifyservercertificate")?.toLowerCase() === "false" || /"rejectunauthorized"\s*:\s*false/.test(ssl);
    Object.assign(values, { tls: true, verify: !unverified });
  }
  const publicKey = options.get("allowpublickeyretrieval")?.toLowerCase();
  if (publicKey) values.publicKey = publicKey === "true";
  return values;
}
