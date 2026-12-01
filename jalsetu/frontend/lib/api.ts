// Thin client for JalSetu's server code, which runs on Supabase (supabase/functions/api). Every request goes straight
// to it, with the signed-in person's Supabase token (lib/supabase.ts).
import { SUPABASE_URL, supabase } from "./supabase";

/** Where JalSetu's server code answers: https://<project>.supabase.co/functions/v1/api */
export const API_BASE = SUPABASE_URL + "/functions/v1/api";

/** Run the server code next to the database (NEXT_PUBLIC_SUPABASE_FUNCTION_REGION, e.g. ap-northeast-1), not next to
 *  each visitor: one request asks the database many questions, and each would otherwise cross the sea and back. */
const REGION = process.env.NEXT_PUBLIC_SUPABASE_FUNCTION_REGION || "";
const inRegion = (path: string) => (REGION ? path + (path.includes("?") ? "&" : "?") + "forceFunctionRegion=" + REGION : path);

export type Role = "user" | "supplier" | "admin";
/** jar_price: the price of one 20 L jar a supplier gave when signing up (their shop listing starts with it). */
export type User = { id: number; name: string; phone: string; role: Role; jar_price?: number | null };

export type Supplier = {
  id: number;
  user_id: number | null;
  business_name: string;
  lat: number;
  lng: number;
  address: string | null;
  service_area: string | null;
  contact: string | null;
  verified: number;
  price: number | null;
  delivery_charge: number | null;
  availability: number | null;
  jar_size: string | null;
  rating: number | null;
  review_count: number;
  distance_km?: number | null;
  /** when the shop opened today (Unix seconds); null while it's closed. Customers can only order from open shops. */
  open_since: number | null;
  /** the usual closing time, in minutes after midnight (1260 = 9 pm), or null; the shop closes by itself then */
  closes_at: number | null;
  /** the admin's latest visit to the shop (backend/visits.py), all null if nobody has visited yet */
  visited: number | null;
  shop_found: 0 | 1 | null;
  water_ok: 0 | 1 | null;
  /** TDS meter reading in ppm, if one was taken */
  tds: number | null;
  wholesaler: 0 | 1 | null;
  /** the seller's own listing only: what they changed since an admin last checked the shop (backend/rechecks.py) */
  changes?: string[];
  /** after saving the listing: non-empty when this save hid the shop until an admin checks it again */
  hidden_for?: string[];
};

/** One admin visit to a shop, as the admin's visit history lists it. */
export type ShopVisit = {
  id: number;
  visited: number;
  shop_found: 0 | 1;
  water_ok: 0 | 1;
  tds: number | null;
  wholesaler: 0 | 1;
  notes: string;
  admin: string | null;
  photos: number;
};

/** One opening of a supplier's shop today, and its closing (closed: null while still open). */
/** closed_by: the owner closed it, it closed by itself at midnight ("auto"), or at its usual closing time ("schedule"). */
export type ShopSession = { opened: number; open_stock: 0 | 1; closed: number | null; close_stock: 0 | 1 | null; closed_by: "owner" | "auto" | "schedule" | null };
/** The supplier's own view of today (backend/shop_hours.py). closes_at: their usual closing time (minutes after
 *  midnight) or null. waiting: requests not answered yet, which closing the shop turns down. turned_down: after
 *  closing, how many that was. */
export type ShopDay = {
  open: boolean;
  today: ShopSession[];
  left_open_last_night: boolean;
  closes_at: number | null;
  waiting: number;
  turned_down?: number;
};

export type Review = { rating: number; comment: string; ts: number; name: string };
export type SupplierDetail = Supplier & { reviews: Review[] };

