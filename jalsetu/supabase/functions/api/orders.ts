// Delivery requests: customers place and cancel them, suppliers move them along (was backend/orders.py).
import { auth } from "./auth.ts";
import { cfg } from "./config.ts";
import type { Db, Params, Row } from "./db.ts";
import { json, type Req, route } from "./http.ts";
import { countedAsPaid } from "./payments.ts";
import { closeForgotten, dayStart, isOpen } from "./shop_hours.ts";
import { EMAIL, fail, g, normalizePhone, now, number, round, text } from "./util.ts";

// price and delivery_charge come from the order itself: what the customer was quoted when they ordered.
// `reported`: the person viewing has an open problem report on this order.
// `payout_account`: the supplier can be paid online through Razorpay (payments.ts).
// `seller_upi`: the seller can be paid directly by UPI (upi.ts); `shop_open`: their shop is open right now, which is
// when customers see the seller's QR code.
const ORDER_SQL = `SELECT o.*, s.business_name, s.contact, s.verified shop_verified, u.name customer, u.phone customer_phone,
  EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = o.id) rated,
  EXISTS (SELECT 1 FROM reports rp WHERE rp.order_id = o.id AND rp.user_id = ? AND rp.status = 'open') reported,
  EXISTS (SELECT 1 FROM payout_accounts pa WHERE pa.supplier_id = o.supplier_id) payout_account,
  EXISTS (SELECT 1 FROM seller_upi su WHERE su.supplier_id = o.supplier_id) seller_upi,
  EXISTS (SELECT 1 FROM shop_hours h WHERE h.supplier_id = o.supplier_id AND h.closed IS NULL AND h.opened >= ?) shop_open
  FROM orders o JOIN suppliers s ON s.id = o.supplier_id JOIN users u ON u.id = o.user_id`;

// problems a customer or a supplier can report on an order (the website shows each side its own subset)
const REPORT_CATEGORIES = ["quality", "quantity", "late", "behaviour", "payment", "address", "other"];

const LABEL: Record<string, string> = {
  pending: "pending",
  accepted: "accepted",
  out_for_delivery: "out for delivery",
  delivered: "delivered",
  rejected: "rejected",
  cancelled: "cancelled",
};
// what a supplier may do next from each status; a customer may only cancel a pending request
const SUPPLIER_NEXT: Record<string, string[]> = {
  pending: ["accepted", "rejected"],
  accepted: ["out_for_delivery", "rejected"],
  out_for_delivery: ["delivered"],
};

// Limits on new requests, so one customer can't flood a seller (or every seller) with orders nobody will take. Only
// requests from the last 24 hours count, so an old request a seller never finished can't block anyone for good.
const OPEN = "('pending', 'accepted', 'out_for_delivery')";
const OPEN_PER_SHOP = 3; // requests to one shop still waiting, accepted or on the way
const OPEN_TOTAL = 5; // the same, across all shops
const PER_DAY = 20; // requests sent at all, cancelled and rejected ones included (stops order-cancel-order loops)
const COUNTS_SQL = `SELECT
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since) AS day,
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since AND status IN ${OPEN}) open,
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since AND status IN ${OPEN} AND supplier_id = :shop) open_here`;

async function orders(r: Req, where: string, args: unknown[]): Promise<Row[]> {
  const how = cfg.PAYMENTS;
  await closeForgotten(r.db); // shops past closing time close, and requests they never answered are turned down
  const t = now();
  const rows = await r.db.query(`${ORDER_SQL} WHERE ${where} ORDER BY o.id DESC`, [r.user!.id, dayStart(t), ...args] as Params);
  for (const o of rows) {
    o.shop_verified = !!o.shop_verified; // customers see the seller's QR only while the shop is verified
    o.total = (o.price || 0) * o.qty + (o.delivery_charge || 0); // the supplier's part
    o.to_pay = o.total + (o.service_fee || 0); // what the customer pays
    // delivered 2+ days ago and nobody marked it paid: counted as paid to the seller directly (payments.ts)
    o.counted_as_paid = countedAsPaid(o, t);
    const hasAccount = !!o.payout_account;
    delete o.payout_account;
    // not once the customer said they paid the shop directly (customer_paid): that would pay twice (payments.ts)
    o.can_pay_online = !o.counted_as_paid && !o.customer_paid && (how === "demo" || (how === "razorpay" && hasAccount));
  }
  return rows;
}

