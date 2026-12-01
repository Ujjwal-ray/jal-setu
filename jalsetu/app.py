"""JalSetu backend entry point.

    python app.py                        -> http://127.0.0.1:5000
    flask --app app create-admin LOGIN   -> add an admin account
    flask --app app reset-password LOGIN -> set a new password for any account (admins included)

Environment: JALSETU_DB (database file), JALSETU_SEED=0 (no demo data), HOST, PORT, JALSETU_DEBUG=1,
JALSETU_MAIL (how the 6-digit codes are emailed: "console", the default, prints them here; "smtp" emails them through
an email account, with SMTP_USER and SMTP_PASSWORD, plus SMTP_HOST / SMTP_PORT / MAIL_FROM if not Gmail; see
backend/mail.py), JALSETU_VERIFY_EMAILS=0 (sign up without an emailed code), JALSETU_EMAIL_DAILY_LIMIT (code emails
per 24 hours, default 200),
JALSETU_PROXIES (how many proxies in front add X-Forwarded-For, default 0; turns on limits per internet address).
"""
import os

from backend import create_app

app = create_app()

if __name__ == "__main__":
    app.run(host=os.environ.get("HOST", "127.0.0.1"),
            port=int(os.environ.get("PORT", 5000)),
            debug=os.environ.get("JALSETU_DEBUG") == "1")
