// Accounts and sessions: register, sign in, sign out, current user, forgotten passwords, and the auth() guard
// (was backend/auth.py). Supabase Auth keeps the passwords and hands out sessions; everything JalSetu decides itself
// (limits on wrong passwords, known devices, emailed codes, the email budget) works exactly as before.
import type { Session } from "@supabase/supabase-js";
import { cfg } from "./config.ts";
import { type Db, isUniqueViolation, type Row } from "./db.ts";
import { json, type Req, route, type User } from "./http.ts";
import * as mail from "./mail.ts";
import * as supa from "./supa.ts";
import {
  checkSecret,
  type Data,
  fail,
  hashSecret,
  normalizeEmail,
  normalizePhone,
  now,
  number,
  randomBelow,
  sha256,
  text,
} from "./util.ts";

export const LIMITS: Record<string, [number, number]> = { // kind of try: [how many are allowed, within how many seconds]
  wrong_password: [5, 5 * 60], // wrong passwords for one account from browsers it never signed in on
  wrong_password_device: [5, 5 * 60], // wrong passwords for one account on one of its known browsers
  wrong_password_ip: [20, 15 * 60], // wrong passwords from one internet address, whichever accounts they're for
  signup_ip: [10, 3600], // sign-ups started from one internet address
  reset_ip: [10, 3600], // forgot-password emails asked for from one internet address
};
const SEEN_EVERY = 60; // refresh users.last_seen at most once a minute per account

const CODE_TTL = 15 * 60; // an emailed code (sign-up or password reset) works for 15 minutes ...
const CODE_TRIES = 5; // ... and survives this many wrong guesses
const CODES_PER_HOUR = 3; // codes one number (or one email address) can ask for per hour, for each purpose
const CODES_PER_DAY = 6; // ... and per day, from browsers that aren't known devices

const NOT_SENT = "We couldn't email you a code just now. Try again in a minute, or call JalSetu support";
const TAKEN = "This phone number is already registered. Sign in instead";
const EXPIRED = "This code has expired or was already used. Ask for a new one";

