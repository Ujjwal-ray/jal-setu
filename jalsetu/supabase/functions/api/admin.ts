// Admin: live overview, per-supplier performance, problem reports and reviews, supplier verification, and
// password-reset codes for people who call in (was backend/admin.py). Creating admins and resetting any password are
// done from a computer with tools/supabase.mjs (they were flask commands before).
import { auth, issueResetCode } from "./auth.ts";
import { json, route } from "./http.ts";
import { cutoff as paymentsCutoff } from "./payments.ts";
import * as rechecks from "./rechecks.ts";
import { closeForgotten, dayStart, monthStart } from "./shop_hours.ts";
import { fail, normalizePhone, now, text } from "./util.ts";
import { passed as visitPassed } from "./visits.ts";

const ONLINE_SECONDS = 10 * 60; // "online" = signed in and used the site in the last 10 minutes
const ACTIVE = "('pending', 'accepted', 'out_for_delivery')";
const ORDER_TOTAL = "(COALESCE(o.price, 0) * o.qty + COALESCE(o.delivery_charge, 0))";

const pct = (avg: number | null) => (avg === null ? null : Math.round(avg * 100));

route("GET", "/admin/overview", async (r) => {
  await auth(r, "admin");
  const db = r.db;
  await closeForgotten(db); // so "open now" leaves out shops past their closing time (shop_hours.ts)
  const t = now();

  const customers = await db.one(`SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'user') total,
      (SELECT COUNT(DISTINCT user_id) FROM orders WHERE status = 'delivered') served,
      (SELECT COUNT(DISTINCT user_id) FROM orders WHERE status IN ${ACTIVE}) ordering_now`);

  const byStatus: Record<string, number> = {};
  for (const x of await db.query("SELECT status, COUNT(*) n FROM orders GROUP BY status")) byStatus[x.status] = x.n;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const orders = {
    total: sum(Object.values(byStatus)),
    by_status: byStatus,
    active: sum(["pending", "accepted", "out_for_delivery"].map((s) => byStatus[s] ?? 0)),
  };

  // JalSetu's commission: on paid orders, and on delivered orders counted as paid to the seller (payments.ts)
  const money = await db.one(
    `SELECT COALESCE(SUM(${ORDER_TOTAL}), 0) earned,
      COALESCE(SUM(CASE WHEN COALESCE(o.delivered_at, o.ts) >= ? THEN ${ORDER_TOTAL} END), 0) earned_this_month,
      COALESCE(SUM(CASE WHEN o.payment_status = 'paid' OR (o.payment_status = 'unpaid'
          AND COALESCE(o.delivered_at, o.ts) <= ?) THEN o.service_fee END), 0) jalsetu_fees
     FROM orders o WHERE o.status = 'delivered'`,
    [monthStart(t), paymentsCutoff(t)],
  );

  const suppliers = (await db.one(
    `SELECT
      (SELECT COUNT(*) FROM users WHERE role = 'supplier') accounts,
      (SELECT COUNT(*) FROM suppliers) listed,
      (SELECT COUNT(*) FROM suppliers WHERE verified = 1) verified,
      (SELECT COUNT(*) FROM suppliers WHERE verified = 0) awaiting,
      (SELECT COUNT(*) FROM suppliers s JOIN products p ON p.supplier_id = s.id
          WHERE s.verified = 1 AND p.availability = 1 AND EXISTS (SELECT 1 FROM shop_hours h
              WHERE h.supplier_id = s.id AND h.closed IS NULL AND h.opened >= :today)) in_stock,
      (SELECT COUNT(DISTINCT h.supplier_id) FROM shop_hours h JOIN suppliers s ON s.id = h.supplier_id
          WHERE s.verified = 1 AND h.closed IS NULL AND h.opened >= :today) open_now,
      (SELECT COUNT(DISTINCT supplier_id) FROM orders WHERE status = 'out_for_delivery') delivering_now,
      (SELECT COUNT(DISTINCT supplier_id) FROM orders WHERE status IN ${ACTIVE}) busy,
      (SELECT COUNT(DISTINCT u.id) FROM users u JOIN sessions t ON t.user_id = u.id
          WHERE u.role = 'supplier' AND t.expires > :now) signed_in,
      (SELECT COUNT(DISTINCT u.id) FROM users u JOIN sessions t ON t.user_id = u.id
          WHERE u.role = 'supplier' AND t.expires > :now AND u.last_seen >= :since) online`,
    { now: t, since: t - ONLINE_SECONDS, today: dayStart(t) },
  ))!;
  suppliers.signed_out = suppliers.accounts - suppliers.signed_in;

  const fb = (await db.one(`SELECT COUNT(*) reviews, ROUND(AVG(rating), 1) rating,
      AVG(on_time) on_time, AVG(quality_ok) quality, AVG(quantity_ok) quantity FROM reviews`))!;
  const reports = (await db.one(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE status = 'open') open,
      COUNT(*) FILTER (WHERE status = 'open' AND by_role = 'customer') open_from_customers,
      COUNT(*) FILTER (WHERE status = 'open' AND by_role = 'supplier') open_from_suppliers FROM reports`))!;
  const feedback = {
    reviews: fb.reviews,
    rating: fb.rating,
    on_time_pct: pct(fb.on_time),
    quality_pct: pct(fb.quality),
    quantity_pct: pct(fb.quantity),
    ...Object.fromEntries(Object.entries(reports).map(([k, v]) => [`reports_${k}`, v])),
  };

  return json({ customers, orders, money, suppliers, feedback, online_minutes: ONLINE_SECONDS / 60, generated_at: t });
});

route("GET", "/admin/suppliers", async (r) => {
  // Every listing (unverified first) with its owner's sign-in status, orders, earnings, ratings, reports, and today's
  // opening and closing (shop_hours.ts).
  await auth(r, "admin");
  const db = r.db;
  const t = now();
  await closeForgotten(db); // so shops left open overnight show up as such
  const today = dayStart(t);
  const rows = await db.query(
    `SELECT s.*, p.price, p.delivery_charge, p.availability, p.jar_size,
      u.name owner_name, u.phone owner_phone, u.last_seen,
      EXISTS (SELECT 1 FROM sessions t WHERE t.user_id = s.user_id AND t.expires > :now) signed_in,
      (SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.supplier_id = s.id) rating,
      (SELECT COUNT(*) FROM reviews r WHERE r.supplier_id = s.id) review_count,
      (SELECT AVG(on_time) FROM reviews r WHERE r.supplier_id = s.id) on_time,
      (SELECT AVG(quality_ok) FROM reviews r WHERE r.supplier_id = s.id) quality,
      (SELECT AVG(quantity_ok) FROM reviews r WHERE r.supplier_id = s.id) quantity,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id) orders_total,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.status = 'delivered') delivered,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.status IN ${ACTIVE}) active,
      (SELECT COUNT(*) FROM orders o WHERE o.supplier_id = s.id AND o.status = 'out_for_delivery') on_the_way,
      (SELECT COALESCE(SUM(${ORDER_TOTAL}), 0) FROM orders o WHERE o.supplier_id = s.id AND o.status = 'delivered') earned,
      (SELECT COUNT(*) FROM reports rp JOIN orders o ON o.id = rp.order_id
          WHERE o.supplier_id = s.id AND rp.status = 'open') open_reports,
      a.status aadhaar_status, a.name aadhaar_name, a.last4 aadhaar_last4, a.note aadhaar_note,
      a.submitted aadhaar_submitted,
      (SELECT h.opened FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed IS NULL AND h.opened >= :today) open_since,
      (SELECT MAX(h.closed) FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed_by IN ('owner', 'schedule')
          AND h.closed >= :today) closed_today,
      (SELECT COUNT(*) FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed_by = 'auto'
          AND h.closed > :week) left_open_nights,
      (SELECT MAX(h.opened) FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed_by = 'auto') last_left_open,
      v.id visit_id, v.visited, v.shop_found, v.water_ok, v.tds, v.wholesaler,
      su.upi_id, su.updated upi_updated
     FROM suppliers s LEFT JOIN products p ON p.supplier_id = s.id LEFT JOIN users u ON u.id = s.user_id
     LEFT JOIN aadhaar_checks a ON a.supplier_id = s.id LEFT JOIN seller_upi su ON su.supplier_id = s.id
     LEFT JOIN shop_visits v ON v.id = (SELECT MAX(id) FROM shop_visits WHERE supplier_id = s.id)
     ORDER BY s.verified, s.id DESC`,
    { now: t, today, week: today - 7 * 86400 },
  );
  for (const x of rows) {
    x.online = x.signed_in && (x.last_seen || 0) >= t - ONLINE_SECONDS;
    // what the seller changed since an admin last checked the shop; a verified shop with changes was hidden for them
    x.changes = await rechecks.changes(db, x.id);
    x.needs_new_visit = (await rechecks.needsNewVisit(db, x.id)) !== null;
    x.details_sig = await rechecks.signature(db, x.id); // sent back with Verify: see below
    for (const [key, p] of [["on_time", "on_time_pct"], ["quality", "quality_pct"], ["quantity", "quantity_pct"]]) {
      x[p] = pct(x[key]);
      delete x[key];
    }
  }
  return json(rows);
});

route("GET", "/admin/feedback", async (r) => {
  // Problem reports (open first) and the latest reviews with their on-time / quality / quantity answers.
  await auth(r, "admin");
  const reports = await r.db.query(
    `SELECT rp.id, rp.order_id, rp.by_role, rp.category, rp.message, rp.status, rp.ts, rp.resolved_ts,
      u.name reporter, u.phone reporter_phone, s.business_name, s.contact supplier_contact,
      cu.name customer, COALESCE(o.phone, cu.phone) customer_phone, o.status order_status, o.qty
     FROM reports rp JOIN orders o ON o.id = rp.order_id JOIN suppliers s ON s.id = o.supplier_id
     JOIN users u ON u.id = rp.user_id JOIN users cu ON cu.id = o.user_id
     ORDER BY rp.status = 'resolved', rp.id DESC LIMIT 200`,
  );
  const reviews = await r.db.query(
    `SELECT r.id, r.order_id, r.rating, r.comment, r.ts, r.on_time, r.quality_ok, r.quantity_ok,
      u.name customer, s.business_name FROM reviews r JOIN users u ON u.id = r.user_id
     JOIN suppliers s ON s.id = r.supplier_id ORDER BY r.id DESC LIMIT 100`,
  );
  return json({ reports, reviews });
});

route("PATCH", "/admin/reports/<int:rid>", async (r) => {
  await auth(r, "admin");
  const rid = r.params.rid;
  const status = (await r.body()).status;
  if (status !== "open" && status !== "resolved") fail("Unknown status");
  const resolvedTs = status === "resolved" ? now() : null;
  if (!(await r.db.run("UPDATE reports SET status = ?, resolved_ts = ? WHERE id = ?", [status, resolvedTs, rid]))) {
    fail("Report not found", 404);
  }
  return json({ id: rid, status });
});

route("POST", "/admin/suppliers/<int:sid>/verify", async (r) => {
  const me = await auth(r, "admin");
  const sid = r.params.sid;
  const d = await r.body();
  const verified = ("verified" in d ? d.verified : true) ? 1 : 0;
  const db = r.db;
  // a shop is shown to customers only once an admin has seen who runs it (aadhaar.ts)
  if (verified && !(await db.one("SELECT 1 FROM aadhaar_checks WHERE supplier_id = ? AND status = 'approved'", [sid]))) {
    fail("Approve the owner's Aadhaar before verifying this shop", 409);
  }
  if (verified && !(await visitPassed(db, sid))) { // visits.ts: someone has been there and the water passed
    fail("Visit the shop and record a passed water check before verifying it", 409);
  }
  if (verified && !(await db.one("SELECT 1 FROM seller_upi WHERE supplier_id = ?", [sid]))) { // upi.ts
    fail("The seller must add their UPI ID and QR code before the shop can be verified", 409);
  }
  const moved = verified ? await rechecks.needsNewVisit(db, sid) : null; // the last visit was to where the pin used to be
  if (moved !== null) {
    fail(`The seller moved the shop's map pin ${moved.toFixed(1)} km since it was checked. Visit the shop at its new ` +
      "place and record a passed visit before verifying it", 409);
  }
  await db.tx(async (tx) => { // verify, and remember what was checked (rechecks.ts), together
    // What gets remembered as checked must be what the admin was looking at. The admin page sends back the fingerprint
    // of the details it showed; if the seller changed the name, address, pin, phone, UPI ID or QR since then, the
    // admin looks again first.
    if (verified && d.details_sig !== await rechecks.signature(tx, sid)) {
      fail("The seller changed their shop details or UPI since this page loaded. Look at them again, then verify", 409);
    }
    if (!(await tx.run("UPDATE suppliers SET verified = ? WHERE id = ?", [verified, sid]))) fail("Supplier not found", 404);
    if (verified) await rechecks.remember(tx, sid, me.id);
  });
  return json({ ok: true, verified });
});

route("POST", "/admin/reset-codes", async (r) => {
  // A reset code for someone who can't get the email. The admin reads it to them after checking who they are.
  const me = await auth(r, "admin");
  const phone = normalizePhone(text(await r.body(), "phone", 40));
  if (!phone) fail("Enter the 10-digit mobile number of the account");
  const user = await r.db.one("SELECT id, name, phone, role FROM users WHERE phone = ?", [phone]);
  if (!user) fail("No JalSetu account uses this number", 404);
  if (user.role === "admin") fail("Admin passwords are changed from a computer: node tools/supabase.mjs reset-password LOGIN", 403);
  const [code, expires] = await issueResetCode(r.db, user.id, me.id);
  return json({ code, expires, name: user.name, phone: user.phone, role: user.role }, 201);
});
