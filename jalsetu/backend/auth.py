"""Accounts and sessions: register, sign in, sign out, current user, forgotten passwords, and the @auth guard."""
import hashlib
import ipaddress
import re
import secrets
import sqlite3
import time
from functools import wraps

from flask import Blueprint, current_app, g, jsonify, request
from werkzeug.security import check_password_hash, generate_password_hash

from . import db, mail
from .util import body, fail, normalize_email, normalize_phone, number, text

bp = Blueprint("auth", __name__)

LIMITS = {  # kind of try: (how many are allowed, within how many seconds). Each try is a row in the attempts table.
    "wrong_password": (5, 5 * 60),        # wrong passwords for one account from browsers it never signed in on;
                                          # then signing in from such browsers pauses (a stranger can only fill this)
    "wrong_password_device": (5, 5 * 60),  # wrong passwords for one account on one of its known browsers
    "wrong_password_ip": (20, 15 * 60),   # wrong passwords from one internet address, whichever accounts they're for
    "signup_ip": (10, 3600),              # sign-ups started from one internet address
    "reset_ip": (10, 3600),               # forgot-password emails asked for from one internet address
}
SEEN_EVERY = 60            # refresh users.last_seen at most once a minute per account

CODE_TTL = 15 * 60         # an emailed code (sign-up or password reset) works for 15 minutes ...
CODE_TRIES = 5             # ... and survives this many wrong guesses
CODES_PER_HOUR = 3         # codes one number (or one email address) can ask for per hour, for each purpose (codes from an admin don't count)
CODES_PER_DAY = 6          # ... and per day, from browsers that aren't known devices: nobody can flood an inbox with codes

NOT_SENT = "We couldn't email you a code just now. Try again in a minute, or call JalSetu support"
TAKEN = "This phone number is already registered. Sign in instead"
EXPIRED = "This code has expired or was already used. Ask for a new one"


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def _bearer():
    header = request.headers.get("Authorization", "")
    return header[7:].strip() if header.startswith("Bearer ") else ""


def issue_token(user_id):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    con = db.get()
    with con:
        con.execute("DELETE FROM tokens WHERE expires <= ?", (now,))
        con.execute("INSERT INTO tokens(token_hash,user_id,created,expires) VALUES(?,?,?,?)",
                    (_hash(token), user_id, now, now + current_app.config["TOKEN_TTL"]))
    return token


def current_user():
    token = _bearer()
    if not token:
        return None
    now = int(time.time())
    user = db.query("""SELECT u.id, u.name, u.phone, u.role, u.jar_price, u.last_seen FROM tokens t JOIN users u ON u.id = t.user_id
                       WHERE t.token_hash = ? AND t.expires > ?""", (_hash(token), now), one=True)
    if user:
        if (user.pop("last_seen") or 0) < now - SEEN_EVERY:
            mark_seen(user["id"], now)
    return user


def mark_seen(user_id, now=None):
    db.execute("UPDATE users SET last_seen = ? WHERE id = ?", (now or int(time.time()), user_id))


def auth(*roles):
    """Require a signed-in user (optionally with one of `roles`); the user is put in g.user."""
    def decorate(view):
        @wraps(view)
        def wrapper(*args, **kwargs):
            user = current_user()
            if not user:
                fail("Sign in required", 401)
            if roles and user["role"] not in roles:
                fail("Not allowed", 403)
            g.user = user
            return view(*args, **kwargs)
        return wrapper
    return decorate


def _public(user):
    """What the browser may know about an account. jar_price: the 20 L jar price a supplier gave at sign-up."""
    return {k: user[k] for k in ("id", "name", "phone", "role", "jar_price")}


def uses_demo_password(user):
    """An admin account (a row with role and password_hash) that still has the old demo password (db.py), which
    anyone can look up. It can't sign in until someone sets a new password for it on the server."""
    return user["role"] == "admin" and any(check_password_hash(user["password_hash"], p) for p in db.DEMO_ADMIN_PASSWORDS)