function bearer(r: Req): string {
  const header = r.header("authorization");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

export async function currentUser(r: Req): Promise<User | null> {
  const claims = await supa.verify(bearer(r));
  if (!claims) return null;
  const t = now();
  const user = await r.db.one(
    `SELECT u.id, u.name, u.phone, u.role, u.jar_price, u.last_seen FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.session_id = ? AND s.expires > ? AND u.auth_id = ?`,
    [claims.session_id, t, claims.sub],
  );
  if (!user) return null;
  const seen = user.last_seen;
  delete user.last_seen;
  if ((seen || 0) < t - SEEN_EVERY) await markSeen(r.db, user.id, t);
  return user as User;
}

export async function markSeen(db: Db, userId: number, t = now()) {
  await db.run("UPDATE users SET last_seen = ? WHERE id = ?", [t, userId]);
}

/** Require a signed-in user (optionally with one of `roles`); the user is put in r.user. */
export async function auth(r: Req, ...roles: string[]): Promise<User> {
  const user = await currentUser(r);
  if (!user) fail("Sign in required", 401);
  if (roles.length && !roles.includes(user.role)) fail("Not allowed", 403);
  return (r.user = user);
}

/** What the browser may know about an account. jar_price: the 20 L jar price a supplier gave at sign-up. */
function publicUser(u: Row) {
  return { id: u.id, name: u.name, phone: u.phone, role: u.role, jar_price: u.jar_price };
}

// ---------------------------------------------------------------------------
// Limits on repeated tries (LIMITS above). The tries are rows in the attempts table.

/** Count one try of LIMITS[kind] for `key` (an account, or an internet address), or fail with 429 and `message` when
 *  the window already holds as many as allowed. Returns the try's id, so it can be given back. */
async function take(r: Req, kind: string, key: string | null, message: string): Promise<number | null> {
  if (key === null) return null;
  const [most, window] = LIMITS[kind];
  const t = now();
  const longest = Math.max(...Object.values(LIMITS).map(([, w]) => w));
  return await r.db.tx(async (db) => { // check and count together: tries sent at the same moment are counted in turn
    await db.run("DELETE FROM attempts WHERE ts <= ?", [t - longest]);
    const used = (await db.one("SELECT COUNT(*) n FROM attempts WHERE kind = ? AND key = ? AND ts > ?", [kind, key, t - window]))!.n;
    if (used >= most) fail(message, 429);
    return db.insert("INSERT INTO attempts(kind,key,ts) VALUES(?,?,?)", [kind, key, t]);
  });
}

/** Lift a wrong-password pause (LIMITS[kind] for `key`), and give back the try `giveBack` if one is named. */
async function clearWrongPasswords(db: Db, kind: string, key: string, giveBack: number | null = null) {
  await db.run("DELETE FROM attempts WHERE (kind = ? AND key = ?) OR id = ?", [kind, key, giveBack]);
}

// ---------------------------------------------------------------------------
// Known devices. Each browser sends its own random ID (X-JalSetu-Device). Once the password is proven on a browser,
// it is a known device for that account. Wrong passwords typed there count only against it; wrong passwords from
// anywhere else share the account's count, which is all a stranger can fill. So a stranger can pause sign-ins from new
// browsers, but never the owner's own phone or computer.

const KNOWN_FOR = 180 * 86400; // a browser stays known this long after its latest sign-in
const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const LOCKED: Record<string, string> = {
  wrong_password: "Too many wrong passwords for this account. Wait a few minutes, or use \"Forgot password?\". " +
    "On a phone or computer where you've signed in before, you can still sign in now",
  wrong_password_device: "Too many wrong passwords. Try again in a few minutes",
};

/** A hash of this browser's random ID, or null when the request didn't send one. Only the hash is stored. */
async function deviceHash(r: Req): Promise<string | null> {
  const raw = r.header("x-jalsetu-device");
  return DEVICE_ID.test(raw) ? await sha256(raw) : null;
}

/** This browser's hash, if it is a known device for the account; otherwise null. */
async function knownDevice(r: Req, userId: number | null | undefined): Promise<string | null> {
  const dev = await deviceHash(r);
  if (!dev || !userId) return null;
  const known = await r.db.one("SELECT 1 FROM known_devices WHERE device_hash = ? AND user_id = ? AND last_used > ?",
    [dev, userId, now() - KNOWN_FOR]);
  return known ? dev : null;
}

/** The password (or an emailed code) was just proven on this browser: it is a known device for the account now. */
async function rememberDevice(r: Req, userId: number) {
  const dev = await deviceHash(r);
  if (!dev) return;
  const t = now();
  await r.db.tx(async (db) => {
    await db.run("DELETE FROM known_devices WHERE last_used <= ?", [t - KNOWN_FOR]);
    await db.run(
      `INSERT INTO known_devices(device_hash, user_id, created, last_used) VALUES(?,?,?,?)
       ON CONFLICT(device_hash, user_id) DO UPDATE SET last_used = excluded.last_used`,
      [dev, userId, t, t],
    );
  });
}

/** Which count a wrong password for this account goes to, as [kind, key]: this browser's own if it's a known device
 *  for the account, else the account's shared one. */
async function passwordLimit(r: Req, login: string, userId: number | null | undefined): Promise<[string, string]> {
  const dev = await knownDevice(r, userId);
  return dev ? ["wrong_password_device", `${login}|${dev}`] : ["wrong_password", login];
}

/** For an action that asks the signed-in person to type their password again (opening the shop, say): fail unless
 *  it's right. A wrong one counts like a wrong password at sign-in, on this browser's count if it's a known device.
 *  The answer is 403, not 401, so the website doesn't take it to mean "signed out". */
export async function confirmPassword(r: Req, password: unknown) {
  const me = r.user!;
  const [kind, key] = await passwordLimit(r, me.phone, me.id);
  await take(r, kind, key, LOCKED[kind]);
  const row = await r.db.one("SELECT auth_email FROM users WHERE id = ?", [me.id]);
  const session = typeof password === "string" && row?.auth_email
    ? await supa.signInWithPassword(row.auth_email, password)
    : null;
  if (!session) fail("That password isn't right", 403);
  await supa.endAuthSession(session.access_token, "local"); // only a check: this extra sign-in ends at once
  await clearWrongPasswords(r.db, kind, key);
  await rememberDevice(r, me.id); // the password was just proven here
}

// ---------------------------------------------------------------------------
// Codes emailed to the person (mail.ts): they prove the person can read that inbox, for signing up and for a
// forgotten password. People still sign in with their phone number; the email is where codes go.

/** A random 6-digit code, and the hash that is stored instead of it. */
async function newCode(): Promise<[string, string]> {
  const code = String(randomBelow(1_000_000)).padStart(6, "0");
  return [code, await hashSecret(code)];
}

function codeFrom(d: Data): string {
  const code = text(d, "code", 20).replace(/[^0-9]/g, ""); // 0-9 only: not other scripts' digits
  if (code.length !== 6) fail("Enter the 6-digit code");
  return code;
}

/** Return the row whose code is `code`, or fail. `rows`: the codes this person may be typing, usually one (for a
 *  password reset, maybe also one an admin read out to them). Each guess is counted on every one of them BEFORE it is
 *  checked, by one statement per code that only succeeds while that code still has tries left: at most CODE_TRIES
 *  guesses are ever checked, however many are sent at once. The last wrong one ends a code. */
async function checkCode(db: Db, table: "signup_codes" | "password_resets", rows: Row[], code: string): Promise<Row> {
  const counted: Row[] = [];
  for (const row of rows) {
    if (await db.run(`UPDATE ${table} SET attempts = attempts + 1 WHERE id = ? AND used = 0 AND attempts < ?`, [row.id, CODE_TRIES])) {
      counted.push(row);
    }
  }
  if (!counted.length) fail(EXPIRED); // their tries were used up a moment ago, by guesses sent at the same time
  for (const row of counted) if (await checkSecret(row.code_hash, code)) return row;
  let left = 0;
  for (const row of counted) {
    const tries = (await db.one(`SELECT attempts FROM ${table} WHERE id = ?`, [row.id]))!.attempts;
    if (tries >= CODE_TRIES) await db.run(`UPDATE ${table} SET used = 1 WHERE id = ?`, [row.id]);
    left = Math.max(left, CODE_TRIES - tries);
  }
  fail(left > 0
    ? `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left`
    : "That code isn't right, and it has now stopped working. Ask for a new one");
}

/** Codes emailed in the last 24 hours: sign-up codes, and reset codes people asked for themselves. */
export async function emailsSentToday(db: Db): Promise<number> {
  const since = now() - 86400;
  return (await db.one(
    `SELECT (SELECT COUNT(*) FROM signup_codes WHERE created > ?)
          + (SELECT COUNT(*) FROM password_resets WHERE issued_by IS NULL AND created > ?) n`,
    [since, since],
  ))!.n;
}

/** Refuse once the last 24 hours have used EMAIL_DAILY_LIMIT code emails. An email account only sends so many a day
 *  (Gmail: about 500), so someone flooding the forms can't use it all up. */
async function checkEmailBudget(db: Db) {
  const sent = await emailsSentToday(db);
  if (sent >= cfg.EMAIL_DAILY_LIMIT) {
    console.error(`Email daily limit reached: ${sent} codes in 24 hours (JALSETU_EMAIL_DAILY_LIMIT)`);
    fail("We can't send more codes right now. Try again later, or call JalSetu support", 503);
  }
}

/** Sign the account in: the token + user reply that every way into an account ends with. Each of those ways proves
 *  the password or an emailed code, so this browser becomes a known device for the account. `session` is the
 *  Supabase Auth session for it; its id is recorded, so signing out (or a new password) can end it. */
async function signedIn(r: Req, uid: number, session: Session | null, status = 200): Promise<Response> {
  if (!session) fail("Something went wrong on the server", 500);
  await markSeen(r.db, uid);
  await rememberDevice(r, uid);
  const t = now();
  await r.db.tx(async (db) => {
    await db.run("DELETE FROM sessions WHERE expires <= ?", [t]);
    await db.run("INSERT INTO sessions(session_id,user_id,created,expires) VALUES(?,?,?,?)",
      [supa.payload(session.access_token).session_id, uid, t, t + cfg.TOKEN_TTL]);
  });
  const user = await r.db.one("SELECT * FROM users WHERE id = ?", [uid]);
  // token: what the website sends with each request; session: lets supabase-js renew it before it runs out
  return json({ token: session.access_token, session: supa.forBrowser(session), user: publicUser(user!) }, status);
}

/** Create the account: its Supabase Auth user (which keeps the password), then its row in users. `first` runs in the
 *  same transaction as the new row, e.g. using up the sign-up code. Returns the new id and the Supabase email. */
async function createAccount(
  r: Req,
  a: { name: string; phone: string; role: string; jar_price: number | null; email: string | null },
  password: string,
  first?: (db: Db) => Promise<void>,
): Promise<{ uid: number; authEmail: string }> {
  const au = await supa.createAuthUser(password);
  try {
    const uid = await r.db.tx(async (db) => {
      if (first) await first(db);
      return db.insert(
        "INSERT INTO users(name,phone,role,jar_price,email,auth_id,auth_email) VALUES(?,?,?,?,?,?,?)",
        [a.name, a.phone, a.role, a.jar_price, a.email, au.id, au.email],
      );
    });
    return { uid, authEmail: au.email };
  } catch (e) {
    await supa.deleteAuthUser(au.id); // no account after all: don't leave its Supabase user behind
    if (isUniqueViolation(e)) fail(TAKEN, 409); // the number was registered a moment ago
    throw e;
  }
}

route("POST", "/register", async (r) => {
  // Sign-up, step 1: check the details, then email a code to the address given. Nothing is saved in users yet. With
  // JALSETU_VERIFY_EMAILS=0 (no email account set up yet) the account is created straight away instead.
  const d = await r.body();
  const name = text(d, "name", 80);
  const phone = normalizePhone(d.phone);
  const email = normalizeEmail(d.email);
  const password = typeof d.password === "string" ? d.password : "";
  const role = d.role === "user" || d.role === "supplier" ? d.role : "user";
  if (!name) fail("Enter your name");
  if (!phone) fail("Enter a 10-digit mobile number");
  if (!email) fail("Enter your email address, like name@gmail.com. We send your codes there");
  if (password.length < 6) fail("Password must be at least 6 characters");
  // every shop sets its own price: a supplier must give the price of one 20 L jar to sign up
  const jarPrice = role === "supplier" ? number(d, "jar_price", "Price of a 20 L jar", { lo: 1, hi: 1000 }) : null;
  // counted before the "already registered" check too, which also limits how fast one address can test numbers
  await take(r, "signup_ip", r.clientIp(), "Too many sign-ups from this network in the last hour. Try again later");
  if (await r.db.one("SELECT 1 FROM users WHERE phone = ?", [phone])) fail(TAKEN, 409);

  if (!cfg.VERIFY_EMAILS) {
    const { uid, authEmail } = await createAccount(r, { name, phone, role, jar_price: jarPrice, email }, password);
    return signedIn(r, uid, await supa.signInWithPassword(authEmail, password), 201);
  }

  const t = now();
  const [code, codeHash] = await newCode();
  const passwordHash = await hashSecret(password);
  const codeId = await r.db.tx(async (db) => {
    // Count and save together: sign-ups sent at the same moment wait for each other, so a burst can't send more
    // codes than the limits allow. Per number, and per email address: someone typing another person's address
    // can't fill their inbox either.
    for (const [column, value, what] of [["phone", phone, "This number"], ["email", email, "This email address"]]) {
      const count = (since: number) =>
        db.one(`SELECT COUNT(*) n FROM signup_codes WHERE ${column} = ? AND created > ?`, [value, since]);
      if ((await count(t - 3600))!.n >= CODES_PER_HOUR) {
        fail(`${what} has been sent 3 codes in the last hour. Wait a while, then try again`, 429);
      }
      if ((await count(t - 86400))!.n >= CODES_PER_DAY) {
        fail(`${what} has been sent 6 sign-up codes today. Try again tomorrow, or call JalSetu support`, 429);
      }
    }
    await checkEmailBudget(db);
    await db.run("DELETE FROM signup_codes WHERE created < ?", [t - 2 * 86400]); // old ones: limits look back a day
    await db.run("UPDATE signup_codes SET used = 1 WHERE phone = ? AND used = 0", [phone]); // a new code replaces the last
    return db.insert(
      `INSERT INTO signup_codes(phone,name,role,password_hash,code_hash,created,expires,jar_price,email)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [phone, name, role, passwordHash, codeHash, t, t + CODE_TTL, jarPrice, email],
    );
  });
  let delivery: string;
  try {
    delivery = await mail.sendCode(email, code, "signup");
  } catch (e) {
    if (!(e instanceof mail.MailError)) throw e;
    // nobody got this code: drop it, so it doesn't count toward the 3 an hour or the daily email budget
    await r.db.run("DELETE FROM signup_codes WHERE id = ?", [codeId]);
    fail(NOT_SENT, 503);
  }
  return json({ ok: true, verify: true, delivery, sent_to: mail.masked(email), expires: t + CODE_TTL }, 202);
});

route("POST", "/register/verify", async (r) => {
  // Sign-up, step 2: the code from the email creates the account and signs the person in.
  const d = await r.body();
  const phone = normalizePhone(d.phone);
  if (!phone) fail("Enter a 10-digit mobile number");
  const code = codeFrom(d);
  const password = typeof d.password === "string" ? d.password : "";
  const row = await r.db.one(
    `SELECT id, name, role, password_hash, code_hash, attempts, jar_price, email FROM signup_codes
     WHERE phone = ? AND used = 0 AND expires > ? ORDER BY id DESC`,
    [phone, now()],
  );
  if (!row) fail(EXPIRED);
  await checkCode(r.db, "signup_codes", [row], code); // counts the try first: at most CODE_TRIES guesses per code
  // The code counts only together with the password typed at step 1. Each /register for a number replaces its waiting
  // code, so without this, someone who started a sign-up for the same number a moment after the owner would have
  // their own details saved when the owner typed a code. Checked only once the code is right (which needs the inbox).
  if (!(await checkSecret(row.password_hash, password))) {
    fail("This code doesn't go with the password you chose. Someone may have started another sign-up for this " +
      "number. Go back and press Create account again to get a new code", 409);
  }
  const { uid, authEmail } = await createAccount(
    r,
    { name: row.name, phone, role: row.role, jar_price: row.jar_price, email: row.email },
    password,
    async (db) => { // use up the code and create the account together, or not at all
      if (!(await db.run("UPDATE signup_codes SET used = 1, password_hash = '' WHERE id = ? AND used = 0", [row.id]))) {
        fail(EXPIRED); // another request used this code a moment ago
      }
    },
  );
  return signedIn(r, uid, await supa.signInWithPassword(authEmail, password), 201);
});

route("POST", "/login", async (r) => {
  const d = await r.body();
  const raw = text(d, "phone", 40);
  const loginName = normalizePhone(raw) || raw; // an admin may sign in with another login, e.g. an email address
  const password = typeof d.password === "string" ? d.password : "";
  // Each try is counted as a wrong password before the password is checked, so a burst of tries sent at once can't
  // all slip in before any is counted; the right password gives the try back. The address is counted first: once
  // it is blocked, its tries stop counting against accounts, so it can't keep locking people out.
  const ipTry = await take(r, "wrong_password_ip", r.clientIp(),
    "Too many wrong passwords from this network. Try again in a few minutes");
  const user = await r.db.one("SELECT * FROM users WHERE phone = ?", [loginName]);
  // on a browser this account signed in on before, only that browser's own wrong passwords count (known devices)
  const [kind, key] = await passwordLimit(r, loginName, user?.id);
  await take(r, kind, key, LOCKED[kind]);
  const session = user?.auth_email ? await supa.signInWithPassword(user.auth_email, password) : null;
  if (!user || !session) fail("Wrong phone number or password", 401);
  // The address's earlier wrong passwords stay counted: signing in to an account of its own mustn't reset them.
  await clearWrongPasswords(r.db, kind, key, ipTry);
  return signedIn(r, user.id, session);
});

route("POST", "/logout", async (r) => {
  const token = bearer(r);
  const claims = await supa.verify(token);
  if (claims) {
    await r.db.run("DELETE FROM sessions WHERE session_id = ?", [claims.session_id]);
    await supa.endAuthSession(token, "local");
  }
  return json({ ok: true });
});

route("GET", "/me", async (r) => json(await auth(r)));

// ---------------------------------------------------------------------------
// Forgotten passwords: a one-time 6-digit code, emailed to the account's email address (mail.ts) or read out by an
// admin (admin.ts), proves the person owns the account. The code then sets a new password.

/** Store a new reset code (its hash) for the account, inside the caller's transaction. Returns when it expires.
 *  `device`: the known device it was asked from, if any. The new code replaces only older codes asked the same way
 *  (from that same known device, from unknown devices, or by an admin), so a stranger asking for codes for this number
 *  never cancels the code the owner was just sent on their own phone, or one an admin read out to them. */
async function saveResetCode(db: Db, userId: number, codeHash: string, issuedBy: number | null = null,
  device: string | null = null): Promise<number> {
  const t = now();
  await db.run(
    `UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0 AND device_hash IS NOT DISTINCT FROM ?
     AND (issued_by IS NULL) = ?`,
    [userId, device, issuedBy === null],
  );
  await db.run("INSERT INTO password_resets(user_id,code_hash,created,expires,issued_by,device_hash) VALUES(?,?,?,?,?,?)",
    [userId, codeHash, t, t + CODE_TTL, issuedBy, device]);
  return t + CODE_TTL;
}

/** A new reset code for the account, for an admin to read out. Any older code an admin gave it stops working. */
export async function issueResetCode(db: Db, userId: number, issuedBy: number): Promise<[string, number]> {
  const [code, codeHash] = await newCode();
  const expires = await db.tx((t) => saveResetCode(t, userId, codeHash, issuedBy));
  return [code, expires];
}

route("POST", "/password/forgot", async (r) => {
  // Email a reset code to the account's email address. The person types their phone number (their login).
  const phone = normalizePhone((await r.body()).phone);
  if (!phone) fail("Enter the 10-digit mobile number you signed up with");
  await take(r, "reset_ip", r.clientIp(), "Too many codes asked for from this network. Try again later, or call JalSetu support");
  const user = await r.db.one("SELECT id, email FROM users WHERE phone = ?", [phone]);
  if (!user) {
    // /register already tells anyone whether a number is taken, so hiding it here would protect nothing
    fail("No JalSetu account uses this number. Check it, or create a new account", 404);
  }
  if (!user.email) { // an account without an email address
    fail("This account has no email address to send a code to. Call JalSetu support: once they've checked it's " +
      "really you, they'll give you a code", 409);
  }
  // Asked from one of the account's known devices? Then it counts only against that device. Everyone else (a stranger
  // who knows the number, or the owner on a new phone) shares the counts for unknown devices, which is all a stranger
  // can use up.
  const dev = await knownDevice(r, user.id);
  const [code, codeHash] = await newCode();
  const t = now();
  const expires = await r.db.tx(async (db) => { // count and save together, as in /register
    const count = async (device: string | null, since: number) => (await db.one(
      `SELECT COUNT(*) n FROM password_resets WHERE user_id = ? AND issued_by IS NULL
       AND device_hash IS NOT DISTINCT FROM ? AND created > ?`,
      [user.id, device, since],
    ))!.n;
    if (await count(dev, t - 3600) >= CODES_PER_HOUR) {
      fail("You've asked for 3 codes in the last hour. Wait a while, or ask JalSetu support for a code", 429);
    }
    if (!dev && await count(null, t - 86400) >= CODES_PER_DAY) {
      fail("This account has been sent 6 codes today. Try again tomorrow from a phone or computer where you've " +
        "signed in before, or ask JalSetu support for a code", 429);
    }
    await checkEmailBudget(db);
    return saveResetCode(db, user.id, codeHash, null, dev);
  });
  let delivery: string;
  try {
    delivery = await mail.sendCode(user.email, code, "reset");
  } catch (e) {
    if (!(e instanceof mail.MailError)) throw e;
    // nobody got this code: drop it (the newest unused one asked this way), so it doesn't count either
    await r.db.run(
      `DELETE FROM password_resets WHERE id = (SELECT MAX(id) FROM password_resets WHERE user_id = ?
       AND used = 0 AND issued_by IS NULL AND device_hash IS NOT DISTINCT FROM ?)`,
      [user.id, dev],
    );
    fail(NOT_SENT, 503);
  }
  // sent_to: the address half hidden (ja•••@gmail.com), so the owner knows which inbox to look in
  return json({ ok: true, delivery, sent_to: mail.masked(user.email), expires });
});

route("POST", "/password/reset", async (r) => {
  // Set a new password with a reset code. Ends every other sign-in, then signs the person in here.
  const d = await r.body();
  const phone = normalizePhone(d.phone);
  if (!phone) fail("Enter the 10-digit mobile number you signed up with");
  const code = codeFrom(d);
  const password = typeof d.password === "string" ? d.password : "";
  if (password.length < 6) fail("Password must be at least 6 characters");

  // Only codes meant for this browser: one asked from it (if it's a known device for the account), one asked from an
  // unknown device (if it isn't), or one an admin read out. A code sent to the owner's own phone can't even be guessed
  // at from anywhere else. (Each way of asking keeps one unused code at a time, so these are at most two.)
  const account = await r.db.one("SELECT id FROM users WHERE phone = ?", [phone]);
  const dev = account ? await knownDevice(r, account.id) : null;
  const rows = await r.db.query(
    `SELECT r.id, r.code_hash, r.attempts, u.id user_id, u.name, u.phone, u.role, u.auth_id, u.auth_email
     FROM password_resets r JOIN users u ON u.id = r.user_id
     WHERE u.phone = ? AND r.used = 0 AND r.expires > ? AND (r.device_hash IS NOT DISTINCT FROM ? OR r.issued_by IS NOT NULL)
     ORDER BY r.id DESC`,
    [phone, now(), dev],
  );
  if (!rows.length) fail(EXPIRED);
  const row = await checkCode(r.db, "password_resets", rows, code);

  await r.db.tx(async (db) => { // use up the code and end old sign-ins together, or not at all
    if (!(await db.run("UPDATE password_resets SET used = 1 WHERE id = ? AND used = 0", [row.id]))) {
      fail(EXPIRED); // another request used this code a moment ago
    }
    await db.run("DELETE FROM sessions WHERE user_id = ?", [row.user_id]);
    // Browsers that signed in with the old password are strangers again: one that used a stolen password mustn't keep
    // its own allowance of guesses at the new one. This browser becomes known again just below.
    await db.run("DELETE FROM known_devices WHERE user_id = ?", [row.user_id]);
  });
  await supa.setAuthPassword(row.auth_id, password);
  await clearWrongPasswords(r.db, "wrong_password", row.phone); // the code proved it's them: lift the shared pause
  const session = await supa.signInWithPassword(row.auth_email, password);
  if (session) await supa.endAuthSession(session.access_token, "others"); // and at Supabase: every other sign-in ends
  return signedIn(r, row.user_id, session);
});
