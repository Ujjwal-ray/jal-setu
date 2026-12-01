"""Emails: the 6-digit codes for signing up and for a forgotten password.

People still sign in with their phone number and password; the code goes to the email address they give at sign-up.
JALSETU_MAIL says how codes go out:

- "console" (the default): nothing is emailed. Each code is written to the server log, the terminal running
  `python app.py`. Fine on your own computer; online, nobody would receive their code.
- "smtp": sent through an email account, over SMTP. Set SMTP_USER and SMTP_PASSWORD, and, for anything other than
  Gmail, SMTP_HOST and SMTP_PORT too. MAIL_FROM is the sender people see (default: SMTP_USER).

With Gmail (for example the JalSetu account jalsetu075@gmail.com): turn on 2-Step Verification for the account, then
create an "App password" (Google Account -> Security -> App passwords). Google shows 16 letters once: that is
SMTP_PASSWORD, not the account's normal password. SMTP_HOST=smtp.gmail.com and SMTP_PORT=587 are the defaults.
A free Gmail account sends about 500 emails a day, so keep JALSETU_EMAIL_DAILY_LIMIT below that.

JalSetu makes each code itself and checks it itself (auth.py); the email account only delivers it.
"""
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formataddr, parseaddr

from flask import current_app

PROVIDERS = ("console", "smtp")

SUBJECT = {"signup": "Your JalSetu sign-up code: {code}", "reset": "Your JalSetu password reset code: {code}"}
BODY = {
    "signup": "Your JalSetu code is {code}.\n\nEnter it to finish creating your account. It works for 15 minutes.\n\n"
              "Never share it with anyone: JalSetu will never ask you for it. If you didn't try to sign up, you can "
              "ignore this email.",
    "reset": "Your code to reset your JalSetu password is {code}.\n\nIt works for 15 minutes.\n\nNever share it with "
             "anyone: JalSetu will never ask you for it. If you didn't ask to reset your password, ignore this email; "
             "your password hasn't changed.",
}


class MailError(Exception):
    """The email couldn't be sent: a setting is missing, or the email server refused or couldn't be reached.
    The reason goes to the server log; the person only hears that the code couldn't be sent."""


def missing_settings(cfg=None):
    """The settings the chosen way of emailing still needs, or a problem with JALSETU_MAIL itself. Empty when all is set."""
    cfg = cfg or current_app.config
    provider = cfg["MAIL_PROVIDER"]
    if provider not in PROVIDERS:
        return [f"JALSETU_MAIL is {provider!r}, which isn't one of: {', '.join(PROVIDERS)}"]
    if provider == "console":
        return []
    return [k for k in ("SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD") if not cfg[k]]


def masked(email):
    """jalsetu075@gmail.com -> ja•••@gmail.com: enough for the person to recognise their address, and for the log,
    without showing it whole to whoever typed a phone number."""
    name, _, domain = (email or "").partition("@")
    return (name[:2] + "•••@" + domain) if domain else "•••"


def _smtp(to, subject, text, cfg):
    """Send one plain-text email. Port 465 talks encrypted from the start; any other port (587, Gmail's) switches to
    encryption with STARTTLS before the password is sent."""
    msg = EmailMessage()
    sender = cfg["MAIL_FROM"] or cfg["SMTP_USER"]
    name, address = parseaddr(sender)
    msg["From"] = formataddr((name or "JalSetu", address))
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(text)
    host, port = cfg["SMTP_HOST"], int(cfg["SMTP_PORT"])
    secure = ssl.create_default_context()
    try:
        if port == 465:
            server = smtplib.SMTP_SSL(host, port, timeout=15, context=secure)
        else:
            server = smtplib.SMTP(host, port, timeout=15)
            server.starttls(context=secure)
        with server:
            server.login(cfg["SMTP_USER"], cfg["SMTP_PASSWORD"])
            server.send_message(msg)
    except smtplib.SMTPAuthenticationError as e:
        raise MailError(f"the email server refused the sign-in (for Gmail, SMTP_PASSWORD must be an App password): {e}") from e
    except (smtplib.SMTPException, OSError) as e:  # refused, or couldn't be reached (OSError covers timeouts)
        raise MailError(f"{type(e).__name__}: {e}") from e


def send_code(email, code, purpose):
    """Email `code` to `email`. purpose: "signup" or "reset" (decides the wording). Returns how it went out:
    "email" or "console". Raises MailError when it couldn't be sent, after writing the reason to the server log."""
    cfg = current_app.config
    problem = missing_settings(cfg)
    if problem:
        current_app.logger.error("Can't email a code: missing settings for JALSETU_MAIL=%r: %s", cfg["MAIL_PROVIDER"],
                                 ", ".join(problem))
        raise MailError("email settings are missing")
    subject, text = SUBJECT[purpose].format(code=code), BODY[purpose].format(code=code)
    if cfg["MAIL_PROVIDER"] == "console":
        current_app.logger.warning("Email to %s: %s", email, subject)
        return "console"
    try:
        _smtp(email, subject, text, cfg)
    except MailError as e:
        current_app.logger.error("Email to %s not sent: %s", masked(email), e)
        raise
    # the code itself is never logged once real emails go out: the log isn't a safe place for it
    current_app.logger.info("Email code (%s) sent to %s", purpose, masked(email))
    return "email"
