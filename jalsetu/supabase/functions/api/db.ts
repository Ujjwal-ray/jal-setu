// The Postgres connection (was backend/db.py). Queries keep the "?" and ":name" placeholders the SQLite version used;
// toPg() turns them into Postgres's $1, $2 … so the SQL stays close to what it was.
import postgres from "postgres";

// deno-lint-ignore no-explicit-any
export type Row = Record<string, any>; // a row's columns, by name
export type Params = unknown[] | Record<string, unknown>;

// Numbers come back as numbers: counts and sums (bigint) and averages (numeric) would otherwise arrive as text.
const asNumber = (x: string) => (x === null ? null : Number(x));

export const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false, // works through Supabase's connection pooler too
  max: Number(Deno.env.get("JALSETU_DB_CONNECTIONS") || 4), // the tests use 1 (supabase/tests)
  idle_timeout: 20,
  connect_timeout: 10,
  onnotice: () => {},
  types: {
    bigint: { to: 20, from: [20], serialize: (x: unknown) => String(x), parse: asNumber },
    numeric: { to: 1700, from: [1700], serialize: (x: unknown) => String(x), parse: asNumber },
  },
});

/** "… WHERE a = ? AND b = ?" + [1, 2] -> "… WHERE a = $1 AND b = $2"; ":name" placeholders (each may appear more than
 *  once) + {name: …} the same way. Quoted text ('…') and casts (::int) are left alone. */
export function toPg(query: string, params: Params = []): [string, unknown[]] {
  const values: unknown[] = [];
  const named = new Map<string, number>();
  let out = "";
  let i = 0;
  let positional = 0;
  while (i < query.length) {
    const ch = query[i];
    if (ch === "'") { // copy a quoted string as it is
      const end = query.indexOf("'", i + 1);
      out += query.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === "?" && Array.isArray(params)) {
      values.push(params[positional++]);
      out += "$" + values.length;
      i++;
      continue;
    }
    if (ch === ":" && !Array.isArray(params) && query[i - 1] !== ":" && /[a-z_]/.test(query[i + 1] ?? "")) {
      const m = /^[a-z_][a-z0-9_]*/.exec(query.slice(i + 1))!;
      const name = m[0];
      if (!(name in params)) throw new Error(`No value for :${name}`);
      if (!named.has(name)) {
        values.push(params[name]);
        named.set(name, values.length);
      }
      out += "$" + named.get(name);
      i += 1 + name.length;
      continue;
    }
    out += ch;
    i++;
  }
  if (Array.isArray(params) && positional !== params.length) {
    throw new Error(`${params.length} values for ${positional} placeholders`);
  }
  return [out, values];
}

type Conn = postgres.Sql | postgres.TransactionSql;

/** The queries of one request. Inside tx() they go to the transaction, so helpers called from there (like the
 *  SQLite version's db.query inside `with con:`) are part of it. */
export class Db {
  constructor(private conn: Conn) {}

  async query<T = Row>(q: string, p: Params = []): Promise<T[]> {
    const [text, values] = toPg(q, p);
    // deno-lint-ignore no-explicit-any
    return [...await this.conn.unsafe(text, values as any)] as T[];
  }

  async one<T = Row>(q: string, p: Params = []): Promise<T | null> {
    return (await this.query<T>(q, p))[0] ?? null;
  }

  /** Run a write; returns how many rows it changed (the SQLite version's rowcount). */
  async run(q: string, p: Params = []): Promise<number> {
    const [text, values] = toPg(q, p);
    // deno-lint-ignore no-explicit-any
    return (await this.conn.unsafe(text, values as any)).count;
  }

  /** Run an INSERT and return the new row's id (the SQLite version's lastrowid). */
  async insert(q: string, p: Params = []): Promise<number> {
    const row = await this.one<{ id: number }>(q + " RETURNING id", p);
    return row!.id;
  }

  /** Run `fn` as one transaction: all of it is saved, or (when it throws) none of it. It first takes one lock that
   *  every transaction takes, so they run one after another, as SQLite's single write lock made them before: two
   *  requests can't both count, check and then save at the same moment. */
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (this.conn !== sql) return fn(this); // already inside one
    return await sql.begin(async (t) => {
      await t.unsafe("SELECT pg_advisory_xact_lock(4242)");
      return fn(new Db(t));
    }) as T;
  }
}

/** Is this a "that row already exists" error (a unique index said no)? */
export function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === "23505";
}

export const db = new Db(sql);
