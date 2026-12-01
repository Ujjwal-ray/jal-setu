// Shop visits (was backend/visits.py): before a shop is verified, an admin goes there in person. They record whether
// the shop is really at its address, whether the water passed (with a TDS meter reading), whether the seller is a
// wholesaler, notes, and up to 3 photos as proof. A shop can be verified only when its latest visit passed (the shop
// was found and the water passed) and its owner's Aadhaar is approved (aadhaar.ts). Customers see the visit date, the
// water result and a Wholesaler badge; notes and photos stay with the admins. A failed visit to a shop that was
// verified hides it again.
import { auth } from "./auth.ts";
import type { Db } from "./db.ts";
import { fields, json, route } from "./http.ts";
import { base64, type Data, fail, imageType, now, number, text } from "./util.ts";

const MAX_PHOTOS = 3;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // each; the website shrinks photos to well under this
const TOO_BIG = "The photos are too large. Use up to 3, each under 2 MB";

/** Whether the shop's latest visit found the shop and passed the water. */
export async function passed(db: Db, sid: number): Promise<boolean> {
  const v = await db.one("SELECT shop_found, water_ok FROM shop_visits WHERE supplier_id = ? ORDER BY id DESC", [sid]);
  return !!(v && v.shop_found && v.water_ok);
}

function yesNo(form: Data, key: string, question: string): number {
  const answer = form[key];
  if (answer !== "yes" && answer !== "no") fail(`Answer: ${question}`);
  return answer === "yes" ? 1 : 0;
}

route("POST", "/admin/suppliers/<int:sid>/visits", async (r) => {
  // Record a visit. A form upload (multipart): shop_found, water_ok and wholesaler as yes/no, tds (optional, ppm),
  // notes, and up to 3 pictures as `photos`.
  await auth(r, "admin");
  const sid = r.params.sid;
  if (!(await r.db.one("SELECT 1 FROM suppliers WHERE id = ?", [sid]))) fail("Supplier not found", 404);
  const raw = await r.form(MAX_PHOTOS * MAX_PHOTO_BYTES + 64 * 1024, TOO_BIG);
  const form = fields(raw);
  const uploads = raw.getAll("photos").filter((f): f is File => f instanceof File);
  const shopFound = yesNo(form, "shop_found", "was the shop there?");
  const waterOk = yesNo(form, "water_ok", "did the water pass?");
  const wholesaler = yesNo(form, "wholesaler", "is it a wholesaler?");
  const tds = number(form, "tds", "TDS reading", { default: null, lo: 0, hi: 5000, integer: true });
  const notes = text(form, "notes", 500);
  if (uploads.length > MAX_PHOTOS) fail(`Add at most ${MAX_PHOTOS} photos`);
  const photos: [Uint8Array, string][] = [];
  for (const upload of uploads) {
    const data = new Uint8Array(await upload.arrayBuffer());
    if (data.length > MAX_PHOTO_BYTES) fail(TOO_BIG, 413);
    const kind = imageType(data);
    if (!kind) fail("Photos must be JPG, PNG or WebP pictures");
    photos.push([data, kind]);
  }

  const { vid, hidden } = await r.db.tx(async (db) => { // the visit, its photos, and hiding a shop that failed: together
    const vid = await db.insert(
      `INSERT INTO shop_visits(supplier_id,visited,shop_found,water_ok,tds,wholesaler,notes,by_admin)
       VALUES(?,?,?,?,?,?,?,?)`,
      [sid, now(), shopFound, waterOk, tds, wholesaler, notes, r.user!.id],
    );
    for (const [data, kind] of photos) {
      await db.run("INSERT INTO visit_photos(visit_id,image,image_type) VALUES(?,?,?)", [vid, data, kind]);
    }
    let hidden = 0;
    if (!(shopFound && waterOk)) { // failed: if the shop was verified, customers stop seeing it
      hidden = await db.run("UPDATE suppliers SET verified = 0 WHERE id = ? AND verified = 1", [sid]);
    }
    return { vid, hidden };
  });
  return json({ id: vid, passed: !!(shopFound && waterOk), hidden: !!hidden, photos: photos.length }, 201);
});

route("GET", "/admin/suppliers/<int:sid>/visits", async (r) => {
  // Every visit to the shop, newest first, with who made it and how many photos it has.
  await auth(r, "admin");
  return json(await r.db.query(
    `SELECT v.id, v.visited, v.shop_found, v.water_ok, v.tds, v.wholesaler, v.notes,
       u.name admin, (SELECT COUNT(*) FROM visit_photos p WHERE p.visit_id = v.id) photos
     FROM shop_visits v LEFT JOIN users u ON u.id = v.by_admin WHERE v.supplier_id = ? ORDER BY v.id DESC`,
    [r.params.sid],
  ));
});

route("GET", "/admin/visits/<int:vid>/photos", async (r) => {
  // A visit's photos, as data: URLs that an <img> can show straight away.
  await auth(r, "admin");
  const rows = await r.db.query("SELECT image, image_type FROM visit_photos WHERE visit_id = ? ORDER BY id", [r.params.vid]);
  return json(rows.map((x) => `data:${x.image_type};base64,${base64(x.image)}`));
});
