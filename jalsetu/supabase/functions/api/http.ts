// One request, the reply helpers, and the list of addresses (was Flask's request, jsonify and blueprints).
import { db, type Db } from "./db.ts";
import { type Data, fail } from "./util.ts";

export type User = { id: number; name: string; phone: string; role: string; jar_price: number | null };

const MAX_JSON_BYTES = 64 * 1024; // like MAX_CONTENT_LENGTH before: requests without pictures stay small

/** The visitor's internet address, or null when it can't be told. Supabase's network in front of this function names
 *  the visitor in a header that the visitor can't set themselves (JALSETU_IP_HEADER, default cf-connecting-ip). */
const IP_HEADER = (Deno.env.get("JALSETU_IP_HEADER") ?? "cf-connecting-ip").toLowerCase();

export class Req {
  user: User | null = null;
  readonly url: URL;
  readonly args: URLSearchParams;
  readonly db: Db = db;
  private bytes?: Uint8Array;
  private parsedForm?: FormData;

  constructor(readonly raw: Request, readonly params: Record<string, number> = {}) {
    this.url = new URL(raw.url);
    this.args = this.url.searchParams;
  }

  get method() {
    return this.raw.method;
  }

  header(name: string): string {
    return this.raw.headers.get(name) ?? "";
  }

  clientIp(): string | null {
    const ip = this.header(IP_HEADER).split(",")[0].trim();
    return ip || null;
  }

  /** The raw body, refused (413) when it is bigger than `limit` bytes. */
  async rawBody(limit = MAX_JSON_BYTES, tooBig = "Request too large"): Promise<Uint8Array> {
    if (this.bytes) return this.bytes;
    const declared = Number(this.header("content-length") || 0);
    if (declared > limit) fail(tooBig, 413);
    const reader = this.raw.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        fail(tooBig, 413);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return (this.bytes = out);
  }

  /** The request's JSON object, or {} when the body is missing or isn't a JSON object. */
  async body(): Promise<Data> {
    if (!this.header("content-type").toLowerCase().includes("application/json")) return {};
    const raw = await this.rawBody();
    try {
      const data = JSON.parse(new TextDecoder().decode(raw));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  /** A form upload (multipart), refused with `tooBig` (413) over `limit` bytes. */
  async form(limit: number, tooBig: string): Promise<FormData> {
    if (this.parsedForm) return this.parsedForm;
    const raw = await this.rawBody(limit, tooBig);
    try {
      this.parsedForm = await new Response(raw as BodyInit, { headers: { "content-type": this.header("content-type") } })
        .formData();
    } catch {
      this.parsedForm = new FormData();
    }
    return this.parsedForm;
  }
}

/** The text fields of a form, as an object that text() and number() can read. */
export function fields(form: FormData): Data {
  const out: Data = {};
  for (const [k, v] of form.entries()) if (typeof v === "string" && !(k in out)) out[k] = v;
  return out;
}

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-jalsetu-device, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data ?? null), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...headers },
  });
}

export type Handler = (r: Req) => Promise<Response>;
type Route = { method: string; regex: RegExp; names: string[]; handler: Handler };

const routes: Route[] = [];

/** Add an address, written like Flask's: "/suppliers/<int:sid>". Every address starts with /api. */
export function route(method: string, path: string, handler: Handler) {
  const names: string[] = [];
  const pattern = path.replace(/<int:([a-z_]+)>/g, (_, name) => {
    names.push(name);
    return "([0-9]+)";
  });
  routes.push({ method, regex: new RegExp(`^/api${pattern}$`), names, handler });
}

/** The handler for a request, with its <int:…> values filled in; 404 or 405 like Flask when there is none. */
export function match(method: string, path: string): { handler: Handler; params: Record<string, number> } {
  let pathKnown = false;
  for (const r of routes) {
    const m = r.regex.exec(path);
    if (!m) continue;
    const values = m.slice(1).map(Number);
    // bigger than any id can be: simply "Not found", not a crash anyone could repeat to fill the list of crashes
    if (values.some((v) => v > Number.MAX_SAFE_INTEGER)) continue;
    pathKnown = true;
    if (r.method === method || (method === "HEAD" && r.method === "GET")) {
      return { handler: r.handler, params: Object.fromEntries(r.names.map((n, i) => [n, values[i]])) };
    }
  }
  if (pathKnown) fail("Method not allowed", 405);
  fail("Not found", 404);
}