route("POST", "/orders", async (r) => {
  const me = await auth(r);
  const d = await r.body();
  const sid = number(d, "supplier_id", "Supplier", { integer: true });
  const s = await r.db.one(
    `SELECT s.id, s.user_id, p.price, p.delivery_charge, p.availability
     FROM suppliers s JOIN products p ON p.supplier_id = s.id WHERE s.id = ? AND s.verified = 1`,
    [sid],
  );
  if (!s) fail("Supplier not found", 404);
  if (s.user_id === me.id) fail("You can't order from your own listing");
  if (!(await isOpen(r.db, sid))) fail("This shop is closed right now. Pick one that's open", 409);
  if (!s.availability) fail("This supplier is out of stock right now. Pick another one", 409);
  // The bill uses the shop's prices right now. If they changed since the customer looked (the website sends what it
  // showed), the customer sees the new prices before ordering, instead of finding a bigger bill afterwards.
  const shownPrice = number(d, "expect_price", "Price", { default: null });
  const shownDelivery = number(d, "expect_delivery", "Delivery charge", { default: null });
  const deliveryNow = s.delivery_charge || 0;
  if ((shownPrice !== null && Math.abs(shownPrice - s.price) > 0.001) ||
    (shownDelivery !== null && Math.abs(shownDelivery - deliveryNow) > 0.001)) {
    fail(`This shop just changed its price: ₹${g(s.price)} a jar` +
      (deliveryNow ? ` + ₹${g(deliveryNow)} delivery` : ", free delivery") +
      ". Check the new total and send your request again", 409);
  }

  const qty = number(d, "qty", "Number of jars", { default: 1, lo: 1, hi: 50, integer: true });
  const address = text(d, "address", 300);
  if (!address) fail("Enter the delivery address");
  const rawPhone = text(d, "phone", 20);
  const phone = rawPhone ? normalizePhone(rawPhone) : normalizePhone(me.phone);
  if (rawPhone && !phone) fail("Enter a 10-digit phone number");
  const email = text(d, "email", 120);
  if (email && !EMAIL.test(email)) fail("That e-mail address doesn't look right");

  // JalSetu's commission: FEE_PER_JAR for each jar, added to the bill. Fixed when ordering, like the prices, so a
  // later change of the rate doesn't alter this bill.
  const fee = round(cfg.FEE_PER_JAR * qty, 2);
  const t = now();
  const oid = await r.db.tx(async (db: Db) => {
    // Counted under the shared lock: requests sent at the same moment wait for each other, so a script firing many
    // at once can't all pass the count before any is saved.
    const n = (await db.one(COUNTS_SQL, { user: me.id, since: t - 86400, shop: sid }))!;
    if (n.day >= PER_DAY) fail(`You've sent ${PER_DAY} requests in the last 24 hours. For a bigger order, call JalSetu`, 429);
    if (n.open_here >= OPEN_PER_SHOP) {
      fail(`You already have ${OPEN_PER_SHOP} requests waiting with this shop. Wait for one to arrive, or cancel ` +
        "one, before sending another", 429);
    }
    if (n.open >= OPEN_TOTAL) {
      fail(`You already have ${OPEN_TOTAL} requests waiting or on the way. Wait for some to arrive before sending more`, 429);
    }
    return db.insert(
      `INSERT INTO orders(user_id,supplier_id,qty,address,note,status,ts,phone,slot,email,price,delivery_charge,
         service_fee,payment_status)
       VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,'unpaid')`,
      [me.id, sid, qty, address, text(d, "note", 300), t, phone, text(d, "slot", 40), email, s.price,
        s.delivery_charge || 0, fee],
    );
  });
  return json({ id: oid, status: "pending", service_fee: fee }, 201);
});

route("GET", "/orders", async (r) => {
  const me = await auth(r);
  return json(await orders(r, "o.user_id = ?", [me.id]));
});

route("GET", "/supplier/orders", async (r) => {
  const me = await auth(r, "supplier");
  return json(await orders(r, "s.user_id = ?", [me.id]));
});

route("PATCH", "/orders/<int:oid>", async (r) => {
  const me = await auth(r);
  const oid = r.params.oid;
  const next = (await r.body()).status;
  if (typeof next !== "string" || !Object.hasOwn(LABEL, next)) fail("Unknown status");
  const o = await r.db.one(
    "SELECT o.user_id, o.status, s.user_id supplier_user FROM orders o JOIN suppliers s ON s.id = o.supplier_id WHERE o.id = ?",
    [oid],
  );
  if (!o || (me.id !== o.user_id && me.id !== o.supplier_user)) fail("Request not found", 404);

  const customerCancels = next === "cancelled" && me.id === o.user_id && o.status === "pending";
  const supplierMoves = me.id === o.supplier_user && (SUPPLIER_NEXT[o.status] ?? []).includes(next);
  if (!(customerCancels || supplierMoves)) fail(`A request that is ${LABEL[o.status]} can't be marked ${LABEL[next]}`, 409);

  // only succeeds if nobody changed the status since we read it
  const deliveredAt = next === "delivered" ? now() : null;
  if (!(await r.db.run(
    "UPDATE orders SET status = ?, delivered_at = COALESCE(?, delivered_at) WHERE id = ? AND status = ?",
    [next, deliveredAt, oid, o.status],
  ))) fail("This request was just updated. Refresh and try again", 409);
  return json({ id: oid, status: next });
});

route("POST", "/orders/<int:oid>/reports", async (r) => {
  // The order's customer or its supplier tells the admin something went wrong.
  const me = await auth(r);
  const oid = r.params.oid;
  const d = await r.body();
  const category = d.category;
  if (typeof category !== "string" || !REPORT_CATEGORIES.includes(category)) fail("Pick what went wrong");
  const message = text(d, "message", 1000);
  if (category === "other" && !message) fail("Tell us what went wrong");
  const o = await r.db.one(
    "SELECT o.user_id, s.user_id supplier_user FROM orders o JOIN suppliers s ON s.id = o.supplier_id WHERE o.id = ?",
    [oid],
  );
  if (!o || (me.id !== o.user_id && me.id !== o.supplier_user)) fail("Request not found", 404);
  if (await r.db.one("SELECT 1 FROM reports WHERE order_id = ? AND user_id = ? AND status = 'open'", [oid, me.id])) {
    fail("You have already reported this request. An admin will look into it", 409);
  }
  const rid = await r.db.insert(
    "INSERT INTO reports(order_id,user_id,by_role,category,message,ts) VALUES(?,?,?,?,?,?)",
    [oid, me.id, me.id === o.user_id ? "customer" : "supplier", category, message, now()],
  );
  return json({ id: rid, status: "open" }, 201);
});
