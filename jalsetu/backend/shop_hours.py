"""Opening and closing the shop each day. A verified supplier opens their shop in the morning and closes it at night,
typing their password each time and saying whether they have jars in stock. Customers see every verified shop, but
can only order from one that is open. A seller can give a usual closing time in their listing (suppliers.closes_at):
customers see it, and the shop closes by itself then. A shop left open closes by itself at midnight, India time, and
the admin sees that it wasn't closed properly. Whenever a shop closes, requests it hadn't answered yet are turned
down, so those customers can order from another shop instead of waiting all night."""
import time
from datetime import datetime, timedelta, timezone

from flask import Blueprint, g, jsonify

from . import db
from .auth import auth, confirm_password
from .util import body, fail

bp = Blueprint("shop_hours", __name__)

IST_OFFSET = 5 * 3600 + 30 * 60  # India Standard Time is UTC + 5:30 all year (no daylight saving)
IST = timezone(timedelta(seconds=IST_OFFSET), "IST")

# a shop is open right now when it has a row opened today that isn't closed yet
OPEN_NOW = "closed IS NULL AND opened >= ?"


def day_start(ts=None):
    """When the day began (midnight, India time), as a Unix time. Today, unless `ts` names another moment."""
    moment = datetime.fromtimestamp(time.time() if ts is None else ts, IST)
    return int(moment.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())


def is_open(sid):
    close_forgotten()
    return bool(db.query(f"SELECT 1 FROM shop_hours WHERE supplier_id = ? AND {OPEN_NOW}", (sid, day_start()), one=True))


# still open from an earlier day: the seller forgot to close it
FORGOTTEN = "closed IS NULL AND opened < :start"
# ...and it opened before the seller's usual closing time on that day, so it should have closed then. This is only
# noticed when someone next uses the site; on a quiet night that can be after midnight, and the shop must still count
# as closed at its usual time, not as left open. (opened + :offset) % 86400: seconds after midnight it opened.
FORGOTTEN_WITH_CLOSING = f"""{FORGOTTEN} AND EXISTS (SELECT 1 FROM suppliers s WHERE s.id = shop_hours.supplier_id
    AND s.closes_at IS NOT NULL AND (shop_hours.opened + :offset) % 86400 < s.closes_at * 60)"""
# open today, past the seller's usual closing time, and it opened before that time (one opened later stays open
# until midnight): written for UPDATE shop_hours, and for a SELECT on shop_hours
PAST_CLOSING = """closed IS NULL AND opened >= :start AND EXISTS (SELECT 1 FROM suppliers s
    WHERE s.id = shop_hours.supplier_id AND s.closes_at IS NOT NULL
    AND :start + s.closes_at * 60 <= :now AND shop_hours.opened < :start + s.closes_at * 60)"""
# a request nobody answered yet, at a shop that isn't open any more
UNANSWERED_AT_CLOSED = """status = 'pending' AND NOT EXISTS (SELECT 1 FROM shop_hours h
    WHERE h.supplier_id = orders.supplier_id AND h.closed IS NULL AND h.opened >= :start)"""


def close_forgotten():
    """Bring every shop's opening and closing up to date. Called before anything that shows or uses whether a shop
    is open (the search, ordering, the dashboards).
    1. A shop still open from an earlier day closes at its usual closing time that day ('schedule'), if it has one
       and opened before it; otherwise at the midnight that ended that day ('auto', "left open").
       opened - (opened + offset) % 86400 is the midnight, India time, that began the day it opened.
    2. A shop open past its usual closing time closes at that time ('schedule').
    3. Requests still waiting for an answer at a shop that is now closed are turned down ('rejected').
    Usually there's nothing to do, and one quick read finds that out, so ordinary page loads don't write."""
    now = int(time.time())
    p = {"start": day_start(now), "now": now, "offset": IST_OFFSET}
    due = db.query(f"""SELECT EXISTS (SELECT 1 FROM shop_hours WHERE {FORGOTTEN})
                           OR EXISTS (SELECT 1 FROM shop_hours WHERE {PAST_CLOSING})
                           OR EXISTS (SELECT 1 FROM orders WHERE {UNANSWERED_AT_CLOSED}) due""", p, one=True)["due"]
    if not due:
        return
    con = db.get()
    with con:  # all three together
        con.execute(f"""UPDATE shop_hours SET closed_by = 'schedule', closed = opened - (opened + :offset) % 86400
                        + (SELECT s.closes_at FROM suppliers s WHERE s.id = shop_hours.supplier_id) * 60
                        WHERE {FORGOTTEN_WITH_CLOSING}""", p)
        con.execute(f"""UPDATE shop_hours SET closed = opened - (opened + :offset) % 86400 + 86400, closed_by = 'auto'
                        WHERE {FORGOTTEN}""", p)
        con.execute(f"""UPDATE shop_hours SET closed_by = 'schedule',
                        closed = :start + (SELECT s.closes_at FROM suppliers s WHERE s.id = shop_hours.supplier_id) * 60
                        WHERE {PAST_CLOSING}""", p)
        con.execute(f"UPDATE orders SET status = 'rejected' WHERE {UNANSWERED_AT_CLOSED}", p)


