// Paying a seller directly by UPI (was backend/upi.py). Each seller gives their UPI ID and a picture of their UPI QR
// code ("scanner"); a shop can't be verified without them (admin.ts). After the jars arrive and the customer ticks
// "I've received my jars", the customer sees the seller's QR code and a button that opens their UPI app, but only while
// the shop is open. The money goes straight to the seller, so JalSetu can't see it: the seller taps "UPI received"
// (payments.ts), and owes JalSetu its commission on that order, just as on a cash order.
import { auth, confirmPassword } from "./auth.ts";
import type { Db, Row } from "./db.ts";
import { fields, json, type Req, route } from "./http.ts";
import { ALREADY_SAID } from "./payments.ts";
import * as rechecks from "./rechecks.ts";
import { isOpen } from "./shop_hours.ts";
import { base64, fail, imageType, now, round, text } from "./util.ts";

const MAX_QR_BYTES = 2 * 1024 * 1024;
const TOO_BIG = "That picture is too large. Use one under 2 MB";
const UPI_ID = /^[A-Za-z0-9.\-_]{2,64}@[A-Za-z][A-Za-z0-9]{1,63}$/; // e.g. ramesh.kumar@okhdfcbank

const picture = (row: Row) => `data:${row.qr_type};base64,${base64(row.qr)}`;

async function shop(r: Req) {
  const s = await r.db.one("SELECT id, business_name FROM suppliers WHERE user_id = ?", [r.user!.id]);
  if (!s) fail("Save your shop listing first", 409);
  return s;
}

// ---------------------------------------------------------------------------
// The seller's side

async function details(db: Db, sid: number) {
  const row = await db.one("SELECT upi_id, qr, qr_type, updated FROM seller_upi WHERE supplier_id = ?", [sid]);
  return row && { upi_id: row.upi_id, qr: picture(row), updated: row.updated };
}

route("GET", "/my-upi", async (r) => {
  // The seller's UPI ID and QR picture, or null if they haven't given them yet.
  const me = await auth(r, "supplier");
  const s = await r.db.one("SELECT id FROM suppliers WHERE user_id = ?", [me.id]);
  return json(s && await details(r.db, s.id));
});

route("POST", "/my-upi", async (r) => {
  // Set or change the UPI ID and QR. A form upload (multipart): upi_id, password, and the picture as `qr` (needed the
  // first time; leave it out to keep the current one). The password is asked because these decide where customers'
  // money goes.
  await auth(r, "supplier");
  const s = await shop(r);
  const raw = await r.form(MAX_QR_BYTES + 64 * 1024, TOO_BIG); // a body over the limit stops right away
  const form = fields(raw);
  const upload = raw.get("qr");
  const upiId = text(form, "upi_id", 130);
  if (!UPI_ID.test(upiId)) fail("Enter your UPI ID, like name@okhdfcbank (it's shown in your UPI app)");
  const data = upload instanceof File ? new Uint8Array(await upload.arrayBuffer()) : new Uint8Array();
  if (data.length > MAX_QR_BYTES) fail(TOO_BIG, 413);
  const kind = data.length ? imageType(data) : null;
  if (data.length && !kind) fail("The QR code must be a JPG, PNG or WebP picture");
  const had = await r.db.one("SELECT 1 FROM seller_upi WHERE supplier_id = ?", [s.id]);
  if (!data.length && !had) fail("Add a picture of your UPI QR code");
  await confirmPassword(r, form.password);

  const t = now();
  const hiddenFor = await r.db.tx(async (db) => { // the new details, and hiding a shop whose checked UPI changed
    if (data.length) {
      await db.run(
        `INSERT INTO seller_upi(supplier_id, upi_id, qr, qr_type, updated) VALUES(?,?,?,?,?)
         ON CONFLICT(supplier_id) DO UPDATE SET upi_id = excluded.upi_id, qr = excluded.qr,
         qr_type = excluded.qr_type, updated = excluded.updated`,
        [s.id, upiId, data, kind, t],
      );
    } else {
      await db.run("UPDATE seller_upi SET upi_id = ?, updated = ? WHERE supplier_id = ?", [upiId, t, s.id]);
    }
    // a different UPI ID or QR than the admin checked: customers mustn't pay it until an admin has looked (rechecks.ts)
    return rechecks.afterSellerSave(db, s.id);
  });
  return json({ ...await details(r.db, s.id), hidden_for: hiddenFor }); // hidden_for non-empty: this save hid the shop
});

// ---------------------------------------------------------------------------
// The customer's side

route("GET", "/orders/<int:oid>/pay-to-seller", async (r) => {
  // The seller's QR code, UPI ID and a link that opens a UPI app with the amount filled in. Only for the order's
  // customer, after they ticked "received", while it's unpaid, and only while the shop is open.
  const me = await auth(r);
  const oid = r.params.oid;
  // The shop's verified flag and its UPI details are read in one go: read separately, a QR change saved between the
  // two reads could show the new, unchecked QR once.
  const o = await r.db.one(
    `SELECT o.*, s.business_name, s.verified, su.upi_id, su.qr, su.qr_type FROM orders o
     JOIN suppliers s ON s.id = o.supplier_id LEFT JOIN seller_upi su ON su.supplier_id = o.supplier_id
     WHERE o.id = ? AND o.user_id = ?`,
    [oid, me.id],
  );
  if (!o) fail("Request not found", 404);
  if (!o.verified) { // e.g. the seller just changed their UPI details: only a QR an admin has checked is shown
    fail("JalSetu is checking this shop's details again, so its UPI QR code is paused. Pay in cash for now", 409);
  }
  if (o.payment_status !== "unpaid") {
    fail(o.payment_status === "paid" ? "This request is already paid" : "This request can't be paid by UPI", 409);
  }
  if (!o.received_at) fail("Tick \"I've received my jars\" first", 409);
  if (o.customer_paid) fail(ALREADY_SAID, 409); // they said they paid already: showing the QR again invites a second payment
  if (!o.upi_id) fail("This shop hasn't set up UPI payments. Pay the delivery person in cash", 409);
  if (!(await isOpen(r.db, o.supplier_id))) fail("The shop is closed right now. You can pay by UPI once it opens, or pay in cash", 409);
  const amount = round((o.price || 0) * o.qty + (o.delivery_charge || 0) + (o.service_fee || 0), 2);
  const link = "upi://pay?" + new URLSearchParams({
    pa: o.upi_id,
    pn: o.business_name,
    am: amount.toFixed(2),
    cu: "INR",
    tn: `JalSetu request ${oid}`,
  }).toString();
  return json({ upi_id: o.upi_id, qr: picture(o), amount, business_name: o.business_name, link }, 200, { "Cache-Control": "no-store" });
});

// ---------------------------------------------------------------------------
// The admin's side

route("GET", "/admin/suppliers/<int:sid>/upi", async (r) => {
  // A seller's UPI ID and QR, so an admin can check them (and test-scan the QR on a shop visit).
  await auth(r, "admin");
  const row = await r.db.one("SELECT upi_id, qr, qr_type, updated FROM seller_upi WHERE supplier_id = ?", [r.params.sid]);
  if (!row) fail("This seller hasn't given their UPI details yet", 404);
  return json({ upi_id: row.upi_id, qr: picture(row), updated: row.updated });
});