def end_demo_admin_sessions(app):
    """At startup: sign out every admin account that still has the demo password, so a sign-in made with it before
    this check existed stops working too, and say in the terminal how to fix it."""
    con = db.connect(app.config["DB_PATH"])
    try:
        with con:
            for u in con.execute("SELECT id, phone, role, password_hash FROM users WHERE role = 'admin'").fetchall():
                if uses_demo_password(u):
                    con.execute("DELETE FROM tokens WHERE user_id = ?", (u["id"],))
                    app.logger.warning("The admin account %r still has the old demo password, so it can't sign in. "
                                       "Set a new one: python -m flask --app app reset-password %s", u["phone"], u["phone"])
    finally:
        con.close()


# ---------------------------------------------------------------------------
# Limits on repeated tries (LIMITS above). The tries are rows in the attempts table, so a restart doesn't wipe
# them and every server process counts the same ones.

def _client_ip():
    """The visitor's internet address, or None when this server can't tell visitors apart."""
    ip = request.remote_addr or ""
    try:
        if not ipaddress.ip_address(ip).is_loopback:
            return ip
    except ValueError:
        pass  # no address, or not a valid one
    # The request came from this same computer. Through the Next.js server every request does, because it
    # forwards visitors' calls without saying who they're from. Limiting by address would then lump every
    # visitor together, so one person's wrong passwords would lock everyone out: per-address limits stay off.
    if not current_app.extensions.get("jalsetu_ip_warned"):
        current_app.extensions["jalsetu_ip_warned"] = True
        current_app.logger.warning("Limits per internet address are off: requests arrive from %s, not from the "
                                   "visitors. Behind a proxy that adds X-Forwarded-For, set JALSETU_PROXIES", ip or "?")
    return None


def _take(kind, key, message):
    """Count one try of LIMITS[kind] for `key` (an account, or an address from _client_ip), or fail with 429
    and `message` when the window already holds as many as allowed. Returns the try's id, so it can be given back."""
    if key is None:
        return None
    most, window = LIMITS[kind]
    now = int(time.time())
    con = db.get()
    with con:  # check and count in one transaction: requests sent at the same moment are counted one after another
        con.execute("BEGIN IMMEDIATE")  # take the write lock before counting, so no two requests count at once
        con.execute("DELETE FROM attempts WHERE ts <= ?", (now - max(w for _, w in LIMITS.values()),))
        used = con.execute("SELECT COUNT(*) FROM attempts WHERE kind = ? AND key = ? AND ts > ?",
                           (kind, key, now - window)).fetchone()[0]
        if used >= most:
            fail(message, 429)
        return con.execute("INSERT INTO attempts(kind,key,ts) VALUES(?,?,?)", (kind, key, now)).lastrowid


def _clear_wrong_passwords(kind, key, give_back=None):
    """Lift a wrong-password pause (LIMITS[kind] for `key`), and give back the try `give_back` if one is named."""
    db.execute("DELETE FROM attempts WHERE (kind = ? AND key = ?) OR id = ?", (kind, key, give_back))


# ---------------------------------------------------------------------------
# Known devices. Without them, five wrong passwords on an account paused signing in to it for everyone: a stranger
# who knew a seller's number (shown on the site) could keep them locked out, and even stop them opening their shop.
# Now each browser sends its own random ID (X-JalSetu-Device, made by the frontend and kept in that browser). Once
# the password is proven on a browser, it is a known device for that account (known_devices). Wrong passwords typed
# there count only against it; wrong passwords from anywhere else share the account's count, which is all a stranger
# can fill. So a stranger can pause sign-ins from new browsers, but never the owner's own phone or computer.

KNOWN_FOR = 180 * 86400  # a browser stays known this long after its latest sign-in
DEVICE_ID = re.compile(r"[A-Za-z0-9_-]{16,128}")
LOCKED = {
    "wrong_password": "Too many wrong passwords for this account. Wait a few minutes, or use \"Forgot password?\". "
                      "On a phone or computer where you've signed in before, you can still sign in now",
    "wrong_password_device": "Too many wrong passwords. Try again in a few minutes",
}


