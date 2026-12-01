"""Shop visits: before a shop is verified, an admin goes there in person. They record whether the shop is really at
its address, whether the water passed (with a TDS meter reading), whether the seller is a wholesaler, notes, and up
to 3 photos as proof. A shop can be verified only when its latest visit passed (the shop was found and the water
passed) and its owner's Aadhaar is approved (aadhaar.py). Customers see the visit date, the water result and a
Wholesaler badge; notes and photos stay with the admins. A failed visit to a shop that was verified hides it again."""
import base64
import time

from flask import Blueprint, g, jsonify, request
from werkzeug.exceptions import RequestEntityTooLarge

from . import db
from .auth import auth
from .util import fail, image_type, number, text

bp = Blueprint("visits", __name__)

MAX_PHOTOS = 3
MAX_PHOTO_BYTES = 2 * 1024 * 1024  # each; the frontend shrinks photos to well under this
TOO_BIG = "The photos are too large. Use up to 3, each under 2 MB"


def passed(sid):
    """Whether the shop's latest visit found the shop and passed the water."""
    v = db.query("SELECT shop_found, water_ok FROM shop_visits WHERE supplier_id = ? ORDER BY id DESC", (sid,), one=True)
    return bool(v and v["shop_found"] and v["water_ok"])


def _yes_no(form, key, question):
    answer = form.get(key)
    if answer not in ("yes", "no"):
        fail(f"Answer: {question}")
    return 1 if answer == "yes" else 0


@bp.post("/admin/suppliers/<int:sid>/visits")
@auth("admin")
def record(sid):
    """Record a visit. A form upload (multipart): shop_found, water_ok and wholesaler as yes/no, tds (optional,
    ppm), notes, and up to 3 pictures as `photos`."""
    request.max_content_length = MAX_PHOTOS * MAX_PHOTO_BYTES + 64 * 1024  # photos; other requests stay small
    if not db.query("SELECT 1 FROM suppliers WHERE id = ?", (sid,), one=True):
        fail("Supplier not found", 404)
    try:  # the form is read here; a body over the limit stops right away
        form, uploads = request.form, request.files.getlist("photos")
    except RequestEntityTooLarge:
        fail(TOO_BIG, 413)
    shop_found = _yes_no(form, "shop_found", "was the shop there?")
    water_ok = _yes_no(form, "water_ok", "did the water pass?")
    wholesaler = _yes_no(form, "wholesaler", "is it a wholesaler?")
    tds = number(form, "tds", "TDS reading", default=None, lo=0, hi=5000, integer=True)
    notes = text(form, "notes", 500)
    if len(uploads) > MAX_PHOTOS:
        fail(f"Add at most {MAX_PHOTOS} photos")
    photos = []
    for upload in uploads:
        data = upload.read(MAX_PHOTO_BYTES + 1)
        if len(data) > MAX_PHOTO_BYTES:
            fail(TOO_BIG, 413)
        kind = image_type(data)
        if not kind:
            fail("Photos must be JPG, PNG or WebP pictures")
        photos.append((data, kind))

    now = int(time.time())
    con = db.get()
    with con:  # the visit, its photos, and hiding a shop that failed: all together
        vid = con.execute("""INSERT INTO shop_visits(supplier_id,visited,shop_found,water_ok,tds,wholesaler,notes,by_admin)
                             VALUES(?,?,?,?,?,?,?,?)""",
                          (sid, now, shop_found, water_ok, tds, wholesaler, notes, g.user["id"])).lastrowid
        con.executemany("INSERT INTO visit_photos(visit_id,image,image_type) VALUES(?,?,?)",
                        [(vid, data, kind) for data, kind in photos])
        hidden = 0
        if not (shop_found and water_ok):  # failed: if the shop was verified, customers stop seeing it
            hidden = con.execute("UPDATE suppliers SET verified = 0 WHERE id = ? AND verified = 1", (sid,)).rowcount
    return jsonify(id=vid, passed=bool(shop_found and water_ok), hidden=bool(hidden), photos=len(photos)), 201


@bp.get("/admin/suppliers/<int:sid>/visits")
@auth("admin")
def history(sid):
    """Every visit to the shop, newest first, with who made it and how many photos it has."""
    return jsonify(db.query("""SELECT v.id, v.visited, v.shop_found, v.water_ok, v.tds, v.wholesaler, v.notes,
        u.name admin, (SELECT COUNT(*) FROM visit_photos p WHERE p.visit_id = v.id) photos
        FROM shop_visits v LEFT JOIN users u ON u.id = v.by_admin WHERE v.supplier_id = ? ORDER BY v.id DESC""", (sid,)))


@bp.get("/admin/visits/<int:vid>/photos")
@auth("admin")
def photos(vid):
    """A visit's photos, as data: URLs that an <img> can show straight away."""
    rows = db.query("SELECT image, image_type FROM visit_photos WHERE visit_id = ? ORDER BY id", (vid,))
    return jsonify([f"data:{r['image_type']};base64,{base64.b64encode(r['image']).decode()}" for r in rows])