export type OrderStatus = "pending" | "accepted" | "out_for_delivery" | "delivered" | "rejected" | "cancelled";
export type Order = {
  id: number;
  user_id: number;
  supplier_id: number;
  qty: number;
  address: string;
  note: string | null;
  phone: string | null;
  slot: string | null;
  email: string | null;
  status: OrderStatus;
  ts: number;
  business_name: string;
  contact: string;
  customer: string;
  customer_phone: string;
  price: number | null;
  delivery_charge: number | null;
  total: number;
  delivered_at: number | null;
  /** the customer has rated this delivery */
  rated: boolean;
  /** the person viewing has an open problem report on this order */
  reported: boolean;
  /** JalSetu's commission on this order (₹5 a jar when it was placed); null on orders from before payments */
  service_fee: number | null;
  /** what the customer pays: total (the shop's part) + service_fee */
  to_pay: number;
  /** when the customer ticked "I've received my jars" */
  received_at: number | null;
  /** null on orders from before payments */
  payment_status: "unpaid" | "paid" | null;
  /** upi = online through Razorpay, qr = by UPI straight to the seller, cash */
  payment_method: "upi" | "qr" | "cash" | null;
  paid_at: number | null;
  /** can be paid online through Razorpay */
  can_pay_online: boolean;
  /** delivered 2+ days ago and nobody marked it paid: counted as paid to the seller, who owes its commission */
  counted_as_paid: boolean;
  /** the seller has given a UPI ID and QR code */
  seller_upi: boolean;
  /** the shop is open right now (the seller's QR is only shown then) */
  shop_open: boolean;
  /** the shop is verified; its QR is paused while an admin checks changed details */
  shop_verified: boolean;
  /** the customer said they paid the seller directly (cash, or UPI to the QR) and when; null until they do */
  customer_paid: "cash" | "qr" | null;
  customer_paid_at: number | null;
  /** when the seller said the customer's payment didn't arrive */
  claim_rejected_at: number | null;
};

/** /payments/info: JalSetu's commission per jar, and whether Razorpay payment is on. */
export type PaymentsInfo = { fee_per_jar: number; online: boolean; demo: boolean };
/** /orders/:id/pay-to-seller: what the customer needs to pay the seller by UPI. */
export type PayToSeller = { upi_id: string; qr: string; amount: number; business_name: string; link: string };
/** /orders/:id/pay: a started Razorpay (or pretend) payment. */
export type PayStart = {
  provider: "razorpay" | "demo";
  key: string | null;
  provider_order_id: string;
  amount: number;
  amount_paise: number;
  supplier_amount: number;
  business_name: string;
  phone: string;
  name: string;
};
/** /my-upi: the seller's own UPI details. */
export type MyUpi = { upi_id: string; qr: string; updated: number; hidden_for?: string[] };
/** /my-payments: the seller's payments in short. owed: JalSetu commission still to pay. */
export type MyPayments = {
  mode: string;
  fee_per_jar: number;
  online_count: number;
  online_amount: number;
  payout_account: boolean;
  cash_fees: number;
  /** commission on delivered orders nobody marked paid within 2 days (counted all the same) */
  unmarked_fees: number;
  unmarked_count: number;
  recovered: number;
  settled: number;
  owed: number;
};
export type AdminPayments = {
  mode: string;
  fee_per_jar: number;
  fees_earned: number;
  suppliers: {
    id: number;
    business_name: string;
    payout_account: string | null;
    upi_id: string | null;
    online_count: number;
    online_amount: number;
    sent_to_supplier: number;
    cash_count: number;
    qr_count: number;
    cash_fees: number;
    unmarked_fees: number;
    unmarked_count: number;
    /** orders accepted or sent out over 2 days ago and never finished */
    stuck_count: number;
    recovered: number;
    settled: number;
    owed: number;
  }[];
  recent: {
    id: number;
    order_id: number;
    provider: string;
    provider_payment_id: string | null;
    amount: number;
    supplier_amount: number;
    fee_recovered: number;
    status: "paid" | "duplicate";
    created: number;
    paid_at: number | null;
    business_name: string;
    customer: string;
  }[];
};

export type ReportCategory = "quality" | "quantity" | "late" | "behaviour" | "payment" | "address" | "other";

