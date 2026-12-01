"""SQLite access, versioned schema migrations and demo data."""
import hashlib
import os
import secrets
import sqlite3
import time

from flask import current_app, g
from werkzeug.security import generate_password_hash


def connect(path):
    con = sqlite3.connect(path, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def get():
    """The request's connection (opened on first use, closed at teardown)."""
    if "db" not in g:
        g.db = connect(current_app.config["DB_PATH"])
    return g.db


def close(_exc=None):
    con = g.pop("db", None)
    if con is not None:
        con.close()


def query(sql, args=(), one=False):
    rows = [dict(r) for r in get().execute(sql, args).fetchall()]
    return (rows[0] if rows else None) if one else rows


def execute(sql, args=()):
    """Run one write statement and commit it. Returns the cursor (lastrowid, rowcount)."""
    con = get()
    with con:
        return con.execute(sql, args)


# ---------------------------------------------------------------------------
# Migrations. PRAGMA user_version records how many have run, so an existing
# jalsetu.db is upgraded in place. Append new steps; never edit old ones.

def _columns(con, table):
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


def _v1_prototype(con):
    """The original prototype schema, including the phone / slot / e-mail order fields."""
    for stmt in """
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user');
    CREATE TABLE IF NOT EXISTS tokens(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE, business_name TEXT NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL, address TEXT, service_area TEXT, contact TEXT, verified INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL, jar_size TEXT DEFAULT '20 L',
      price REAL NOT NULL, delivery_charge REAL DEFAULT 0, availability INTEGER DEFAULT 1);
    CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, supplier_id INTEGER NOT NULL,
      qty INTEGER DEFAULT 1, address TEXT, note TEXT, status TEXT DEFAULT 'pending', ts INTEGER);
    CREATE TABLE IF NOT EXISTS reviews(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, supplier_id INTEGER NOT NULL,
      rating INTEGER NOT NULL, comment TEXT, ts INTEGER)
    """.split(";"):
        con.execute(stmt)
    have = _columns(con, "orders")
    for col in ("phone", "slot", "email"):
        if col not in have:
            con.execute(f"ALTER TABLE orders ADD COLUMN {col} TEXT")


def _v2_snapshots_reviews_sessions(con):
    # Each order keeps the price it was placed at, so a later price edit doesn't rewrite old totals.
    have = _columns(con, "orders")
    for col in ("price", "delivery_charge"):
        if col not in have:
            con.execute(f"ALTER TABLE orders ADD COLUMN {col} REAL")
    con.execute("""UPDATE orders SET
        price = (SELECT p.price FROM products p WHERE p.supplier_id = orders.supplier_id),
        delivery_charge = (SELECT p.delivery_charge FROM products p WHERE p.supplier_id = orders.supplier_id)
      WHERE price IS NULL""")

    # A review rates one delivered order: at most one review per order.
    if "order_id" not in _columns(con, "reviews"):
        con.execute("ALTER TABLE reviews ADD COLUMN order_id INTEGER")
    con.execute("CREATE UNIQUE INDEX IF NOT EXISTS reviews_order ON reviews(order_id)")

    # Sessions: only a hash of each token is stored, and tokens expire.
    # Old plain-text tokens are dropped, so everyone signs in once more.
    con.execute("DROP TABLE IF EXISTS tokens")
    con.execute("""CREATE TABLE tokens(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL)""")

    con.execute("CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id)")
    con.execute("CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id)")
    con.execute("CREATE INDEX IF NOT EXISTS orders_supplier ON orders(supplier_id)")
    con.execute("CREATE INDEX IF NOT EXISTS products_supplier ON products(supplier_id)")


def _v3_activity_and_feedback(con):
    # when each account last used the site: drives "online now" on the admin dashboard
    if "last_seen" not in _columns(con, "users"):
        con.execute("ALTER TABLE users ADD COLUMN last_seen INTEGER")
    # when an order was delivered, for earnings by month
    if "delivered_at" not in _columns(con, "orders"):
        con.execute("ALTER TABLE orders ADD COLUMN delivered_at INTEGER")
    # three quick checks a customer answers when rating a delivery: 1 yes, 0 no, NULL not answered
    have = _columns(con, "reviews")
    for col in ("on_time", "quality_ok", "quantity_ok"):
        if col not in have:
            con.execute(f"ALTER TABLE reviews ADD COLUMN {col} INTEGER")
    # a problem raised on an order by its customer or its supplier; an admin resolves it
    con.execute("""CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL, by_role TEXT NOT NULL, category TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open', ts INTEGER NOT NULL, resolved_ts INTEGER)""")
    con.execute("CREATE INDEX IF NOT EXISTS reports_order ON reports(order_id)")


def _v4_password_resets(con):
    # one-time codes for "forgot password": sent to the account (by text then, by email since v20), or read out by an admin
    # (issued_by = that admin's user id). Only a hash of each code is kept.
    con.execute("""CREATE TABLE IF NOT EXISTS password_resets(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
        code_hash TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0, issued_by INTEGER)""")
    con.execute("CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id)")


def _v5_signup_codes(con):
    # sign-ups waiting for the code sent to them (texted then, emailed since v20): the account is only created in users once the
    # number is proven. Holds the chosen name, role and password hash until then.
    con.execute("""CREATE TABLE IF NOT EXISTS signup_codes(id INTEGER PRIMARY KEY, phone TEXT NOT NULL,
        name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL, code_hash TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0)""")
    con.execute("CREATE INDEX IF NOT EXISTS signup_codes_phone ON signup_codes(phone)")


def _v6_attempts(con):
    # one row per try that counts toward a limit in auth.py LIMITS: a wrong password (per account and per internet
    # address), a sign-up or a reset text (per address). Kept here rather than in the server's memory, so a restart
    # doesn't wipe the counts and every server process sees the same ones. Rows older than an hour are deleted.
    con.execute("""CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL,
        ts INTEGER NOT NULL)""")
    con.execute("CREATE INDEX IF NOT EXISTS attempts_kind_key ON attempts(kind, key, ts)")


def _v7_aadhaar_checks(con):
    # who runs each shop: the owner sends a picture of a masked Aadhaar (only the last 4 digits showing) and an
    # admin checks it (status pending -> approved or rejected). The picture is deleted once the admin decides;
    # the name and last 4 digits stay. The full 12-digit number is never stored. One row per shop.
    # A table of its own, not columns on suppliers: the public supplier search sends every suppliers column.
    con.execute("""CREATE TABLE IF NOT EXISTS aadhaar_checks(supplier_id INTEGER PRIMARY KEY, name TEXT NOT NULL,
        last4 TEXT NOT NULL, image BLOB, image_type TEXT, status TEXT NOT NULL DEFAULT 'pending',
        note TEXT NOT NULL DEFAULT '', submitted INTEGER NOT NULL, decided INTEGER, decided_by INTEGER)""")


def _v8_server_errors(con):
    # requests that crashed (answered 500), for the admin's "Server health" tab: when, which address, and what
    # went wrong. Never the request's body, which could hold a password. Rows older than 7 days are deleted.
    con.execute("""CREATE TABLE IF NOT EXISTS server_errors(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL,
        method TEXT NOT NULL, path TEXT NOT NULL, error TEXT NOT NULL)""")


def _v9_shop_hours(con):
    # each time a supplier opens their shop, and closes it again (shop_hours.py). The stock they reported at
    # each moment (1 in stock, 0 out of stock). closed_by: 'owner', or 'auto' when it was left open and closed
    # itself at midnight. A row with closed empty is a shop that is open right now.
    con.execute("""CREATE TABLE IF NOT EXISTS shop_hours(id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL,
        opened INTEGER NOT NULL, open_stock INTEGER NOT NULL, closed INTEGER, close_stock INTEGER, closed_by TEXT)""")
    con.execute("CREATE INDEX IF NOT EXISTS shop_hours_supplier ON shop_hours(supplier_id, opened)")


def _v10_payments(con):
    # paying for orders (payments.py). Each order keeps JalSetu's fee as it was when ordered, when the customer
    # confirmed they received the jars, and how it was paid. Orders from before this step keep payment_status
    # empty: nobody knows how those were paid, so they are left out of payments and fees.
    have = _columns(con, "orders")
    for col, kind in (("service_fee", "REAL"), ("received_at", "INTEGER"), ("payment_status", "TEXT"),
                      ("payment_method", "TEXT"), ("paid_at", "INTEGER")):
        if col not in have:
            con.execute(f"ALTER TABLE orders ADD COLUMN {col} {kind}")
    # each try at paying an order online. supplier_amount: what Razorpay sends on to the supplier's bank;
    # fee_recovered: JalSetu fees from earlier cash orders kept back from this payment. status: created, paid,
    # or duplicate (paid although the order was already paid: the admin refunds it in Razorpay)
    con.execute("""CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL,
        provider TEXT NOT NULL, provider_order_id TEXT NOT NULL UNIQUE, amount REAL NOT NULL,
        supplier_amount REAL NOT NULL, fee_recovered REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'created',
        created INTEGER NOT NULL, paid_at INTEGER, provider_payment_id TEXT)""")
    con.execute("CREATE INDEX IF NOT EXISTS payments_order ON payments(order_id)")
    # each supplier's Razorpay "linked account": where Razorpay sends their share. Its own table, because the
    # public supplier search sends every suppliers column.
    con.execute("""CREATE TABLE IF NOT EXISTS payout_accounts(supplier_id INTEGER PRIMARY KEY,
        razorpay_account TEXT NOT NULL, updated INTEGER NOT NULL, updated_by INTEGER)""")
    # fees a supplier owed from cash orders and paid to JalSetu directly, as recorded by an admin
    con.execute("""CREATE TABLE IF NOT EXISTS fee_settlements(id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL,
        amount REAL NOT NULL, note TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, by_admin INTEGER NOT NULL)""")


def _v11_jar_price_at_signup(con):
    # each shop sets its own price for a 20 L jar, and a supplier gives it when signing up. It waits in
    # signup_codes until the texted code is entered, then stays on the account; their shop listing starts with it.
    for table in ("signup_codes", "users"):
        if "jar_price" not in _columns(con, table):
            con.execute(f"ALTER TABLE {table} ADD COLUMN jar_price REAL")


def _v12_shop_visits(con):
    # an admin's visit to a shop before verifying it (visits.py): was the shop really there, did the water pass
    # (with the TDS meter reading, in ppm), is it a wholesaler, and notes. The latest visit is the one that counts.
    con.execute("""CREATE TABLE IF NOT EXISTS shop_visits(id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL,
        visited INTEGER NOT NULL, shop_found INTEGER NOT NULL, water_ok INTEGER NOT NULL, tds INTEGER,
        wholesaler INTEGER NOT NULL, notes TEXT NOT NULL DEFAULT '', by_admin INTEGER NOT NULL)""")
    con.execute("CREATE INDEX IF NOT EXISTS shop_visits_supplier ON shop_visits(supplier_id, id)")
    # up to 3 photos per visit, proof the visit happened (the shop, the jars, the meter)
    con.execute("""CREATE TABLE IF NOT EXISTS visit_photos(id INTEGER PRIMARY KEY, visit_id INTEGER NOT NULL,
        image BLOB NOT NULL, image_type TEXT NOT NULL)""")
    con.execute("CREATE INDEX IF NOT EXISTS visit_photos_visit ON visit_photos(visit_id)")


def _v13_seller_upi(con):
    # where customers pay a seller directly (upi.py): the seller's UPI ID and their UPI QR code ("scanner").
    # Its own table, because the public supplier search sends every suppliers column.
    con.execute("""CREATE TABLE IF NOT EXISTS seller_upi(supplier_id INTEGER PRIMARY KEY, upi_id TEXT NOT NULL,
        qr BLOB NOT NULL, qr_type TEXT NOT NULL, updated INTEGER NOT NULL)""")


def _v14_checked_details(con):
    # what an admin checked when they verified each shop (rechecks.py): name, map pin, address, and the UPI ID and a
    # fingerprint of the QR picture customers pay. If the seller changes any of them later, the shop is hidden again
    # until an admin checks it. Its own table, because the public supplier search sends every suppliers column.
    # moved: when the seller last moved the pin away from where it was checked (a new visit must come after that)
    con.execute("""CREATE TABLE IF NOT EXISTS checked_details(supplier_id INTEGER PRIMARY KEY, business_name TEXT NOT NULL,
        lat REAL NOT NULL, lng REAL NOT NULL, address TEXT, upi_id TEXT, qr_hash TEXT, checked INTEGER NOT NULL,
        checked_by INTEGER, moved INTEGER)""")
    # shops verified before this step: what they show now counts as checked, so from here on they can't be moved,
    # renamed or given another QR code without an admin noticing
    now = int(time.time())
    for sid, name, lat, lng, address, upi_id, qr in con.execute("""SELECT s.id, s.business_name, s.lat, s.lng, s.address,
            su.upi_id, su.qr FROM suppliers s LEFT JOIN seller_upi su ON su.supplier_id = s.id WHERE s.verified = 1""").fetchall():
        con.execute("INSERT OR IGNORE INTO checked_details VALUES(?,?,?,?,?,?,?,?,NULL,NULL)",
                    (sid, name, lat, lng, address, upi_id, hashlib.sha256(qr).hexdigest() if qr else None, now))


def _v15_customer_says_paid(con):
    # the customer's own word that they paid the seller directly (payments.py): customer_paid is 'cash' or 'qr' (UPI to
    # the seller's QR), and customer_paid_at when they said so. While it stands, the customer isn't offered another way
    # to pay that order, so they can't pay twice by mistake. claim_rejected_at: when the seller said that payment
    # didn't arrive (the customer is told, and an admin gets a payment report).
    have = _columns(con, "orders")
    for col, kind in (("customer_paid", "TEXT"), ("customer_paid_at", "INTEGER"), ("claim_rejected_at", "INTEGER")):
        if col not in have:
            con.execute(f"ALTER TABLE orders ADD COLUMN {col} {kind}")


def _v16_known_devices(con):
    # browsers that have signed in to an account with its password (auth.py): wrong passwords typed on one of them
    # count only against that browser, so a stranger guessing elsewhere can't lock the owner out of their own phone.
    # device_hash: a hash of the browser's random ID (never the ID itself). last_used: the latest sign-in there.
    con.execute("""CREATE TABLE IF NOT EXISTS known_devices(device_hash TEXT NOT NULL, user_id INTEGER NOT NULL,
        created INTEGER NOT NULL, last_used INTEGER NOT NULL, PRIMARY KEY(device_hash, user_id))""")


def _v17_checked_contact_and_reset_devices(con):
    # rechecks.py: the shop's contact phone is among what an admin checked (customers call it, and could be told to
    # pay someone else on it). Shops checked before this step take their current number as the checked one.
    if "contact" not in _columns(con, "checked_details"):
        con.execute("ALTER TABLE checked_details ADD COLUMN contact TEXT")
        con.execute("UPDATE checked_details SET contact = (SELECT s.contact FROM suppliers s WHERE s.id = checked_details.supplier_id)")
    # auth.py: the known device a reset code was asked from (NULL: from an unknown device, or given out by an admin).
    # Codes asked from a known device have their own limits, so a stranger can't use them up or replace them.
    if "device_hash" not in _columns(con, "password_resets"):
        con.execute("ALTER TABLE password_resets ADD COLUMN device_hash TEXT")


def _v18_closing_time(con):
    # each shop's usual closing time, in minutes after midnight India time (21:00 -> 1260), or NULL if it has none
    # (shop_hours.py). A shop open past it closes by itself; customers see it. Public, like the rest of a listing.
    if "closes_at" not in _columns(con, "suppliers"):
        con.execute("ALTER TABLE suppliers ADD COLUMN closes_at INTEGER")


def _v19_no_closing_after_midnight(con):
    # suppliers.py now takes closing times from 6:00 am on: every shop closes at midnight anyway, so an earlier one
    # (meant as "after midnight", like 01:00) never applied. Clear any saved before, so those sellers aren't stopped
    # from saving their listing by a time they chose earlier.
    con.execute("UPDATE suppliers SET closes_at = NULL WHERE closes_at < 360")


def _v20_email_codes(con):
    # Codes for signing up and for a forgotten password are emailed now (mail.py), not texted: each account keeps the
    # email address it gave at sign-up, and a sign-up waiting for its code keeps it until the code is entered.
    # Accounts from before have none; for a forgotten password they call JalSetu (an admin reads out a code).
    if "email" not in _columns(con, "users"):
        con.execute("ALTER TABLE users ADD COLUMN email TEXT")
    if "email" not in _columns(con, "signup_codes"):
        con.execute("ALTER TABLE signup_codes ADD COLUMN email TEXT")
    con.execute("CREATE INDEX IF NOT EXISTS signup_codes_email ON signup_codes(email, created)")


MIGRATIONS = [_v1_prototype, _v2_snapshots_reviews_sessions, _v3_activity_and_feedback, _v4_password_resets,
              _v5_signup_codes, _v6_attempts, _v7_aadhaar_checks, _v8_server_errors, _v9_shop_hours,
              _v10_payments, _v11_jar_price_at_signup, _v12_shop_visits, _v13_seller_upi, _v14_checked_details,
              _v15_customer_says_paid, _v16_known_devices, _v17_checked_contact_and_reset_devices, _v18_closing_time,
              _v19_no_closing_after_midnight, _v20_email_codes]
SCHEMA_VERSION = len(MIGRATIONS)


def migrate(path):
    con = sqlite3.connect(path, isolation_level=None)  # manual BEGIN/COMMIT: each step is all-or-nothing
    try:
        version = con.execute("PRAGMA user_version").fetchone()[0]
        for number, step in enumerate(MIGRATIONS[version:], start=version + 1):
            con.execute("BEGIN IMMEDIATE")
            try:
                step(con)
                con.execute(f"PRAGMA user_version = {number}")
                con.execute("COMMIT")
            except BaseException:
                con.execute("ROLLBACK")
                raise
    finally:
        con.close()


# ---------------------------------------------------------------------------

DEMO_SUPPLIERS = [  # name, lat, lng, address, service area, contact, price, delivery, in stock, verified
    ("Aqua Pure Suppliers", 22.5668, 88.3902, "Beliaghata Main Rd", "Beliaghata, Phoolbagan, Ultadanga", "9830011111", 40, 10, 1, 1),
    ("Shree Jal Distributors", 22.5602, 88.3987, "Canal South Rd", "Beliaghata, Tangra, Entally", "9830022222", 35, 20, 1, 1),
    ("Ganga Fresh Water", 22.5731, 88.3810, "Sealdah Area", "Sealdah, Maniktala, Entally", "9830033333", 45, 0, 0, 1),
    ("Blue Drop Agency", 22.5520, 88.4100, "Topsia", "Topsia, Tangra, Science City", "9830044444", 38, 15, 1, 1),
    ("New Local Supplier (pending)", 22.5700, 88.3950, "Phoolbagan", "Phoolbagan", "9830055555", 30, 0, 1, 0),
]


# Earlier versions gave the demo admin the password admin123 in every new database. It is in this code on GitHub and
# was printed on the sign-in screen, so anyone could look it up: an admin account with it can't sign in (auth.py).
DEMO_ADMIN_PASSWORDS = ("admin123",)


def seed_demo(path, admin_password=None):
    """Fill an empty database with the demo accounts and Kolkata suppliers (see README for logins). The admin gets
    `admin_password`, or else a random one. Returns that password, or None when the database already had accounts."""
    con = connect(path)
    try:
        with con:
            if con.execute("SELECT COUNT(*) FROM users").fetchone()[0]:
                return None
            h = generate_password_hash
            admin_password = admin_password or secrets.token_urlsafe(9)
            con.execute("INSERT INTO users(name,phone,password_hash,role) VALUES('Admin','admin',?,'admin')", (h(admin_password),))
            customer = con.execute("INSERT INTO users(name,phone,password_hash,role) VALUES('Demo Student','9000000001',?,'user')",
                                   (h("demo123"),)).lastrowid
            supplier_pw = h("supplier123")
            for i, d in enumerate(DEMO_SUPPLIERS):
                uid = con.execute("INSERT INTO users(name,phone,password_hash,role) VALUES(?,?,?,'supplier')",
                                  (d[0], f"900000010{i}", supplier_pw)).lastrowid
                sid = con.execute("""INSERT INTO suppliers(user_id,business_name,lat,lng,address,service_area,contact,verified)
                                     VALUES(?,?,?,?,?,?,?,?)""", (uid, *d[:6], d[9])).lastrowid
                con.execute("INSERT INTO products(supplier_id,price,delivery_charge,availability) VALUES(?,?,?,?)",
                            (sid, d[6], d[7], d[8]))
                if d[9]:  # a verified demo shop: its details count as checked, like a shop an admin verified (rechecks.py)
                    con.execute("""INSERT INTO checked_details(supplier_id,business_name,lat,lng,address,contact,checked)
                                   VALUES(?,?,?,?,?,?,?)""", (sid, d[0], d[1], d[2], d[3], d[5], int(time.time())))
            now = int(time.time())
            con.execute("INSERT INTO reviews(user_id,supplier_id,rating,comment,ts) VALUES(?,1,5,'Quick delivery, clean jars',?)", (customer, now))
            con.execute("INSERT INTO reviews(user_id,supplier_id,rating,comment,ts) VALUES(?,2,4,'Cheap but sometimes late',?)", (customer, now))
        return admin_password
    finally:
        con.close()


def init_app(app):
    migrate(app.config["DB_PATH"])
    if app.config["SEED_DEMO"]:
        chosen = os.environ.get("JALSETU_ADMIN_PASSWORD", "")
        if chosen and (len(chosen) < 6 or chosen in DEMO_ADMIN_PASSWORDS):
            app.logger.warning("JALSETU_ADMIN_PASSWORD is too short or is the old demo password: using a random one instead")
            chosen = ""
        password = seed_demo(app.config["DB_PATH"], chosen or None)
        if password and not chosen:  # a random password: this is the only time anyone sees it
            app.logger.warning("Demo data added. Sign in as admin with the password %s . It is shown only now; to change "
                               "it: python -m flask --app app reset-password admin", password)
    app.teardown_appcontext(close)
