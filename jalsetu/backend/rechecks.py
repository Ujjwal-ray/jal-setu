"""What an admin checked when they verified a shop, and noticing when the seller changes it afterwards.

When an admin verifies a shop (admin.py), JalSetu keeps a copy of the details they checked: the shop's name, address,
map pin and contact phone, and the UPI ID and QR code customers pay with. If the seller later changes any of these, the shop goes
back to "awaiting verification", and customers stop seeing it and its QR code until an admin checks it again. Without
this, a seller could be verified at one shop, then move the pin to another area or rename it, or someone with a stolen
password could swap in their own QR code so customers' money goes to them.

Small corrections don't count: the pin may move up to MOVE_KM (200 m) from where it was checked, and the name and
address are compared ignoring capitals, spaces and punctuation. Changes are always measured from the checked copy,
never from the last save, so many small moves can't add up to a big one. A pin moved further means the admin's visit
was to another place, so they must visit again before verifying (needs_new_visit)."""
import hashlib
import json
import re
import time
import unicodedata

from . import db
from .util import km

MOVE_KM = 0.2


def qr_hash(data):
    """A fingerprint of a QR picture: the same picture always gives the same one, any other picture a different one."""
    return hashlib.sha256(data).hexdigest() if data else None


def _bare(s):
    """Only the letters, vowel signs and digits, in lower case, in any script: "Aqua-Pure " matches "aqua pure", but
    a real change of wording in Bengali or Hindi still counts. (Before, everything but a-z and 0-9 was dropped, so
    any two Bengali names looked the same.) Vowel signs such as া and ু are "marks" (category M), so they're kept."""
    s = unicodedata.normalize("NFKC", s or "").casefold()
    return "".join(ch for ch in s if unicodedata.category(ch)[0] in "LMN")


def _same(a, b):
    return _bare(a) == _bare(b)


def _digits(phone):
    return re.sub(r"[^0-9]", "", phone or "")[-10:]


def signature(sid):
    """A fingerprint of everything an admin checks before verifying: the shop's name, address, map pin and contact
    phone, and the UPI ID and QR code. The admin page gets it with the list of shops and sends it back with Verify,
    so a shop is verified only if nothing changed after the admin looked (see admin.verify)."""
    shop = db.query("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", (sid,), one=True)
    if not shop:
        return None
    # every UPI save sets `updated`, so it stands in for the QR picture without reading and hashing it each time
    upi = db.query("SELECT upi_id, updated FROM seller_upi WHERE supplier_id = ?", (sid,), one=True) or {"upi_id": None, "updated": None}
    parts = [shop["business_name"], shop["lat"], shop["lng"], shop["address"], shop["contact"], upi["upi_id"], upi["updated"]]
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:24]


def _checked(sid):
    return db.query("SELECT * FROM checked_details WHERE supplier_id = ?", (sid,), one=True)


def changes(sid):
    """What the seller changed since an admin last checked the shop, in words, e.g.
    ["name: 'Aqua Pure' -> 'Aqua Pure Plus'", "map pin moved 3.2 km", "new UPI QR code"]. Empty when nothing
    changed, or when no admin has checked the shop yet."""
    snap = _checked(sid)
    if not snap:
        return []
    shop = db.query("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", (sid,), one=True)
    upi = db.query("SELECT upi_id, qr FROM seller_upi WHERE supplier_id = ?", (sid,), one=True)
    found = []
    # the number customers call and WhatsApp: someone with a stolen password could put their own there
    if snap["contact"] is not None and _digits(snap["contact"]) != _digits(shop["contact"]):
        found.append(f"contact phone: {snap['contact']} -> {shop['contact'] or '(none)'}")
    if not _same(snap["business_name"], shop["business_name"]):
        found.append(f"name: {snap['business_name']!r} -> {shop['business_name']!r}")
    moved = km(snap["lat"], snap["lng"], shop["lat"], shop["lng"])
    if moved > MOVE_KM:
        found.append(f"map pin moved {moved:.1f} km" if moved >= 1 else f"map pin moved {moved * 1000:.0f} m")
    if not _same(snap["address"], shop["address"]):
        found.append(f"address: {snap['address'] or '(none)'!r} -> {shop['address'] or '(none)'!r}")
    if upi and (upi["upi_id"] or "").lower() != (snap["upi_id"] or "").lower():
        found.append(f"UPI ID: {snap['upi_id'] or '(none)'} -> {upi['upi_id']}")
    if upi and qr_hash(upi["qr"]) != snap["qr_hash"]:
        found.append("new UPI QR code")
    return found


def after_seller_save(sid, pin_was=None):
    """After a seller saves their listing (pin_was: the (lat, lng) before) or their UPI details. Call it inside the
    save's transaction. Notes when the pin was moved away from where it was checked, and if the shop is verified and
    something an admin checked has changed, hides it until an admin checks it again. Returns the changes."""
    snap = _checked(sid)
    if not snap:
        return []  # no admin has verified this shop yet: they will check everything before they do
    con = db.get()
    shop = db.query("SELECT lat, lng, verified FROM suppliers WHERE id = ?", (sid,), one=True)
    if (pin_was and tuple(pin_was) != (shop["lat"], shop["lng"])
            and km(snap["lat"], snap["lng"], shop["lat"], shop["lng"]) > MOVE_KM):
        con.execute("UPDATE checked_details SET moved = ? WHERE supplier_id = ?", (int(time.time()), sid))
    if not shop["verified"]:
        return []
    found = changes(sid)
    if found:
        con.execute("UPDATE suppliers SET verified = 0 WHERE id = ?", (sid,))
    return found


def needs_new_visit(sid):
    """How far (km) the pin is from where it was checked, when the shop must be visited again before it's verified:
    more than MOVE_KM away, and no visit since the pin was last moved. None when no new visit is needed."""
    snap = _checked(sid)
    if not snap:
        return None
    shop = db.query("SELECT lat, lng FROM suppliers WHERE id = ?", (sid,), one=True)
    moved = km(snap["lat"], snap["lng"], shop["lat"], shop["lng"])
    if moved <= MOVE_KM:
        return None
    visit = db.query("SELECT visited FROM shop_visits WHERE supplier_id = ? ORDER BY id DESC", (sid,), one=True)
    return None if visit and visit["visited"] > (snap["moved"] or snap["checked"]) else moved


def remember(sid, admin_id):
    """An admin just verified the shop: keep what they checked. Call it inside the verify's transaction."""
    shop = db.query("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", (sid,), one=True)
    upi = db.query("SELECT upi_id, qr FROM seller_upi WHERE supplier_id = ?", (sid,), one=True) or {"upi_id": None, "qr": None}
    db.get().execute("""INSERT OR REPLACE INTO checked_details(supplier_id, business_name, lat, lng, address, contact,
                        upi_id, qr_hash, checked, checked_by, moved) VALUES(?,?,?,?,?,?,?,?,?,?,NULL)""",
                     (sid, shop["business_name"], shop["lat"], shop["lng"], shop["address"], shop["contact"],
                      upi["upi_id"], qr_hash(upi["qr"]), int(time.time()), admin_id))
