"""Request parsing, validation and small shared helpers."""
import math
import re

from flask import request


class ApiError(Exception):
    """Raised anywhere in a request; turned into {"error": message} with the given HTTP status."""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.message, self.status = message, status


def fail(message, status=400):
    raise ApiError(message, status)


def body():
    """The request's JSON object, or {} when the body is missing or isn't a JSON object."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def text(data, key, limit):
    """A trimmed string field, cut to `limit` characters ('' when absent)."""
    value = data.get(key)
    if value is None:
        return ""
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        fail(f"'{key}' must be text")
    return str(value).strip()[:limit]


_REQUIRED = object()
MAX_INT = 2**63 - 1  # the biggest whole number SQLite can store


def number(data, key, label, default=_REQUIRED, lo=None, hi=None, integer=False):
    value = data.get(key)
    if value is None or value == "":
        if default is _REQUIRED:
            fail(f"{label} is required")
        return default
    try:
        if isinstance(value, bool):
            raise ValueError
        n = float(value)
    except (TypeError, ValueError, OverflowError):  # OverflowError: a JSON integer too long to be a float
        fail(f"{label} must be a number")
    if not math.isfinite(n) or (integer and n != int(n)):
        fail(f"{label} must be a whole number" if integer else f"{label} must be a number")
    if integer and abs(n) > MAX_INT:  # SQLite can't store it: it would crash the request instead of failing nicely
        fail(f"{label} is too big")
    if lo is not None and hi is not None and not lo <= n <= hi:
        fail(f"{label} must be between {lo:g} and {hi:g}")
    if lo is not None and n < lo:
        fail(f"{label} must be at least {lo:g}")
    if hi is not None and n > hi:
        fail(f"{label} must be at most {hi:g}")
    return int(n) if integer else n


def normalize_phone(raw):
    """'+91 98300 11111' / '098300 11111' -> '9830011111'. None unless it is a 10-digit Indian mobile number.
    Only the digits 0-9 count: Python's \\d also matches other scripts' digits (१, ১, fullwidth １), which would make
    one number look like several different ones and get around the per-number limits on codes and sign-ups."""
    digits = re.sub(r"[^0-9]", "", str(raw or ""))
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    return digits if re.fullmatch(r"[6-9][0-9]{9}", digits) else None


EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


def normalize_email(raw):
    """' Name@Gmail.com ' -> 'name@gmail.com'. None unless it looks like an email address (at most 120 characters,
    no spaces or line breaks, so it is also safe to put in an email's To: line)."""
    email = str(raw or "").strip().lower() if isinstance(raw, str) else ""
    return email if len(email) <= 120 and EMAIL.fullmatch(email) else None


def image_type(data):
    """An uploaded picture's type, read from its first bytes (not from what the browser claims), or None if it
    isn't a JPEG, PNG or WebP picture."""
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def query_float(name):
    """A finite float from the query string, or None."""
    value = request.args.get(name, type=float)
    return value if value is not None and math.isfinite(value) else None


def km(lat1, lng1, lat2, lng2):
    """Great-circle distance in kilometres."""
    p = math.pi / 180
    x = (math.sin((lat2 - lat1) * p / 2) ** 2
         + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lng2 - lng1) * p / 2) ** 2)
    return 12742 * math.asin(math.sqrt(x))
