import type { AzureEntity, EdmType } from "./api.ts";

/**
 * The OData filters Azure Tables understands: a parser that explains mistakes, suggestions for the
 * filter line, and the simple conditions (property, operator, value) the filter rows edit.
 */

export type CompareOp = "eq" | "ne" | "gt" | "ge" | "lt" | "le";
export type ConditionOp = CompareOp | "startsWith" | "empty" | "notEmpty";

/** A property seen in the loaded entities, with every type and a few of the values it had. */
export interface FilterProperty {
  name: string;
  types: EdmType[];
  values: string[];
}

export interface Condition {
  property: string;
  type: EdmType;
  op: ConditionOp;
  /** The bare value: no quotes, no datetime'...' around it. */
  value: string;
}

export interface FilterProblem {
  from: number;
  to: number;
  severity: "error" | "warning" | "info";
  message: string;
  /** The text just stops too early, as it does while someone types. */
  unfinished?: boolean;
  fix?: { from: number; to: number; insert: string };
}

export interface Literal {
  type: EdmType;
  value: string;
}

export interface Comparison {
  kind: "compare";
  property: string;
  op: CompareOp;
  literal: Literal;
  /** Where the property and the literal stand in the text. */
  at: { property: [number, number]; literal: [number, number] };
}

export type FilterNode = Comparison | { kind: "not"; item: FilterNode } | { kind: "and" | "or"; items: FilterNode[]; grouped?: boolean };

export interface ParsedFilter {
  /** Null when the text is empty or has a syntax error. */
  node: FilterNode | null;
  problems: FilterProblem[];
}

const COMPARE_OPS: CompareOp[] = ["eq", "ne", "gt", "ge", "lt", "le"];
const FLIPPED: Record<CompareOp, CompareOp> = { eq: "eq", ne: "ne", gt: "lt", ge: "le", lt: "gt", le: "ge" };
/** What people type out of habit, and what Azure Tables calls it. */
const OP_ALIASES: Record<string, CompareOp> = { "=": "eq", "==": "eq", "===": "eq", is: "eq", equals: "eq", "!=": "ne", "<>": "ne", ">": "gt", ">=": "ge", "<": "lt", "<=": "le" };
const JOIN_ALIASES: Record<string, "and" | "or"> = { "&&": "and", "&": "and", "||": "or", "|": "or" };
/** The service refuses filters with more comparisons than this. */
const MAX_COMPARISONS = 15;

const INT = /^-?\d+$/;
const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?)?$/;

export const isNumeric = (t: EdmType) => t === "Int32" || t === "Int64" || t === "Double";
const family = (t: EdmType) => (isNumeric(t) ? "number" : t);

/** The type to write values in when a property was seen with several (whole Doubles arrive as Int32). */
export function mainType(p: FilterProperty | undefined): EdmType {
  const types = p?.types ?? [];
  const first = types[0] ?? "String";
  if (!isNumeric(first)) return first;
  return types.includes("Double") ? "Double" : types.includes("Int64") ? "Int64" : "Int32";
}

const KEYS: FilterProperty[] = [
  { name: "PartitionKey", types: ["String"], values: [] },
  { name: "RowKey", types: ["String"], values: [] },
  { name: "Timestamp", types: ["DateTime"], values: [] },
];

/** Adds what these entities show to the properties already known (tables have no schema to ask for). */
export function learnProperties(known: FilterProperty[], entities: AzureEntity[], maxValues = 50): FilterProperty[] {
  const all = new Map((known.length ? known : KEYS).map((p) => [p.name, { ...p, types: [...p.types], values: [...p.values] }]));
  const values = new Map([...all.values()].map((p) => [p.name, new Set(p.values)]));
  const add = (name: string, type: EdmType, value: string) => {
    let p = all.get(name);
    if (!p) {
      all.set(name, (p = { name, types: [], values: [] }));
      values.set(name, new Set());
    }
    if (!p.types.includes(type)) p.types.push(type);
    const seen = values.get(name)!;
    if (seen.size < maxValues && value !== "" && value.length <= 80 && type !== "Binary") seen.add(value);
  };
  for (const e of entities) {
    add("PartitionKey", "String", e.partitionKey);
    add("RowKey", "String", e.rowKey);
    for (const [name, p] of Object.entries(e.properties)) add(name, p.type, p.value);
  }
  return [...all.values()].map((p) => ({ ...p, values: [...values.get(p.name)!] }));
}

