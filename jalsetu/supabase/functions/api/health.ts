// Is the server healthy? (was backend/health.py) /api/health answers uptime monitors (services outside that check the
// site every few minutes and alert someone when it stops answering). /api/admin/health gives the admin the details:
// the database, recent crashes, the email budget and risky settings. recordError() remembers each crash for that page.
import { auth, emailsSentToday } from "./auth.ts";
import { cfg, STARTED } from "./config.ts";
import { db } from "./db.ts";
import { json, route } from "./http.ts";
import * as mail from "./mail.ts";
import { now } from "./util.ts";

const ERRORS_KEPT_DAYS = 7;
const MB = 1024 ** 2;
const FREE_PLAN_DB_MB = 500; // a free Supabase project's database may hold this much

/** null when the database answers and JalSetu's tables are there, otherwise what's wrong. */
async function databaseProblem(): Promise<string | null> {
  try {
    await db.query("SELECT 1 FROM users LIMIT 1");
    await db.query("SELECT 1 FROM known_devices LIMIT 1"); // made by the newest part of the tables
  } catch (e) {
    return `The database can't be read: ${(e as Error).message}`;
  }
  return null;
}

route("GET", "/health", async () => {
  // 200 {"ok": true} when the server and its database work, 503 {"ok": false} when they don't. No details: anyone can
  // open this address.
  return (await databaseProblem()) ? json({ ok: false }, 503) : json({ ok: true });
});

/** Remember a crashed request for the admin. If even that fails, the crash is still in the function's log. */
export async function recordError(method: string, path: string, error: unknown) {
  try {
    const t = now();
    const e = error as Error;
    await db.tx(async (tx) => {
      await tx.run("DELETE FROM server_errors WHERE ts < ?", [t - ERRORS_KEPT_DAYS * 86400]);
      await tx.run("INSERT INTO server_errors(ts,method,path,error) VALUES(?,?,?,?)",
        [t, method, path.slice(0, 200), `${e?.name ?? "Error"}: ${e?.message ?? String(error)}`.slice(0, 300)]);
    });
  } catch (e) { // this runs while handling a crash, so it must never crash itself
    console.error("Couldn't record the crash for the admin's Server health page:", e);
  }
}