def _device_hash():
    """A hash of this browser's random ID, or None when the request didn't send one. Only the hash is stored."""
    raw = request.headers.get("X-JalSetu-Device", "")
    return _hash(raw) if DEVICE_ID.fullmatch(raw) else None


def _known_device(user_id):
    """This browser's hash, if it is a known device for the account; otherwise None."""
    dev = _device_hash()
    if not dev or not user_id:
        return None
    known = db.query("SELECT 1 FROM known_devices WHERE device_hash = ? AND user_id = ? AND last_used > ?",
                     (dev, user_id, int(time.time()) - KNOWN_FOR), one=True)
    return dev if known else None


def remember_device(user_id):
    """The password (or an emailed code) was just proven on this browser: it is a known device for the account now."""
    dev = _device_hash()
    if not dev:
        return
    now = int(time.time())
    con = db.get()
    with con:
        con.execute("DELETE FROM known_devices WHERE last_used <= ?", (now - KNOWN_FOR,))
        con.execute("""INSERT INTO known_devices(device_hash, user_id, created, last_used) VALUES(?,?,?,?)
                       ON CONFLICT(device_hash, user_id) DO UPDATE SET last_used = excluded.last_used""",
                    (dev, user_id, now, now))


def _password_limit(login, user_id):
    """Which count a wrong password for this account goes to, as (kind, key): this browser's own if it's a known
    device for the account, else the account's shared one."""
    dev = _known_device(user_id)
    return ("wrong_password_device", f"{login}|{dev}") if dev else ("wrong_password", login)


def confirm_password(password):
    """For an action that asks the signed-in person to type their password again (opening the shop, say): fail
    unless it's right. A wrong one counts like a wrong password at sign-in, on this browser's count if it's a known
    device, so a stranger's guesses elsewhere can't stop the owner opening their shop. The answer is 403, not 401,
    so the frontend doesn't take it to mean "signed out"."""
    kind, key = _password_limit(g.user["phone"], g.user["id"])
    _take(kind, key, LOCKED[kind])
    row = db.query("SELECT password_hash FROM users WHERE id = ?", (g.user["id"],), one=True)
    if not isinstance(password, str) or not check_password_hash(row["password_hash"], password):
        fail("That password isn't right", 403)
    _clear_wrong_passwords(kind, key)
    remember_device(g.user["id"])  # the password was just proven here


# ---------------------------------------------------------------------------
# Codes emailed to the person (mail.py): they prove the person can read that inbox, for signing up and for a
# forgotten password. People still sign in with their phone number; the email is where codes go.

def _new_code():
    """A random 6-digit code, and the hash that is stored instead of it."""
    code = f"{secrets.randbelow(1_000_000):06d}"
    return code, generate_password_hash(code)


def _code_from(d):
    code = re.sub(r"[^0-9]", "", text(d, "code", 20))  # 0-9 only: \D would let other scripts' digits through
    if len(code) != 6:
        fail("Enter the 6-digit code")
    return code


def _check_code(table, rows, code):
    """Return the row whose code is `code`, or fail. `rows`: the codes this person may be typing, usually one (for a
    password reset, maybe also one an admin read out to them). Each guess is counted on every one of them BEFORE it
    is checked, by one statement per code that only succeeds while that code still has tries left. Guesses sent at
    the same moment then can't all be checked (before, 30 at once were): at most CODE_TRIES ever are. The last wrong
    one ends a code."""
    counted = [row for row in rows
               if db.execute(f"UPDATE {table} SET attempts = attempts + 1 WHERE id = ? AND used = 0 AND attempts < ?",
                             (row["id"], CODE_TRIES)).rowcount]
    if not counted:
        fail(EXPIRED)  # their tries were used up a moment ago, by guesses sent at the same time
    for row in counted:
        if check_password_hash(row["code_hash"], code):
            return row
    left = 0
    for row in counted:
        tries = db.query(f"SELECT attempts FROM {table} WHERE id = ?", (row["id"],), one=True)["attempts"]
        if tries >= CODE_TRIES:
            db.execute(f"UPDATE {table} SET used = 1 WHERE id = ?", (row["id"],))
        left = max(left, CODE_TRIES - tries)
    fail(f"That code isn't right. {left} {'try' if left == 1 else 'tries'} left" if left > 0
         else "That code isn't right, and it has now stopped working. Ask for a new one")


