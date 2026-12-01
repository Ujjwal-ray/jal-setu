// Same story, two servers: runs every part of JalSetu against the old Flask backend (backend/, with SQLite) and the
// new Supabase server code (supabase/functions/api, with a small Postgres in memory and a stand-in for Supabase Auth),
// then compares every answer. Nothing here touches the real Supabase project.
//
//   cd jalsetu/supabase/tests && npm install && node parity.mjs        (needs Python with Flask, and Deno)
//
// Set DENO to Deno's path if it isn't on PATH. Exit code 0 when every answer matched.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPABASE = path.resolve(HERE, "..");
const ROOT = path.resolve(SUPABASE, ".."); // jalsetu/
const DENO = process.env.DENO || "deno";
const PG_PORT = 54329, FLASK_PORT = 5055, DENO_PORT = 8000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Start both servers

const tmp = mkdtempSync(path.join(tmpdir(), "jalsetu-parity-"));
const children = [];

function start(name, cmd, args, opts, ready) {
  const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const log = { text: "" };
  const add = (b) => (log.text += b.toString());
  child.stdout.on("data", add);
  child.stderr.on("data", add);
  child.on("exit", (code) => code && console.error(`${name} stopped (${code}):\n${log.text.slice(-3000)}`));
  return { log, ready: waitFor(log, ready, name) };
}

async function waitFor(log, pattern, name, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (pattern.test(log.text)) return;
  throw new Error(`${name} didn't start:\n${log.text.slice(-3000)}`);
}

const pg = await PGlite.create();
await pg.exec("CREATE ROLE anon; CREATE ROLE authenticated;"); // Supabase's browser roles, which the tables lock out
await pg.exec(readFileSync(path.join(SUPABASE, "migrations", "001_jalsetu.sql"), "utf8"));
const pgServer = new PGLiteSocketServer({ db: pg, port: PG_PORT, host: "127.0.0.1" });
await pgServer.start();

const WEBHOOK_SECRET = "test-webhook-secret";
const common = { JALSETU_MAIL: "console", JALSETU_PAYMENTS: "demo", RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };
const flask = start("Flask", "python", ["app.py"], {
  cwd: ROOT,
  env: { ...process.env, ...common, JALSETU_DB: path.join(tmp, "flask.db"), JALSETU_SEED: "0", HOST: "127.0.0.1",
    PORT: String(FLASK_PORT), PYTHONUNBUFFERED: "1" },
}, /Running on/);
const deno = start("Deno", DENO, [
  "run", "--allow-net", "--allow-env", "--allow-read", "--no-lock", "--config", path.join(HERE, "deno.json"),
  path.join(SUPABASE, "functions", "api", "index.ts"),
], {
  cwd: SUPABASE,
  env: { ...process.env, ...common, SUPABASE_DB_URL: `postgres://postgres:postgres@127.0.0.1:${PG_PORT}/postgres`,
    SUPABASE_URL: "http://fake.supabase.local", SUPABASE_SERVICE_ROLE_KEY: "fake", SUPABASE_ANON_KEY: "fake",
    JALSETU_DB_CONNECTIONS: "1" },
}, /Listening on/);

function stopAll() {
  for (const c of children) c.kill();
  pgServer.stop().catch(() => {});
}
process.on("exit", stopAll);

await Promise.all([flask.ready, deno.ready]);
const sqlite = new DatabaseSync(path.join(tmp, "flask.db"));

// ---------------------------------------------------------------------------
// One server, as the story sees it

class Target {
  constructor(name, base, log, sql) {
    Object.assign(this, { name, base, log, sql, steps: [] });
  }

