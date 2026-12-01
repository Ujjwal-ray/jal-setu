// What an admin checked when they verified a shop, and noticing when the seller changes it afterwards (was
// backend/rechecks.py).
//
// When an admin verifies a shop (admin.ts), JalSetu keeps a copy of the details they checked: the shop's name, address,
// map pin and contact phone, and the UPI ID and QR code customers pay with. If the seller later changes any of these,
// the shop goes back to "awaiting verification", and customers stop seeing it and its QR code until an admin checks it
// again. Small corrections don't count: the pin may move up to MOVE_KM (200 m) from where it was checked, and the name
// and address are compared ignoring capitals, spaces and punctuation. Changes are always measured from the checked copy,
// never from the last save, so many small moves can't add up to a big one. A pin moved further means the admin's visit
// was to another place, so they must visit again before verifying (needsNewVisit).
import type { Db, Row } from "./db.ts";
import { km, now, pyRepr, sha256 } from "./util.ts";

const MOVE_KM = 0.2;

/** A fingerprint of a QR picture: the same picture always gives the same one, any other picture a different one. */
export async function qrHash(data: Uint8Array | null): Promise<string | null> {
  return data && data.length ? await sha256(data) : null;
}

/** Only the letters, vowel signs and digits, in lower case, in any script: "Aqua-Pure " matches "aqua pure", but a
 *  real change of wording in Bengali or Hindi still counts. Vowel signs such as া and ু are "marks", so they're kept. */