// Literals -------------------------------------------------------------------------------

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** The value as the service wants it written for this type, or null if it isn't one. */
export function toLiteral(type: EdmType, value: string): string | null {
  const v = value.trim();
  switch (type) {
    case "String":
      return quote(value);
    case "Boolean":
      return v === "true" || v === "false" ? v : null;
    case "Int32":
    case "Int64":
    case "Double":
      if (!NUMBER.test(v)) return null;
      if (!INT.test(v)) return v;
      if (type === "Double") return `${v}.0`;
      return type === "Int64" || Math.abs(Number(v)) > 2_147_483_647 ? `${v}L` : v;
    case "DateTime": {
      const d = DATE.test(v) && !Number.isNaN(Date.parse(v)) ? /^([^T]+)(?:T(\d\d:\d\d)(:[\d.]+)?(.*))?$/.exec(v) : null;
      return d && `datetime'${d[1]}T${d[2] ?? "00:00"}${d[3] ?? ":00"}${d[4] || "Z"}'`;
    }
    case "Guid":
      return GUID.test(v) ? `guid'${v}'` : null;
    case "Binary":
      return /^([0-9a-f]{2})*$/i.test(v) ? `X'${v}'` : null;
  }
}

/** The first text after every text that starts with `prefix`, or null if there is none. */
export function afterPrefix(prefix: string): string | null {
  const chars = [...prefix];
  while (chars.length) {
    let code = chars.pop()!.codePointAt(0)! + 1;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xe000;
    if (code <= 0x10ffff) return chars.join("") + String.fromCodePoint(code);
  }
  return null;
}

/** Azure Tables has no startswith; a range over the text does the same. */
function startsWithRange(property: string, prefix: string): string {
  const end = afterPrefix(prefix);
  return `${property} ge ${quote(prefix)}${end == null ? "" : ` and ${property} lt ${quote(end)}`}`;
}

// Parsing --------------------------------------------------------------------------------

interface Token {
  kind: "word" | "string" | "number" | "date" | "guid" | "(" | ")" | "," | "symbol";
  text: string;
  from: number;
  to: number;
  /** For strings: datetime, guid, X or binary in front of the quote. */
  prefix?: string;
  /** For strings: what is between the quotes, unescaped. */
  value?: string;
  open?: boolean;
}

const WORD = /[\p{L}_][\p{L}\p{N}_]*/uy;
const TOKENS: [Token["kind"], RegExp][] = [
  ["guid", /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\p{L}\p{N}_-])/iuy],
  ["date", /\d{4}-\d\d-\d\d(T[\d:.]+(Z|[+-]\d\d:\d\d)?)?/y],
  ["number", /-?\d+(\.\d+)?([eE][+-]?\d+)?[LlDdFfMm]?(?![\p{L}\p{N}_])/uy],
  ["word", WORD],
  ["symbol", /[=!<>&|]+|"[^"]*"?|[^\s()']+?(?=[\s()'"=!<>&|,]|$)/y],
];

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "(" || c === ")" || c === ",") {
      out.push({ kind: c, text: c, from: i, to: ++i });
      continue;
    }
    const head = /(?:datetime|guid|binary|x)?'/iy;
    head.lastIndex = i;
    const quoted = head.exec(text);
    if (quoted) {
      let end = i + quoted[0].length;
      let value = "";
      let open = true;
      while (end < text.length) {
        if (text[end] !== "'") value += text[end++];
        else if (text[end + 1] === "'") {
          value += "'";
          end += 2;
        } else {
          end++;
          open = false;
          break;
        }
      }
      out.push({ kind: "string", text: text.slice(i, end), from: i, to: end, prefix: quoted[0].slice(0, -1).toLowerCase(), value, open });
      i = end;
      continue;
    }
    for (const [kind, re] of TOKENS) {
      re.lastIndex = i;
      const m = re.exec(text);
      if (!m) continue;
      out.push({ kind, text: m[0], from: i, to: i + m[0].length });
      i += m[0].length;
      break;
    }
  }
  return out;
}

class Stop extends Error {}

