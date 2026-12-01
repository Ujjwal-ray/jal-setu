// Supplier search and details for customers, reviews, and a supplier's own listing (was backend/suppliers.py).
import { auth } from "./auth.ts";
import { type Db, isUniqueViolation, type Params, type Row } from "./db.ts";
import { json, type Req, route } from "./http.ts";
import * as rechecks from "./rechecks.ts";
import { closeForgotten, dayStart } from "./shop_hours.ts";
import { type Data, fail, km, normalizePhone, now, number, round, text } from "./util.ts";

// open_since: when the shop opened today (shop_hours.ts), or null while it's closed.
// visited, shop_found, water_ok, tds, wholesaler: the admin's latest visit to the shop (visits.ts), if any.
const SUPPLIER_SQL = `SELECT s.*, p.price, p.delivery_charge, p.availability, p.jar_size,
  (SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.supplier_id = s.id) rating,
  (SELECT COUNT(*) FROM reviews r WHERE r.supplier_id = s.id) review_count,
  (SELECT h.opened FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed IS NULL AND h.opened >= ?) open_since,
  v.visited, v.shop_found, v.water_ok, v.tds, v.wholesaler
  FROM suppliers s LEFT JOIN products p ON p.supplier_id = s.id
  LEFT JOIN shop_visits v ON v.id = (SELECT MAX(id) FROM shop_visits WHERE supplier_id = s.id)`;

const NO_PRICE = Infinity;
const EARLIEST_CLOSING = 6 * 60; // a usual closing time is 6:00 am or later, minutes after midnight (see closingTime)

/** SUPPLIER_SQL rows matching `where`. The first ? (start of today, for open_since) is filled in here. */
async function suppliers(db: Db, where: string, args: unknown[] = []): Promise<Row[]> {
  await closeForgotten(db); // a shop past its closing time shows as closed (shop_hours.ts)
  return db.query(`${SUPPLIER_SQL} WHERE ${where}`, [dayStart(), ...args] as Params);
}

/** A finite number from the query string, or null. */
function queryFloat(r: Req, name: string): number | null {
  const raw = r.args.get(name);
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** Python's idea of true: not false, 0, "", null, nor an empty list or object. */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === "object") return Object.keys(v).length > 0;
  return !!v;
}

/** The listing's usual closing time: '21:00' -> 1260 minutes after midnight; empty -> null (no closing time). */
function closingTime(d: Data): number | null {
  const raw = text(d, "closes_at", 5);
  if (!raw) return null;
  const m = /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/.exec(raw);
  if (!m) fail("Enter the closing time like 21:00");
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  // Every shop closes by itself at midnight, so a time like 01:00 (meaning after midnight) could never apply.
  if (minutes < EARLIEST_CLOSING) {
    fail("Shops close by themselves at midnight. Pick a closing time between 6:00 am and 11:59 pm, or leave it empty");
  }
  return minutes;
}

route("GET", "/suppliers", async (r) => {
  // Verified suppliers, open shops first. Query: lat, lng, max_km, min_price, max_price, available=1 (only shops that
  // are open and in stock), q, sort=distance|price.
  const lat = queryFloat(r, "lat"), lng = queryFloat(r, "lng");
  const maxKm = queryFloat(r, "max_km"), minPrice = queryFloat(r, "min_price"), maxPrice = queryFloat(r, "max_price");
  const term = (r.args.get("q") || "").toLowerCase().trim();
  const inStockOnly = r.args.get("available") === "1";

  const found: Row[] = [];
  for (const s of await suppliers(r.db, "s.verified = 1")) {
    s.distance_km = lat !== null && lng !== null ? round(km(lat, lng, s.lat, s.lng), 2) : null;
    const price = s.price ?? NO_PRICE;
    // a limit of 0 (or none) means "any", matching the website's filters
    if (maxKm && s.distance_km !== null && s.distance_km > maxKm) continue;
    if (maxPrice && price > maxPrice) continue;
    if (minPrice && price < minPrice) continue;
    if (inStockOnly && !(s.open_since && s.availability)) continue;
    if (term && ![s.business_name, s.service_area, s.address].filter(Boolean).join(" ").toLowerCase().includes(term)) continue;
    found.push(s);
  }
  const byDistance = (s: Row) => s.distance_km ?? NO_PRICE;
  const byPrice = (s: Row) => s.price ?? NO_PRICE;
  const keys = r.args.get("sort") === "price" ? [byPrice, byDistance] : [byDistance, byPrice];
  const key = (s: Row): number[] => [s.open_since === null ? 1 : 0, keys[0](s), keys[1](s), s.id]; // open shops first
  found.sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return 0;
  });
  return json(found);
});

route("GET", "/suppliers/<int:sid>", async (r) => {
  const sid = r.params.sid;
  const s = (await suppliers(r.db, "s.id = ? AND s.verified = 1", [sid]))[0];
  if (!s) fail("Supplier not found", 404);
  s.reviews = await r.db.query(
    `SELECT r.rating, r.comment, r.ts, u.name FROM reviews r JOIN users u ON u.id = r.user_id
     WHERE r.supplier_id = ? ORDER BY r.id DESC LIMIT 50`,
    [sid],
  );
  return json(s);
});