route("GET", "/admin/health", async (r) => {
  // Every check with a level: "ok", "info" (fine while trying things out, matters once people use the site), "warn"
  // or "bad".
  await auth(r, "admin");
  const t = now();
  const checks: { level: string; title: string; detail: string }[] = [];
  const add = (level: string, title: string, detail: string) => checks.push({ level, title, detail });

  const problem = await databaseProblem();
  if (problem) {
    add("bad", "Database", problem);
  } else {
    const size = (await db.one("SELECT pg_database_size(current_database()) n"))!.n / MB;
    const level = size > 0.9 * FREE_PLAN_DB_MB ? "bad" : size > 0.7 * FREE_PLAN_DB_MB ? "warn" : "ok";
    add(level, "Database", `Answering, tables in place, ${size.toFixed(1)} MB used` +
      (level === "ok" ? "" : `. A free Supabase project holds ${FREE_PLAN_DB_MB} MB: once full, nothing new can be saved`));
  }

  const errors = await db.query(
    "SELECT ts, method, path, error FROM server_errors WHERE ts > ? ORDER BY id DESC LIMIT 20",
    [t - ERRORS_KEPT_DAYS * 86400],
  );
  const today = errors.filter((e) => e.ts > t - 86400).length;
  if (today) {
    add(today >= 10 ? "bad" : "warn", "Crashes",
      `${today} ${today === 1 ? "request" : "requests"} crashed in the last 24 hours. The latest is listed below`);
  } else {
    add("ok", "Crashes", "No request crashed in the last 24 hours");
  }

  // the demo customer, the 5 demo suppliers (tools/supabase.mjs seed-demo) and their passwords are written in the code
  const demo = (await db.one("SELECT COUNT(*) n FROM users WHERE phone = '9000000001' OR phone LIKE '900000010_'"))!.n;
  if (demo) {
    add("info", "Demo data", `${demo} demo accounts with passwords written in the code, and their pretend shops in ` +
      "Kolkata, are in this database. Fine for trying things out. Once real people use the site, anyone could sign in " +
      "as a demo shop and see real customers' orders: remove them with: node tools/supabase.mjs remove-demo");
  }

  const mailMissing = mail.missingSettings();
  if (mailMissing.length) {
    add("bad", "Email codes", "Codes can't be emailed, so nobody can sign up or reset a password: " +
      mailMissing.join("; ") + " (see supabase/functions/api/mail.ts)");
  } else if (cfg.MAIL_PROVIDER === "console") {
    add("warn", "Email codes", "No email account is connected: codes only appear in the function's log, so people " +
      "don't receive them. Set JALSETU_MAIL=smtp, SMTP_USER and SMTP_PASSWORD (supabase/functions/api/mail.ts)");
  } else {
    add("ok", "Email codes", `Sent from ${mail.masked(cfg.MAIL_FROM || cfg.SMTP_USER)} through ${cfg.SMTP_HOST}. ` +
      "If people say no code arrives, ask them to look in Spam, then check the function's log");
  }

  const sent = await emailsSentToday(db);
  const limit = cfg.EMAIL_DAILY_LIMIT;
  const level = sent >= limit ? "bad" : sent >= 0.8 * limit ? "warn" : "ok";
  add(level, "Email budget", `${sent} of ${limit} code emails used in the last 24 hours` +
    (level === "bad" ? ". New codes are refused until older ones pass 24 hours" : ""));

  if (!cfg.VERIFY_EMAILS) {
    add("warn", "Email check at sign-up", "Off (JALSETU_VERIFY_EMAILS=0): people can sign up without a code, with any email address");
  }

  const how = cfg.PAYMENTS;
  if (how === "off") {
    add("info", "Online payment", "Off (JALSETU_PAYMENTS): customers pay the delivery person in cash");
  } else if (how === "demo") {
    add("warn", "Online payment", "Pretend mode (JALSETU_PAYMENTS=demo): customers tap through a fake UPI payment " +
      "and no money moves. Never use it on a public site");
  } else if (how === "razorpay") {
    const missing = (["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"] as const).filter((k) => !cfg[k]);
    const unpaidOut = (await db.one(`SELECT COUNT(*) n FROM suppliers s WHERE s.verified = 1
        AND NOT EXISTS (SELECT 1 FROM payout_accounts pa WHERE pa.supplier_id = s.id)`))!.n;
    if (missing.length) {
      add("bad", "Online payment", "Razorpay is chosen, but these settings are empty: " + missing.join(", "));
    } else {
      add(unpaidOut ? "warn" : "ok", "Online payment", "Through Razorpay" + (unpaidOut
        ? `. ${unpaidOut} verified ${unpaidOut === 1 ? "shop has" : "shops have"} no payout account yet, so their ` +
          "customers can only pay cash (Payments tab)"
        : ""));
    }
  } else {
    add("bad", "Online payment", `JALSETU_PAYMENTS is '${how}', which isn't off, demo or razorpay`);
  }
  const twice = (await db.one("SELECT COUNT(*) n FROM payments WHERE status = 'duplicate'"))!.n;
  if (twice) {
    add("bad", "Paid twice", `${twice} ${twice === 1 ? "payment" : "payments"} arrived for orders that were already ` +
      "paid. Refund them in the Razorpay Dashboard (listed on the Payments tab)");
  }

  if (!r.clientIp()) {
    add("info", "Limits per internet address", "Off: this request didn't say which internet address it came from " +
      "(JALSETU_IP_HEADER), so limits per address can't count visitors apart");
  }

  return json({ checks, errors, started: STARTED, now: t });
});
