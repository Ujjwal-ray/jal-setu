// Request parsing, validation and small shared helpers (was backend/util.py). Every message is word for word the same
// as before, so the website shows exactly what it showed with the Flask backend.

/** Thrown anywhere in a request; turned into {"error": message} with the given HTTP status. */
export class ApiError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export function fail(message: string, status = 400): never {
  throw new ApiError(message, status);
}

export type Data = Record<string, unknown>;

/** Python's "%g": 6 significant digits, no trailing zeros. 1000 -> "1000", 0.01 -> "0.01", 40.5 -> "40.5". */
export function g(n: number): string {
  return String(Number(n.toPrecision(6)));
}

/** A trimmed string field, cut to `limit` characters ('' when absent). */
export function text(data: Data, key: string, limit: number): string {
  const value = data[key];
  if (value === undefined || value === null) return "";
  if (typeof value === "boolean" || !["string", "number"].includes(typeof value)) fail(`'${key}' must be text`);
  return Array.from(String(value).trim()).slice(0, limit).join("");
}

const REQUIRED = Symbol("required");
export const MAX_INT = 2 ** 63 - 1; // the biggest whole number the database can store

export function number(
  data: Data,
  key: string,
  label: string,
  opt: { default?: number | null; lo?: number; hi?: number; integer?: boolean } = {},
): number {
  const value = data[key];
  const dflt = "default" in opt ? opt.default : REQUIRED;
  if (value === undefined || value === null || value === "") {
    if (dflt === REQUIRED) fail(`${label} is required`);
    return dflt as number;
  }
  if (typeof value !== "number" && typeof value !== "string") fail(`${label} must be a number`);
  const n = typeof value === "number" ? value : value.trim() === "" ? NaN : Number(value);
  if (Number.isNaN(n) && !/^\s*[+-]?(nan|inf(inity)?)\s*$/i.test(String(value))) fail(`${label} must be a number`);
  const { lo, hi, integer } = opt;
  if (!Number.isFinite(n) || (integer && n !== Math.trunc(n))) {
    fail(integer ? `${label} must be a whole number` : `${label} must be a number`);
  }
  if (integer && Math.abs(n) >= MAX_INT) fail(`${label} is too big`); // 2**63 itself doesn't fit either
  if (lo !== undefined && hi !== undefined && !(lo <= n && n <= hi)) fail(`${label} must be between ${g(lo)} and ${g(hi)}`);
  if (lo !== undefined && n < lo) fail(`${label} must be at least ${g(lo)}`);
  if (hi !== undefined && n > hi) fail(`${label} must be at most ${g(hi)}`);
  return integer ? Math.trunc(n) : n;
}

/** '+91 98300 11111' / '098300 11111' -> '9830011111'. null unless it is a 10-digit Indian mobile number. Only the
 *  digits 0-9 count: other scripts' digits (१, ১, fullwidth １) would make one number look like several. */
export function normalizePhone(raw: unknown): string | null {
  let digits = String(raw ?? "").replace(/[^0-9]/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9][0-9]{9}$/.test(digits) ? digits : null;
}

export const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** ' Name@Gmail.com ' -> 'name@gmail.com'. null unless it looks like an email address (at most 120 characters, no
 *  spaces or line breaks, so it is also safe to put in an email's To: line). */
export function normalizeEmail(raw: unknown): string | null {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return email.length <= 120 && EMAIL.test(email) ? email : null;
}

/** An uploaded picture's type, read from its first bytes (not from what the browser claims), or null if it isn't a
 *  JPEG, PNG or WebP picture. */
export function imageType(b: Uint8Array): string | null {
  const starts = (...xs: number[]) => xs.every((x, i) => b[i] === x);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to));
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Great-circle distance in kilometres. */
export function km(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p = Math.PI / 180;
  const x = Math.sin(((lat2 - lat1) * p) / 2) ** 2 +
    Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(((lng2 - lng1) * p) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

/** Python's round(x, digits) for money and distances. */
export function round(x: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export const now = () => Math.floor(Date.now() / 1000);

/** Python's repr() of a string, as used in messages like "name: 'Aqua Pure' -> 'Aqua Pure Plus'". */
export function pyRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  const body = s.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return quote + (quote === "'" ? body.replace(/'/g, "\\'") : body) + quote;
}

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export function randomHex(nBytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(nBytes)));
}

/** A random whole number from 0 to n - 1, with no bias. */
export function randomBelow(n: number): number {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The same in both strings, compared in constant time (for signatures). */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Slow, salted hashes for the 6-digit codes and for the password typed at sign-up step 1 (was werkzeug's
// generate_password_hash). Stored as "pbkdf2:sha256:ITERATIONS$salt$hash".
const ITERATIONS = 100_000;

async function pbkdf2(secret: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations },
    key,
    256,
  );
  return hex(bits);
}

export async function hashSecret(secret: string): Promise<string> {
  const salt = randomHex(16);
  return `pbkdf2:sha256:${ITERATIONS}$${salt}$${await pbkdf2(secret, salt, ITERATIONS)}`;
}

export async function checkSecret(stored: string, secret: string): Promise<boolean> {
  const m = /^pbkdf2:sha256:(\d+)\$([^$]+)\$([0-9a-f]+)$/.exec(stored || "");
  if (!m || typeof secret !== "string") return false;
  return sameText(await pbkdf2(secret, m[2], Number(m[1])), m[3]);
}