  async call(step, method, url, { body, form, token, device } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    if (device) headers["X-JalSetu-Device"] = device;
    const mark = this.log.text.length;
    const r = await fetch(this.base + "/api" + url, {
      method,
      headers,
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await r.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    this.steps.push({ step, method, url, status: r.status, json });
    return { status: r.status, json, mark };
  }

  /** The 6-digit code this server "emailed" to `email` after log position `mark`. */
  async code(email, mark) {
    const re = new RegExp(`Email to ${email.replace(/[.+]/g, "\\$&")}: Your JalSetu [a-z -]+ code: (\\d{6})`, "g");
    for (let i = 0; i < 50; i++, await sleep(100)) {
      const found = [...this.log.text.slice(mark).matchAll(re)];
      if (found.length) return found[found.length - 1][1];
    }
    throw new Error(`${this.name}: no code for ${email}`);
  }
}

const targets = [
  new Target("flask", `http://127.0.0.1:${FLASK_PORT}`, flask.log, async (q, p = []) => {
    const st = sqlite.prepare(q);
    return /^\s*select/i.test(q) ? st.all(...p) : st.run(...p);
  }),
  new Target("supabase", `http://127.0.0.1:${DENO_PORT}`, deno.log, async (q, p = []) => {
    let i = 0;
    return (await pg.query(q.replace(/\?/g, () => "$" + ++i), p)).rows;
  }),
];

// ---------------------------------------------------------------------------
// The story: everything a customer, a supplier and an admin do, plus the mistakes they make

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const PNG2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const form = (fields, files = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  for (const [k, list] of Object.entries(files)) for (const b of list) f.append(k, new Blob([b], { type: "image/png" }), "p.png");
  return f;
};
const DEV_C = "customer-browser-0001", DEV_S = "supplier-browser-0001", DEV_X = "stranger-browser-0001";

async function signUp(t, step, who, device) {
  const reg = await t.call(`${step}: sign up`, "POST", "/register", { body: who, device });
  const code = await t.code(who.email.toLowerCase(), reg.mark);
  const v = await t.call(`${step}: code`, "POST", "/register/verify",
    { body: { phone: who.phone, code, password: who.password }, device });
  return v.json.token;
}

async function story(t) {
  const now = Math.floor(Date.now() / 1000);
  // nobody signed in
  await t.call("health", "GET", "/health");
  await t.call("search, no shops yet", "GET", "/suppliers?lat=22.56&lng=88.39");
  await t.call("payments info", "GET", "/payments/info");
  await t.call("unknown address", "GET", "/nothing-here");
  await t.call("wrong method", "DELETE", "/suppliers");
  await t.call("id too big", "GET", "/suppliers/99999999999999999999999");
  await t.call("me, signed out", "GET", "/me");
  await t.call("orders, signed out", "GET", "/orders");

  // sign-up mistakes
  await t.call("sign up: no name", "POST", "/register", { body: {} });
  await t.call("sign up: bad phone", "POST", "/register", { body: { name: "A", phone: "12345" } });
  await t.call("sign up: no email", "POST", "/register", { body: { name: "A", phone: "9830012345" } });
  await t.call("sign up: short password", "POST", "/register",
    { body: { name: "A", phone: "9830012345", email: "a@b.co", password: "123" } });
  await t.call("sign up: supplier without price", "POST", "/register",
    { body: { name: "A", phone: "9830012345", email: "a@b.co", password: "secret1", role: "supplier" } });
  await t.call("sign up: price out of range", "POST", "/register",
    { body: { name: "A", phone: "9830012345", email: "a@b.co", password: "secret1", role: "supplier", jar_price: 5000 } });
  await t.call("sign up: price not a number", "POST", "/register",
    { body: { name: "A", phone: "9830012345", email: "a@b.co", password: "secret1", role: "supplier", jar_price: "abc" } });
  await t.call("sign up: name not text", "POST", "/register", { body: { name: ["x"] } });

  // the customer signs up, with a wrong code and a wrong password first
  const asha = { name: "Asha Das", phone: "+91 98300 12345", email: "Asha@Gmail.com", password: "secret1", role: "user" };
  const reg = await t.call("customer: sign up", "POST", "/register", { body: asha, device: DEV_C });
  const code = await t.code("asha@gmail.com", reg.mark);
  const wrong = code === "000000" ? "111111" : "000000";
  await t.call("customer: wrong code", "POST", "/register/verify", { body: { phone: asha.phone, code: wrong, password: "secret1" } });
  await t.call("customer: code too short", "POST", "/register/verify", { body: { phone: asha.phone, code: "12", password: "secret1" } });
  await t.call("customer: other password", "POST", "/register/verify", { body: { phone: asha.phone, code, password: "other12" } });
  const v = await t.call("customer: right code", "POST", "/register/verify",
    { body: { phone: asha.phone, code, password: "secret1" }, device: DEV_C });
  let cust = v.json.token;
  await t.call("customer: code used twice", "POST", "/register/verify", { body: { phone: asha.phone, code, password: "secret1" } });
  await t.call("customer: number taken", "POST", "/register", { body: asha });

  let sup = await signUp(t, "supplier", { name: "Ramesh Kumar", phone: "9830054321", email: "ramesh@example.com",
    password: "supply1", role: "supplier", jar_price: 40 }, DEV_S);
  let admin = await signUp(t, "admin", { name: "Admin", phone: "9830099999", email: "admin@example.com", password: "admin99" });
  await t.sql("UPDATE users SET role = 'admin' WHERE phone = '9830099999'");
  await t.call("me: customer", "GET", "/me", { token: cust });
  await t.call("admin page as customer", "GET", "/admin/overview", { token: cust });

  // signing in
  await t.call("sign in: wrong password", "POST", "/login", { body: { phone: "9830012345", password: "nope" } });
  await t.call("sign in: unknown number", "POST", "/login", { body: { phone: "9830000000", password: "secret1" } });
  for (let i = 0; i < 5; i++) {
    await t.call(`stranger guesses ${i + 1}`, "POST", "/login", { body: { phone: "9830012345", password: "guess" + i }, device: DEV_X });
  }
  await t.call("stranger is paused", "POST", "/login", { body: { phone: "9830012345", password: "secret1" }, device: DEV_X });
  const c2 = await t.call("owner still signs in on her phone", "POST", "/login",
    { body: { phone: "098300 12345", password: "secret1" }, device: DEV_C });
  cust = c2.json.token;
  admin = (await t.call("admin signs in", "POST", "/login", { body: { phone: "9830099999", password: "admin99" } })).json.token;

  // the supplier sets up their shop
  await t.call("listing: none yet", "GET", "/my-listing", { token: sup });
  await t.call("shop: none yet", "GET", "/my-shop", { token: sup });
  await t.call("aadhaar: before listing", "POST", "/my-aadhaar", { token: sup, form: form({ name: "R" }) });
  await t.call("listing: no name", "PUT", "/my-listing", { token: sup, body: {} });
  await t.call("listing: closing after midnight", "PUT", "/my-listing", { token: sup,
    body: { business_name: "Ramesh Water", lat: 22.5668, lng: 88.3902, price: 40, closes_at: "01:00" } });
  await t.call("listing: bad closing time", "PUT", "/my-listing", { token: sup,
    body: { business_name: "Ramesh Water", lat: 22.5668, lng: 88.3902, price: 40, closes_at: "9pm" } });
  const listing = { business_name: "Ramesh Water", lat: 22.5668, lng: 88.3902, price: 40, delivery_charge: 10,
    availability: true, address: "Beliaghata Main Rd", service_area: "Beliaghata, Phoolbagan", contact: "",
    closes_at: "23:59" };
  const saved = await t.call("listing: saved", "PUT", "/my-listing", { token: sup, body: listing });
  const sid = saved.json.id;
  await t.call("listing: read back", "GET", "/my-listing", { token: sup });
  await t.call("open before verified", "POST", `/my-shop/open`, { token: sup, body: { password: "supply1", in_stock: true } });
  await t.call("aadhaar: none yet", "GET", "/my-aadhaar", { token: sup });
  await t.call("aadhaar: no picture", "POST", "/my-aadhaar", { token: sup, form: form({ name: "Ramesh Kumar", last4: "1234", consent: "yes" }) });
  await t.call("aadhaar: not a picture", "POST", "/my-aadhaar",
    { token: sup, form: form({ name: "Ramesh Kumar", last4: "1234", consent: "yes" }, { image: [new Uint8Array([1, 2, 3])] }) });
  await t.call("aadhaar: no consent", "POST", "/my-aadhaar", { token: sup, form: form({ name: "Ramesh Kumar", last4: "12-34" }, { image: [PNG] }) });
  await t.call("aadhaar: sent", "POST", "/my-aadhaar", { token: sup, form: form({ name: "Ramesh Kumar", last4: "1234", consent: "yes" }, { image: [PNG] }) });
  await t.call("upi: none yet", "GET", "/my-upi", { token: sup });
  await t.call("upi: bad id", "POST", "/my-upi", { token: sup, form: form({ upi_id: "ramesh", password: "supply1" }, { qr: [PNG] }) });
  await t.call("upi: no picture first time", "POST", "/my-upi", { token: sup, form: form({ upi_id: "ramesh@okhdfcbank", password: "supply1" }) });
  await t.call("upi: wrong password", "POST", "/my-upi", { token: sup, form: form({ upi_id: "ramesh@okhdfcbank", password: "nope12" }, { qr: [PNG] }) });
  await t.call("upi: saved", "POST", "/my-upi", { token: sup, device: DEV_S, form: form({ upi_id: "ramesh@okhdfcbank", password: "supply1" }, { qr: [PNG] }) });
  await t.call("upi: read back", "GET", "/my-upi", { token: sup });

  // the admin checks the shop
  let list = await t.call("admin: shops", "GET", "/admin/suppliers", { token: admin });
  let row = list.json.find((s) => s.id === sid);
  await t.call("verify: aadhaar not approved", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: row.details_sig } });
  await t.call("aadhaar: admin looks", "GET", `/admin/suppliers/${sid}/aadhaar`, { token: admin });
  await t.call("aadhaar: reject without note", "POST", `/admin/suppliers/${sid}/aadhaar`, { token: admin, body: { decision: "rejected", submitted: row.aadhaar_submitted } });
  await t.call("aadhaar: old picture", "POST", `/admin/suppliers/${sid}/aadhaar`, { token: admin, body: { decision: "approved", submitted: 1 } });
  await t.call("aadhaar: approved", "POST", `/admin/suppliers/${sid}/aadhaar`, { token: admin, body: { decision: "approved", submitted: row.aadhaar_submitted } });
  await t.call("aadhaar: resend after approval", "POST", "/my-aadhaar", { token: sup, form: form({ name: "Ramesh Kumar", last4: "1234", consent: "yes" }, { image: [PNG] }) });
  await t.call("verify: no visit", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: row.details_sig } });
  await t.call("visit: unanswered", "POST", `/admin/suppliers/${sid}/visits`, { token: admin, form: form({ shop_found: "yes" }) });
  await t.call("visit: too many photos", "POST", `/admin/suppliers/${sid}/visits`,
    { token: admin, form: form({ shop_found: "yes", water_ok: "yes", wholesaler: "no" }, { photos: [PNG, PNG, PNG, PNG] }) });
  await t.call("visit: water failed", "POST", `/admin/suppliers/${sid}/visits`,
    { token: admin, form: form({ shop_found: "yes", water_ok: "no", wholesaler: "no", tds: "900", notes: "cloudy" }) });
  await t.call("verify: failed visit", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: row.details_sig } });
  const visit = await t.call("visit: passed", "POST", `/admin/suppliers/${sid}/visits`,
    { token: admin, form: form({ shop_found: "yes", water_ok: "yes", wholesaler: "yes", tds: "80", notes: "clean" }, { photos: [PNG, PNG2] }) });
  await t.call("visits: history", "GET", `/admin/suppliers/${sid}/visits`, { token: admin });
  await t.call("visits: photos", "GET", `/admin/visits/${visit.json.id}/photos`, { token: admin });
  await t.call("upi: admin looks", "GET", `/admin/suppliers/${sid}/upi`, { token: admin });
  await t.call("verify: stale page", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: "old" } });
  list = await t.call("admin: shops again", "GET", "/admin/suppliers", { token: admin });
  row = list.json.find((s) => s.id === sid);
  await t.call("verify: done", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: row.details_sig } });

  // the shop opens
  await t.call("open: wrong password", "POST", "/my-shop/open", { token: sup, body: { password: "nope12", in_stock: true } });
  await t.call("open: stock not said", "POST", "/my-shop/open", { token: sup, body: { password: "supply1" } });
  await t.call("open", "POST", "/my-shop/open", { token: sup, device: DEV_S, body: { password: "supply1", in_stock: true } });
  await t.call("open again", "POST", "/my-shop/open", { token: sup, body: { password: "supply1", in_stock: true } });
  await t.call("shop today", "GET", "/my-shop", { token: sup });

  // the customer orders
  await t.call("search", "GET", "/suppliers?lat=22.56&lng=88.39");
  await t.call("search: filters", "GET", "/suppliers?lat=22.56&lng=88.39&available=1&sort=price&q=ramesh&max_km=5&max_price=50");
  await t.call("search: no match", "GET", "/suppliers?q=nobody&lat=abc");
  await t.call("shop details", "GET", `/suppliers/${sid}`);
  await t.call("order: own shop", "POST", "/orders", { token: sup, body: { supplier_id: sid, address: "x" } });
  await t.call("order: price changed", "POST", "/orders", { token: cust, body: { supplier_id: sid, qty: 2, address: "12 Lake Rd", expect_price: 35, expect_delivery: 10 } });
  await t.call("order: no address", "POST", "/orders", { token: cust, body: { supplier_id: sid, qty: 2 } });
  await t.call("order: bad phone", "POST", "/orders", { token: cust, body: { supplier_id: sid, address: "x", phone: "123" } });
  await t.call("order: bad email", "POST", "/orders", { token: cust, body: { supplier_id: sid, address: "x", email: "nope" } });
  await t.call("order: too many jars", "POST", "/orders", { token: cust, body: { supplier_id: sid, address: "x", qty: 99 } });
  const ids = [];
  for (const n of [1, 2, 3]) {
    const o = await t.call(`order ${n}`, "POST", "/orders", { token: cust,
      body: { supplier_id: sid, qty: n + 1, address: "12 Lake Rd", note: "ring twice", slot: "today 5 pm", expect_price: 40, expect_delivery: 10 } });
    ids.push(o.json.id);
  }
  await t.call("order 4: too many waiting", "POST", "/orders", { token: cust, body: { supplier_id: sid, address: "12 Lake Rd" } });
  const [o1, o2, o3] = ids;
  await t.call("orders: customer", "GET", "/orders", { token: cust });
  await t.call("orders: supplier", "GET", "/supplier/orders", { token: sup });
  await t.call("status: customer can't accept", "PATCH", `/orders/${o1}`, { token: cust, body: { status: "accepted" } });
  await t.call("status: unknown", "PATCH", `/orders/${o1}`, { token: sup, body: { status: "toString" } });
  await t.call("status: someone else's", "PATCH", `/orders/${o1}`, { token: admin, body: { status: "accepted" } });
  await t.call("status: accepted", "PATCH", `/orders/${o1}`, { token: sup, body: { status: "accepted" } });
  await t.call("status: on the way", "PATCH", `/orders/${o1}`, { token: sup, body: { status: "out_for_delivery" } });
  await t.call("status: cancel", "PATCH", `/orders/${o2}`, { token: cust, body: { status: "cancelled" } });
  await t.call("status: cancel again", "PATCH", `/orders/${o2}`, { token: cust, body: { status: "cancelled" } });

  // paying for order 1: received, the QR, "I've paid", undo, then a pretend online payment
  await t.call("pay: before received", "GET", `/orders/${o1}/pay-to-seller`, { token: cust });
  await t.call("received", "POST", `/orders/${o1}/received`, { token: cust });
  await t.call("received twice", "POST", `/orders/${o1}/received`, { token: cust });
  await t.call("pay to seller", "GET", `/orders/${o1}/pay-to-seller`, { token: cust });
  await t.call("i paid: bad method", "POST", `/orders/${o1}/i-paid`, { token: cust, body: { method: "card" } });
  await t.call("i paid by qr", "POST", `/orders/${o1}/i-paid`, { token: cust, body: { method: "qr" } });
  await t.call("pay to seller: already said", "GET", `/orders/${o1}/pay-to-seller`, { token: cust });
  await t.call("pay online: already said", "POST", `/orders/${o1}/pay`, { token: cust });
  await t.call("undo i paid", "DELETE", `/orders/${o1}/i-paid`, { token: cust });
  const pay = await t.call("pay online", "POST", `/orders/${o1}/pay`, { token: cust });
  await t.call("pay online again reuses", "POST", `/orders/${o1}/pay`, { token: cust });
  await t.call("pay verify: unknown", "POST", `/orders/${o1}/pay/verify`, { token: cust, body: { provider_order_id: "nope" } });
  await t.call("pay verify", "POST", `/orders/${o1}/pay/verify`, { token: cust, body: { provider_order_id: pay.json.provider_order_id, payment_id: "pay_1" } });
  await t.call("pay verify twice", "POST", `/orders/${o1}/pay/verify`, { token: cust, body: { provider_order_id: pay.json.provider_order_id, payment_id: "pay_1" } });
  await t.call("collected: already paid", "POST", `/orders/${o1}/collected`, { token: sup, body: { method: "cash" } });
  await t.call("webhook: bad signature", "POST", "/payments/razorpay/webhook", { body: { event: "order.paid" } });
  const hook = async (step, text) => {
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(text).digest("hex");
    const r = await fetch(t.base + "/api/payments/razorpay/webhook",
      { method: "POST", headers: { "Content-Type": "application/json", "X-Razorpay-Signature": sig }, body: text });
    t.steps.push({ step, method: "POST", url: "/payments/razorpay/webhook", status: r.status, json: await r.json() });
  };
  await hook("webhook: signed, unknown payment", JSON.stringify({ event: "order.paid",
    payload: { order: { entity: { id: "order_unknown" } }, payment: { entity: { id: "pay_9" } } } }));
  await hook("webhook: signed, other event", JSON.stringify({ event: "payment.failed" }));
  await hook("webhook: signed, not JSON", "not json");
  await hook("webhook: signed, missing parts", JSON.stringify({ event: "order.paid", payload: {} }));

  // order 3: delivered, the customer says cash, the seller says it didn't arrive, then it did
  for (const s of ["accepted", "out_for_delivery", "delivered"]) await t.call(`order 3 ${s}`, "PATCH", `/orders/${o3}`, { token: sup, body: { status: s } });
  await t.call("i paid before received", "POST", `/orders/${o3}/i-paid`, { token: cust, body: { method: "cash" } });
  await t.call("not received: nothing said", "POST", `/orders/${o3}/not-received`, { token: sup });
  await t.call("received after delivered", "POST", `/orders/${o3}/received`, { token: cust });
  await t.call("i paid cash", "POST", `/orders/${o3}/i-paid`, { token: cust, body: { method: "cash" } });
  await t.call("not received", "POST", `/orders/${o3}/not-received`, { token: sup });
  await t.call("collected: bad method", "POST", `/orders/${o3}/collected`, { token: sup, body: { method: "card" } });
  await t.call("collected cash", "POST", `/orders/${o3}/collected`, { token: sup, body: { method: "cash" } });
  await t.call("my payments", "GET", "/my-payments", { token: sup });
  await t.call("orders after paying", "GET", "/orders", { token: cust });

  // reviews and problem reports
  await t.call("review: not delivered", "POST", `/suppliers/${sid}/reviews`, { token: cust, body: { rating: 5, order_id: o2 } });
  await t.call("review: bad rating", "POST", `/suppliers/${sid}/reviews`, { token: cust, body: { rating: 9, order_id: o1 } });
  await t.call("review", "POST", `/suppliers/${sid}/reviews`,
    { token: cust, body: { rating: 4, comment: "On time", order_id: o1, on_time: true, quality_ok: 1, quantity_ok: false } });
  await t.call("review twice", "POST", `/suppliers/${sid}/reviews`, { token: cust, body: { rating: 5, order_id: o1 } });
  await t.call("review latest without order id", "POST", `/suppliers/${sid}/reviews`, { token: cust, body: { rating: 3 } });
  await t.call("review: none left", "POST", `/suppliers/${sid}/reviews`, { token: cust, body: { rating: 3 } });
  await t.call("report: no category", "POST", `/orders/${o1}/reports`, { token: cust, body: {} });
  await t.call("report: other needs words", "POST", `/orders/${o1}/reports`, { token: cust, body: { category: "other" } });
  const rep = await t.call("report", "POST", `/orders/${o1}/reports`, { token: cust, body: { category: "late", message: "Came at 9" } });
  await t.call("report twice", "POST", `/orders/${o1}/reports`, { token: cust, body: { category: "late" } });

  // the admin's pages
  await t.call("overview", "GET", "/admin/overview", { token: admin });
  await t.call("feedback", "GET", "/admin/feedback", { token: admin });
  await t.call("report: bad status", "PATCH", `/admin/reports/${rep.json.id}`, { token: admin, body: { status: "maybe" } });
  await t.call("report: resolved", "PATCH", `/admin/reports/${rep.json.id}`, { token: admin, body: { status: "resolved" } });
  await t.call("report: unknown", "PATCH", "/admin/reports/999", { token: admin, body: { status: "open" } });
  await t.call("admin payments", "GET", "/admin/payments", { token: admin });
  await t.call("settle: too much", "POST", `/admin/suppliers/${sid}/settlements`, { token: admin, body: { amount: 100 } });
  await t.call("settle: bad amount", "POST", `/admin/suppliers/${sid}/settlements`, { token: admin, body: { amount: 0 } });
  await t.call("settle", "POST", `/admin/suppliers/${sid}/settlements`, { token: admin, body: { amount: 5, note: "paid at the shop" } });
  await t.call("payout account: bad", "POST", `/admin/suppliers/${sid}/payout-account`, { token: admin, body: { account: "bank123" } });
  await t.call("payout account", "POST", `/admin/suppliers/${sid}/payout-account`, { token: admin, body: { account: "acc_GRWKk7qQsLnDjX" } });
  await t.call("payout account removed", "POST", `/admin/suppliers/${sid}/payout-account`, { token: admin, body: { account: "" } });
  await t.call("reset code: bad number", "POST", "/admin/reset-codes", { token: admin, body: { phone: "12" } });
  await t.call("reset code: unknown", "POST", "/admin/reset-codes", { token: admin, body: { phone: "9830000000" } });
  const given = await t.call("reset code", "POST", "/admin/reset-codes", { token: admin, body: { phone: "9830054321" } });
  await t.call("reset with the admin's code, any browser", "POST", "/password/reset",
    { body: { phone: "9830054321", code: given.json.code, password: "supply1" }, device: DEV_X });
  await t.call("supplier signs in again", "POST", "/login", { body: { phone: "9830054321", password: "supply1" }, device: DEV_S });
  await t.call("old supplier sign-in ended", "GET", "/me", { token: sup });
  sup = (await t.call("supplier on a new sign-in", "POST", "/login",
    { body: { phone: "9830054321", password: "supply1" }, device: DEV_S })).json.token;
  await t.call("reset code for an admin", "POST", "/admin/reset-codes", { token: admin, body: { phone: "9830099999" } });

  // a forgotten password
  await t.call("forgot: bad number", "POST", "/password/forgot", { body: { phone: "1" } });
  await t.call("forgot: unknown", "POST", "/password/forgot", { body: { phone: "9830000000" } });
  const forgot = await t.call("forgot", "POST", "/password/forgot", { body: { phone: "9830012345" }, device: DEV_C });
  const resetCode = await t.code("asha@gmail.com", forgot.mark);
  await t.call("reset: short password", "POST", "/password/reset", { body: { phone: "9830012345", code: resetCode, password: "1" }, device: DEV_C });
  await t.call("reset: from another browser", "POST", "/password/reset",
    { body: { phone: "9830012345", code: resetCode, password: "newpass1" }, device: DEV_X });
  await t.call("reset", "POST", "/password/reset", { body: { phone: "9830012345", code: resetCode, password: "newpass1" }, device: DEV_C });
  await t.call("old sign-in ended", "GET", "/me", { token: cust });
  await t.call("old password", "POST", "/login", { body: { phone: "9830012345", password: "secret1" }, device: DEV_C });
  cust = (await t.call("new password", "POST", "/login", { body: { phone: "9830012345", password: "newpass1" }, device: DEV_C })).json.token;

  // the seller changes checked details: the shop waits for an admin again
  await t.call("listing: renamed and moved", "PUT", "/my-listing",
    { token: sup, body: { ...listing, business_name: "Ramesh Water Plus", lat: 22.5768, contact: "9830011111" } });
  list = await t.call("admin: sees the changes", "GET", "/admin/suppliers", { token: admin });
  row = list.json.find((s) => s.id === sid);
  await t.call("verify: moved, visit again", "POST", `/admin/suppliers/${sid}/verify`, { token: admin, body: { details_sig: row.details_sig } });
  await t.call("upi: new picture", "POST", "/my-upi", { token: sup, form: form({ upi_id: "ramesh2@okaxis", password: "supply1" }, { qr: [PNG2] }) });
  await t.call("listing after changes", "GET", "/my-listing", { token: sup });
  await t.call("order: hidden shop", "POST", "/orders", { token: cust, body: { supplier_id: sid, address: "x" } });

  // closing turns down waiting requests; a shop left open from yesterday closes by itself
  await t.call("close", "POST", "/my-shop/close", { token: sup, body: { password: "supply1", in_stock: false } });
  await t.call("close again", "POST", "/my-shop/close", { token: sup, body: { password: "supply1", in_stock: false } });
  await t.sql("INSERT INTO shop_hours(supplier_id, opened, open_stock) VALUES(?, ?, 1)", [sid, now - 2 * 86400]);
  await t.call("left open: admin", "GET", "/admin/suppliers", { token: admin });
  await t.call("left open: supplier", "GET", "/my-shop", { token: sup });
  await t.call("orders: supplier at the end", "GET", "/supplier/orders", { token: sup });
  await t.call("overview at the end", "GET", "/admin/overview", { token: admin });

  // signing out
  await t.call("sign out", "POST", "/logout", { token: cust });
  await t.call("me after sign out", "GET", "/me", { token: cust });
  await t.call("sign out without a token", "POST", "/logout");
  await t.call("admin health", "GET", "/admin/health", { token: admin });
}

