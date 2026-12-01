"""Delivery requests: customers place and cancel them, suppliers move them along."""
import re
import time

from flask import Blueprint, current_app, g, jsonify

from . import db
from .auth import auth
from .payments import counted_as_paid
from .shop_hours import close_forgotten, day_start, is_open
from .util import body, fail, normalize_phone, number, text

bp = Blueprint("orders", __name__)

# price and delivery_charge come from the order itself: what the customer was quoted when they ordered.
# `reported`: the person viewing has an open problem report on this order.
# `payout_account`: the supplier can be paid online through Razorpay (payments.py).
# `seller_upi`: the seller can be paid directly by UPI (upi.py); `shop_open`: their shop is open right now,
# which is when customers see the seller's QR code.
ORDER_SQL = """SELECT o.*, s.business_name, s.contact, s.verified shop_verified, u.name customer, u.phone customer_phone,
  EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = o.id) rated,
  EXISTS (SELECT 1 FROM reports rp WHERE rp.order_id = o.id AND rp.user_id = ? AND rp.status = 'open') reported,
  EXISTS (SELECT 1 FROM payout_accounts pa WHERE pa.supplier_id = o.supplier_id) payout_account,
  EXISTS (SELECT 1 FROM seller_upi su WHERE su.supplier_id = o.supplier_id) seller_upi,
  EXISTS (SELECT 1 FROM shop_hours h WHERE h.supplier_id = o.supplier_id AND h.closed IS NULL AND h.opened >= ?) shop_open
  FROM orders o JOIN suppliers s ON s.id = o.supplier_id JOIN users u ON u.id = o.user_id"""

# problems a customer or a supplier can report on an order (the frontend shows each side its own subset)
REPORT_CATEGORIES = ("quality", "quantity", "late", "behaviour", "payment", "address", "other")

LABEL = {"pending": "pending", "accepted": "accepted", "out_for_delivery": "out for delivery",
         "delivered": "delivered", "rejected": "rejected", "cancelled": "cancelled"}
# what a supplier may do next from each status; a customer may only cancel a pending request
SUPPLIER_NEXT = {"pending": ("accepted", "rejected"), "accepted": ("out_for_delivery", "rejected"),
                 "out_for_delivery": ("delivered",)}

EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")

# Limits on new requests, so one customer can't flood a seller (or every seller) with orders nobody will take. Only
# requests from the last 24 hours count, so an old request a seller never finished can't block anyone for good.
# Every account needs an emailed code to sign up, so one person can't make many accounts without many inboxes.
OPEN = "('pending', 'accepted', 'out_for_delivery')"
OPEN_PER_SHOP = 3   # requests to one shop still waiting, accepted or on the way
OPEN_TOTAL = 5      # the same, across all shops
PER_DAY = 20        # requests sent at all, cancelled and rejected ones included (stops order-cancel-order loops)
COUNTS_SQL = f"""SELECT
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since) day,
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since AND status IN {OPEN}) open,
    (SELECT COUNT(*) FROM orders WHERE user_id = :user AND ts > :since AND status IN {OPEN} AND supplier_id = :shop) open_here"""


def _orders(where, args):
    how = current_app.config["PAYMENTS"]
    close_forgotten()  # shops past closing time close, and requests they never answered are turned down (shop_hours.py)
    now = int(time.time())
    rows = db.query(f"{ORDER_SQL} WHERE {where} ORDER BY o.id DESC", (g.user["id"], day_start(now)) + args)
    for r in rows:
        r["rated"], r["reported"] = bool(r["rated"]), bool(r["reported"])
        r["seller_upi"], r["shop_open"] = bool(r["seller_upi"]), bool(r["shop_open"])
        r["shop_verified"] = bool(r["shop_verified"])  # customers see the seller's QR only while the shop is verified
        r["total"] = (r["price"] or 0) * r["qty"] + (r["delivery_charge"] or 0)  # the supplier's part
        r["to_pay"] = r["total"] + (r["service_fee"] or 0)                     # what the customer pays
        # delivered 2+ days ago and nobody marked it paid: counted as paid to the seller directly (payments.py)
        r["counted_as_paid"] = counted_as_paid(r, now)
        has_account = bool(r.pop("payout_account"))
        # not once the customer said they paid the shop directly (customer_paid): that would pay twice (payments.py)
        r["can_pay_online"] = (not r["counted_as_paid"] and not r["customer_paid"]
                               and (how == "demo" or (how == "razorpay" and has_account)))
    return rows


