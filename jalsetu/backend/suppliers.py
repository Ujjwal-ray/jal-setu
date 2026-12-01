"""Supplier search and details for customers, reviews, and a supplier's own listing."""
import re
import sqlite3
import time

from flask import Blueprint, g, jsonify, request

from . import db, rechecks
from .auth import auth
from .shop_hours import close_forgotten, day_start
from .util import body, fail, km, normalize_phone, number, query_float, text

bp = Blueprint("suppliers", __name__)

# open_since: when the shop opened today (shop_hours.py), or null while it's closed.
# visited, shop_found, water_ok, tds, wholesaler: the admin's latest visit to the shop (visits.py), if any.
SUPPLIER_SQL = """SELECT s.*, p.price, p.delivery_charge, p.availability, p.jar_size,
  (SELECT ROUND(AVG(rating), 1) FROM reviews r WHERE r.supplier_id = s.id) rating,
  (SELECT COUNT(*) FROM reviews r WHERE r.supplier_id = s.id) review_count,
  (SELECT h.opened FROM shop_hours h WHERE h.supplier_id = s.id AND h.closed IS NULL AND h.opened >= ?) open_since,
  v.visited, v.shop_found, v.water_ok, v.tds, v.wholesaler
  FROM suppliers s LEFT JOIN products p ON p.supplier_id = s.id
  LEFT JOIN shop_visits v ON v.id = (SELECT MAX(id) FROM shop_visits WHERE supplier_id = s.id)"""

NO_PRICE = float("inf")
EARLIEST_CLOSING = 6 * 60  # a usual closing time is 6:00 am or later, minutes after midnight (see _closing_time)


def _suppliers(where, args=(), one=False):
    """SUPPLIER_SQL rows matching `where`. The first ? (start of today, for open_since) is filled in here."""
    close_forgotten()  # a shop past its closing time shows as closed (shop_hours.py)
    return db.query(f"{SUPPLIER_SQL} WHERE {where}", (day_start(),) + args, one=one)


def _closing_time(d):
    """The listing's usual closing time: '21:00' -> 1260 minutes after midnight; empty -> None (no closing time)."""
    raw = text(d, "closes_at", 5)
    if not raw:
        return None
    m = re.fullmatch(r"([01]?[0-9]|2[0-3]):([0-5][0-9])", raw)
    if not m:
        fail("Enter the closing time like 21:00")
    minutes = int(m[1]) * 60 + int(m[2])
    # Every shop closes by itself at midnight, so a time like 01:00 (meaning after midnight) could never apply: the
    # shop would close at midnight anyway and be counted as left open, and customers would read "closes 1:00 am".
    if minutes < EARLIEST_CLOSING:
        fail("Shops close by themselves at midnight. Pick a closing time between 6:00 am and 11:59 pm, or leave it empty")
    return minutes


@bp.get("/suppliers")
def search():
    """Verified suppliers, open shops first. Query: lat, lng, max_km, min_price, max_price,
    available=1 (only shops that are open and in stock), q, sort=distance|price."""
    lat, lng = query_float("lat"), query_float("lng")
    max_km, min_price, max_price = query_float("max_km"), query_float("min_price"), query_float("max_price")
    term = (request.args.get("q") or "").lower().strip()
    in_stock_only = request.args.get("available") == "1"

    found = []
    for s in _suppliers("s.verified = 1"):
        s["distance_km"] = round(km(lat, lng, s["lat"], s["lng"]), 2) if lat is not None and lng is not None else None
        price = s["price"] if s["price"] is not None else NO_PRICE
        # a limit of 0 (or none) means "any", matching the frontend filters
        if max_km and s["distance_km"] is not None and s["distance_km"] > max_km:
            continue
        if max_price and price > max_price:
            continue
        if min_price and price < min_price:
            continue
        if in_stock_only and not (s["open_since"] and s["availability"]):
            continue
        if term and term not in " ".join(filter(None, (s["business_name"], s["service_area"], s["address"]))).lower():
            continue
        found.append(s)

    def by_distance(s):
        return s["distance_km"] if s["distance_km"] is not None else NO_PRICE

    def by_price(s):
        return s["price"] if s["price"] is not None else NO_PRICE

    keys = (by_price, by_distance) if request.args.get("sort") == "price" else (by_distance, by_price)
    found.sort(key=lambda s: (s["open_since"] is None, keys[0](s), keys[1](s), s["id"]))  # open shops first
    return jsonify(found)


@bp.get("/suppliers/<int:sid>")
def detail(sid):
    s = _suppliers("s.id = ? AND s.verified = 1", (sid,), one=True)
    if not s:
        fail("Supplier not found", 404)
    s["reviews"] = db.query("""SELECT r.rating, r.comment, r.ts, u.name FROM reviews r JOIN users u ON u.id = r.user_id
                               WHERE r.supplier_id = ? ORDER BY r.id DESC LIMIT 50""", (sid,))
    return jsonify(s)