def _my_shop():
    shop = db.query("SELECT id, verified FROM suppliers WHERE user_id = ?", (g.user["id"],), one=True)
    if not shop:
        fail("Save your shop listing first", 409)
    return shop


def _stock(d):
    in_stock = d.get("in_stock")
    if not isinstance(in_stock, bool):
        fail("Say whether you have jars in stock")
    return int(in_stock)


def _status(sid):
    """Whether the shop is open, each opening and closing today, and whether it was left open last night."""
    close_forgotten()
    start = day_start()
    today = db.query("""SELECT opened, open_stock, closed, close_stock, closed_by FROM shop_hours
                        WHERE supplier_id = ? AND opened >= ? ORDER BY id""", (sid, start))
    left_open = db.query("SELECT 1 FROM shop_hours WHERE supplier_id = ? AND closed_by = 'auto' AND closed = ?",
                         (sid, start), one=True)
    closes_at = db.query("SELECT closes_at FROM suppliers WHERE id = ?", (sid,), one=True)["closes_at"]
    # requests still waiting for an answer: closing the shop turns them down, so the seller is told first
    waiting = db.query("SELECT COUNT(*) n FROM orders WHERE supplier_id = ? AND status = 'pending'", (sid,), one=True)["n"]
    return dict(open=bool(today) and today[-1]["closed"] is None, today=today, left_open_last_night=bool(left_open),
                closes_at=closes_at, waiting=waiting)


@bp.get("/my-shop")
@auth("supplier")
def my_shop():
    """Today's openings and closings for this supplier's shop (null before the listing is saved)."""
    shop = db.query("SELECT id FROM suppliers WHERE user_id = ?", (g.user["id"],), one=True)
    return jsonify(shop and _status(shop["id"]))


@bp.post("/my-shop/open")
@auth("supplier")
def open_shop():
    """Open the shop: {password, in_stock: true/false}. Sets the stock customers see."""
    d = body()
    shop = _my_shop()
    if not shop["verified"]:
        fail("Your shop can open once an admin has verified it", 409)
    in_stock = _stock(d)
    confirm_password(d.get("password"))
    close_forgotten()
    con = db.get()
    with con:  # open (only if it isn't open already) and set the stock, together
        if not con.execute("""INSERT INTO shop_hours(supplier_id, opened, open_stock) SELECT ?, ?, ?
                              WHERE NOT EXISTS (SELECT 1 FROM shop_hours WHERE supplier_id = ? AND closed IS NULL)""",
                           (shop["id"], int(time.time()), in_stock, shop["id"])).rowcount:
            fail("Your shop is already open", 409)
        con.execute("UPDATE products SET availability = ? WHERE supplier_id = ?", (in_stock, shop["id"]))
    return jsonify(_status(shop["id"]))


@bp.post("/my-shop/close")
@auth("supplier")
def close_shop():
    """Close the shop: {password, in_stock: true/false}, the stock left at closing time."""
    d = body()
    shop = _my_shop()
    in_stock = _stock(d)
    confirm_password(d.get("password"))
    close_forgotten()
    con = db.get()
    with con:
        if not con.execute("""UPDATE shop_hours SET closed = ?, close_stock = ?, closed_by = 'owner'
                              WHERE supplier_id = ? AND closed IS NULL""",
                           (int(time.time()), in_stock, shop["id"])).rowcount:
            fail("Your shop isn't open", 409)
        con.execute("UPDATE products SET availability = ? WHERE supplier_id = ?", (in_stock, shop["id"]))
        # requests not answered yet are turned down now, so those customers can order elsewhere tonight
        turned_down = con.execute("UPDATE orders SET status = 'rejected' WHERE supplier_id = ? AND status = 'pending'",
                                  (shop["id"],)).rowcount
    return jsonify(dict(_status(shop["id"]), turned_down=turned_down))