def emails_sent_today():
    """Codes emailed in the last 24 hours: sign-up codes, and reset codes people asked for themselves."""
    since = int(time.time()) - 86400
    return db.query("""SELECT (SELECT COUNT(*) FROM signup_codes WHERE created > ?)
                            + (SELECT COUNT(*) FROM password_resets WHERE issued_by IS NULL AND created > ?) n""",
                    (since, since), one=True)["n"]


def _check_email_budget():
    """Refuse once the last 24 hours have used EMAIL_DAILY_LIMIT code emails. An email account only sends so many a
    day (Gmail: about 500) and stops sending once past it, so someone flooding the forms can't use it all up."""
    sent = emails_sent_today()
    if sent >= current_app.config["EMAIL_DAILY_LIMIT"]:
        current_app.logger.error("Email daily limit reached: %s codes in 24 hours (JALSETU_EMAIL_DAILY_LIMIT)", sent)
        fail("We can't send more codes right now. Try again later, or call JalSetu support", 503)


def _signed_in(uid, status=200):
    """Sign the account in: the token + user reply that every way into an account ends with. Each of those ways
    proves the password or an emailed code, so this browser becomes a known device for the account."""
    mark_seen(uid)
    remember_device(uid)
    user = db.query("SELECT * FROM users WHERE id = ?", (uid,), one=True)
    return jsonify(token=issue_token(uid), user=_public(user)), status


@bp.post("/register")
def register():
    """Sign-up, step 1: check the details, then email a code to the address given. Nothing is saved in users yet.
    The person signs in with their phone number later; the email is where their codes go.
    With JALSETU_VERIFY_EMAILS=0 (no email account set up yet) the account is created straight away instead."""
    d = body()
    name = text(d, "name", 80)
    phone = normalize_phone(d.get("phone"))
    email = normalize_email(d.get("email"))
    password = d.get("password") if isinstance(d.get("password"), str) else ""
    role = d.get("role") if d.get("role") in ("user", "supplier") else "user"
    if not name:
        fail("Enter your name")
    if not phone:
        fail("Enter a 10-digit mobile number")
    if not email:
        fail("Enter your email address, like name@gmail.com. We send your codes there")
    if len(password) < 6:
        fail("Password must be at least 6 characters")
    # every shop sets its own price: a supplier must give the price of one 20 L jar to sign up
    jar_price = number(d, "jar_price", "Price of a 20 L jar", lo=1, hi=1000) if role == "supplier" else None
    # counted before the "already registered" check too, which also limits how fast one address can test numbers
    _take("signup_ip", _client_ip(), "Too many sign-ups from this network in the last hour. Try again later")
    if db.query("SELECT 1 FROM users WHERE phone = ?", (phone,), one=True):
        fail(TAKEN, 409)
    password_hash = generate_password_hash(password)

    if not current_app.config["VERIFY_EMAILS"]:
        try:
            uid = db.execute("INSERT INTO users(name,phone,password_hash,role,jar_price,email) VALUES(?,?,?,?,?,?)",
                             (name, phone, password_hash, role, jar_price, email)).lastrowid
        except sqlite3.IntegrityError:
            fail(TAKEN, 409)
        return _signed_in(uid, 201)

    now = int(time.time())
    code, code_hash = _new_code()  # slow on purpose (hashing), so done before taking the lock below
    con = db.get()
    with con:
        # The write lock first, then count and save. Sign-ups sent at the same moment wait for each other, so a burst
        # can't send more codes than the limits allow (before, 20 at once all went out).
        con.execute("BEGIN IMMEDIATE")
        count = "SELECT COUNT(*) FROM signup_codes WHERE {} = ? AND created > ?"
        # per number, and per email address: someone typing another person's address can't fill their inbox either
        for column, value, what in (("phone", phone, "This number"), ("email", email, "This email address")):
            if con.execute(count.format(column), (value, now - 3600)).fetchone()[0] >= CODES_PER_HOUR:
                fail(f"{what} has been sent 3 codes in the last hour. Wait a while, then try again", 429)
            if con.execute(count.format(column), (value, now - 86400)).fetchone()[0] >= CODES_PER_DAY:
                fail(f"{what} has been sent 6 sign-up codes today. Try again tomorrow, or call JalSetu support", 429)
        _check_email_budget()
        con.execute("DELETE FROM signup_codes WHERE created < ?", (now - 2 * 86400,))  # old ones: rate limits look back a day
        con.execute("UPDATE signup_codes SET used = 1 WHERE phone = ? AND used = 0", (phone,))  # a new code replaces the last
        code_id = con.execute("""INSERT INTO signup_codes(phone,name,role,password_hash,code_hash,created,expires,jar_price,email)
                       VALUES(?,?,?,?,?,?,?,?,?)""",
                              (phone, name, role, password_hash, code_hash, now, now + CODE_TTL, jar_price, email)).lastrowid
    try:
        delivery = mail.send_code(email, code, "signup")
    except mail.MailError:
        # nobody got this code: drop it, so it doesn't count toward the 3 an hour or the daily email budget
        db.execute("DELETE FROM signup_codes WHERE id = ?", (code_id,))
        fail(NOT_SENT, 503)
    return jsonify(ok=True, verify=True, delivery=delivery, sent_to=mail.masked(email), expires=now + CODE_TTL), 202


