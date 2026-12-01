#!/usr/bin/env node
// JalSetu's Supabase project, from your computer: set it up, put the server code online, create admins, reset any
// password, add or remove the demo shops, change settings, and read the latest codes from the log.
//
//   node tools/supabase.mjs setup                     tables + sign-in settings + server code (safe to run again)
//   node tools/supabase.mjs deploy                    put the server code (supabase/functions/api) online again
//   node tools/supabase.mjs create-admin LOGIN [--name NAME]   an admin who signs in with LOGIN (e.g. an email)
//   node tools/supabase.mjs reset-password LOGIN      a new password for any account; it is signed out everywhere
//   node tools/supabase.mjs seed-demo                 demo customer, 5 demo shops in Kolkata and a demo admin
//   node tools/supabase.mjs remove-demo               remove all demo accounts and everything they made
//   node tools/supabase.mjs settings                  list the settings (names only) the server code has
//   node tools/supabase.mjs set NAME=VALUE ...        change settings, e.g. JALSETU_MAIL=smtp SMTP_USER=…
//   node tools/supabase.mjs codes                     the latest sign-up / reset codes (while JALSETU_MAIL=console)
//
// It reads two things you keep on your computer only (git ignores both files):
//   jalsetu/.env                  SUPABASE_ACCESS_TOKEN=sbp_…   (Supabase: Account preferences -> Access Tokens)
//   jalsetu/frontend/.env.local   NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
// Passwords are typed in when asked (or given as JALSETU_NEW_PASSWORD) and never saved anywhere.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // jalsetu/
const CLI = "supabase@2.122.1";
const AUTH_EMAIL_DOMAIN = "accounts.jalsetu.app"; // as in supabase/functions/api/config.ts
const DEMO_ADMIN_PASSWORDS = ["admin123"]; // printed in old versions of JalSetu: never allowed again

