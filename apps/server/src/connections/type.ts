import type { SqlDialect } from "../sql.ts";
import type { Connection, ConnectionInput, ConnectionKind } from "../types.ts";

/**
 * What DBober knows about one type of connection, in one place: how it is named and drawn, the
 * form that adds or edits it, and the check on what the form, the API or an MCP client sends.
 * The server and the web UI both load these files, so they must not import anything from Node.
 */
export interface ConnectionType {
  kind: ConnectionKind;
  label: string;
  /** "a MySQL", "an Azure Storage": the label with its article, for messages. */
  article: string;
  /** One line for the type picker: what it is for. */
  hint: string;
  /** Other words people search for it with. */
  keywords?: string;
  group: ConnectionGroup;
  /** An icon in the web UI's lib/icons.ts. */
  icon: "database" | "layers" | "warehouse" | "cloud";
  /** Null when the type has no SQL. */
  dialect: SqlDialect | null;
  /** Every connection of this type only reads. */
  readOnly: boolean;
  /** The schema a table name without one is looked up in, on engines where a "database" is a schema. */
  defaultSchema: string | null;
  /** The part of ConnectionInput with this type's own settings; the store keeps a column of that name. */
  settings: SettingsKey | null;
  /** Where a connection points, in a few words. */
  address(c: Connection): string;
  /** Checks what a client sent and fills in what may be left out. Throws a DbError that says what to correct. */
  parse(value: Record<string, unknown>): ConnectionInput;
  form: ConnectionForm;
}

export type ConnectionGroup = "Databases" | "Warehouses and lakes" | "Storage";

export type SettingsKey = "azure" | "delta" | "fabric";

// The form --------------------------------------------------------------------------

export type FormValues = Record<string, string | number | boolean>;

export interface FormContext {
  /** DBober runs in a container, where "localhost" is the container itself. */
  inDocker: boolean;
}

type Text = string | ((v: FormValues, ctx: FormContext) => string);

/** The key of the one secret a connection has. It is saved encrypted and never comes back to the form. */
export const SECRET = "password";

export interface FormField {
  key: string;
  label: string;
  /** "text" when omitted. */
  input?: "text" | "password" | "number" | "select" | "checkbox" | "textarea";
  options?: { value: string | number; label: string }[];
  hint?: Text;
  placeholder?: Text;
  /** Other fields have to be filled in. */
  optional?: boolean | ((v: FormValues) => boolean);
  /** The full width when omitted. */
  width?: "half" | "small" | "rest";
  mono?: boolean;
  /** Spaces at the ends count, as in a password. They are cut off otherwise. */
  verbatim?: boolean;
  show?: (v: FormValues) => boolean;
}

export interface FormNote {
  note: Text;
  show?: (v: FormValues) => boolean;
}

/** Settings few people change: one line that says what they are set to, and opens. Nothing in it may be required. */
export interface FormFold {
  fold: string;
  summary: (v: FormValues) => string;
  items: (FormField | FormNote)[];
  show?: (v: FormValues) => boolean;
}

export type FormItem = FormField | FormNote | FormFold;

export interface SignInMethod {
  /** Kept in the form's `auth`. */
  value: string;
  label: string;
  items: FormItem[];
}

export interface ConnectionForm {
  defaults(ctx: FormContext): FormValues;
  /** The form's values for a saved connection. */
  read(c: Connection): FormValues;
  /** "Where it is". */
  where: FormItem[];
  /** "Sign in": they can depend on where it is. */
  signIn(v: FormValues): SignInMethod[];
  /** The name used when the person gives none. */
  suggestName(v: FormValues): string;
  /** The connection's own settings. The name, colour, tags, secret and access are the dialog's. */
  write(v: FormValues): Pick<ConnectionInput, "host" | "port" | "user" | "ssl"> & Partial<ConnectionInput>;
  /** Fills the form from a pasted connection string or address; null when it is not one of this type's. */
  detect(text: string): { values: FormValues; summary: string } | null;
  /** Another type that suits what was filled in better, and what it can take over. Null when this one is right. */
  better?(v: FormValues): { kind: ConnectionKind; title: string; why: string; values: FormValues } | null;
  /** Fills the form with something to try DBober on. */
  sample?: { label: string; name: string; show: (ctx: FormContext) => boolean; values: (ctx: FormContext) => FormValues };
}

/** A form value as trimmed text, or undefined when it is empty. */
export function filled(v: FormValues, key: string): string | undefined {
  return String(v[key] ?? "").trim() || undefined;
}