export type Report = {
  id: number;
  order_id: number;
  by_role: "customer" | "supplier";
  category: ReportCategory;
  message: string;
  status: "open" | "resolved";
  ts: number;
  resolved_ts: number | null;
  reporter: string;
  reporter_phone: string;
  business_name: string;
  supplier_contact: string | null;
  customer: string;
  customer_phone: string;
  order_status: OrderStatus;
  qty: number;
};

/** 1 = yes, 0 = no, null = not answered */
type Check = 0 | 1 | null;
export type AdminReview = {
  id: number;
  order_id: number | null;
  rating: number;
  comment: string;
  ts: number;
  on_time: Check;
  quality_ok: Check;
  quantity_ok: Check;
  customer: string;
  business_name: string;
};

export type AadhaarStatus = "pending" | "approved" | "rejected";
/** A shop owner's Aadhaar check (backend/aadhaar.py). `note` is the admin's reason when it was rejected. */
export type AadhaarCheck = { status: AadhaarStatus; name: string; last4: string; note: string; submitted: number; decided: number | null };
/** What an admin sees while deciding: the check plus its picture as a data: URL (null once decided). */
export type AadhaarReview = AadhaarCheck & { image: string | null };

export type AdminSupplier = Supplier & {
  /** a fingerprint of the details an admin checks (backend/rechecks.py signature), sent back with Verify */
  details_sig: string | null;
  aadhaar_status: AadhaarStatus | null;
  aadhaar_name: string | null;
  aadhaar_last4: string | null;
  aadhaar_note: string | null;
  aadhaar_submitted: number | null;
  /** when the owner last closed the shop today, if they did */
  closed_today: number | null;
  /** nights in the last 7 days the shop was left open and closed itself at midnight */
  left_open_nights: number;
  /** when the latest of those openings was */
  last_left_open: number | null;
  /** the seller's UPI ID for direct payments, and when they last changed it */
  upi_id: string | null;
  upi_updated: number | null;
  owner_name: string | null;
  owner_phone: string | null;
  last_seen: number | null;
  signed_in: boolean;
  online: boolean;
  orders_total: number;
  delivered: number;
  active: number;
  on_the_way: number;
  earned: number;
  on_time_pct: number | null;
  quality_pct: number | null;
  quantity_pct: number | null;
  open_reports: number;
  /** what the seller changed since an admin last checked the shop (a verified shop with changes was hidden) */
  changes: string[];
  /** the map pin moved over 200 m since the last check: visit the shop again before verifying */
  needs_new_visit: boolean;
};

/** "info" = fine on your own computer, matters once the site is online. */
export type HealthLevel = "ok" | "info" | "warn" | "bad";
/** The admin's Server health tab (backend/health.py). */
export type AdminHealth = {
  checks: { level: HealthLevel; title: string; detail: string }[];
  /** requests that crashed in the last 7 days, newest first */
  errors: { ts: number; method: string; path: string; error: string }[];
  started: number | null;
  now: number;
};

export type AdminOverview = {
  customers: { total: number; served: number; ordering_now: number };
  orders: { total: number; active: number; by_status: Partial<Record<OrderStatus, number>> };
  /** jalsetu_fees: commission on paid orders */
  money: { earned: number; earned_this_month: number; jalsetu_fees: number };
  suppliers: {
    accounts: number;
    listed: number;
    verified: number;
    awaiting: number;
    /** verified, open now and in stock */
    in_stock: number;
    open_now: number;
    delivering_now: number;
    busy: number;
    signed_in: number;
    signed_out: number;
    online: number;
  };
  feedback: {
    reviews: number;
    rating: number | null;
    on_time_pct: number | null;
    quality_pct: number | null;
    quantity_pct: number | null;
    reports_total: number;
    reports_open: number;
    reports_open_from_customers: number;
    reports_open_from_suppliers: number;
  };
  online_minutes: number;
  generated_at: number;
};

const TOKEN_KEY = "jstoken";
const USER_KEY = "jsuser";

