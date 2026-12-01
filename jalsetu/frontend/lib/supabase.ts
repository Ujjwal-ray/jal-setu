// The connection to Supabase, made once in the browser. JalSetu uses it for one thing: keeping the person signed in.
// Supabase Auth gives each sign-in a short-lived access token (an hour) and a refresh token; this renews the access
// token before it runs out and keeps both in the browser (localStorage), so a sign-in still lasts until sign-out.
// Everything else goes through JalSetu's own server code (lib/api.ts), never straight to the database.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const SUPABASE_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
const PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "";

let client: SupabaseClient | null = null;

export function supabase(): SupabaseClient {
  if (!client) {
    client = createClient(SUPABASE_URL, PUBLISHABLE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "jalsetu-session" },
    });
  }
  return client;
}