@bp.post("/register/verify")
def register_verify():
    """Sign-up, step 2: the code from the email creates the account and signs the person in."""
    d = body()
    phone = normalize_phone(d.get("phone"))
    if not phone:
        fail("Enter a 10-digit mobile number")
    code = _code_from(d)
    password = d.get("password") if isinstance(d.get("password"), str) else ""
    row = db.query("""SELECT id, name, role, password_hash, code_hash, attempts, jar_price, email FROM signup_codes
                      WHERE phone = ? AND used = 0 AND expires > ? ORDER BY id DESC""", (phone, int(time.time())), one=True)
    if not row:
        fail(EXPIRED)
    _check_code("signup_codes", [row], code)  # counts the try first: at most CODE_TRIES guesses per code
    # The code counts only together with the password typed at step 1. Each /register for a number replaces its
    # waiting code, so without this, someone who started a sign-up for the same number a moment after the owner had
    # their own details saved when the owner typed a code. Checked only once the code is right (which needs the
    # inbox): so it can't be used to guess the password, and it costs no extra work per guess.
    if not check_password_hash(row["password_hash"], password):
        fail("This code doesn't go with the password you chose. Someone may have started another sign-up for this "
             "number. Go back and press Create account again to get a new code", 409)
    con = db.get()
    try:
        with con:  # use up the code and create the account together, or not at all
            if not con.execute("UPDATE signup_codes SET used = 1, password_hash = '' WHERE id = ? AND used = 0",
                               (row["id"],)).rowcount:
                fail(EXPIRED)  # another request used this code a moment ago
            uid = con.execute("INSERT INTO users(name,phone,password_hash,role,jar_price,email) VALUES(?,?,?,?,?,?)",
                              (row["name"], phone, row["password_hash"], row["role"], row["jar_price"], row["email"])).lastrowid
    except sqlite3.IntegrityError:
        fail(TAKEN, 409)  # the number was registered while this code was waiting
    return _signed_in(uid, 201)