function bare(s: string | null): string {
  return (s || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

const same = (a: string | null, b: string | null) => bare(a) === bare(b);
const digits = (phone: string | null) => (phone || "").replace(/[^0-9]/g, "").slice(-10);

/** A fingerprint of everything an admin checks before verifying: the shop's name, address, map pin and contact phone,
 *  and the UPI ID and QR code. The admin page gets it with the list of shops and sends it back with Verify, so a shop
 *  is verified only if nothing changed after the admin looked (see admin.ts verify). */
export async function signature(db: Db, sid: number): Promise<string | null> {
  const shop = await db.one("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", [sid]);
  if (!shop) return null;
  // every UPI save sets `updated`, so it stands in for the QR picture without reading and hashing it each time
  const upi = await db.one("SELECT upi_id, updated FROM seller_upi WHERE supplier_id = ?", [sid]) ??
    { upi_id: null, updated: null };
  const parts = [shop.business_name, shop.lat, shop.lng, shop.address, shop.contact, upi.upi_id, upi.updated];
  return (await sha256(JSON.stringify(parts))).slice(0, 24);
}

function checked(db: Db, sid: number): Promise<Row | null> {
  return db.one("SELECT * FROM checked_details WHERE supplier_id = ?", [sid]);
}

/** What the seller changed since an admin last checked the shop, in words, e.g.
 *  ["name: 'Aqua Pure' -> 'Aqua Pure Plus'", "map pin moved 3.2 km", "new UPI QR code"]. Empty when nothing changed,
 *  or when no admin has checked the shop yet. */
export async function changes(db: Db, sid: number): Promise<string[]> {
  const snap = await checked(db, sid);
  if (!snap) return [];
  const shop = (await db.one("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", [sid]))!;
  const upi = await db.one("SELECT upi_id, qr FROM seller_upi WHERE supplier_id = ?", [sid]);
  const found: string[] = [];
  // the number customers call and WhatsApp: someone with a stolen password could put their own there
  if (snap.contact !== null && digits(snap.contact) !== digits(shop.contact)) {
    found.push(`contact phone: ${snap.contact} -> ${shop.contact || "(none)"}`);
  }
  if (!same(snap.business_name, shop.business_name)) {
    found.push(`name: ${pyRepr(snap.business_name)} -> ${pyRepr(shop.business_name)}`);
  }
  const moved = km(snap.lat, snap.lng, shop.lat, shop.lng);
  if (moved > MOVE_KM) found.push(moved >= 1 ? `map pin moved ${moved.toFixed(1)} km` : `map pin moved ${(moved * 1000).toFixed(0)} m`);
  if (!same(snap.address, shop.address)) {
    found.push(`address: ${pyRepr(snap.address || "(none)")} -> ${pyRepr(shop.address || "(none)")}`);
  }
  if (upi && (upi.upi_id || "").toLowerCase() !== (snap.upi_id || "").toLowerCase()) {
    found.push(`UPI ID: ${snap.upi_id || "(none)"} -> ${upi.upi_id}`);
  }
  if (upi && await qrHash(upi.qr) !== snap.qr_hash) found.push("new UPI QR code");
  return found;
}

/** After a seller saves their listing (pinWas: the [lat, lng] before) or their UPI details. Call it inside the save's
 *  transaction. Notes when the pin was moved away from where it was checked, and if the shop is verified and something
 *  an admin checked has changed, hides it until an admin checks it again. Returns the changes. */
export async function afterSellerSave(db: Db, sid: number, pinWas?: [number, number]): Promise<string[]> {
  const snap = await checked(db, sid);
  if (!snap) return []; // no admin has verified this shop yet: they will check everything before they do
  const shop = (await db.one("SELECT lat, lng, verified FROM suppliers WHERE id = ?", [sid]))!;
  if (pinWas && (pinWas[0] !== shop.lat || pinWas[1] !== shop.lng) && km(snap.lat, snap.lng, shop.lat, shop.lng) > MOVE_KM) {
    await db.run("UPDATE checked_details SET moved = ? WHERE supplier_id = ?", [now(), sid]);
  }
  if (!shop.verified) return [];
  const found = await changes(db, sid);
  if (found.length) await db.run("UPDATE suppliers SET verified = 0 WHERE id = ?", [sid]);
  return found;
}

/** How far (km) the pin is from where it was checked, when the shop must be visited again before it's verified: more
 *  than MOVE_KM away, and no visit since the pin was last moved. null when no new visit is needed. */
export async function needsNewVisit(db: Db, sid: number): Promise<number | null> {
  const snap = await checked(db, sid);
  if (!snap) return null;
  const shop = (await db.one("SELECT lat, lng FROM suppliers WHERE id = ?", [sid]))!;
  const moved = km(snap.lat, snap.lng, shop.lat, shop.lng);
  if (moved <= MOVE_KM) return null;
  const visit = await db.one("SELECT visited FROM shop_visits WHERE supplier_id = ? ORDER BY id DESC", [sid]);
  return visit && visit.visited > (snap.moved || snap.checked) ? null : moved;
}

/** An admin just verified the shop: keep what they checked. Call it inside the verify's transaction. */
export async function remember(db: Db, sid: number, adminId: number) {
  const shop = (await db.one("SELECT business_name, lat, lng, address, contact FROM suppliers WHERE id = ?", [sid]))!;
  const upi = await db.one("SELECT upi_id, qr FROM seller_upi WHERE supplier_id = ?", [sid]) ?? { upi_id: null, qr: null };
  await db.run(
    `INSERT INTO checked_details(supplier_id, business_name, lat, lng, address, contact, upi_id, qr_hash, checked,
       checked_by, moved) VALUES(?,?,?,?,?,?,?,?,?,?,NULL)
     ON CONFLICT(supplier_id) DO UPDATE SET business_name = excluded.business_name, lat = excluded.lat,
       lng = excluded.lng, address = excluded.address, contact = excluded.contact, upi_id = excluded.upi_id,
       qr_hash = excluded.qr_hash, checked = excluded.checked, checked_by = excluded.checked_by, moved = NULL`,
    [sid, shop.business_name, shop.lat, shop.lng, shop.address, shop.contact, upi.upi_id, await qrHash(upi.qr), now(), adminId],
  );
}
