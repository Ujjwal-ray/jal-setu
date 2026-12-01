"""Paying a seller directly by UPI. Each seller gives their UPI ID and a picture of their UPI QR code ("scanner");
a shop can't be verified without them (admin.py). After the jars arrive and the customer ticks "I've received my
jars", the customer sees the seller's QR code and a button that opens their UPI app, but only while the shop is
open. The money goes straight to the seller, so JalSetu can't see it: the seller taps "UPI received" (payments.py),
and owes JalSetu its commission on that order, just as on a cash order."""
import base64
import re
import time
from urllib.parse import urlencode

from flask import Blueprint, g, jsonify, request
from werkzeug.exceptions import RequestEntityTooLarge

from . import db, rechecks
from .auth import auth, confirm_password
from .payments import ALREADY_SAID
from .shop_hours import is_open
from .util import fail, image_type, text

bp = Blueprint("upi", __name__)

MAX_QR_BYTES = 2 * 1024 * 1024
UPI_ID = re.compile(r"[A-Za-z0-9.\-_]{2,64}@[A-Za-z][A-Za-z0-9]{1,63}")  # e.g. ramesh.kumar@okhdfcbank


def _picture(row):
    return f"data:{row['qr_type']};base64,{base64.b64encode(row['qr']).decode()}"


def _shop():
    shop = db.query("SELECT id, business_name FROM suppliers WHERE user_id = ?", (g.user["id"],), one=True)
    if not shop:
        fail("Save your shop listing first", 409)
    return shop


# ---------------------------------------------------------------------------
# The seller's side

def _details(sid):
    row = db.query("SELECT upi_id, qr, qr_type, updated FROM seller_upi WHERE supplier_id = ?", (sid,), one=True)
    return row and dict(upi_id=row["upi_id"], qr=_picture(row), updated=row["updated"])


@bp.get("/my-upi")
@auth("supplier")
def mine():
    """The seller's UPI ID and QR picture, or null if they haven't given them yet."""
    shop = db.query("SELECT id FROM suppliers WHERE user_id = ?", (g.user["id"],), one=True)
    return jsonify(shop and _details(shop["id"]))


@bp.post("/my-upi")
@auth("supplier")
def save():
    """Set or change the UPI ID and QR. A form upload (multipart): upi_id, password, and the picture as `qr`
    (needed the first time; leave it out to keep the current one). The password is asked because these decide
    where customers' money goes."""
    request.max_content_length = MAX_QR_BYTES + 64 * 1024
    shop = _shop()
    try:  # the form is read here; a body over the limit stops right away
        form, upload = request.form, request.files.get("qr")
    except RequestEntityTooLarge:
        fail("That picture is too large. Use one under 2 MB", 413)
    upi_id = text(form, "upi_id", 130)
    if not UPI_ID.fullmatch(upi_id):
        fail("Enter your UPI ID, like name@okhdfcbank (it's shown in your UPI app)")
    data = upload.read(MAX_QR_BYTES + 1) if upload else b""
    if len(data) > MAX_QR_BYTES:
        fail("That picture is too large. Use one under 2 MB", 413)
    kind = image_type(data) if data else None
    if data and not kind:
        fail("The QR code must be a JPG, PNG or WebP picture")
    had = db.query("SELECT 1 FROM seller_upi WHERE supplier_id = ?", (shop["id"],), one=True)
    if not data and not had:
        fail("Add a picture of your UPI QR code")
    confirm_password(form.get("password"))

    now = int(time.time())
    con = db.get()
    with con:  # the new details, and hiding a verified shop whose checked UPI changed: together
        if data:
            con.execute("""INSERT INTO seller_upi(supplier_id, upi_id, qr, qr_type, updated) VALUES(?,?,?,?,?)
                           ON CONFLICT(supplier_id) DO UPDATE SET upi_id = excluded.upi_id, qr = excluded.qr,
                           qr_type = excluded.qr_type, updated = excluded.updated""", (shop["id"], upi_id, data, kind, now))
        else:
            con.execute("UPDATE seller_upi SET upi_id = ?, updated = ? WHERE supplier_id = ?", (upi_id, now, shop["id"]))
        # a different UPI ID or QR than the admin checked: customers mustn't pay it until an admin has looked (rechecks.py)
        hidden_for = rechecks.after_seller_save(shop["id"])
    return jsonify(dict(_details(shop["id"]), hidden_for=hidden_for))  # hidden_for non-empty: this save hid the shop


# ---------------------------------------------------------------------------
# The customer's side

@bp.get("/orders/<int:oid>/pay-to-seller")
@auth()
def pay_to_seller(oid):
    """The seller's QR code, UPI ID and a link that opens a UPI app with the amount filled in. Only for the
    order's customer, after they ticked "received", while it's unpaid, and only while the shop is open."""
    # The shop's verified flag and its UPI details are read in one go: read separately, a QR change saved between the
    # two reads could show the new, unchecked QR once (the change hides the shop, but the old flag was already read).
    o = db.query("""SELECT o.*, s.business_name, s.verified, su.upi_id, su.qr, su.qr_type FROM orders o
                    JOIN suppliers s ON s.id = o.supplier_id LEFT JOIN seller_upi su ON su.supplier_id = o.supplier_id
                    WHERE o.id = ? AND o.user_id = ?""", (oid, g.user["id"]), one=True)
    if not o:
        fail("Request not found", 404)
    if not o["verified"]:  # e.g. the seller just changed their UPI details: only a QR an admin has checked is shown
        fail("JalSetu is checking this shop's details again, so its UPI QR code is paused. Pay in cash for now", 409)
    if o["payment_status"] != "unpaid":
        fail("This request is already paid" if o["payment_status"] == "paid" else "This request can't be paid by UPI", 409)
    if not o["received_at"]:
        fail("Tick \"I've received my jars\" first", 409)
    if o["customer_paid"]:  # they said they paid already: showing the QR again invites a second payment
        fail(ALREADY_SAID, 409)
    if not o["upi_id"]:
        fail("This shop hasn't set up UPI payments. Pay the delivery person in cash", 409)
    row = o
    if not is_open(o["supplier_id"]):
        fail("The shop is closed right now. You can pay by UPI once it opens, or pay in cash", 409)
    amount = round((o["price"] or 0) * o["qty"] + (o["delivery_charge"] or 0) + (o["service_fee"] or 0), 2)
    link = "upi://pay?" + urlencode({"pa": row["upi_id"], "pn": o["business_name"], "am": f"{amount:.2f}",
                                     "cu": "INR", "tn": f"JalSetu request {oid}"})
    reply = jsonify(upi_id=row["upi_id"], qr=_picture(row), amount=amount, business_name=o["business_name"], link=link)
    reply.headers["Cache-Control"] = "no-store"
    return reply


# ---------------------------------------------------------------------------
# The admin's side

@bp.get("/admin/suppliers/<int:sid>/upi")
@auth("admin")
def admin_view(sid):
    """A seller's UPI ID and QR, so an admin can check them (and test-scan the QR on a shop visit)."""
    row = db.query("SELECT upi_id, qr, qr_type, updated FROM seller_upi WHERE supplier_id = ?", (sid,), one=True)
    if not row:
        fail("This seller hasn't given their UPI details yet", 404)
    return jsonify(upi_id=row["upi_id"], qr=_picture(row), updated=row["updated"])