@bp.post("/login")
def login():
    d = body()
    raw = text(d, "phone", 40)
    login_name = normalize_phone(raw) or raw  # the admin account signs in as "admin", not a phone number
    password = d.get("password") if isinstance(d.get("password"), str) else ""
    # Each try is counted as a wrong password before the password is checked, so a burst of tries sent at once
    # can't all slip in before any is counted; the right password gives the try back. The address is counted
    # first: once it is blocked, its tries stop counting against accounts, so it can't keep locking people out.
    ip_try = _take("wrong_password_ip", _client_ip(),
                   "Too many wrong passwords from this network. Try again in a few minutes")
    user = db.query("SELECT * FROM users WHERE phone = ?", (login_name,), one=True)
    # on a browser this account signed in on before, only that browser's own wrong passwords count (known devices)
    kind, key = _password_limit(login_name, user and user["id"])
    _take(kind, key, LOCKED[kind])
    if not user or not check_password_hash(user["password_hash"], password):
        fail("Wrong phone number or password", 401)
    if uses_demo_password(user):  # the right password, but one anybody can look up: no admin gets in with it
        fail("This admin account still has the old demo password, which anyone can look up, so it can't sign in. "
             f"Set a new password on the server: python -m flask --app app reset-password {user['phone']}", 403)
    # The address's earlier wrong passwords stay counted: signing in to an account of its own mustn't reset them.
    _clear_wrong_passwords(kind, key, give_back=ip_try)
    return _signed_in(user["id"])


@bp.post("/logout")
def logout():
    token = _bearer()
    if token:
        db.execute("DELETE FROM tokens WHERE token_hash = ?", (_hash(token),))
    return jsonify(ok=True)


@bp.get("/me")
@auth()
def me():
    return jsonify(g.user)


# ---------------------------------------------------------------------------
# Forgotten passwords: a one-time 6-digit code, emailed to the account's email address (mail.py) or read out by
# an admin (admin.py), proves the person owns the account. The code then sets a new password.

def _save_reset_code(con, user_id, code_hash, issued_by=None, device=None):
    """Store a new reset code (its hash) for the account, inside the caller's transaction. Returns when it expires.
    `device`: the known device it was asked from, if any. The new code replaces only older codes asked the same way
    (from that same known device, from unknown devices, or by an admin), so a stranger asking for codes for this number
    never cancels the code the owner was just sent on their own phone, or one an admin read out to them."""
    now = int(time.time())
    con.execute("""UPDATE password_resets SET used = 1 WHERE user_id = ? AND used = 0 AND device_hash IS ?
                   AND (issued_by IS NULL) = ?""", (user_id, device, issued_by is None))
    con.execute("INSERT INTO password_resets(user_id,code_hash,created,expires,issued_by,device_hash) VALUES(?,?,?,?,?,?)",
                (user_id, code_hash, now, now + CODE_TTL, issued_by, device))
    return now + CODE_TTL


def issue_reset_code(user_id, issued_by=None):
    """A new reset code for the account, for an admin to read out. Any older unused code for it stops working."""
    code, code_hash = _new_code()
    con = db.get()
    with con:
        expires = _save_reset_code(con, user_id, code_hash, issued_by)
    return code, expires


