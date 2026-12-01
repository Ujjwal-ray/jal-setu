// Opening and closing the shop each day (was backend/shop_hours.py). A verified supplier opens their shop in the morning
// and closes it at night, typing their password each time and saying whether they have jars in stock. Customers see
// every verified shop, but can only order from one that is open. A seller can give a usual closing time in their
// listing (suppliers.closes_at): customers see it, and the shop closes by itself then. A shop left open closes by
// itself at midnight, India time, and the admin sees that it wasn't closed properly. Whenever a shop closes, requests it
// hadn't answered yet are turned down, so those customers can order from another shop instead of waiting all night.
import { auth, confirmPassword } from "./auth.ts";
import type { Db } from "./db.ts";
import { json, type Req, route } from "./http.ts";
import { type Data, fail, now } from "./util.ts";

export const IST_OFFSET = 5 * 3600 + 30 * 60; // India Standard Time is UTC + 5:30 all year (no daylight saving)

/** When the day began (midnight, India time), as a Unix time. Today, unless `ts` names another moment. */
export function dayStart(ts = now()): number {
  return ts - ((ts + IST_OFFSET) % 86400);
}

/** Midnight on the 1st of this month, India time. */
export function monthStart(ts = now()): number {
  const d = new Date((ts + IST_OFFSET) * 1000); // its UTC fields read as India's date and time
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000 - IST_OFFSET;
}

export async function isOpen(db: Db, sid: number): Promise<boolean> {
  await closeForgotten(db);
  return !!(await db.one("SELECT 1 FROM shop_hours WHERE supplier_id = ? AND closed IS NULL AND opened >= ?", [sid, dayStart()]));
}

// still open from an earlier day: the seller forgot to close it
const FORGOTTEN = "closed IS NULL AND opened < :start::bigint";
// ...and it opened before the seller's usual closing time on that day, so it should have closed then. This is only
// noticed when someone next uses the site; on a quiet night that can be after midnight, and the shop must still count
// as closed at its usual time, not as left open. (opened + :offset) % 86400: seconds after midnight it opened.
const FORGOTTEN_WITH_CLOSING = `${FORGOTTEN} AND EXISTS (SELECT 1 FROM suppliers s WHERE s.id = shop_hours.supplier_id
    AND s.closes_at IS NOT NULL AND (shop_hours.opened + :offset::bigint) % 86400 < s.closes_at * 60)`;
// open today, past the seller's usual closing time, and it opened before that time (one opened later stays open
// until midnight): written for UPDATE shop_hours, and for a SELECT on shop_hours
const PAST_CLOSING = `closed IS NULL AND opened >= :start::bigint AND EXISTS (SELECT 1 FROM suppliers s
    WHERE s.id = shop_hours.supplier_id AND s.closes_at IS NOT NULL
    AND :start::bigint + s.closes_at * 60 <= :now::bigint AND shop_hours.opened < :start::bigint + s.closes_at * 60)`;
// a request nobody answered yet, at a shop that isn't open any more
const UNANSWERED_AT_CLOSED = `status = 'pending' AND NOT EXISTS (SELECT 1 FROM shop_hours h
    WHERE h.supplier_id = orders.supplier_id AND h.closed IS NULL AND h.opened >= :start::bigint)`;

/** Bring every shop's opening and closing up to date. Called before anything that shows or uses whether a shop is
 *  open (the search, ordering, the dashboards).
 *  1. A shop still open from an earlier day closes at its usual closing time that day ('schedule'), if it has one and
 *     opened before it; otherwise at the midnight that ended that day ('auto', "left open").
 *  2. A shop open past its usual closing time closes at that time ('schedule').
 *  3. Requests still waiting for an answer at a shop that is now closed are turned down ('rejected').
 *  Usually there's nothing to do, and one quick read finds that out, so ordinary page loads don't write. */
export async function closeForgotten(db: Db) {
  const t = now();
  const p = { start: dayStart(t), now: t, offset: IST_OFFSET };
  const due = (await db.one(
    `SELECT EXISTS (SELECT 1 FROM shop_hours WHERE ${FORGOTTEN})
         OR EXISTS (SELECT 1 FROM shop_hours WHERE ${PAST_CLOSING})
         OR EXISTS (SELECT 1 FROM orders WHERE ${UNANSWERED_AT_CLOSED}) due`,
    p,
  ))!.due;
  if (!due) return;
  await db.tx(async (t) => { // all three together
    await t.run(`UPDATE shop_hours SET closed_by = 'schedule', closed = opened - (opened + :offset::bigint) % 86400
                 + (SELECT s.closes_at FROM suppliers s WHERE s.id = shop_hours.supplier_id) * 60
                 WHERE ${FORGOTTEN_WITH_CLOSING}`, p);
    await t.run(`UPDATE shop_hours SET closed = opened - (opened + :offset::bigint) % 86400 + 86400, closed_by = 'auto'
                 WHERE ${FORGOTTEN}`, { start: p.start, offset: p.offset });
    await t.run(`UPDATE shop_hours SET closed_by = 'schedule',
                 closed = :start::bigint + (SELECT s.closes_at FROM suppliers s WHERE s.id = shop_hours.supplier_id) * 60
                 WHERE ${PAST_CLOSING}`, { start: p.start, now: p.now });
    await t.run(`UPDATE orders SET status = 'rejected' WHERE ${UNANSWERED_AT_CLOSED}`, { start: p.start });
  });
}