// ---------------------------------------------------------------------------
// Compare

// values that differ between any two runs: times, tokens, codes, payment ids, fingerprints
const TIME = /^(ts|created|expires|opened|closed|visited|updated|submitted|decided|now|started|last_seen|open_since|closed_today|last_left_open|resolved_ts|generated_at|upi_updated|aadhaar_submitted|.*_at)$/;
const VARIES = new Set(["token", "session", "code", "provider_order_id", "details_sig"]);

function normal(x, key = "") {
  if (Array.isArray(x)) return x.map((v) => normal(v));
  if (x && typeof x === "object") {
    const out = {};
    for (const k of Object.keys(x).sort()) if (k !== "session") out[k] = normal(x[k], k);
    // Postgres uses up an id when an insert fails (a second review of one delivery), SQLite doesn't: review ids
    // may differ, and nothing depends on their numbers
    if ("rating" in out && "comment" in out && "id" in out) out.id = "<id>";
    return out;
  }
  if (VARIES.has(key) && x !== null) return "<varies>";
  if (TIME.test(key) && typeof x === "number") return "<time>";
  if (typeof x === "number") return Math.round(x * 1e6) / 1e6;
  return x;
}

function diff(a, b, at = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => diff(a[k], b[k], `${at}.${k}`));
  }
  return [`${at || "(whole reply)"}: flask ${JSON.stringify(a)?.slice(0, 200)}  supabase ${JSON.stringify(b)?.slice(0, 200)}`];
}