@bp.post("/password/forgot")
def forgot_password():
    """Email a reset code to the account's email address. The person types their phone number (their login)."""
    phone = normalize_phone(body().get("phone"))
    if not phone:
        fail("Enter the 10-digit mobile number you signed up with")
    _take("reset_ip", _client_ip(), "Too many codes asked for from this network. Try again later, or call JalSetu support")
    user = db.query("SELECT id, email FROM users WHERE phone = ?", (phone,), one=True)
    if not user:
        # /register already tells anyone whether a number is taken, so hiding it here would protect nothing
        fail("No JalSetu account uses this number. Check it, or create a new account", 404)
    if not user["email"]:  # an account from before codes were emailed
        fail("This account has no email address to send a code to. Call JalSetu support: once they've checked it's "
             "really you, they'll give you a code", 409)
    # Asked from one of the account's known devices? Then it counts only against that device. Everyone else (a
    # stranger who knows the number, or the owner on a new phone) shares the counts for unknown devices, which is
    # all a stranger can use up.
    dev = _known_device(user["id"])
    code, code_hash = _new_code()  # slow on purpose (hashing), so done before taking the lock below
    now = int(time.time())
    con = db.get()
    with con:  # lock, count and save in one step, as in register(): a burst can't send more codes than allowed
        con.execute("BEGIN IMMEDIATE")
        count = "SELECT COUNT(*) FROM password_resets WHERE user_id = ? AND issued_by IS NULL AND device_hash IS ? AND created > ?"
        if con.execute(count, (user["id"], dev, now - 3600)).fetchone()[0] >= CODES_PER_HOUR:
            fail("You've asked for 3 codes in the last hour. Wait a while, or ask JalSetu support for a code", 429)
        if not dev and con.execute(count, (user["id"], None, now - 86400)).fetchone()[0] >= CODES_PER_DAY:
            fail("This account has been sent 6 codes today. Try again tomorrow from a phone or computer where you've "
                 "signed in before, or ask JalSetu support for a code", 429)
        _check_email_budget()
        expires = _save_reset_code(con, user["id"], code_hash, device=dev)
    try:
        delivery = mail.send_code(user["email"], code, "reset")
    except mail.MailError:
        # nobody got this code: drop it (the newest unused one asked this way), so it doesn't count either
        db.execute("""DELETE FROM password_resets WHERE id = (SELECT MAX(id) FROM password_resets WHERE user_id = ?
                      AND used = 0 AND issued_by IS NULL AND device_hash IS ?)""", (user["id"], dev))
        fail(NOT_SENT, 503)
    # sent_to: the address half hidden (ja•••@gmail.com), so the owner knows which inbox to look in
    return jsonify(ok=True, delivery=delivery, sent_to=mail.masked(user["email"]), expires=expires)


@bp.post("/password/reset")
def reset_password():
    """Set a new password with a reset code. Ends every other sign-in, then signs the person in here."""
    d = body()
    phone = normalize_phone(d.get("phone"))
    if not phone:
        fail("Enter the 10-digit mobile number you signed up with")
    code = _code_from(d)
    password = d.get("password") if isinstance(d.get("password"), str) else ""
    if len(password) < 6:
        fail("Password must be at least 6 characters")

    # Only codes meant for this browser: one asked from it (if it's a known device for the account), one asked from
    # an unknown device (if it isn't), or one an admin read out. A code sent to the owner's own phone can't even be
    # guessed at from anywhere else.
    account = db.query("SELECT id FROM users WHERE phone = ?", (phone,), one=True)
    dev = account and _known_device(account["id"])
    # (each way of asking keeps one unused code at a time, so these are at most two: this device's and an admin's)
    rows = db.query("""SELECT r.id, r.code_hash, r.attempts, u.id user_id, u.name, u.phone, u.role
                       FROM password_resets r JOIN users u ON u.id = r.user_id
                       WHERE u.phone = ? AND r.used = 0 AND r.expires > ? AND (r.device_hash IS ? OR r.issued_by IS NOT NULL)
                       ORDER BY r.id DESC""",
                    (phone, int(time.time()), dev))
    if not rows:
        fail(EXPIRED)
    row = _check_code("password_resets", rows, code)

    con = db.get()
    with con:  # use up the code, change the password and end old sign-ins together, or not at all
        if not con.execute("UPDATE password_resets SET used = 1 WHERE id = ? AND used = 0", (row["id"],)).rowcount:
            fail(EXPIRED)  # another request used this code a moment ago
        con.execute("UPDATE users SET password_hash = ? WHERE id = ?", (generate_password_hash(password), row["user_id"]))
        con.execute("DELETE FROM tokens WHERE user_id = ?", (row["user_id"],))
        # Browsers that signed in with the old password are strangers again: one that used a stolen password mustn't
        # keep its own allowance of guesses at the new one. This browser becomes known again just below.
        con.execute("DELETE FROM known_devices WHERE user_id = ?", (row["user_id"],))
    _clear_wrong_passwords("wrong_password", row["phone"])  # the code proved it's them: lift the shared pause
    return _signed_in(row["user_id"])