async function myShop(r: Req) {
  const shop = await r.db.one("SELECT id, verified FROM suppliers WHERE user_id = ?", [r.user!.id]);
  if (!shop) fail("Save your shop listing first", 409);
  return shop;
}

function stock(d: Data): number {
  if (typeof d.in_stock !== "boolean") fail("Say whether you have jars in stock");
  return d.in_stock ? 1 : 0;
}

/** Whether the shop is open, each opening and closing today, and whether it was left open last night. */
async function status(db: Db, sid: number) {
  await closeForgotten(db);
  const start = dayStart();
  const today = await db.query(
    "SELECT opened, open_stock, closed, close_stock, closed_by FROM shop_hours WHERE supplier_id = ? AND opened >= ? ORDER BY id",
    [sid, start],
  );
  const leftOpen = await db.one("SELECT 1 FROM shop_hours WHERE supplier_id = ? AND closed_by = 'auto' AND closed = ?", [sid, start]);
  const closesAt = (await db.one("SELECT closes_at FROM suppliers WHERE id = ?", [sid]))!.closes_at;
  // requests still waiting for an answer: closing the shop turns them down, so the seller is told first
  const waiting = (await db.one("SELECT COUNT(*) n FROM orders WHERE supplier_id = ? AND status = 'pending'", [sid]))!.n;
  return {
    open: today.length > 0 && today[today.length - 1].closed === null,
    today,
    left_open_last_night: !!leftOpen,
    closes_at: closesAt,
    waiting,
  };
}

route("GET", "/my-shop", async (r) => {
  // Today's openings and closings for this supplier's shop (null before the listing is saved).
  await auth(r, "supplier");
  const shop = await r.db.one("SELECT id FROM suppliers WHERE user_id = ?", [r.user!.id]);
  return json(shop && await status(r.db, shop.id));
});

route("POST", "/my-shop/open", async (r) => {
  // Open the shop: {password, in_stock: true/false}. Sets the stock customers see.
  await auth(r, "supplier");
  const d = await r.body();
  const shop = await myShop(r);
  if (!shop.verified) fail("Your shop can open once an admin has verified it", 409);
  const inStock = stock(d);
  await confirmPassword(r, d.password);
  await closeForgotten(r.db);
  await r.db.tx(async (db) => { // open (only if it isn't open already) and set the stock, together
    if (!(await db.run(
      `INSERT INTO shop_hours(supplier_id, opened, open_stock) SELECT ?::bigint, ?::bigint, ?::int
       WHERE NOT EXISTS (SELECT 1 FROM shop_hours WHERE supplier_id = ? AND closed IS NULL)`,
      [shop.id, now(), inStock, shop.id],
    ))) fail("Your shop is already open", 409);
    await db.run("UPDATE products SET availability = ? WHERE supplier_id = ?", [inStock, shop.id]);
  });
  return json(await status(r.db, shop.id));
});

route("POST", "/my-shop/close", async (r) => {
  // Close the shop: {password, in_stock: true/false}, the stock left at closing time.
  await auth(r, "supplier");
  const d = await r.body();
  const shop = await myShop(r);
  const inStock = stock(d);
  await confirmPassword(r, d.password);
  await closeForgotten(r.db);
  const turnedDown = await r.db.tx(async (db) => {
    if (!(await db.run("UPDATE shop_hours SET closed = ?, close_stock = ?, closed_by = 'owner' WHERE supplier_id = ? AND closed IS NULL",
      [now(), inStock, shop.id]))) fail("Your shop isn't open", 409);
    await db.run("UPDATE products SET availability = ? WHERE supplier_id = ?", [inStock, shop.id]);
    // requests not answered yet are turned down now, so those customers can order elsewhere tonight
    return db.run("UPDATE orders SET status = 'rejected' WHERE supplier_id = ? AND status = 'pending'", [shop.id]);
  });
  return json({ ...await status(r.db, shop.id), turned_down: turnedDown });
});
