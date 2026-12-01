// Emails: the 6-digit codes for signing up and for a forgotten password (was backend/mail.py).
//
// People still sign in with their phone number and password; the code goes to the email address they give at sign-up.
// JALSETU_MAIL says how codes go out:
// - "console" (the default): nothing is emailed. Each code is written to this function's log (Supabase dashboard ->
//   Edge Functions -> api -> Logs). Fine for trying things out; nobody receives their code.
// - "smtp": sent through an email account. Set SMTP_USER and SMTP_PASSWORD, and, for anything other than Gmail,
//   SMTP_HOST and SMTP_PORT too. MAIL_FROM is the sender people see (default: SMTP_USER).
//
// With Gmail (for example jalsetu075@gmail.com): turn on 2-Step Verification for the account, then create an "App
// password" (Google Account -> Security -> App passwords). Google shows 16 letters once: that is SMTP_PASSWORD. Supabase
// doesn't let its functions use port 587, so this talks to Gmail on port 465 (SMTP_PORT, the default), which is
// encrypted from the first byte. A free Gmail account sends about 500 emails a day: keep JALSETU_EMAIL_DAILY_LIMIT below.
//
// JalSetu makes each code itself and checks it itself (auth.ts); the email account only delivers it.
import { cfg } from "./config.ts";

export const PROVIDERS = ["console", "smtp"];

const SUBJECT = { signup: "Your JalSetu sign-up code: {code}", reset: "Your JalSetu password reset code: {code}" };
const BODY = {
  signup: "Your JalSetu code is {code}.\n\nEnter it to finish creating your account. It works for 15 minutes.\n\n" +
    "Never share it with anyone: JalSetu will never ask you for it. If you didn't try to sign up, you can " +
    "ignore this email.",
  reset: "Your code to reset your JalSetu password is {code}.\n\nIt works for 15 minutes.\n\nNever share it with " +
    "anyone: JalSetu will never ask you for it. If you didn't ask to reset your password, ignore this email; " +
    "your password hasn't changed.",
};

/** The email couldn't be sent: a setting is missing, or the email server refused or couldn't be reached. The reason
 *  goes to the log; the person only hears that the code couldn't be sent. */
export class MailError extends Error {}

/** The settings the chosen way of emailing still needs, or a problem with JALSETU_MAIL itself. Empty when all is set. */
export function missingSettings(): string[] {
  const provider = cfg.MAIL_PROVIDER;
  if (!PROVIDERS.includes(provider)) return [`JALSETU_MAIL is '${provider}', which isn't one of: ${PROVIDERS.join(", ")}`];
  if (provider === "console") return [];
  const all = { SMTP_HOST: cfg.SMTP_HOST, SMTP_PORT: cfg.SMTP_PORT, SMTP_USER: cfg.SMTP_USER, SMTP_PASSWORD: cfg.SMTP_PASSWORD };
  return Object.entries(all).filter(([, v]) => !v).map(([k]) => k);
}

/** jalsetu075@gmail.com -> ja•••@gmail.com: enough for the person to recognise their address, without showing it
 *  whole to whoever typed a phone number. */
export function masked(email: string | null): string {
  const s = email || "";
  const at = s.indexOf("@");
  return at >= 0 && s.slice(at + 1) ? Array.from(s.slice(0, at)).slice(0, 2).join("") + "•••@" + s.slice(at + 1) : "•••";
}

// ---------------------------------------------------------------------------
// A small SMTP client: enough to sign in to an email account and hand over one plain-text email.

const enc = new TextEncoder();
const dec = new TextDecoder();

class SmtpLine {
  private buf = "";
  constructor(private conn: Deno.Conn) {}

