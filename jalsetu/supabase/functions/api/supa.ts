// Supabase Auth: it keeps every account's password and hands out the sign-in sessions. JalSetu's own rules (limits on
// wrong passwords, known devices, emailed codes) stay in auth.ts and run before Supabase is asked anything.
import { createClient, type Session } from "@supabase/supabase-js";
import { cfg } from "./config.ts";
import { fail } from "./util.ts";

const URL = Deno.env.get("SUPABASE_URL")!;

/** The project's key of one kind: the new-style keys when the project has them, else the older ones. */
function key(kind: "secret" | "publishable"): string {
  const listed = Deno.env.get(kind === "secret" ? "SUPABASE_SECRET_KEYS" : "SUPABASE_PUBLISHABLE_KEYS");
  if (listed) {
    try {
      const keys = JSON.parse(listed);
      if (keys.default) return keys.default;
    } catch { /* fall back to the older key below */ }
  }
  return Deno.env.get(kind === "secret" ? "SUPABASE_SERVICE_ROLE_KEY" : "SUPABASE_ANON_KEY")!;
}

const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const admin = createClient(URL, key("secret"), options);

export type AuthSession = Pick<Session, "access_token" | "refresh_token" | "expires_in" | "expires_at" | "token_type">;

/** What the browser gets: enough for supabase-js to keep the sign-in going (it renews the access token itself). */
export function forBrowser(s: Session): AuthSession {
  return {
    access_token: s.access_token,
    refresh_token: s.refresh_token,
    expires_in: s.expires_in,
    expires_at: s.expires_at,
    token_type: s.token_type,
  };
}

/** The payload of a token Supabase just gave us (no need to check its signature: it came straight from Supabase). */
export function payload(accessToken: string): { sub: string; session_id: string } {
  const part = accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
}

function busy(error: { status?: number; message?: string }): never {
  console.error("Supabase Auth:", error.status, error.message);
  if (error.status === 429) fail("Too many sign-ins right now. Try again in a minute", 503);
  fail("Something went wrong on the server", 500);
}

/** Check a password with Supabase Auth. A new session when it is right, null when it is wrong. */
export async function signInWithPassword(email: string, password: string): Promise<Session | null> {
  if (!password) return null;
  const client = createClient(URL, key("publishable"), options);
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    if (error.status === 400 && /invalid login credentials/i.test(error.message)) return null;
    busy(error);
  }
  return data.session;
}

/** A new Supabase Auth user for a JalSetu account. Returns its id and its made-up email address. */
export async function createAuthUser(password: string): Promise<{ id: string; email: string }> {
  const email = `acct-${crypto.randomUUID()}@${cfg.AUTH_EMAIL_DOMAIN}`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) busy(error ?? {});
  return { id: data.user!.id, email };
}

export async function deleteAuthUser(id: string): Promise<void> {
  const { error } = await admin.auth.admin.deleteUser(id);
  if (error) console.error("Couldn't delete Supabase Auth user", id, error.message);
}

export async function setAuthPassword(id: string, password: string): Promise<void> {
  const { error } = await admin.auth.admin.updateUserById(id, { password });
  if (error && error.code !== "same_password") busy(error); // the same password again is fine: nothing to change
}

/** End sessions at Supabase Auth: "local" this one, "others" all but this one, "global" all of them. */
export async function endAuthSession(accessToken: string, scope: "local" | "others" | "global"): Promise<void> {
  const { error } = await admin.auth.admin.signOut(accessToken, scope);
  if (error && error.status !== 401 && error.status !== 404) console.error("Supabase sign-out:", error.message);
}

/** The account and session a request's token belongs to, after checking Supabase signed it. null when it's no good. */
export async function verify(token: string): Promise<{ sub: string; session_id: string } | null> {
  if (!token) return null;
  try {
    const { data, error } = await admin.auth.getClaims(token);
    if (error || !data?.claims?.sub || !data.claims.session_id) return null;
    return { sub: data.claims.sub as string, session_id: data.claims.session_id as string };
  } catch {
    return null;
  }
}