@bp.post("/orders")
@auth()
def create_order():
    d = body()
    sid = number(d, "supplier_id", "Supplier", integer=True)
    s = db.query("""SELECT s.id, s.user_id, p.price, p.delivery_charge, p.availability
                    FROM suppliers s JOIN products p ON p.supplier_id = s.id WHERE s.id = ? AND s.verified = 1""",
                 (sid,), one=True)
    if not s:
        fail("Supplier not found", 404)
    if s["user_id"] == g.user["id"]:
        fail("You can't order from your own listing")
    if not is_open(sid):
        fail("This shop is closed right now. Pick one that's open", 409)
    if not s["availability"]:
        fail("This supplier is out of stock right now. Pick another one", 409)
    # The bill uses the shop's prices right now. If they changed since the customer looked (the website sends what
    # it showed), the customer sees the new prices before ordering, instead of finding a bigger bill afterwards.
    shown_price = number(d, "expect_price", "Price", default=None)
    shown_delivery = number(d, "expect_delivery", "Delivery charge", default=None)
    delivery_now = s["delivery_charge"] or 0
    if ((shown_price is not None and abs(shown_price - s["price"]) > 0.001)
            or (shown_delivery is not None and abs(shown_delivery - delivery_now) > 0.001)):
        fail(f"This shop just changed its price: ₹{s['price']:g} a jar"
             + (f" + ₹{delivery_now:g} delivery" if delivery_now else ", free delivery")
             + ". Check the new total and send your request again", 409)

    qty = number(d, "qty", "Number of jars", default=1, lo=1, hi=50, integer=True)
    address = text(d, "address", 300)
    if not address:
        fail("Enter the delivery address")
    raw_phone = text(d, "phone", 20)
    phone = normalize_phone(raw_phone) if raw_phone else normalize_phone(g.user["phone"])
    if raw_phone and not phone:
        fail("Enter a 10-digit phone number")
    email = text(d, "email", 120)
    if email and not EMAIL.fullmatch(email):
        fail("That e-mail address doesn't look right")

    # JalSetu's commission: FEE_PER_JAR for each jar, added to the bill. Fixed when ordering, like the prices,
    # so a later change of the rate doesn't alter this bill.
    fee = round(current_app.config["FEE_PER_JAR"] * qty, 2)
    now = int(time.time())
    con = db.get()
    with con:
        # BEGIN IMMEDIATE takes the database's write lock before counting. Requests sent at the same moment then
        # wait for each other, so a script firing many at once can't all pass the count before any is saved.
        con.execute("BEGIN IMMEDIATE")
        n = con.execute(COUNTS_SQL, {"user": g.user["id"], "since": now - 86400, "shop": sid}).fetchone()
        if n["day"] >= PER_DAY:
            fail(f"You've sent {PER_DAY} requests in the last 24 hours. For a bigger order, call JalSetu", 429)
        if n["open_here"] >= OPEN_PER_SHOP:
            fail(f"You already have {OPEN_PER_SHOP} requests waiting with this shop. Wait for one to arrive, or cancel "
                 "one, before sending another", 429)
        if n["open"] >= OPEN_TOTAL:
            fail(f"You already have {OPEN_TOTAL} requests waiting or on the way. Wait for some to arrive before "
                 "sending more", 429)
        oid = con.execute("""INSERT INTO orders(user_id,supplier_id,qty,address,note,status,ts,phone,slot,email,price,
                                                delivery_charge,service_fee,payment_status)
                             VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?,'unpaid')""",
                          (g.user["id"], sid, qty, address, text(d, "note", 300), now,
                           phone, text(d, "slot", 40), email, s["price"], s["delivery_charge"] or 0, fee)).lastrowid
    return jsonify(id=oid, status="pending", service_fee=fee), 201


@bp.get("/orders")
@auth()
def my_orders():
    return jsonify(_orders("o.user_id = ?", (g.user["id"],)))


@bp.get("/supplier/orders")
@auth("supplier")
def supplier_orders():
    return jsonify(_orders("s.user_id = ?", (g.user["id"],)))


@bp.patch("/orders/<int:oid>")
@auth()
def update_order(oid):
    new = body().get("status")
    if not isinstance(new, str) or new not in LABEL:  # a list or {} would crash the dictionary lookup
        fail("Unknown status")
    o = db.query("""SELECT o.user_id, o.status, s.user_id supplier_user FROM orders o
                    JOIN suppliers s ON s.id = o.supplier_id WHERE o.id = ?""", (oid,), one=True)
    me = g.user["id"]
    if not o or me not in (o["user_id"], o["supplier_user"]):
        fail("Request not found", 404)

    customer_cancels = new == "cancelled" and me == o["user_id"] and o["status"] == "pending"
    supplier_moves = me == o["supplier_user"] and new in SUPPLIER_NEXT.get(o["status"], ())
    if not (customer_cancels or supplier_moves):
        fail(f"A request that is {LABEL[o['status']]} can't be marked {LABEL[new]}", 409)

    # only succeeds if nobody changed the status since we read it
    delivered_at = int(time.time()) if new == "delivered" else None
    if not db.execute("UPDATE orders SET status = ?, delivered_at = COALESCE(?, delivered_at) WHERE id = ? AND status = ?",
                      (new, delivered_at, oid, o["status"])).rowcount:
        fail("This request was just updated. Refresh and try again", 409)
    return jsonify(id=oid, status=new)


@bp.post("/orders/<int:oid>/reports")
@auth()
def report_problem(oid):
    """The order's customer or its supplier tells the admin something went wrong."""
    d = body()
    category = d.get("category")
    if category not in REPORT_CATEGORIES:
        fail("Pick what went wrong")
    message = text(d, "message", 1000)
    if category == "other" and not message:
        fail("Tell us what went wrong")
    o = db.query("""SELECT o.user_id, s.user_id supplier_user FROM orders o
                    JOIN suppliers s ON s.id = o.supplier_id WHERE o.id = ?""", (oid,), one=True)
    me = g.user["id"]
    if not o or me not in (o["user_id"], o["supplier_user"]):
        fail("Request not found", 404)
    if db.query("SELECT 1 FROM reports WHERE order_id = ? AND user_id = ? AND status = 'open'", (oid, me), one=True):
        fail("You have already reported this request. An admin will look into it", 409)
    rid = db.execute("INSERT INTO reports(order_id,user_id,by_role,category,message,ts) VALUES(?,?,?,?,?,?)",
                     (oid, me, "customer" if me == o["user_id"] else "supplier", category, message, int(time.time()))).lastrowid
    return jsonify(id=rid, status="open"), 201
