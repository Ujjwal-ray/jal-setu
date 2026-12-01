import type { OrderStatus, ReportCategory, Supplier } from "./api";

export const rupee = (n: number | null | undefined) => "₹" + (n ?? 0).toLocaleString("en-IN");

export const km = (d: number | null | undefined) =>
  d == null ? "" : d < 1 ? `${Math.round(d * 1000)} m` : `${d.toFixed(1)} km`;

/** wa.me link for an Indian 10-digit number (adds the 91 country code). */
export function whatsapp(contact: string | null | undefined, text?: string) {
  const digits = (contact || "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  const n = digits.length === 10 ? "91" + digits : digits;
  return `https://wa.me/${n}${text ? "?text=" + encodeURIComponent(text) : ""}`;
}

export const tel = (contact: string | null | undefined) => "tel:" + (contact || "").replace(/[^\d+]/g, "");

/** JalSetu support lines: shown where someone needs a person to help, e.g. a forgotten password. */
export const SUPPORT_PHONES = ["9330427500", "9163717527"];

/** "9330427500" -> "93304 27500", the usual way to write an Indian mobile number. */
export const phoneText = (n: string) => (n.length === 10 ? `${n.slice(0, 5)} ${n.slice(5)}` : n);

export const deliveryText = (s: Pick<Supplier, "delivery_charge">) =>
  s.delivery_charge ? `${rupee(s.delivery_charge)} delivery` : "Free delivery";

/** Customers can order from a shop only while it's open today and has jars in stock (the server checks this too). */
export const canOrder = (s: Pick<Supplier, "open_since" | "availability">) => !!s.open_since && !!s.availability;

/** "In stock now", "Out of stock" or "Closed now": what a customer needs to know before ordering. */
export const stockText = (s: Pick<Supplier, "open_since" | "availability">) =>
  !s.open_since ? "Closed now" : s.availability ? "In stock now" : "Out of stock";

/** 1795697138 -> "27 Nov 2026". */
export const dateText = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

/** The latest visit found the shop and the water passed (backend/visits.py). */
export const visitPassed = (s: Pick<Supplier, "visited" | "shop_found" | "water_ok">) => !!s.visited && !!s.shop_found && !!s.water_ok;

/** "water OK, TDS 80 ppm", for the certificate and the admin. */
export const waterText = (s: Pick<Supplier, "water_ok" | "tds">) =>
  (s.water_ok ? "water OK" : "water failed") + (s.tds != null ? `, TDS ${s.tds} ppm` : "");

/** 1795697138 -> "9:05 am" (India time on an Indian phone). */
export const clockText = (ts: number) => new Date(ts * 1000).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

/** A time of day stored as minutes after midnight (a shop's usual closing time): 1260 -> "9:00 pm". */
export const timeOfDay = (minutes: number) =>
  new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

/** 1260 -> "21:00", for a time input; null -> "". */
export const hhmm = (minutes: number | null | undefined) =>
  minutes == null ? "" : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

export const STATUS_LABEL: Record<OrderStatus, string> = {
  pending: "Requested",
  accepted: "Accepted",
  out_for_delivery: "On the way",
  delivered: "Delivered",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

export const STATUS_STEPS: OrderStatus[] = ["pending", "accepted", "out_for_delivery", "delivered"];

export function when(ts: number) {
  return new Date(ts * 1000).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

/** "2026-11-06 18:30" -> "6 Nov, 6:30 pm" (falls back to the raw text). */
export function slotText(slot: string | null | undefined) {
  if (!slot) return "";
  const [d, t] = slot.split(" ");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + "T" + (t || "00:00")) : null;
  if (!date || isNaN(date.getTime())) return slot;
  const day = date.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  return t ? `${day}, ${date.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}` : day;
}

export const certNo = (id: number) => `JS-2026-${String(id).padStart(4, "0")}`;

/** "just now", "12 min ago", "3 h ago", or the date for anything older than a day. */
export function ago(ts: number | null | undefined) {
  if (!ts) return "never";
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return when(ts);
}

export const pct = (n: number | null | undefined) => (n == null ? "–" : `${n}%`);

export const REPORT_LABEL: Record<ReportCategory, string> = {
  quality: "Water quality",
  quantity: "Wrong number of jars",
  late: "Late or missed delivery",
  behaviour: "Behaviour",
  payment: "Payment",
  address: "Wrong address / not reachable",
  other: "Something else",
};

/** what each side of an order can report */
export const CUSTOMER_REPORTS: ReportCategory[] = ["quality", "quantity", "late", "behaviour", "payment", "other"];
export const SUPPLIER_REPORTS: ReportCategory[] = ["address", "payment", "behaviour", "other"];
