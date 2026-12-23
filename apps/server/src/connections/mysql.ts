import { DbError } from "../errors.ts";
import { checkPort, commonSettings } from "./common.ts";
import { filled, SECRET, type ConnectionType } from "./type.ts";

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
      const m = /^(?:jdbc:)?(?:mysql|mariadb):\/\/(?:([^:@/]*)(?::([^/]*))?@)?(\[[^\]]+\]|[^:/?#\s]+)(?::(\d+))?(?:\/([^?#\s]*))?(?:[?#]\S*)?$/i.exec(input);
      if (!m) return null;
      const [, user, password, host = "", port, database] = m;
      const values: Record<string, string | number> = { host: host.replace(/^\[|\]$/g, "") };
      if (port) values.port = Number(port);
      if (user) values.user = decode(user);
      if (password) values[SECRET] = decode(password);
      if (database) values.database = decode(database);
      return { values, summary: [`${host}${port ? `:${port}` : ""}`, database && `database ${decode(database)}`, user && `user ${decode(user)}`].filter(Boolean).join(", ") };
    },
  },
};

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
