// A stand-in for Supabase Auth, for the tests only (supabase/tests/parity.mjs runs the server code with it). It keeps
// accounts and sessions in memory and behaves like the parts of @supabase/supabase-js that supa.ts uses, so the server
// code can be tried on this computer without a Supabase project. Never used on the real site.

export type Session = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number;
  token_type: string;
};

type Err = { status: number; message: string; code?: string };

const users = new Map<string, { email: string; password: string }>();
const sessions = new Map<string, string>(); // session id -> user id
const issued = new Set<string>(); // every access token handed out

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function claimsOf(token: string): { sub: string; session_id: string } | null {
  if (!issued.has(token)) return null;
  const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
}

function newSession(userId: string): Session {
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, userId);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = [b64url('{"alg":"none"}'), b64url(JSON.stringify({ sub: userId, session_id: sessionId, exp })), "fake"]
    .join(".");
  issued.add(token);
  return { access_token: token, refresh_token: crypto.randomUUID(), expires_in: 3600, expires_at: exp, token_type: "bearer" };
}

const ok = <T>(data: T) => Promise.resolve({ data, error: null as Err | null });
const bad = (error: Err) => Promise.resolve({ data: { user: null, session: null, claims: null }, error });

export function createClient(_url: string, _key: string, _options?: unknown) {
  return {
    auth: {
      signInWithPassword({ email, password }: { email: string; password: string }) {
        for (const [id, u] of users) {
          if (u.email === email && u.password === password) return ok({ user: { id }, session: newSession(id) });
        }
        return bad({ status: 400, message: "Invalid login credentials" });
      },
      getClaims(token: string) {
        const claims = claimsOf(token);
        return claims ? ok({ claims }) : bad({ status: 401, message: "invalid JWT" });
      },
      admin: {
        createUser({ email, password }: { email: string; password: string; email_confirm?: boolean }) {
          if ([...users.values()].some((u) => u.email === email)) return bad({ status: 422, message: "email exists" });
          if (password.length < 6) return bad({ status: 422, message: "weak password", code: "weak_password" });
          const id = crypto.randomUUID();
          users.set(id, { email, password });
          return ok({ user: { id, email } });
        },
        deleteUser(id: string) {
          users.delete(id);
          return ok({});
        },
        updateUserById(id: string, { password }: { password: string }) {
          const u = users.get(id);
          if (!u) return bad({ status: 404, message: "User not found" });
          u.password = password;
          return ok({ user: { id } });
        },
        signOut(token: string, scope: "local" | "others" | "global") {
          const claims = claimsOf(token);
          if (!claims) return Promise.resolve({ data: null, error: { status: 401, message: "invalid JWT" } as Err });
          for (const [sid, uid] of sessions) {
            const mine = sid === claims.session_id;
            if (uid === claims.sub && (scope === "global" || (scope === "local" ? mine : !mine))) sessions.delete(sid);
          }
          return Promise.resolve({ data: null, error: null });
        },
      },
    },
  };
}
