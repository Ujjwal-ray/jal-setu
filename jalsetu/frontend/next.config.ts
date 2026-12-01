import type { NextConfig } from "next";

// JalSetu's server code runs on Supabase (supabase/functions/api), and the browser talks to it directly (lib/api.ts),
// so this website needs no proxy of its own. It only needs NEXT_PUBLIC_SUPABASE_URL and
// NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (in .env.local on your computer, and in Vercel's Environment Variables).
const nextConfig: NextConfig = {};

export default nextConfig;
