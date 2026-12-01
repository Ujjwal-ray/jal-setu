"""JalSetu backend: the Flask + SQLite JSON API behind the Next.js frontend."""
import os
import time

from flask import Flask, jsonify, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.routing import IntegerConverter

from . import aadhaar, admin, auth, db, health, orders, payments, shop_hours, suppliers, upi, visits
from .util import ApiError

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

MESSAGES = {400: "Bad request", 401: "Sign in required", 403: "Not allowed", 404: "Not found",
            405: "Method not allowed", 413: "Request too large", 500: "Something went wrong on the server"}


class RowId(IntegerConverter):
    """<int:…> in a URL, but no bigger than SQLite can store. /api/suppliers/99999999999999999999999 is then simply
    "Not found", instead of a crash that anyone could repeat to fill the admin's list of crashed requests."""

    def __init__(self, url_map, *args, **kwargs):
        kwargs.setdefault("max", 2**63 - 1)
        super().__init__(url_map, *args, **kwargs)


def create_app(config=None):
    app = Flask(__name__, static_folder=os.path.join(ROOT, "static"), static_url_path="")
    app.url_map.converters["int"] = RowId  # before any route is added, so every <int:…> uses it
    app.config.update(
        DB_PATH=os.environ.get("JALSETU_DB", os.path.join(ROOT, "jalsetu.db")),
        SEED_DEMO=os.environ.get("JALSETU_SEED", "1") != "0",  # demo accounts + suppliers in an empty database
        TOKEN_TTL=30 * 24 * 3600,                               # sign-in lasts 30 days
        MAX_CONTENT_LENGTH=64 * 1024,
        # how the 6-digit codes are emailed (mail.py): "console" prints them in the terminal, "smtp" emails them
        MAIL_PROVIDER=os.environ.get("JALSETU_MAIL", "console"),
        SMTP_HOST=os.environ.get("SMTP_HOST", "smtp.gmail.com"),
        SMTP_PORT=os.environ.get("SMTP_PORT", "587"),
        SMTP_USER=os.environ.get("SMTP_USER", ""),          # e.g. jalsetu075@gmail.com
        SMTP_PASSWORD=os.environ.get("SMTP_PASSWORD", ""),  # for Gmail: an App password, not the normal one
        MAIL_FROM=os.environ.get("MAIL_FROM", ""),          # the sender people see; default SMTP_USER
        VERIFY_EMAILS=os.environ.get("JALSETU_VERIFY_EMAILS", "1") != "0",  # sign-up needs the code sent to the email
        EMAIL_DAILY_LIMIT=int(os.environ.get("JALSETU_EMAIL_DAILY_LIMIT", "200")),  # code emails per 24 hours
        PROXIES=int(os.environ.get("JALSETU_PROXIES", "0")),  # proxies in front that add X-Forwarded-For (see below)
        # paying for orders (payments.py): "off" = cash only, "demo" = pretend UPI for trying the app, "razorpay"
        PAYMENTS=os.environ.get("JALSETU_PAYMENTS", "off"),
        FEE_PER_JAR=float(os.environ.get("JALSETU_FEE_PER_JAR", "5")),  # JalSetu's commission in rupees per jar, added to the bill
        RAZORPAY_KEY_ID=os.environ.get("RAZORPAY_KEY_ID", ""),
        RAZORPAY_KEY_SECRET=os.environ.get("RAZORPAY_KEY_SECRET", ""),
        RAZORPAY_WEBHOOK_SECRET=os.environ.get("RAZORPAY_WEBHOOK_SECRET", ""),
    )
    app.config.update(config or {})

    # Behind a proxy (nginx, a load balancer) every request arrives from the proxy, which names the visitor in
    # an X-Forwarded-For header. Trust only the last PROXIES entries: a visitor can write anything in front of them.
    # The Next.js server doesn't count: it passes the header on without adding to it.
    if app.config["PROXIES"]:
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=app.config["PROXIES"])

    db.init_app(app)
    auth.end_demo_admin_sessions(app)  # an admin still on the old demo password is signed out and can't sign in
    for module in (auth, suppliers, orders, admin, aadhaar, health, shop_hours, payments, visits, upi):
        app.register_blueprint(module.bp, url_prefix="/api")
    app.cli.add_command(admin.create_admin)
    app.cli.add_command(admin.reset_password)
    app.extensions["jalsetu_started"] = int(time.time())  # "running since …" on the admin's Server health tab

    @app.get("/")
    def index():  # the earlier single-file prototype UI
        return send_from_directory(app.static_folder, "index.html")

    @app.errorhandler(ApiError)
    def api_error(e):
        return jsonify(error=e.message), e.status

    @app.errorhandler(HTTPException)
    def http_error(e):  # 404s, 405s, and unhandled exceptions (as 500) all answer in JSON
        if e.code == 500:
            crash = getattr(e, "original_exception", None) or e
            app.logger.error("Unhandled error", exc_info=crash)
            health.record_error(crash)  # so the admin sees it on the Server health tab
        return jsonify(error=MESSAGES.get(e.code, e.name)), e.code

    return app