function literalOf(t: Token): Literal | null {
  if (t.kind === "number") {
    if (/l$/i.test(t.text)) return { type: "Int64", value: t.text.slice(0, -1) };
    const value = t.text.replace(/[dfm]$/i, "");
    return { type: INT.test(value) && value === t.text ? "Int32" : "Double", value };
  }
  if (t.kind === "word" && (t.text === "true" || t.text === "false")) return { type: "Boolean", value: t.text };
  if (t.kind !== "string") return null;
  const type: EdmType = t.prefix === "datetime" ? "DateTime" : t.prefix === "guid" ? "Guid" : t.prefix ? "Binary" : "String";
  return { type, value: t.value! };
}

/** Reads a filter; `known` adds warnings about property names and value types. */
export function parseFilter(text: string, known: FilterProperty[] = []): ParsedFilter {
  const tokens = tokenize(text);
  const problems: FilterProblem[] = [];
  const comparisons: Comparison[] = [];
  let i = 0;
  if (!tokens.length) return { node: null, problems };

  const fail = (t: Token | undefined, message: string, fix?: string | FilterProblem["fix"], unfinished = !t): never => {
    const at = t ?? { from: text.trimEnd().length, to: text.length };
    problems.push({
      from: at.from,
      to: at.to,
      severity: "error",
      message,
      ...(unfinished ? { unfinished } : {}),
      ...(fix == null ? {} : { fix: typeof fix === "string" ? { from: at.from, to: at.to, insert: fix } : fix }),
    });
    throw new Stop();
  };
  const lower = (t: Token) => {
    if (t.text !== t.text.toLowerCase())
      problems.push({ from: t.from, to: t.to, severity: "warning", message: `Azure Tables writes "${t.text.toLowerCase()}" in lower case.`, fix: { from: t.from, to: t.to, insert: t.text.toLowerCase() } });
    return t.text.toLowerCase();
  };
  const isWord = (t: Token | undefined, ...words: string[]) => t?.kind === "word" && words.includes(t.text.toLowerCase());

  function join(kind: "and" | "or", next: () => FilterNode): FilterNode {
    const items = [next()];
    for (;;) {
      const t = tokens[i];
      const alias = t?.kind === "symbol" ? JOIN_ALIASES[t.text] : undefined;
      if (alias) fail(t, `Write "${alias}" instead of "${t!.text}".`, alias);
      if (!isWord(t, kind)) break;
      lower(t!);
      i++;
      items.push(next());
    }
    return items.length === 1 ? items[0]! : { kind, items };
  }
  const or = (): FilterNode => join("or", () => join("and", unary));

  function unary(): FilterNode {
    const t = tokens[i];
    if (isWord(t, "not") && !isOperator(tokens[i + 1])) {
      lower(t!);
      i++;
      return { kind: "not", item: unary() };
    }
    if (t?.kind === "(") {
      i++;
      const node = or();
      const end = tokens[i];
      if (end?.kind !== ")") {
        if (end) unexpected(end);
        fail(undefined, "A closing parenthesis is missing.", { from: text.trimEnd().length, to: text.trimEnd().length, insert: ")" });
      }
      i++;
      return node.kind === "and" || node.kind === "or" ? { ...node, grouped: true } : node;
    }
    return comparison();
  }

  function unexpected(t: Token): never {
    if (t.kind === ")") return fail(t, "This closing parenthesis has no opening one.", "");
    return fail(t, `Expected "and" or "or" before "${t.text}".`);
  }

  function isOperator(t: Token | undefined) {
    return isWord(t, ...COMPARE_OPS) || (t != null && t.text in OP_ALIASES);
  }

  function comparison(): FilterNode {
    const left = tokens[i];
    if (!left) fail(undefined, i ? "The filter stops here: add another condition." : "Start with a property name.");
    const t = left!;
    if (t.kind === "word" && tokens[i + 1]?.kind === "(") textFunction(t);
    const flipped = literalOf(t);
    if (flipped) {
      checkClosed(t);
      i++;
      const op = operator(t);
      const p = tokens[i];
      if (p?.kind !== "word") fail(p, "Expected a property name here.");
      i++;
      return compare(p!, FLIPPED[op], flipped, t);
    }
    if (t.kind === "symbol" && /^"/.test(t.text)) fail(t, "Property names go without quotes.", t.text.replaceAll('"', ""));
    if (t.kind !== "word") fail(t, `Expected a property name, not "${t.text}".`);
    i++;
    const next = tokens[i];
    // A Boolean property can stand on its own.
    if (next && (next.kind === ")" || isWord(next, "and", "or") || JOIN_ALIASES[next.text])) return bare(t);
    if (!next && known.find((p) => p.name === t.text)?.types.includes("Boolean")) return bare(t);
    const op = operator(t);
    return compare(t, op, literal(t, op), tokens[i - 1]!);
  }

  const bare = (t: Token) => compare(t, "eq", { type: "Boolean", value: "true" }, t);

  function compare(p: Token, op: CompareOp, value: Literal, at: Token): Comparison {
    const c: Comparison = { kind: "compare", property: p.text, op, literal: value, at: { property: [p.from, p.to], literal: [at.from, at.to] } };
    comparisons.push(c);
    return c;
  }

  function operator(left: Token): CompareOp {
    const t = tokens[i];
    if (!t) fail(undefined, `Say how to compare "${left.text}": eq (equals), ne (not equal), gt, ge, lt or le.`);
    if (isWord(t, ...COMPARE_OPS)) {
      i++;
      return lower(t!) as CompareOp;
    }
    const alias = OP_ALIASES[t!.text.toLowerCase()];
    if (alias) fail(t, `Write "${alias}" instead of "${t!.text}".`, `${left.to === t!.from ? " " : ""}${alias}${tokens[i + 1]?.from === t!.to ? " " : ""}`);
    if (isWord(t, "startswith")) {
      const v = tokens[i + 1];
      fail(t, NO_STARTS_WITH, v?.kind === "string" && !v.open && v.value ? { from: left.from, to: v.to, insert: startsWithRange(left.text, v.value) } : undefined);
    }
    if (isWord(t, "contains", "like", "endswith", "in")) fail(t, isWord(t, "in") ? `Azure Tables has no "in". Join several "eq" conditions with "or".` : NO_CONTAINS);
    return fail(t, `"${t!.text}" is not an operator. Use eq (equals), ne (not equal), gt, ge, lt or le.`);
  }

  function textFunction(t: Token) {
    const [property, comma, value, close] = tokens.slice(i + 2, i + 6);
    if (isWord(t, "startswith")) {
      const complete = property?.kind === "word" && comma?.kind === "," && value?.kind === "string" && value.value && close?.kind === ")";
      fail(t, NO_STARTS_WITH, complete ? { from: t.from, to: close.to, insert: startsWithRange(property.text, value.value!) } : undefined);
    }
    fail(t, isWord(t, "contains", "substringof", "endswith", "indexof") ? NO_CONTAINS : `Azure Tables has no functions such as "${t.text}".`);
  }

  function checkClosed(t: Token) {
    if (t.open) fail(t, "The closing quote is missing.", { from: t.to, to: t.to, insert: "'" }, true);
  }

  function literal(p: Token, op: CompareOp): Literal {
    const t = tokens[i];
    if (!t) fail(undefined, `Add the value to compare "${p.text}" with.`);
    checkClosed(t!);
    i++;
    const v = literalOf(t!);
    if (v) return v;
    if (t!.kind === "date") fail(t, "Dates are written as datetime'…'.", toLiteral("DateTime", t!.text) ?? undefined);
    if (t!.kind === "guid") fail(t, "GUIDs are written as guid'…'.", toLiteral("Guid", t!.text)!);
    if (isWord(t, "null")) fail(t, "Azure Tables can't compare with null.");
    if (isWord(t, "true", "false")) fail(t, "true and false are lower case.", t!.text.toLowerCase());
    if (t!.kind === "symbol" && /^"/.test(t!.text)) fail(t, "Text goes in single quotes.", quote(t!.text.replaceAll('"', "")));
    if (t!.kind === "word") fail(t, `Text goes in single quotes: ${p.text} ${op} ${quote(t!.text)}.`, quote(t!.text));
    return fail(t, `Expected a value, not "${t!.text}".`);
  }

  let node: FilterNode | null = null;
  try {
    node = or();
    if (tokens[i]) unexpected(tokens[i]!);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    node = null;
  }
  for (const c of comparisons) check(c, known, problems);
  if (comparisons.length > MAX_COMPARISONS)
    problems.push({ from: 0, to: text.length, severity: "warning", message: `Azure Tables allows at most ${MAX_COMPARISONS} comparisons in one filter; this one has ${comparisons.length}. "Starts with" counts as two.` });
  const rank = { error: 0, warning: 1, info: 2 };
  problems.sort((a, b) => rank[a.severity] - rank[b.severity] || a.from - b.from);
  return { node, problems };
}

const NO_STARTS_WITH = `Azure Tables has no "startswith", but a range over the text does the same.`;
const NO_CONTAINS = "Azure Tables can't search inside text. It can match a whole value, or how a value starts.";

const TYPE_NAMES: Record<string, string> = { String: "text", number: "a number", Boolean: "true or false", DateTime: "a date", Guid: "a GUID", Binary: "binary" };

function check(c: Comparison, known: FilterProperty[], problems: FilterProblem[]) {
  // Without loaded entities there is nothing to check names against.
  if (known.length <= KEYS.length) return;
  const [from, to] = c.at.property;
  const p = known.find((k) => k.name === c.property);
  if (!p) {
    const near = known.find((k) => k.name.toLowerCase() === c.property.toLowerCase());
    problems.push(
      near
        ? { from, to, severity: "warning", message: `Property names are case-sensitive: this table has "${near.name}".`, fix: { from, to, insert: near.name } }
        : { from, to, severity: "info", message: `No entity loaded so far has a property "${c.property}".` },
    );
    return;
  }
  if (p.types.some((t) => family(t) === family(c.literal.type))) return;
  const [vFrom, vTo] = c.at.literal;
  const type = mainType(p);
  const insert = type === "Binary" ? null : toLiteral(type, c.literal.value);
  problems.push({
    from: vFrom,
    to: vTo,
    severity: "warning",
    message: `"${p.name}" holds ${TYPE_NAMES[family(type)]}, and this compares it with ${TYPE_NAMES[family(c.literal.type)]}. The types have to match.`,
    // A bare Boolean has no literal of its own to replace.
    ...(insert && vFrom !== from ? { fix: { from: vFrom, to: vTo, insert } } : {}),
  });
}

// Conditions (the filter rows) -----------------------------------------------------------

const TEXT_OPS: [ConditionOp, string][] = [
  ["eq", "is"],
  ["ne", "is not"],
  ["startsWith", "starts with"],
  ["empty", "is empty"],
  ["notEmpty", "is not empty"],
  ["gt", "comes after"],
  ["ge", "is or comes after"],
  ["lt", "comes before"],
  ["le", "is or comes before"],
];
const NUMBER_OPS: [ConditionOp, string][] = [
  ["eq", "equals"],
  ["ne", "does not equal"],
  ["gt", "is more than"],
  ["ge", "is at least"],
  ["lt", "is less than"],
  ["le", "is at most"],
];
const DATE_OPS: [ConditionOp, string][] = [
  ["ge", "is at or after"],
  ["gt", "is after"],
  ["le", "is at or before"],
  ["lt", "is before"],
  ["eq", "is exactly"],
  ["ne", "is not"],
];

/** The operators that make sense for a type, in plain words; the first is the default. */
export function operatorsFor(type: EdmType): [ConditionOp, string][] {
  if (type === "String") return TEXT_OPS;
  if (type === "DateTime") return DATE_OPS;
  if (isNumeric(type)) return NUMBER_OPS;
  return TEXT_OPS.slice(0, 2);
}

export const needsValue = (op: ConditionOp) => op !== "empty" && op !== "notEmpty";

/** One condition as OData, or null while its value is missing or not of its type. */
export function conditionToText(c: Condition): string | null {
  if (!c.property) return null;
  if (c.op === "empty") return `${c.property} eq ''`;
  if (c.op === "notEmpty") return `${c.property} ne ''`;
  if (c.value === "") return null;
  if (c.op === "startsWith") return startsWithRange(c.property, c.value);
  const literal = toLiteral(c.type, c.value);
  return literal == null ? null : `${c.property} ${c.op} ${literal}`;
}

export function conditionsToText(conditions: Condition[], join: "and" | "or"): string {
  const parts = conditions.map(conditionToText).filter((p) => p != null);
  return parts.map((p) => (join === "or" && parts.length > 1 && p.includes(" and ") && isRange(p) ? `(${p})` : p)).join(` ${join} `);
}

const isRange = (text: string) => parseFilter(text).node?.kind === "and";

/** The filter as simple conditions, or null when it needs more than one level of and/or. */
export function toConditions(node: FilterNode | null, known: FilterProperty[] = []): { join: "and" | "or"; conditions: Condition[] } | null {
  if (!node) return { join: "and", conditions: [] };
  const join = node.kind === "or" ? "or" : "and";
  const items = node.kind === "or" || node.kind === "and" ? node.items : [node];
  const conditions: Condition[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const range = item.kind === "and" && item.items.length === 2 ? prefixOf(item.items[0]!, item.items[1]!) : join === "and" ? prefixOf(item, items[i + 1]) : null;
    if (range) {
      conditions.push(range);
      if (item.kind === "compare") i++;
      continue;
    }
    if (item.kind !== "compare" || item.literal.type === "Binary") return null;
    const { property, op, literal } = item;
    if (literal.type === "String" && literal.value === "") {
      if (op !== "eq" && op !== "ne") return null;
      conditions.push({ property, type: "String", op: op === "eq" ? "empty" : "notEmpty", value: "" });
      continue;
    }
    const seen = mainType(known.find((p) => p.name === property));
    const type = isNumeric(literal.type) && isNumeric(seen) ? seen : literal.type;
    if (!operatorsFor(type).some(([o]) => o === op) || toLiteral(type, literal.value) == null) return null;
    conditions.push({ property, type, op, value: literal.value });
  }
  return { join, conditions };
}

/** `P ge 'ab' and P lt 'ac'` is "P starts with ab". */
function prefixOf(a: FilterNode, b: FilterNode | undefined): Condition | null {
  if (a.kind !== "compare" || b?.kind !== "compare" || a.property !== b.property || a.op !== "ge" || b.op !== "lt") return null;
  if (a.literal.type !== "String" || b.literal.type !== "String" || !a.literal.value || afterPrefix(a.literal.value) !== b.literal.value) return null;
  return { property: a.property, type: "String", op: "startsWith", value: a.literal.value };
}

// Suggestions ----------------------------------------------------------------------------

export interface Suggestion {
  label: string;
  detail?: string;
  insert: string;
  kind: "property" | "operator" | "value" | "join";
}

const OP_WORDS: Record<CompareOp, { text: string; number: string; date: string }> = {
  eq: { text: "equals", number: "equals", date: "exactly at" },
  ne: { text: "does not equal", number: "does not equal", date: "not at" },
  gt: { text: "comes after", number: "more than", date: "after" },
  ge: { text: "equals or comes after", number: "at least", date: "at or after" },
  lt: { text: "comes before", number: "less than", date: "before" },
  le: { text: "equals or comes before", number: "at most", date: "at or before" },
};

/** What can come next at `pos`, and the piece of text it replaces. */
export function suggest(text: string, pos: number, known: FilterProperty[], now = new Date()): { from: number; to: number; options: Suggestion[] } | null {
  const tokens = tokenize(text);
  const at = tokens.find((t) => t.from < pos && (pos < t.to || (pos === t.to && t.kind !== "(" && t.kind !== ")" && t.kind !== ",")));
  let expects: "property" | "operator" | "value" | "join" = "property";
  let property: FilterProperty | undefined;
  for (const t of tokens) {
    if (t === at || t.from >= pos) break;
    const word = t.kind === "word" ? t.text.toLowerCase() : "";
    if (expects === "property") {
      if (t.kind === "(" || word === "not") continue;
      if (t.kind !== "word") return null;
      property = known.find((p) => p.name === t.text) ?? { name: t.text, types: [], values: [] };
      expects = "operator";
    } else if (expects === "operator") {
      if (word === "and" || word === "or") expects = "property";
      else if (t.kind === ")") expects = "join";
      else expects = "value";
    } else if (expects === "value") expects = "join";
    else if (word === "and" || word === "or") expects = "property";
    else if (t.kind !== ")") return null;
  }
  const from = at?.from ?? pos;
  const to = at?.to ?? pos;
  const typed = text.slice(from, pos);
  const matching = (options: Suggestion[]) => {
    const q = typed.toLowerCase();
    const starts = options.filter((o) => o.label.toLowerCase().startsWith(q));
    const found = [...starts, ...options.filter((o) => !starts.includes(o) && o.label.toLowerCase().includes(q))];
    return found.length ? { from, to, options: found } : null;
  };

  if (expects === "property") {
    const options: Suggestion[] = known.map((p) => ({ label: p.name, detail: p.name === "PartitionKey" ? "text, fastest to filter on" : describeTypes(p), insert: `${p.name} `, kind: "property" }));
    if (typed) options.push({ label: "not", detail: "reverses the condition in ( )", insert: "not (", kind: "operator" });
    return matching(options);
  }
  if (expects === "operator") {
    const type = property?.types.length ? mainType(property) : null;
    const words = type && isNumeric(type) ? "number" : type === "DateTime" ? "date" : "text";
    const allowed = type === "Boolean" || type === "Guid" || type === "Binary" ? COMPARE_OPS.slice(0, 2) : COMPARE_OPS;
    const options = allowed.map((op): Suggestion => ({ label: op, detail: OP_WORDS[op][words], insert: `${op} `, kind: "operator" }));
    // "=" and ">" find eq and gt.
    const alias = OP_ALIASES[typed.toLowerCase()];
    return alias ? { from, to, options: options.filter((o) => o.label === alias) } : matching(options);
  }
  if (expects === "join")
    return matching([
      { label: "and", detail: "both must match", insert: "and ", kind: "join" },
      { label: "or", detail: "either can match", insert: "or ", kind: "join" },
    ]);
  const options = property ? valueSuggestions(property, at, typed, now) : [];
  return options.length ? { from, to, options } : null;
}

function describeTypes(p: FilterProperty): string {
  const names: Record<string, string> = { String: "text", number: "number", Boolean: "true/false", DateTime: "date", Guid: "GUID", Binary: "binary" };
  return [...new Set(p.types.map((t) => names[family(t)]))].join(" or ");
}

function valueSuggestions(p: FilterProperty, at: Token | undefined, typed: string, now: Date): Suggestion[] {
  const type = mainType(p);
  const value = (label: string, insert: string | null, detail?: string): Suggestion[] => (insert == null ? [] : [{ label, insert, detail, kind: "value" }]);
  const samples = (list: string[]) => list.slice(0, 20).flatMap((v) => value(toLiteral(type, v) ?? "", toLiteral(type, v)));
  // A finished value needs no help, and must not be swapped for a longer one on Enter.
  if (at && (at.kind === "number" || (at.kind === "string" && !at.open))) return [];
  if (type === "Boolean") return ["true", "false"].filter((v) => v.startsWith(typed.toLowerCase())).flatMap((v) => value(v, v));
  if (type === "String") {
    if (at && at.kind !== "word" && !(at.kind === "string" && !at.prefix)) return [];
    const text = at?.kind === "string" ? typed.slice(1).replaceAll("''", "'") : typed;
    const q = text.toLowerCase();
    const found = p.values.filter((v) => v !== text && v.toLowerCase().startsWith(q));
    // What was typed comes first, so Enter keeps it.
    return [...(text ? value(quote(text), quote(text), "as typed") : []), ...samples(found)];
  }
  if (type === "DateTime") {
    const day = (days: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days)).toISOString().slice(0, 10);
    const dates: [string, string][] = [
      ["Today", day(0)],
      ["Yesterday", day(1)],
      ["7 days ago", day(7)],
      ["30 days ago", day(30)],
      ["Start of the year", `${now.getUTCFullYear()}-01-01`],
    ];
    if (typed && !dates.some(([label]) => label.toLowerCase().startsWith(typed.toLowerCase())) && !"datetime'".startsWith(typed.toLowerCase())) return [];
    return dates.filter(([label]) => !typed || label.toLowerCase().startsWith(typed.toLowerCase()) || "datetime'".startsWith(typed.toLowerCase())).flatMap(([label, d]) => value(label, toLiteral("DateTime", d), `${d} 00:00 UTC`));
  }
  if (type === "Binary") return [];
  return samples([...p.values].filter((v) => !typed || (toLiteral(type, v) ?? "").toLowerCase().startsWith(typed.toLowerCase())).sort((a, b) => (isNumeric(type) ? Number(a) - Number(b) : 0)));
}