export function readSession(): { token: string | null; user: User | null } {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const user = JSON.parse(localStorage.getItem(USER_KEY) || "null") as User | null;
    return { token, user: token ? user : null };
  } catch {
    return { token: null, user: null };
  }
}

export function writeSession(token: string | null, user: User | null) {
  try {
    if (token && user) {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    }
  } catch {
    /* storage blocked: session lasts for this tab only */
  }
  if (!(token && user)) {
    // forget the Supabase sign-in too, once a sign-out request in flight has used it (so the server can end it)
    void signingOut.then(() => supabase().auth.signOut({ scope: "local" })).catch(() => {});
  }
}

let signingOut: Promise<unknown> = Promise.resolve();

/** The person's current Supabase access token, renewed first if it ran out; null when nobody is signed in. */
async function accessToken(): Promise<string | null> {
  try {
    const { data } = await supabase().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

type SessionReply = { session?: { access_token: string; refresh_token: string } };

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

const DEVICE_KEY = "jalsetu_device";

/** This browser's own random ID, made once and kept. Once someone signs in on this browser, the server remembers it
 *  as a known device for that account: a stranger's wrong passwords then can't lock them out here (backend/auth.py).
 *  It is random, so nobody can guess another person's. null when the browser won't keep it (private mode). */
function deviceId(): string | null {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id || !/^[0-9a-f]{32}$/.test(id)) {
      const bytes = crypto.getRandomValues(new Uint8Array(16)); // 128 random bits, also on plain-http sites
      id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return null;
  }
}

/** `timeoutMs`: give up after this long, so a request stuck on a bad connection can't block the next auto-refresh.
 *  `form`: send a form with a file in it instead of JSON. The browser then writes the Content-Type itself. */
export function api<T>(path: string, opt: { method?: string; body?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<T> {
  const reply = send<T>(path, opt);
  if (path === "/logout") signingOut = reply.catch(() => {}); // writeSession(null) waits for it (see above)
  return reply;
}

async function send<T>(path: string, opt: { method?: string; body?: unknown; form?: FormData; timeoutMs?: number }): Promise<T> {
  const token = await accessToken();
  const device = deviceId();
  let r: Response;
  try {
    r = await fetch(API_BASE + inRegion(path), {
      method: opt.method || "GET",
      headers: {
        ...(opt.form ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(device ? { "X-JalSetu-Device": device } : {}),
      },
      body: opt.form ?? (opt.body !== undefined ? JSON.stringify(opt.body) : undefined),
      signal: opt.timeoutMs ? AbortSignal.timeout(opt.timeoutMs) : undefined,
    });
  } catch {
    throw new ApiError("Can't reach the JalSetu server. Is the backend running?", 0);
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const fallback = r.status >= 500 ? "Can't reach the JalSetu server. Is the backend running?" : "Request failed";
    throw new ApiError((j as { error?: string }).error || fallback, r.status);
  }
  // signing in, signing up and setting a new password answer with a Supabase session: keep it, so the next requests
  // carry its token and supabase-js keeps it fresh
  const s = (j as SessionReply).session;
  if (s?.access_token && s.refresh_token) {
    const { error } = await supabase().auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token });
    if (error) throw new ApiError("Can't reach the JalSetu server. Is the backend running?", 0);
  }
  return j as T;
}

export type Filters = { q: string; maxKm: string; maxPrice: string; sort: "distance" | "price"; available: boolean };
export type Loc = { lat: number; lng: number; label: string };

export function supplierQuery(loc: Loc, f?: Partial<Filters>) {
  const p = new URLSearchParams({ lat: String(loc.lat), lng: String(loc.lng), sort: f?.sort || "distance" });
  if (f?.q) p.set("q", f.q);
  if (f?.maxKm) p.set("max_km", f.maxKm);
  if (f?.maxPrice) p.set("max_price", f.maxPrice);
  if (f?.available) p.set("available", "1");
  return "/suppliers?" + p.toString();
}
