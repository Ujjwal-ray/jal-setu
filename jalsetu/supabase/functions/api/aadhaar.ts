// Aadhaar checks (was backend/aadhaar.py): before a shop is verified, its owner sends a picture of a masked Aadhaar
// (only the last 4 digits showing) and an admin looks at it. The picture is deleted as soon as the admin approves or
// rejects it; only the name and the last 4 digits are kept. The full 12-digit number is never asked for or stored.
import { auth } from "./auth.ts";
import { fields, json, type Req, route } from "./http.ts";
import { base64, fail, imageType, now, number, text } from "./util.ts";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // the website shrinks photos to well under this before sending them
const TOO_BIG = "That picture is too large. Use one under 2 MB";
const STATUS = "SELECT status, name, last4, note, submitted, decided FROM aadhaar_checks WHERE supplier_id = ?";

async function shopId(r: Req): Promise<number | null> {
  const shop = await r.db.one("SELECT id FROM suppliers WHERE user_id = ?", [r.user!.id]);
  return shop?.id ?? null;
}

// ---------------------------------------------------------------------------
// The supplier's side

route("GET", "/my-aadhaar", async (r) => {
  // This supplier's check, without the picture: null if they haven't sent one.
  await auth(r, "supplier");
  const sid = await shopId(r);
  return json(sid && await r.db.one(STATUS, [sid]));
});

route("POST", "/my-aadhaar", async (r) => {
  // Send a masked Aadhaar, or a new one in place of a rejected or still unchecked one. A form upload (multipart), not
  // JSON: fields name, last4, consent=yes, and the picture as `image`.
  await auth(r, "supplier");
  const sid = await shopId(r);
  if (!sid) fail("Save your shop listing first", 409);
  const raw = await r.form(MAX_IMAGE_BYTES + 64 * 1024, TOO_BIG); // a body over the limit stops right away
  const form = fields(raw);
  const upload = raw.get("image");
  const name = text(form, "name", 80);
  const last4 = text(form, "last4", 20).replace(/\D/g, "");
  const data = upload instanceof File ? new Uint8Array(await upload.arrayBuffer()) : new Uint8Array();
  if (!name) fail("Enter the name exactly as it is on the Aadhaar");
  if (last4.length !== 4) fail("Enter the last 4 digits of the Aadhaar number");
  if (!data.length) fail("Choose a picture of the masked Aadhaar");
  if (data.length > MAX_IMAGE_BYTES) fail(TOO_BIG, 413);
  const kind = imageType(data);
  if (!kind) fail("The picture must be a JPG, PNG or WebP image");
  if (form.consent !== "yes") fail("Tick the box to agree to the Aadhaar check");

  // A new picture replaces the old row and waits for an admin again, unless the check was already approved. One
  // statement does both, so an admin approving at the same moment can't be overwritten.
  const saved = await r.db.run(
    `INSERT INTO aadhaar_checks(supplier_id,name,last4,image,image_type,submitted) VALUES(?,?,?,?,?,?)
     ON CONFLICT(supplier_id) DO UPDATE SET name = excluded.name, last4 = excluded.last4, image = excluded.image,
       image_type = excluded.image_type, submitted = excluded.submitted,
       status = 'pending', note = '', decided = NULL, decided_by = NULL
     WHERE aadhaar_checks.status != 'approved'`,
    [sid, name, last4, data, kind, now()],
  );
  if (!saved) fail("Your Aadhaar has already been checked", 409);
  return json(await r.db.one(STATUS, [sid]), 201);
});

// ---------------------------------------------------------------------------
// The admin's side

route("GET", "/admin/suppliers/<int:sid>/aadhaar", async (r) => {
  // The check with its picture, as a data: URL that an <img> can show straight away.
  await auth(r, "admin");
  const row = await r.db.one(
    "SELECT status, name, last4, note, submitted, decided, image, image_type FROM aadhaar_checks WHERE supplier_id = ?",
    [r.params.sid],
  );
  if (!row) fail("This supplier hasn't sent an Aadhaar yet", 404);
  const { image, image_type, ...rest } = row;
  // the browser mustn't keep a copy of an ID document
  return json({ ...rest, image: image ? `data:${image_type};base64,${base64(image)}` : null }, 200, { "Cache-Control": "no-store" });
});

route("POST", "/admin/suppliers/<int:sid>/aadhaar", async (r) => {
  // Approve or reject the picture the admin looked at. Either way the picture is deleted.
  const me = await auth(r, "admin");
  const sid = r.params.sid;
  const d = await r.body();
  const decision = d.decision;
  const note = text(d, "note", 300);
  if (decision !== "approved" && decision !== "rejected") fail("Choose approve or reject");
  if (decision === "rejected" && !note) fail("Say what's wrong, so the supplier knows what to fix");
  const seen = number(d, "submitted", "Picture", { integer: true }); // which picture the admin was looking at
  if (!(await r.db.one("SELECT status FROM aadhaar_checks WHERE supplier_id = ?", [sid]))) {
    fail("This supplier hasn't sent an Aadhaar yet", 404);
  }
  // only a check still waiting, and only the picture the admin saw: if the supplier sent a new one meanwhile, nothing
  // changes and the admin is asked to look again
  if (!(await r.db.run(
    `UPDATE aadhaar_checks SET status = ?, note = ?, image = NULL, image_type = NULL, decided = ?, decided_by = ?
     WHERE supplier_id = ? AND status = 'pending' AND submitted = ?`,
    [decision, decision === "rejected" ? note : "", now(), me.id, sid, seen],
  ))) fail("This check has changed since you opened it. Open it again", 409);
  return json(await r.db.one(STATUS, [sid]));
});
