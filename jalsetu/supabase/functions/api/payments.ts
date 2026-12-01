// Paying for an order (was backend/payments.py).
//
// JalSetu's commission is FEE_PER_JAR (₹5 unless JALSETU_FEE_PER_JAR says otherwise) for each jar, added to the
// customer's bill; each order stores its total as service_fee. Once the jars arrive, the customer ticks "I've received
// my jars" and pays: by UPI through Razorpay, in cash to the delivery person, or by UPI straight to the seller's own QR
// code (upi.ts). A Razorpay payment is split automatically ("Razorpay Route"): the supplier's share goes on to the
// supplier's bank account, and JalSetu's fee stays with JalSetu. When the seller is paid directly they owe JalSetu the
// fee; it is kept back from their next online payment, or an admin records it when the seller pays it.
//
// JalSetu can't see cash or money sent to a seller's own QR, so the commission mustn't depend on the seller tapping a
// button. Once jars are delivered, an order that isn't paid online within GRACE_SECONDS (2 days) counts as paid to the
// seller directly, and its commission is owed whether or not they tapped "Cash received".
//
// JALSETU_PAYMENTS (Razorpay only): "off" (the default), "demo" (a pretend UPI payment for trying the app: no money
// moves), or "razorpay" (real payments: needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET, and each
// supplier's Razorpay linked account, which an admin enters on the Payments tab).
import { auth } from "./auth.ts";
import { cfg } from "./config.ts";
import type { Db, Row } from "./db.ts";
import { json, type Req, route } from "./http.ts";
import { fail, g, hex, now, number, randomHex, round, sameText, text } from "./util.ts";

const RAZORPAY_API = "https://api.razorpay.com";
const REUSE_SECONDS = 15 * 60; // pressing Pay again within this time reuses the same payment, instead of starting another
const RESERVE_SECONDS = 60 * 60; // fees kept back by a payment that hasn't gone through yet stay set aside this long
const ACCOUNT = /^acc_[A-Za-z0-9]{8,20}$/; // a Razorpay linked account ID, e.g. acc_GRWKk7qQsLnDjX
const GRACE_SECONDS = 2 * 86400; // after delivery, an order not paid online within this time counts as paid to the seller
const STARTING = "starting_"; // stand-in provider_order_id while JalSetu waits for Razorpay to create the order

// Orders delivered at least GRACE_SECONDS ago (:cutoff) that nobody has marked paid. The customer must have paid the
// seller directly, so the commission on them is owed. Online payment for them is closed, so it can't be paid twice.
export const UNMARKED = "payment_status = 'unpaid' AND status = 'delivered' AND COALESCE(delivered_at, ts) <= :cutoff::bigint";

/** Orders delivered at or before this moment are past the 2 days for paying online. */
export function cutoff(t = now()): number {
  return t - GRACE_SECONDS;
}

export const ALREADY_SAID = "You said you've already paid this shop. If you haven't, tap \"I haven't paid yet\" first";

/** An order row (with payment_status, status, delivered_at, ts) that UNMARKED takes in: paid to the seller directly. */
export function countedAsPaid(o: Row, t?: number): boolean {
  return o.payment_status === "unpaid" && o.status === "delivered" && (o.delivered_at || o.ts) <= cutoff(t);
}

/** Razorpay counts in paise: ₹85.50 -> 8550. */
const paise = (rupees: number) => Math.round(rupees * 100);

/** What the supplier is owed for an order: the jars and the delivery charge, at the prices quoted. */
const supplierTotal = (o: Row) => round((o.price || 0) * o.qty + (o.delivery_charge || 0), 2);

/** The order, if the signed-in person is its customer (side "customer") or its supplier. */
async function order(r: Req, side: "customer" | "supplier"): Promise<Row> {
  const o = await r.db.one(
    `SELECT o.*, s.user_id supplier_user, s.business_name FROM orders o JOIN suppliers s ON s.id = o.supplier_id
     WHERE o.id = ?`,
    [r.params.oid],
  );
  if (!o || r.user!.id !== (side === "customer" ? o.user_id : o.supplier_user)) fail("Request not found", 404);
  return o;
}

