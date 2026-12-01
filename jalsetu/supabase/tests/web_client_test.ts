// The website's own request code (frontend/lib/api.ts, with the real @supabase/supabase-js) against the server code
// running on this computer. parity.mjs runs this at the end of its story, through a stand-in for Supabase's address
// (NEXT_PUBLIC_SUPABASE_URL), so it checks what a browser does: sign in, carry the Supabase token, sign out.
import { api, ApiError, readSession, writeSession } from "../../frontend/lib/api.ts";
import { supabase } from "../../frontend/lib/supabase.ts";

localStorage.clear();
const check = (ok: unknown, what: string) => {
  if (!ok) throw new Error("FAILED: " + what);
  console.log("ok   " + what);
};

check(readSession().token === null, "nobody is signed in at first");
const j = await api<{ token: string; user: { name: string } }>("/login", {
  method: "POST",
  body: { phone: "9830012345", password: "newpass1" },
});
check(j.user.name === "Asha Das", "signing in answers with the account");
writeSession(j.token, j.user as never); // what AppProvider.signIn does
check((await supabase().auth.getSession()).data.session?.access_token === j.token, "supabase-js keeps the sign-in");
const me = await api<{ name: string }>("/me");
check(me.name === "Asha Das", "the next request carries the sign-in");
const orders = await api<unknown[]>("/orders");
check(Array.isArray(orders) && orders.length === 3, "My requests loads");

// what AppProvider.signOut does: tell the server, forget locally at once
const out = api("/logout", { method: "POST" });
writeSession(null, null);
await out;
for (let i = 0; i < 50 && (await supabase().auth.getSession()).data.session; i++) await new Promise((r) => setTimeout(r, 50));
check((await supabase().auth.getSession()).data.session === null, "signing out forgets the Supabase sign-in");
try {
  await api("/me");
  check(false, "signed out: /me refused");
} catch (e) {
  check(e instanceof ApiError && e.status === 401, "signed out: /me refused");
}
try {
  await api("/login", { method: "POST", body: { phone: "9830012345", password: "wrong" } });
  check(false, "a wrong password is refused");
} catch (e) {
  check(e instanceof ApiError && e.status === 401 && e.message === "Wrong phone number or password", "a wrong password is refused");
}
console.log("WEB CLIENT OK");
Deno.exit(0); // supabase-js keeps a timer running to renew sign-ins