@bp.post("/suppliers/<int:sid>/reviews")
@auth()
def add_review(sid):
    d = body()
    rating = number(d, "rating", "Rating", lo=1, hi=5, integer=True)
    comment = text(d, "comment", 500)
    delivered = "SELECT o.id FROM orders o WHERE o.user_id = ? AND o.supplier_id = ? AND o.status = 'delivered'"
    args = (g.user["id"], sid)

    if d.get("order_id") is not None:
        order_id = number(d, "order_id", "Order", integer=True)
        order = db.query(delivered + " AND o.id = ?", args + (order_id,), one=True)
        if not order:
            fail("You can rate a supplier once they have delivered your order", 403)
    else:
        # clients that don't send order_id rate their latest delivered order that has no review yet
        order = db.query(delivered + " AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.order_id = o.id) ORDER BY o.id DESC",
                         args, one=True)
        if not order:
            if db.query(delivered, args, one=True):
                fail("You have already rated this delivery", 409)
            fail("You can rate a supplier once they have delivered your order", 403)

    # optional yes/no answers: was it on time, was the water good, were all the jars there
    checks = tuple(None if d.get(k) is None else (1 if d.get(k) else 0) for k in ("on_time", "quality_ok", "quantity_ok"))
    try:
        db.execute("""INSERT INTO reviews(user_id,supplier_id,order_id,rating,comment,ts,on_time,quality_ok,quantity_ok)
                      VALUES(?,?,?,?,?,?,?,?,?)""", (g.user["id"], sid, order["id"], rating, comment, int(time.time())) + checks)
    except sqlite3.IntegrityError:
        fail("You have already rated this delivery", 409)
    return jsonify(ok=True), 201


def _own(sid):
    """The seller's own listing, plus `changes`: what they changed since an admin last checked the shop (rechecks.py).
    Never in the public search."""
    s = _suppliers("s.id = ?", (sid,), one=True)
    s["changes"] = rechecks.changes(sid)
    return s


@bp.get("/my-listing")
@auth("supplier")
def my_listing():
    s = db.query("SELECT id FROM suppliers WHERE user_id = ?", (g.user["id"],), one=True)
    return jsonify(s and _own(s["id"]))


@bp.put("/my-listing")
@auth("supplier")
def save_listing():
    d = body()
    name = text(d, "business_name", 80)
    if not name:
        fail("Business name required")
    lat = number(d, "lat", "Map pin latitude", lo=-90, hi=90)
    lng = number(d, "lng", "Map pin longitude", lo=-180, hi=180)
    price = number(d, "price", "Price of a 20 L jar", lo=1, hi=1000)  # each shop sets its own
    delivery = number(d, "delivery_charge", "Delivery charge", default=0.0, lo=0, hi=10_000)
    in_stock = 1 if d.get("availability") else 0
    raw_contact = text(d, "contact", 20)
    contact = normalize_phone(raw_contact) if raw_contact else g.user["phone"]
    if not contact:
        fail("Enter a 10-digit contact number")
    # closes_at: the usual closing time, shown to customers; the shop closes by itself then (shop_hours.py)
    shop = (name, lat, lng, text(d, "address", 200), text(d, "service_area", 300), contact, _closing_time(d))

    con = db.get()
    with con:  # supplier row, price row, and hiding a verified shop whose checked details changed: all or nothing
        row = con.execute("SELECT id, lat, lng FROM suppliers WHERE user_id = ?", (g.user["id"],)).fetchone()
        hidden_for = []
        if row:
            sid = row["id"]
            con.execute("""UPDATE suppliers SET business_name=?, lat=?, lng=?, address=?, service_area=?, contact=?,
                           closes_at=? WHERE id=?""", shop + (sid,))
            # renamed, moved more than 200 m, or a new address: a verified shop waits for an admin again (rechecks.py)
            hidden_for = rechecks.after_seller_save(sid, pin_was=(row["lat"], row["lng"]))
        else:
            sid = con.execute("""INSERT INTO suppliers(business_name,lat,lng,address,service_area,contact,closes_at,user_id,
                                 verified) VALUES(?,?,?,?,?,?,?,?,0)""", shop + (g.user["id"],)).lastrowid
        updated = con.execute("UPDATE products SET price=?, delivery_charge=?, availability=? WHERE supplier_id=?",
                              (price, delivery, in_stock, sid)).rowcount
        if not updated:
            con.execute("INSERT INTO products(supplier_id,price,delivery_charge,availability) VALUES(?,?,?,?)",
                        (sid, price, delivery, in_stock))
    reply = _own(sid)
    reply["hidden_for"] = hidden_for  # non-empty: this save hid the shop until an admin checks it again
    return jsonify(reply)