export const mode = () => cfg.PAYMENTS;

/** Razorpay signs what it sends with a shared secret (HMAC-SHA256). Only Razorpay and JalSetu know the secret, so a
 *  matching signature proves the message came from Razorpay and wasn't changed on the way. */
async function signatureOk(message: string | Uint8Array, signature: unknown, secret: string): Promise<boolean> {
  // a real signature is hex: anything else (é, emoji) is simply wrong
  if (!secret || typeof signature !== "string" || [...signature].some((c) => c.charCodeAt(0) > 127)) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]);
  const data = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return sameText(hex(await crypto.subtle.sign("HMAC", key, data as BufferSource)), signature);
}

/** POST to Razorpay's API with JalSetu's keys and return its JSON answer. */
async function razorpay(path: string, payload: unknown): Promise<Row> {
  let reply: Response;
  try {
    reply = await fetch(RAZORPAY_API + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + btoa(`${cfg.RAZORPAY_KEY_ID}:${cfg.RAZORPAY_KEY_SECRET}`),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    console.error("Razorpay unreachable:", (e as Error).message);
    fail("Couldn't reach the payment service. Try again, or pay in cash", 502);
  }
  if (!reply.ok) {
    console.error(`Razorpay refused ${path}: ${reply.status} ${(await reply.text()).slice(0, 500)}`);
    fail("The payment service refused this payment. Try again, or pay in cash", 502);
  }
  return reply.json();
}

// ---------------------------------------------------------------------------
// What a supplier owes JalSetu

/** What a seller owes JalSetu. cash_fees: commission on orders they marked paid to them (cash, or UPI to their own QR).
 *  unmarked_fees: commission on delivered orders nobody marked paid within 2 days (UNMARKED), counted all the same.
 *  recovered: kept back from their Razorpay payments. settled: what they paid the admin.
 *  owed = cash_fees + unmarked_fees - recovered - settled. Pretend payments (demo mode) move no money, so they only
 *  count as recovered while demo mode is on. */
export async function ledger(db: Db, sid: number) {
  const row = (await db.one(
    `SELECT
      (SELECT COALESCE(SUM(service_fee), 0) FROM orders
          WHERE supplier_id = :sid AND payment_status = 'paid' AND payment_method IN ('cash', 'qr')) cash_fees,
      (SELECT COALESCE(SUM(service_fee), 0) FROM orders WHERE supplier_id = :sid AND ${UNMARKED}) unmarked_fees,
      (SELECT COUNT(*) FROM orders WHERE supplier_id = :sid AND ${UNMARKED}) unmarked_count,
      (SELECT COALESCE(SUM(p.fee_recovered), 0) FROM payments p JOIN orders o ON o.id = p.order_id
          WHERE o.supplier_id = :sid AND p.status = 'paid' AND (p.provider != 'demo' OR :demo)) recovered,
      (SELECT COALESCE(SUM(amount), 0) FROM fee_settlements WHERE supplier_id = :sid) settled`,
    { sid, cutoff: cutoff(), demo: mode() === "demo" },
  ))!;
  row.owed = round(row.cash_fees + row.unmarked_fees - row.recovered - row.settled, 2);
  return row;
}

/** Fees kept back by this supplier's online payments that were started recently but haven't gone through. */
async function setAside(db: Db, sid: number, t: number): Promise<number> {
  return (await db.one(
    `SELECT COALESCE(SUM(p.fee_recovered), 0) n FROM payments p JOIN orders o ON o.id = p.order_id
     WHERE o.supplier_id = ? AND p.status = 'created' AND p.created > ?`,
    [sid, t - RESERVE_SECONDS],
  ))!.n;
}

// ---------------------------------------------------------------------------
// The customer's side

route("GET", "/payments/info", () =>
  // For the order form and My requests: JalSetu's commission per jar, and whether UPI payment is on.
  Promise.resolve(json({ fee_per_jar: cfg.FEE_PER_JAR, online: ["demo", "razorpay"].includes(mode()), demo: mode() === "demo" })));

route("POST", "/orders/<int:oid>/received", async (r) => {
  // The customer ticks "I've received my jars". If the supplier hadn't marked it delivered yet, this does.
  await auth(r);
  const oid = r.params.oid;
  const o = await order(r, "customer");
  if (o.received_at) fail("You've already confirmed this delivery", 409);
  if (!["out_for_delivery", "delivered"].includes(o.status)) fail("You can confirm once your jars are on the way", 409);
  const t = now();
  if (!(await r.db.run(
    `UPDATE orders SET received_at = ?, status = 'delivered', delivered_at = COALESCE(delivered_at, ?)
     WHERE id = ? AND received_at IS NULL AND status IN ('out_for_delivery', 'delivered')`,
    [t, t, oid],
  ))) fail("This request was just updated. Refresh and try again", 409);
  return json({ id: oid, status: "delivered", received_at: t });
});

route("POST", "/orders/<int:oid>/i-paid", async (r) => {
  // The customer says they paid the seller directly: {method: "cash"} or {method: "qr"} (UPI to the seller's QR).
  // Until the seller confirms, the customer isn't offered another way to pay this order, so they can't pay twice.
  await auth(r);
  const oid = r.params.oid;
  const method = (await r.body()).method;
  if (method !== "cash" && method !== "qr") fail("Say how you paid: cash or UPI");
  const o = await order(r, "customer");
  if (o.payment_status !== "unpaid") {
    fail(o.payment_status === "paid" ? "This request is already paid" : "Payments weren't recorded for this request", 409);
  }
  if (!o.received_at) fail("Tick \"I've received my jars\" first", 409);
  if (!(await r.db.run(
    `UPDATE orders SET customer_paid = ?, customer_paid_at = ?, claim_rejected_at = NULL
     WHERE id = ? AND payment_status = 'unpaid'`,
    [method, now(), oid],
  ))) fail("This request was just paid. Refresh to see how", 409);
  return json({ id: oid, customer_paid: method });
});

route("DELETE", "/orders/<int:oid>/i-paid", async (r) => {
  // The customer tapped "I've paid" by mistake: every way of paying opens again.
  await auth(r);
  const oid = r.params.oid;
  const o = await order(r, "customer");
  if (o.payment_status !== "unpaid") fail("The shop has already confirmed your payment", 409);
  await r.db.run("UPDATE orders SET customer_paid = NULL, customer_paid_at = NULL WHERE id = ?", [oid]);
  return json({ id: oid, customer_paid: null });
});

route("POST", "/orders/<int:oid>/not-received", async (r) => {
  // The customer said they paid, but the money didn't reach the seller. The customer is told and can pay again, and
  // an admin gets a payment report on the order, so a dispute never stays between the two of them.
  await auth(r, "supplier");
  const oid = r.params.oid;
  const o = await order(r, "supplier");
  if (o.payment_status !== "unpaid" || !o.customer_paid) fail("The customer hasn't said they paid this request", 409);
  const how = o.customer_paid === "cash" ? "in cash" : "by UPI to your QR code";
  const t = now();
  await r.db.tx(async (db) => {
    await db.run("UPDATE orders SET customer_paid = NULL, customer_paid_at = NULL, claim_rejected_at = ? WHERE id = ?", [t, oid]);
    if (!(await db.one("SELECT 1 FROM reports WHERE order_id = ? AND user_id = ? AND status = 'open'", [oid, r.user!.id]))) {
      await db.run(
        "INSERT INTO reports(order_id,user_id,by_role,category,message,ts) VALUES(?,?,'supplier','payment',?,?)",
        [oid, r.user!.id, `The customer said they paid ${how}, but the seller says the money didn't arrive. ` +
          "(Sent by JalSetu when the seller tapped \"Not received\".)", t],
      );
    }
  });
  return json({ id: oid, claim_rejected_at: t });
});

route("POST", "/orders/<int:oid>/pay", async (r) => {
  // Start paying an order by UPI. Answers what the website needs to open the payment window.
  await auth(r);
  const oid = r.params.oid;
  const how = mode();
  if (how !== "demo" && how !== "razorpay") fail("Online payment isn't available yet. Pay the delivery person in cash", 409);
  const o = await order(r, "customer");
  if (o.payment_status !== "unpaid") {
    fail(o.payment_status === "paid" ? "This request is already paid" : "This request can't be paid online", 409);
  }
  if (!o.received_at) fail("Tick \"I've received my jars\" first", 409);
  // its commission is already counted as owed by the seller: paying online would charge it twice
  if (countedAsPaid(o)) fail("Online payment closes 2 days after delivery. Pay the shop directly, by UPI or in cash", 409);
  if (o.customer_paid) fail(ALREADY_SAID, 409); // they said they paid the shop directly: paying online too would pay twice
  let account: string | null = null;
  if (how === "razorpay") {
    if (!(cfg.RAZORPAY_KEY_ID && cfg.RAZORPAY_KEY_SECRET)) {
      fail("Online payment isn't set up on the server yet. Pay the delivery person in cash", 503);
    }
    const row = await r.db.one("SELECT razorpay_account FROM payout_accounts WHERE supplier_id = ?", [o.supplier_id]);
    if (!row) fail("This supplier can't take online payments yet. Pay the delivery person in cash", 409);
    account = row.razorpay_account;
  }

  const t = now();
  let p = await r.db.one(
    `SELECT * FROM payments WHERE order_id = ? AND provider = ? AND status = 'created' AND created > ?
     AND provider_order_id NOT LIKE '${STARTING}%' ORDER BY id DESC`,
    [oid, how, t - REUSE_SECONDS],
  );
  if (!p) {
    const share = supplierTotal(o);
    const amount = round(share + (o.service_fee || 0), 2);
    // Work out what to keep back and save it in one step. Two payments started at the same moment then can't both
    // keep back the same fees: the second waits, and sees the first's set aside.
    const { pid, keep } = await r.db.tx(async (db) => {
      // keep back fees this supplier owes from cash orders (never more than their share of this order)
      const owed = (await ledger(db, o.supplier_id)).owed;
      const keep = round(Math.min(Math.max(owed - await setAside(db, o.supplier_id, t), 0), share), 2);
      // saved before Razorpay is asked, under a stand-in ID, so the fees are set aside while we wait for it
      const pid = await db.insert(
        `INSERT INTO payments(order_id,provider,provider_order_id,amount,supplier_amount,fee_recovered,created)
         VALUES(?,?,?,?,?,?,?)`,
        [oid, how, STARTING + randomHex(8), amount, round(share - keep, 2), keep, t],
      );
      return { pid, keep };
    });
    let providerOrderId: string;
    if (how === "razorpay") {
      const payload: Record<string, unknown> = {
        amount: paise(amount),
        currency: "INR",
        receipt: `jalsetu-${oid}-${t}`,
        notes: { jalsetu_order: String(oid) },
      };
      if (share - keep > 0) { // Route: this much goes on to the supplier's bank; the rest stays with JalSetu
        payload.transfers = [{ account, amount: paise(share - keep), currency: "INR", notes: { jalsetu_order: String(oid) } }];
      }
      try {
        providerOrderId = (await razorpay("/v1/orders", payload)).id;
      } catch (e) {
        await r.db.run("DELETE FROM payments WHERE id = ?", [pid]); // Razorpay said no: nothing is set aside
        throw e;
      }
    } else {
      providerOrderId = "demo_" + randomHex(8);
    }
    await r.db.run("UPDATE payments SET provider_order_id = ? WHERE id = ?", [providerOrderId, pid]);
    p = (await r.db.one("SELECT * FROM payments WHERE id = ?", [pid]))!;
  }
  return json({
    provider: how,
    key: how === "razorpay" ? cfg.RAZORPAY_KEY_ID : null,
    provider_order_id: p.provider_order_id,
    amount: p.amount,
    amount_paise: paise(p.amount),
    supplier_amount: p.supplier_amount,
    fee: o.service_fee || 0,
    fee_recovered: p.fee_recovered,
    business_name: o.business_name,
    phone: r.user!.phone,
    name: r.user!.name,
  });
});

/** Record a payment that went through. Safe to call twice for the same payment (the browser and Razorpay's webhook
 *  both report it). If the order was already paid, this one is marked 'duplicate' for a refund. */
async function markPaid(db: Db, providerOrderId: string, paymentId: string) {
  const t = now();
  const orderId = await db.tx(async (tx) => {
    // Locked before reading the payment: when the browser and the webhook report it at the same moment, the second
    // waits and then sees it already paid, instead of logging a false "paid twice: refund it".
    const p = await tx.one("SELECT id, order_id, status FROM payments WHERE provider_order_id = ?", [providerOrderId]);
    if (!p) return null;
    if (p.status === "created") {
      let status = "paid";
      if (!(await tx.run(
        "UPDATE orders SET payment_status = 'paid', payment_method = 'upi', paid_at = ? WHERE id = ? AND payment_status = 'unpaid'",
        [t, p.order_id],
      ))) {
        status = "duplicate";
        console.error(`Order ${p.order_id} was paid twice (payment ${paymentId}): refund it in Razorpay`);
      }
      await tx.run("UPDATE payments SET status = ?, paid_at = ?, provider_payment_id = ? WHERE id = ? AND status = 'created'",
        [status, t, paymentId, p.id]);
    }
    return p.order_id as number;
  });
  if (orderId === null) return null;
  return db.one("SELECT payment_status, payment_method, paid_at FROM orders WHERE id = ?", [orderId]);
}

route("POST", "/orders/<int:oid>/pay/verify", async (r) => {
  // The payment window says it went through. For Razorpay, the signature proves it really did.
  await auth(r);
  const d = await r.body();
  await order(r, "customer");
  const providerOrderId = text(d, "provider_order_id", 64);
  const paymentId = text(d, "payment_id", 64);
  const p = await r.db.one("SELECT provider FROM payments WHERE provider_order_id = ? AND order_id = ?", [providerOrderId, r.params.oid]);
  if (!p || (p.provider === "demo" && mode() !== "demo")) fail("Payment not found", 404); // pretend ones only in demo mode
  if (p.provider === "razorpay" &&
    !(await signatureOk(`${providerOrderId}|${paymentId}`, d.signature, cfg.RAZORPAY_KEY_SECRET))) {
    fail("We couldn't confirm this payment. If money left your account, call JalSetu support", 400);
  }
  return json(await markPaid(r.db, providerOrderId, paymentId || "demo"));
});

route("POST", "/payments/razorpay/webhook", async (r) => {
  // Razorpay calls this when an order is paid, even if the customer closed the page before JalSetu heard.
  const raw = await r.rawBody();
  if (!(await signatureOk(raw, r.header("x-razorpay-signature") || null, cfg.RAZORPAY_WEBHOOK_SECRET))) fail("Bad signature", 400);
  let event: Row;
  try {
    event = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    fail("Unexpected webhook", 400);
  }
  if (event?.event === "order.paid") {
    const orderId = event.payload?.order?.entity?.id;
    const paymentId = event.payload?.payment?.entity?.id;
    if (typeof orderId !== "string" || typeof paymentId !== "string") fail("Unexpected webhook", 400);
    await markPaid(r.db, orderId, paymentId);
  }
  return json({ ok: true });
});

// ---------------------------------------------------------------------------
// The supplier's side

route("POST", "/orders/<int:oid>/collected", async (r) => {
  // The seller was paid directly: {method: "cash"} or {method: "qr"} (by UPI to their own QR code / UPI ID, upi.ts).
  // The money went to the seller, so they owe JalSetu its commission on this order.
  await auth(r, "supplier");
  const oid = r.params.oid;
  const method = (await r.body()).method;
  if (method !== "cash" && method !== "qr") fail("Say how you were paid: cash or UPI");
  const o = await order(r, "supplier");
  if (o.payment_status !== "unpaid") {
    fail(o.payment_status === "paid" ? "This request is already paid" : "Payments weren't recorded for this request", 409);
  }
  if (o.status !== "delivered") fail("Mark the jars delivered first", 409);
  if (method === "qr" && !(await r.db.one("SELECT 1 FROM seller_upi WHERE supplier_id = ?", [o.supplier_id]))) {
    fail("Add your UPI QR code first", 409);
  }
  if (!(await r.db.run(
    "UPDATE orders SET payment_status = 'paid', payment_method = ?, paid_at = ? WHERE id = ? AND payment_status = 'unpaid'",
    [method, now(), oid],
  ))) fail("This request was just paid. Refresh to see how", 409);
  return json({ id: oid, payment_status: "paid", payment_method: method });
});

route("GET", "/my-payments", async (r) => {
  // The supplier's payments in short: online payments received, and JalSetu fees owed from cash orders.
  await auth(r, "supplier");
  const shop = await r.db.one("SELECT id FROM suppliers WHERE user_id = ?", [r.user!.id]);
  if (!shop) return json(null);
  const sid = shop.id;
  const online = (await r.db.one(
    `SELECT COUNT(*) n, COALESCE(SUM(p.supplier_amount), 0) amount FROM payments p
     JOIN orders o ON o.id = p.order_id WHERE o.supplier_id = ? AND p.status = 'paid'`,
    [sid],
  ))!;
  const hasAccount = !!(await r.db.one("SELECT 1 FROM payout_accounts WHERE supplier_id = ?", [sid]));
  return json({
    mode: mode(),
    fee_per_jar: cfg.FEE_PER_JAR,
    online_count: online.n,
    online_amount: online.amount,
    payout_account: hasAccount,
    ...await ledger(r.db, sid),
  });
});

// ---------------------------------------------------------------------------
// The admin's side

route("GET", "/admin/payments", async (r) => {
  // Every supplier's payments and fees, and the latest online payments. stuck_count: orders the seller accepted or
  // sent out more than 2 days ago and never finished, so the admin calls those customers.
  await auth(r, "admin");
  const suppliers = await r.db.query(
    `SELECT s.id, s.business_name, pa.razorpay_account payout_account,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.status IN ('accepted', 'out_for_delivery')
          AND o.ts <= :cutoff::bigint) stuck_count,
      (SELECT COUNT(*) FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.supplier_id = s.id AND p.status = 'paid') online_count,
      (SELECT COALESCE(SUM(p.amount), 0) FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.supplier_id = s.id AND p.status = 'paid') online_amount,
      (SELECT COALESCE(SUM(p.supplier_amount), 0) FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.supplier_id = s.id AND p.status = 'paid') sent_to_supplier,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.payment_status = 'paid' AND o.payment_method = 'cash') cash_count,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.payment_status = 'paid' AND o.payment_method = 'qr') qr_count,
      su.upi_id
     FROM suppliers s LEFT JOIN payout_accounts pa ON pa.supplier_id = s.id LEFT JOIN seller_upi su ON su.supplier_id = s.id
     ORDER BY s.business_name`,
    { cutoff: cutoff() },
  );
  for (const s of suppliers) Object.assign(s, await ledger(r.db, s.id));
  const recent = await r.db.query(
    `SELECT p.id, p.order_id, p.provider, p.provider_payment_id, p.amount, p.supplier_amount,
      p.fee_recovered, p.status, p.created, p.paid_at, s.business_name, u.name customer
     FROM payments p JOIN orders o ON o.id = p.order_id JOIN suppliers s ON s.id = o.supplier_id
     JOIN users u ON u.id = o.user_id WHERE p.status != 'created' ORDER BY p.id DESC LIMIT 50`,
  );
  // commission earned: on every paid order, and on delivered orders counted as paid to the seller (UNMARKED)
  const fees = (await r.db.one(
    `SELECT COALESCE(SUM(service_fee), 0) n FROM orders WHERE payment_status = 'paid' OR (${UNMARKED})`,
    { cutoff: cutoff() },
  ))!.n;
  return json({ mode: mode(), fee_per_jar: cfg.FEE_PER_JAR, fees_earned: fees, suppliers, recent });
});

route("POST", "/admin/suppliers/<int:sid>/payout-account", async (r) => {
  // Where Razorpay sends this supplier's share: their Razorpay linked account ID (created in the Razorpay Dashboard
  // under Route, with the supplier's bank details). Empty removes it.
  await auth(r, "admin");
  const sid = r.params.sid;
  const account = text(await r.body(), "account", 40);
  if (!(await r.db.one("SELECT 1 FROM suppliers WHERE id = ?", [sid]))) fail("Supplier not found", 404);
  if (!account) {
    await r.db.run("DELETE FROM payout_accounts WHERE supplier_id = ?", [sid]);
    return json({ payout_account: null });
  }
  if (!ACCOUNT.test(account)) {
    fail("That doesn't look like a Razorpay linked account ID. It starts with acc_, like acc_GRWKk7qQsLnDjX");
  }
  await r.db.run(
    `INSERT INTO payout_accounts(supplier_id, razorpay_account, updated, updated_by) VALUES(?,?,?,?)
     ON CONFLICT(supplier_id) DO UPDATE SET razorpay_account = excluded.razorpay_account,
     updated = excluded.updated, updated_by = excluded.updated_by`,
    [sid, account, now(), r.user!.id],
  );
  return json({ payout_account: account });
});

route("POST", "/admin/suppliers/<int:sid>/settlements", async (r) => {
  // The supplier paid JalSetu (part of) the fees they owe from cash orders, directly.
  await auth(r, "admin");
  const sid = r.params.sid;
  const d = await r.body();
  const amount = number(d, "amount", "Amount", { lo: 0.01 });
  const note = text(d, "note", 200);
  await r.db.tx(async (db) => { // like /pay: a payment starting at the same moment can't keep back the same fees
    if (!(await db.one("SELECT 1 FROM suppliers WHERE id = ?", [sid]))) fail("Supplier not found", 404);
    const owed = (await ledger(db, sid)).owed;
    if (owed <= 0) fail("This supplier doesn't owe JalSetu anything", 409);
    // Fees an online payment in progress is keeping back: if it goes through, JalSetu gets them from it, so taking
    // them from the seller as well would make them pay twice.
    const held = round(Math.min(await setAside(db, sid, now()), owed), 2);
    const canTake = round(owed - held, 2);
    if (canTake <= 0) {
      fail(`All ₹${g(held)} is being kept back from an online payment a customer has started. If that payment ` +
        "doesn't go through, record it here again in an hour", 409);
    }
    if (amount > canTake) {
      fail(held
        ? `At most ₹${g(canTake)} can be recorded now: ₹${g(held)} is being kept back from an online payment a customer has started`
        : `They owe ₹${g(owed)}, so record at most that`);
    }
    await db.run("INSERT INTO fee_settlements(supplier_id, amount, note, ts, by_admin) VALUES(?,?,?,?,?)",
      [sid, round(amount, 2), note, now(), r.user!.id]);
  });
  return json(await ledger(r.db, sid), 201);
});
