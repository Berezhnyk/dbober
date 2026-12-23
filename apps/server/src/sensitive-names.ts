import type { ProtectionLevel } from "./types.ts";

/** Names that usually hold personal or secret data, with the level to suggest. The first match wins. */
const PATTERNS: { test: RegExp; level: ProtectionLevel; reason: string }[] = [
  { test: /\b(password|passwd|pwd|passphrase|secret|private key|api key|apikey|access token|refresh token|auth token|token|salt|otp|pin code|password hash|heslo)\b/, level: "hidden", reason: "Looks like a password or key" },
  { test: /\b(iban|account number|bank account|card number|credit card|cc number|pan)\b/, level: "partial", reason: "Looks like a bank account or card" },
  { test: /\b(cvv|cvc|security code)\b/, level: "hidden", reason: "Looks like a card security code" },
  { test: /\b(ssn|social security|national id|tax id|personal id|passport|passport number|id card|driving licen[cs]e|rodne cislo|birth number)\b/, level: "hidden", reason: "Looks like a personal identity number" },
  { test: /\b(e mail|email|mail address)\b/, level: "partial", reason: "Looks like an email address" },
  { test: /\b(phone|mobile|telephone|tel|cell|fax|msisdn|telefon)\b/, level: "partial", reason: "Looks like a phone number" },
  { test: /\b(birth date|birthdate|date of birth|dob|birthday|born)\b/, level: "year", reason: "Looks like a birth date" },
  { test: /\b(first name|last name|full name|surname|family name|given name|maiden name|middle name|firstname|lastname|fullname|prijmeni)\b/, level: "hidden", reason: "Looks like a person's name" },
  { test: /\b(street|address|address line|home address|postal address|address1|address2)\b/, level: "hidden", reason: "Looks like a postal address" },
  { test: /\b(ip|ip address|ipaddress|client ip|remote ip)\b/, level: "code", reason: "Looks like an IP address" },
  { test: /\b(salary|wage|income)\b/, level: "hidden", reason: "Looks like someone's income" },
  { test: /\b(diagnosis|blood type|medical|disability|religion|ethnicity)\b/, level: "hidden", reason: "Looks like health or other sensitive data" },
  { test: /\b(gender|sex)\b/, level: "hidden", reason: "Looks like a personal detail" },
];

/** Endings that say the field is about such data, and does not hold it. */
const ABOUT = /\b(id|count|type|status|at|sent|verified|confirmed|enabled|opt in|consent|template|subject|length|expires|expiry)$/;
const EXACT = /\b(tax id|national id|personal id|id card)$/;

/** Splits birthDate, birth_date and BIRTH-DATE into "birth date". */
function wordsOf(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .toLowerCase();
}

/** A suggestion for a field, from its name, type and comment only: no data is read. */
export function sensitiveByName(name: string, type = "", comment = ""): { level: ProtectionLevel; reason: string } | undefined {
  if (/^(bool|bit$|tinyint\(1\)|edm\.boolean)/i.test(type)) return undefined;
  const words = wordsOf(name);
  if (ABOUT.test(words) && !EXACT.test(words)) return undefined;
  const hit = PATTERNS.find((p) => p.test.test(words)) ?? (/\b(personal data|pii|gdpr|sensitive|confidential)\b/i.test(comment) ? { level: "hidden" as const, reason: "Its comment says it is sensitive" } : undefined);
  if (!hit) return undefined;
  // A year needs a date to come from.
  if (hit.level === "year" && type && !/date|time|char|text|string/i.test(type)) return { level: "hidden", reason: hit.reason };
  return { level: hit.level, reason: hit.reason };
}