route("POST", "/suppliers/<int:sid>/reviews", async (r) => {
  const me = await auth(r);
  const sid = r.params.sid;
  const d = await r.body();
  const rating = number(d, "rating", "Rating", { lo: 1, hi: 5, integer: true });
  const comment = text(d, "comment", 500);
  const delivered = "SELECT o.id FROM orders o WHERE o.user_id = ? AND o.supplier_id = ? AND o.status = 'delivered'";
  const args = [me.id, sid];

  let order: Row | null;
  if (d.order_id !== undefined && d.order_id !== null) {
    const orderId = number(d, "order_id", "Order", { integer: true });
    order = await r.db.one(delivered + " AND o.id = ?", [...args, orderId]);
    if (!order) fail("You can rate a supplier once they have delivered your order", 403);
  } else {
    // clients that don't send order_id rate their latest delivered order that has no review yet
    order = await r.db.one(delivered + " AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = o.id) ORDER BY o.id DESC", args);
    if (!order) {
      if (await r.db.one(delivered, args)) fail("You have already rated this delivery", 409);
      fail("You can rate a supplier once they have delivered your order", 403);
    }
  }
  // optional yes/no answers: was it on time, was the water good, were all the jars there
  const checks = ["on_time", "quality_ok", "quantity_ok"].map((k) => (d[k] === undefined || d[k] === null ? null : truthy(d[k]) ? 1 : 0));
  try {
    await r.db.run(
      `INSERT INTO reviews(user_id,supplier_id,order_id,rating,comment,ts,on_time,quality_ok,quantity_ok)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [me.id, sid, order.id, rating, comment, now(), ...checks],
    );
  } catch (e) {
    if (isUniqueViolation(e)) fail("You have already rated this delivery", 409);
    throw e;
  }
  return json({ ok: true }, 201);
});

/** The seller's own listing, plus `changes`: what they changed since an admin last checked the shop (rechecks.ts).
 *  Never in the public search. */
async function own(db: Db, sid: number): Promise<Row> {
  const s = (await suppliers(db, "s.id = ?", [sid]))[0];
  s.changes = await rechecks.changes(db, sid);
  return s;
}

route("GET", "/my-listing", async (r) => {
  const me = await auth(r, "supplier");
  const s = await r.db.one("SELECT id FROM suppliers WHERE user_id = ?", [me.id]);
  return json(s && await own(r.db, s.id));
});

route("PUT", "/my-listing", async (r) => {
  const me = await auth(r, "supplier");
  const d = await r.body();
  const name = text(d, "business_name", 80);
  if (!name) fail("Business name required");
  const lat = number(d, "lat", "Map pin latitude", { lo: -90, hi: 90 });
  const lng = number(d, "lng", "Map pin longitude", { lo: -180, hi: 180 });
  const price = number(d, "price", "Price of a 20 L jar", { lo: 1, hi: 1000 }); // each shop sets its own
  const delivery = number(d, "delivery_charge", "Delivery charge", { default: 0.0, lo: 0, hi: 10_000 });
  const inStock = truthy(d.availability) ? 1 : 0;
  const rawContact = text(d, "contact", 20);
  const contact = rawContact ? normalizePhone(rawContact) : me.phone;
  if (!contact) fail("Enter a 10-digit contact number");
  // closes_at: the usual closing time, shown to customers; the shop closes by itself then (shop_hours.ts)
  const shop = [name, lat, lng, text(d, "address", 200), text(d, "service_area", 300), contact, closingTime(d)];

  const { sid, hiddenFor } = await r.db.tx(async (db) => {
    // supplier row, price row, and hiding a verified shop whose checked details changed: all or nothing
    const row = await db.one("SELECT id, lat, lng FROM suppliers WHERE user_id = ?", [me.id]);
    let hiddenFor: string[] = [];
    let sid: number;
    if (row) {
      sid = row.id;
      await db.run(
        "UPDATE suppliers SET business_name=?, lat=?, lng=?, address=?, service_area=?, contact=?, closes_at=? WHERE id=?",
        [...shop, sid],
      );
      // renamed, moved more than 200 m, or a new address: a verified shop waits for an admin again (rechecks.ts)
      hiddenFor = await rechecks.afterSellerSave(db, sid, [row.lat, row.lng]);
    } else {
      sid = await db.insert(
        `INSERT INTO suppliers(business_name,lat,lng,address,service_area,contact,closes_at,user_id,verified)
         VALUES(?,?,?,?,?,?,?,?,0)`,
        [...shop, me.id],
      );
    }
    const updated = await db.run("UPDATE products SET price=?, delivery_charge=?, availability=? WHERE supplier_id=?",
      [price, delivery, inStock, sid]);
    if (!updated) {
      await db.run("INSERT INTO products(supplier_id,price,delivery_charge,availability) VALUES(?,?,?,?)",
        [sid, price, delivery, inStock]);
    }
    return { sid, hiddenFor };
  });
  const reply = await own(r.db, sid);
  reply.hidden_for = hiddenFor; // non-empty: this save hid the shop until an admin checks it again
  return json(reply);
});
