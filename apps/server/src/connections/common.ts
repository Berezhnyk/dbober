import { DbError } from "../errors.ts";
import type { ConnectionColor, ConnectionInput } from "../types.ts";

const COLORS: ConnectionColor[] = ["none", "green", "blue", "violet", "amber", "red"];

/** What may stand in `az --tenant`: on Windows the command goes through a shell. */
export const TENANT = /^[\w.-]+$/;

/** Trimmed text, or undefined for anything else. */
export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function checkPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbError("The port must be a number from 1 to 65535.");
  return port;
}

/** What every type has. An undefined password keeps the saved one. */
export function commonSettings(v: Record<string, unknown>): Pick<ConnectionInput, "password" | "color" | "readOnly" | "assistant" | "tags"> {
  return {
    password: v.password === undefined || v.password === null ? undefined : String(v.password),
    color: COLORS.includes(v.color as ConnectionColor) ? (v.color as ConnectionColor) : "none",
    readOnly: Boolean(v.readOnly),
    assistant: v.assistant === undefined ? true : Boolean(v.assistant),
    tags: parseTags(v.tags),
  };
}

const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 40;

/** Trimmed, single-spaced, unique (ignoring case) tags, in the order given. */
export function parseTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbError("Tags must be a list of names.");
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const tag = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) throw new DbError(`Keep each tag under ${MAX_TAG_LENGTH} characters.`);
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  if (tags.length > MAX_TAGS) throw new DbError(`A connection can have up to ${MAX_TAGS} tags.`);
  return tags;
}
