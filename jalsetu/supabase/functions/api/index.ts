// JalSetu's server code on Supabase (it was the Flask app in backend/). One function, "api", answers every address the
// website uses: https://<project>.supabase.co/functions/v1/api/... with the same requests and the same replies as
// before. Each file below adds its own addresses.
import "./auth.ts";
import "./suppliers.ts";
import "./orders.ts";
import "./admin.ts";
import "./aadhaar.ts";
import "./health.ts";
import "./shop_hours.ts";
import "./payments.ts";
import "./visits.ts";
import "./upi.ts";
import { recordError } from "./health.ts";
import { CORS, json, match, Req } from "./http.ts";
import { ApiError } from "./util.ts";

Deno.serve(async (raw: Request) => {
  if (raw.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS }); // the browser asking first
  const path = new URL(raw.url).pathname;
  try {
    const { handler, params } = match(raw.method, path);
    return await handler(new Req(raw, params));
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status);
    console.error(`Unhandled error on ${raw.method} ${path}:`, e);
    await recordError(raw.method, path, e); // so the admin sees it on the Server health tab
    return json({ error: "Something went wrong on the server" }, 500);
  }
});