function readEnv(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const env = { ...readEnv(path.join(ROOT, ".env")), ...readEnv(path.join(ROOT, "frontend", ".env.local")), ...process.env };
const TOKEN = env.SUPABASE_ACCESS_TOKEN;
const URL_ = (env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
const REF = /^https:\/\/([a-z0-9]+)\.supabase\.co$/.exec(URL_)?.[1];

class Stop extends Error {}

/** Explain what went wrong and end the command (the message is printed at the bottom of this file). */
function stop(message) {
  throw new Stop(message);
}

// ---------------------------------------------------------------------------
// Supabase's Management API (api.supabase.com), with your access token

async function management(method, apiPath, body) {
  if (!TOKEN) stop("Add SUPABASE_ACCESS_TOKEN=sbp_… to jalsetu/.env first (Supabase: Account preferences -> Access Tokens).");
  if (!REF) stop("NEXT_PUBLIC_SUPABASE_URL in jalsetu/frontend/.env.local should look like https://abcdefgh.supabase.co");
  const r = await fetch(`https://api.supabase.com/v1/projects/${REF}${apiPath}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    if (r.status === 401) stop("Supabase didn't accept SUPABASE_ACCESS_TOKEN. Make a new token and put it in jalsetu/.env");
    if (/paused|inactive/i.test(text)) stop("The Supabase project is paused. Open it at supabase.com and press Restore.");
    stop(`Supabase said no (${r.status}) to ${method} ${apiPath}: ${text.slice(0, 500)}`);
  }
  return text ? JSON.parse(text) : null;
}

/** Text as a Postgres literal: 'it''s'. Numbers and null as they are. */
function lit(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

const sql = (query) => management("POST", "/database/query", { query });

let keyCache;
/** The project's secret key (for creating Supabase Auth users and changing passwords). */
async function secretKey() {
  if (!keyCache) {
    const keys = await management("GET", "/api-keys?reveal=true");
    const pick = keys.find((k) => k.name === "service_role" && k.api_key) ?? keys.find((k) => k.type === "secret" && k.api_key);
    if (!pick) stop("Couldn't find the project's secret key.");
    keyCache = pick.api_key;
  }
  return keyCache;
}

async function authAdmin(method, apiPath, body) {
  const key = await secretKey();
  const headers = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("ey")) headers.Authorization = `Bearer ${key}`; // the older kind of key is also the bearer token
  const r = await fetch(`${URL_}/auth/v1/admin${apiPath}`, { method, headers, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) stop(`Supabase Auth said no (${r.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const createAuthUser = async (password) => {
  const email = `acct-${randomUUID()}@${AUTH_EMAIL_DOMAIN}`;
  const user = await authAdmin("POST", "/users", { email, password, email_confirm: true });
  return { id: user.id, email };
};

// ---------------------------------------------------------------------------
// Small helpers

function normalizePhone(raw) {
  let d = String(raw ?? "").replace(/[^0-9]/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9][0-9]{9}$/.test(d) ? d : null;
}

/** Ask a question in the terminal without showing what is typed. */
function askSecret(q) {
  if (!process.stdin.isTTY) stop("Run this in a terminal (VS Code: Terminal -> New Terminal) so you can type it.");
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => rl.output.write(s.startsWith(q) ? s : s.replace(/[^\r\n]/g, "")); // hide what's typed
    rl.question(q, (a) => {
      rl.close();
      process.stdout.write("\n");
      resolve(a);
    });
  });
}

/** Ask for a password twice without showing it (or take JALSETU_NEW_PASSWORD). */
async function askPassword() {
  if (env.JALSETU_NEW_PASSWORD) return env.JALSETU_NEW_PASSWORD;
  const a = await askSecret("Password: ");
  const b = await askSecret("Repeat it: ");
  if (a !== b) stop("The two passwords weren't the same.");
  return a;
}

function checkPassword(password, forAdmin) {
  if (password.length < 6) stop("Password must be at least 6 characters.");
  if (forAdmin && DEMO_ADMIN_PASSWORDS.includes(password)) stop("That's the old demo password, which anyone can look up. Choose another.");
}

/** A login as sign-in reads it: a phone number in its plain 10-digit form, anything else trimmed (at most 40). */
function login(raw) {
  const l = String(raw ?? "").trim();
  if (!l || l.length > 40) stop("The login must be 1 to 40 characters.");
  return normalizePhone(l) || l;
}

function deploy() {
  console.log("Putting the server code online (Supabase function 'api')…");
  const windows = process.platform === "win32"; // npx is a .cmd there, which needs a shell, and the shell needs quotes
  const args = ["--yes", CLI, "functions", "deploy", "api", "--project-ref", REF, "--use-api", "--workdir", ROOT]
    .map((a) => (windows && /\s/.test(a) ? `"${a}"` : a));
  execFileSync("npx", args, { stdio: "inherit", env: { ...process.env, SUPABASE_ACCESS_TOKEN: TOKEN }, shell: windows });
}

// ---------------------------------------------------------------------------
// The commands

const commands = {
  async setup() {
    console.log(`Project ${REF}`);
    // 1. the tables: each file in supabase/migrations runs once, in order
    await sql("CREATE TABLE IF NOT EXISTS jalsetu_migrations(name text PRIMARY KEY, applied bigint NOT NULL); " +
      "ALTER TABLE jalsetu_migrations ENABLE ROW LEVEL SECURITY; REVOKE ALL ON jalsetu_migrations FROM anon, authenticated;");
    const done = new Set((await sql("SELECT name FROM jalsetu_migrations")).map((r) => r.name));
    const dir = path.join(ROOT, "supabase", "migrations");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      console.log(`Creating tables: ${file}`);
      await sql(`BEGIN; ${readFileSync(path.join(dir, file), "utf8")}
        ; INSERT INTO jalsetu_migrations VALUES(${lit(file)}, ${Math.floor(Date.now() / 1000)}); COMMIT;`);
    }
    // 2. Supabase Auth: accounts are only made by JalSetu's own sign-up (with its emailed code), never directly; and
    // every sign-in reaches Supabase from JalSetu's server code, so Supabase's per-address limit must allow for all
    // visitors together (JalSetu's own limits per account, device and address still apply first)
    const auth = await management("GET", "/config/auth");
    const change = { disable_signup: true };
    for (const [k, v] of Object.entries({ rate_limit_token_refresh: 1800, rate_limit_verify: 1800, rate_limit_otp: 1800 })) {
      if (k in auth && (auth[k] ?? 0) < v) change[k] = v;
    }
    await management("PATCH", "/config/auth", change);
    console.log("Sign-in settings: sign-ups only through JalSetu; Supabase's per-address limits raised:",
      Object.keys(change).filter((k) => k.startsWith("rate_limit")).join(", ") || "already high enough");
    // 3. the server code
    deploy();
    console.log(`\nDone. Server code: ${URL_}/functions/v1/api/health should answer {"ok":true}`);
  },

  deploy() {
    if (!TOKEN || !REF) return management("GET", ""); // explains what's missing
    deploy();
  },

  async "create-admin"(raw, ...rest) {
    const loginName = login(raw);
    const i = rest.indexOf("--name");
    const name = i >= 0 && rest[i + 1] ? rest[i + 1] : "Admin";
    if ((await sql(`SELECT 1 FROM users WHERE phone = ${lit(loginName)}`)).length) stop(`An account already signs in as '${loginName}'.`);
    const password = await askPassword();
    checkPassword(password, true);
    const au = await createAuthUser(password);
    await sql(`INSERT INTO users(name, phone, role, auth_id, auth_email)
               VALUES(${lit(name)}, ${lit(loginName)}, 'admin', ${lit(au.id)}, ${lit(au.email)})`);
    console.log(`Admin '${name}' created. Sign in with '${loginName}' and the password you typed.`);
  },

  async "reset-password"(raw) {
    const loginName = login(raw);
    const [user] = await sql(`SELECT id, name, role, auth_id FROM users WHERE phone = ${lit(loginName)}`);
    if (!user) stop(`No account signs in as '${loginName}'.`);
    const password = await askPassword();
    checkPassword(password, user.role === "admin");
    await authAdmin("PUT", `/users/${user.auth_id}`, { password });
    await sql(`DELETE FROM sessions WHERE user_id = ${user.id}; DELETE FROM known_devices WHERE user_id = ${user.id};`);
    console.log(`New password set for '${user.name}'. They have been signed out everywhere.`);
  },

  async "seed-demo"() {
    if ((await sql("SELECT COUNT(*) n FROM users WHERE phone IN ('admin', '9000000001')"))[0].n > 0) {
      stop("The demo accounts are already there.");
    }
    const demo = [ // name, lat, lng, address, service area, contact, price, delivery, in stock, verified
      ["Aqua Pure Suppliers", 22.5668, 88.3902, "Beliaghata Main Rd", "Beliaghata, Phoolbagan, Ultadanga", "9830011111", 40, 10, 1, 1],
      ["Shree Jal Distributors", 22.5602, 88.3987, "Canal South Rd", "Beliaghata, Tangra, Entally", "9830022222", 35, 20, 1, 1],
      ["Ganga Fresh Water", 22.5731, 88.3810, "Sealdah Area", "Sealdah, Maniktala, Entally", "9830033333", 45, 0, 0, 1],
      ["Blue Drop Agency", 22.5520, 88.4100, "Topsia", "Topsia, Tangra, Science City", "9830044444", 38, 15, 1, 1],
      ["New Local Supplier (pending)", 22.5700, 88.3950, "Phoolbagan", "Phoolbagan", "9830055555", 30, 0, 1, 0],
    ];
    const adminPassword = randomBytes(9).toString("base64url");
    const accounts = [["Admin", "admin", "admin", adminPassword], ["Demo Student", "9000000001", "user", "demo123"],
      ...demo.map((d, i) => [d[0], `900000010${i}`, "supplier", "supplier123"])];
    const now = Math.floor(Date.now() / 1000);
    const ids = {};
    for (const [name, phone, role, password] of accounts) {
      const au = await createAuthUser(password);
      ids[phone] = (await sql(`INSERT INTO users(name, phone, role, auth_id, auth_email)
        VALUES(${lit(name)}, ${lit(phone)}, ${lit(role)}, ${lit(au.id)}, ${lit(au.email)}) RETURNING id`))[0].id;
    }
    const shopIds = [];
    for (const [i, d] of demo.entries()) {
      const [sid] = await sql(`INSERT INTO suppliers(user_id, business_name, lat, lng, address, service_area, contact, verified)
        VALUES(${ids[`900000010${i}`]}, ${lit(d[0])}, ${d[1]}, ${d[2]}, ${lit(d[3])}, ${lit(d[4])}, ${lit(d[5])}, ${d[9]}) RETURNING id`);
      shopIds.push(sid.id);
      await sql(`INSERT INTO products(supplier_id, price, delivery_charge, availability) VALUES(${sid.id}, ${d[6]}, ${d[7]}, ${d[8]});` +
        (d[9] ? `INSERT INTO checked_details(supplier_id, business_name, lat, lng, address, contact, checked)
          VALUES(${sid.id}, ${lit(d[0])}, ${d[1]}, ${d[2]}, ${lit(d[3])}, ${lit(d[5])}, ${now});` : ""));
    }
    await sql(`INSERT INTO reviews(user_id, supplier_id, rating, comment, ts) VALUES
      (${ids["9000000001"]}, ${shopIds[0]}, 5, 'Quick delivery, clean jars', ${now}),
      (${ids["9000000001"]}, ${shopIds[1]}, 4, 'Cheap but sometimes late', ${now})`);
    console.log("Demo data added. Customer 9000000001 / demo123, suppliers 9000000100 … 9000000104 / supplier123.");
    console.log(`Demo admin: sign in as 'admin' with the password ${adminPassword} (shown only now).`);
    console.log("Shops show as closed until a demo supplier opens theirs. Remove it all with: node tools/supabase.mjs remove-demo");
  },

  async "remove-demo"() {
    const demo = "(SELECT id FROM users WHERE phone IN ('admin', '9000000001') OR phone LIKE '900000010_')";
    const shops = `(SELECT id FROM suppliers WHERE user_id IN ${demo})`;
    const orders = `(SELECT id FROM orders WHERE user_id IN ${demo} OR supplier_id IN ${shops})`;
    const users = await sql(`SELECT id, auth_id FROM users WHERE id IN ${demo}`);
    if (!users.length) stop("There are no demo accounts.");
    await sql(`BEGIN;
      DELETE FROM reviews WHERE order_id IN ${orders} OR user_id IN ${demo} OR supplier_id IN ${shops};
      DELETE FROM reports WHERE order_id IN ${orders} OR user_id IN ${demo};
      DELETE FROM payments WHERE order_id IN ${orders};
      DELETE FROM orders WHERE id IN ${orders};
      DELETE FROM visit_photos WHERE visit_id IN (SELECT id FROM shop_visits WHERE supplier_id IN ${shops});
      DELETE FROM shop_visits WHERE supplier_id IN ${shops};
      DELETE FROM shop_hours WHERE supplier_id IN ${shops};
      DELETE FROM products WHERE supplier_id IN ${shops};
      DELETE FROM checked_details WHERE supplier_id IN ${shops};
      DELETE FROM seller_upi WHERE supplier_id IN ${shops};
      DELETE FROM aadhaar_checks WHERE supplier_id IN ${shops};
      DELETE FROM payout_accounts WHERE supplier_id IN ${shops};
      DELETE FROM fee_settlements WHERE supplier_id IN ${shops};
      DELETE FROM suppliers WHERE id IN ${shops};
      DELETE FROM sessions WHERE user_id IN ${demo};
      DELETE FROM known_devices WHERE user_id IN ${demo};
      DELETE FROM password_resets WHERE user_id IN ${demo};
      DELETE FROM users WHERE id IN ${demo};
      COMMIT;`);
    for (const u of users) if (u.auth_id) await authAdmin("DELETE", `/users/${u.auth_id}`);
    console.log(`Removed ${users.length} demo accounts, their shops, orders and reviews.`);
  },

  async settings() {
    const list = await management("GET", "/secrets");
    console.log(list.map((s) => s.name).sort().join("\n"));
  },

  async set(...pairs) {
    const secrets = [];
    for (const p of pairs) {
      const i = p.indexOf("=");
      if (i === 0) stop(`Write each setting as NAME=VALUE (got '${p}').`);
      if (i > 0) secrets.push({ name: p.slice(0, i), value: p.slice(i + 1) });
      else { // e.g. SMTP_PASSWORD: typed in, not shown. Gmail shows App passwords in groups of 4; the spaces don't count
        const value = await askSecret(`Value for ${p} (not shown): `);
        secrets.push({ name: p, value: p === "SMTP_PASSWORD" ? value.replace(/\s/g, "") : value.trim() });
      }
    }
    if (!secrets.length) stop("Name at least one setting, e.g. JALSETU_MAIL=smtp");
    await management("POST", "/secrets", secrets);
    console.log(`Saved: ${secrets.map((s) => s.name).join(", ")}. The server code uses them from its next request.`);
  },

  async codes() {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const query = "select timestamp, event_message from logs where source = 'function_logs' " +
      "and event_message like '%Email to%' order by timestamp desc limit 20";
    const res = await management("GET", `/analytics/endpoints/logs?iso_timestamp_start=${encodeURIComponent(since)}` +
      `&iso_timestamp_end=${encodeURIComponent(new Date().toISOString())}&sql=${encodeURIComponent(query)}`);
    if (res?.error) stop(`Couldn't read the log: ${JSON.stringify(res.error).slice(0, 300)}`);
    const rows = res?.result ?? [];
    if (!rows.length) console.log("No codes in the last hour (the log can take a minute to show them).");
    // timestamps come as UTC without a zone, e.g. 2026-12-01T07:10:05.629000: shown in this computer's time
    for (const r of rows.reverse()) console.log(new Date(r.timestamp + "Z").toLocaleTimeString(), r.event_message.trim());
  },
};

const [cmd, ...args] = process.argv.slice(2);
if (!commands[cmd]) {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(cmd ? 1 : 0);
}
try {
  await commands[cmd](...args);
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  console.error("\n" + e.message);
  process.exitCode = 1;
}