  /** One reply from the server (it may span several lines: "250-…" then "250 …"). Fails unless its code is `want`. */
  async expect(want: number): Promise<string> {
    const lines: string[] = [];
    for (;;) {
      let nl = this.buf.indexOf("\r\n");
      while (nl < 0) {
        const chunk = new Uint8Array(4096);
        const n = await this.conn.read(chunk);
        if (n === null) throw new MailError("the email server closed the connection");
        this.buf += dec.decode(chunk.subarray(0, n));
        nl = this.buf.indexOf("\r\n");
      }
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 2);
      lines.push(line);
      if (line[3] !== "-") break;
    }
    const reply = lines.join(" | ");
    if (Number(reply.slice(0, 3)) !== want) throw new MailError(reply.slice(0, 300));
    return reply;
  }

  async send(line: string, want: number): Promise<string> {
    await this.conn.write(enc.encode(line + "\r\n"));
    return this.expect(want);
  }
}

/** "JalSetu <jalsetu075@gmail.com>" -> ["JalSetu", "jalsetu075@gmail.com"]; a bare address has no name. */
function parseAddr(s: string): [string, string] {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(s);
  return m ? [m[1].replace(/^"|"$/g, ""), m[2]] : ["", s.trim()];
}

async function smtp(to: string, subject: string, body: string): Promise<void> {
  const [name, address] = parseAddr(cfg.MAIL_FROM || cfg.SMTP_USER);
  const port = Number(cfg.SMTP_PORT);
  if (port === 25 || port === 587) throw new MailError(`Supabase's servers can't use port ${port}: use 465 (SMTP_PORT)`);
  let conn: Deno.Conn;
  try {
    conn = await Deno.connectTls({ hostname: cfg.SMTP_HOST, port });
  } catch (e) {
    throw new MailError(`couldn't reach ${cfg.SMTP_HOST}:${port}: ${(e as Error).message}`);
  }
  const timer = setTimeout(() => conn.close(), 15_000); // like the 15-second timeout before
  try {
    const s = new SmtpLine(conn);
    await s.expect(220);
    await s.send("EHLO jalsetu", 250);
    await s.send("AUTH LOGIN", 334);
    await s.send(btoa(cfg.SMTP_USER), 334);
    try {
      await s.send(btoa(cfg.SMTP_PASSWORD), 235);
    } catch (e) {
      throw new MailError(`the email server refused the sign-in (for Gmail, SMTP_PASSWORD must be an App password): ${(e as Error).message}`);
    }
    await s.send(`MAIL FROM:<${address}>`, 250);
    await s.send(`RCPT TO:<${to}>`, 250);
    await s.send("DATA", 354);
    const from = `${name || "JalSetu"} <${address}>`;
    const message = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${crypto.randomUUID()}@${address.split("@")[1] || "jalsetu"}>`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      ...body.split("\n").map((l) => (l.startsWith(".") ? "." + l : l)), // a line starting with "." is doubled
    ].join("\r\n");
    await s.send(message + "\r\n.", 250);
    await s.send("QUIT", 221).catch(() => {});
  } catch (e) {
    throw e instanceof MailError ? e : new MailError(`${(e as Error).name}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
}

/** Email `code` to `email`. purpose: "signup" or "reset" (decides the wording). Returns how it went out: "email" or
 *  "console". Throws MailError when it couldn't be sent, after writing the reason to the log. */
export async function sendCode(email: string, code: string, purpose: "signup" | "reset"): Promise<"email" | "console"> {
  const problem = missingSettings();
  if (problem.length) {
    console.error(`Can't email a code: missing settings for JALSETU_MAIL='${cfg.MAIL_PROVIDER}': ${problem.join(", ")}`);
    throw new MailError("email settings are missing");
  }
  const subject = SUBJECT[purpose].replace("{code}", code);
  const text = BODY[purpose].replace("{code}", code);
  if (cfg.MAIL_PROVIDER === "console") {
    console.warn(`Email to ${email}: ${subject}`);
    return "console";
  }
  try {
    await smtp(email, subject, text);
  } catch (e) {
    console.error(`Email to ${masked(email)} not sent: ${(e as Error).message}`);
    throw e instanceof MailError ? e : new MailError(String(e));
  }
  // the code itself is never logged once real emails go out: the log isn't a safe place for it
  console.info(`Email code (${purpose}) sent to ${masked(email)}`);
  return "email";
}
