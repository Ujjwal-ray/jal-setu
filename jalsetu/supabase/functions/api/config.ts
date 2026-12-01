// JalSetu's settings, from the function's secrets (was app.config in backend/__init__.py). Set them in the Supabase
// dashboard (Edge Functions -> Secrets) or with tools/supabase.mjs; the names and meanings are the same as before.
const env = (name: string, fallback = "") => Deno.env.get(name) ?? fallback;

export const cfg = {
  TOKEN_TTL: 30 * 24 * 3600, // a sign-in lasts 30 days
  // how the 6-digit codes are emailed (mail.ts): "console" writes them to the function's log, "smtp" emails them
  MAIL_PROVIDER: env("JALSETU_MAIL", "console"),
  SMTP_HOST: env("SMTP_HOST", "smtp.gmail.com"),
  // Supabase's servers can't use port 587, so Gmail's other port: 465, encrypted from the start
  SMTP_PORT: env("SMTP_PORT", "465"),
  SMTP_USER: env("SMTP_USER"), // e.g. jalsetu075@gmail.com
  SMTP_PASSWORD: env("SMTP_PASSWORD"), // for Gmail: an App password, not the normal one
  MAIL_FROM: env("MAIL_FROM"), // the sender people see; default SMTP_USER
  VERIFY_EMAILS: env("JALSETU_VERIFY_EMAILS", "1") !== "0", // sign-up needs the code sent to the email
  EMAIL_DAILY_LIMIT: Number(env("JALSETU_EMAIL_DAILY_LIMIT", "200")), // code emails per 24 hours
  // paying for orders (payments.ts): "off" = cash only, "demo" = pretend UPI for trying the app, "razorpay"
  PAYMENTS: env("JALSETU_PAYMENTS", "off"),
  FEE_PER_JAR: Number(env("JALSETU_FEE_PER_JAR", "5")), // JalSetu's commission in rupees per jar, added to the bill
  RAZORPAY_KEY_ID: env("RAZORPAY_KEY_ID"),
  RAZORPAY_KEY_SECRET: env("RAZORPAY_KEY_SECRET"),
  RAZORPAY_WEBHOOK_SECRET: env("RAZORPAY_WEBHOOK_SECRET"),
  // Every account has a Supabase Auth user. People sign in with their phone number, so its email address is only a
  // name for Supabase: made up, never shown, and never sent anything (sign-ups through Supabase itself are off).
  AUTH_EMAIL_DOMAIN: env("JALSETU_AUTH_EMAIL_DOMAIN", "accounts.jalsetu.app"),
};

export const STARTED = Math.floor(Date.now() / 1000); // "running since …" on the admin's Server health tab