// steps whose words differ on purpose, so only their status is compared: the health page checks other things on
// Supabase (no disk, no debug mode), and admin passwords are changed with tools/supabase.mjs instead of flask
const STATUS_ONLY = new Set(["admin health", "reset code for an admin"]);

// A stand-in for the Supabase project's address, for the website's own code (web_client_test.ts): supabase-js asks
// /auth/v1/user to check a new sign-in and /auth/v1/logout to end one; /functions/v1/api goes to the server code.
const GATEWAY_PORT = 54330;
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/auth/v1/user") {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    const claims = JSON.parse(Buffer.from(token.split(".")[1] || "", "base64url").toString() || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ id: claims.sub, aud: "authenticated", role: "authenticated",
      email: "someone@accounts.jalsetu.app", app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() }));
  }
  if (url.pathname === "/auth/v1/logout") return res.writeHead(204).end();
  if (url.pathname.startsWith("/functions/v1/api/")) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await fetch(`http://127.0.0.1:${DENO_PORT}` + url.pathname.replace("/functions/v1", "") + url.search, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "content-length"].includes(k))),
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") || "application/json" });
    return res.end(Buffer.from(await r.arrayBuffer()));
  }
  res.writeHead(404).end();
});
await new Promise((r) => gateway.listen(GATEWAY_PORT, "127.0.0.1", r));

function webClientTest() {
  return new Promise((resolve) => {
    const child = spawn(DENO, ["run", "--allow-net", "--allow-env", "--allow-read", "--no-lock", "--location",
      "http://localhost/", "--config", path.join(HERE, "deno.web.json"), path.join(HERE, "web_client_test.ts")], {
      cwd: HERE,
      env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "fake" },
    });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("exit", () => resolve(out));
  });
}

let failures = 0;
try {
  for (const t of targets) await story(t);
  const web = await webClientTest();
  console.log("\nThe website's own code (lib/api.ts with supabase-js):\n" + web.replace(/\x1b\[[0-9;]*m/g, "").trim()
    .split("\n").filter((l) => !/^Download/.test(l)).join("\n") + "\n");
  if (!web.includes("WEB CLIENT OK")) failures++;
  const [f, s] = targets;
  for (let i = 0; i < Math.max(f.steps.length, s.steps.length); i++) {
    const a = f.steps[i], b = s.steps[i];
    if (!a || !b || a.step !== b.step) {
      console.log(`STEP ORDER DIFFERS at ${i}: ${a?.step} / ${b?.step}`);
      failures++;
      break;
    }
    const problems = [];
    if (a.status !== b.status) problems.push(`status: flask ${a.status}  supabase ${b.status}`);
    if (!STATUS_ONLY.has(a.step)) problems.push(...diff(normal(a.json), normal(b.json)));
    if (problems.length) {
      failures++;
      console.log(`✗ ${a.step}  (${a.method} ${a.url})`);
      for (const p of problems.slice(0, 12)) console.log("    " + p);
    }
  }
  console.log(`\n${f.steps.length} steps, ${failures} with differences`);
  const health = s.steps.find((x) => x.step === "admin health");
  console.log("supabase health checks:", JSON.stringify(health?.json?.checks?.map((c) => `${c.level}: ${c.title}`)));
  const crashes = deno.log.text.split(/\n(?=\S)/).filter((x) => x.includes("Unhandled error"));
  if (crashes.length) {
    failures++;
    console.log(`\n${crashes.length} crashes in the Supabase server code. The first:\n${crashes[0].slice(0, 2500)}`);
  }
} catch (e) {
  failures++;
  console.error(e);
  console.error("--- supabase log ---\n" + deno.log.text.slice(-4000));
} finally {
  gateway.close();
  stopAll();
  sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
