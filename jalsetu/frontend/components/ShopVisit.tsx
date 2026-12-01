"use client";

import { useEffect, useState } from "react";
import { api, type AdminSupplier, type ShopVisit as Visit } from "@/lib/api";
import { dateText } from "@/lib/format";
import { shrinkImage } from "@/lib/image";
import { useApp } from "./AppProvider";
import Modal from "./Modal";

type YesNo = "yes" | "no" | "";
const MAX_PHOTOS = 3;

function Ask({ id, question, value, onChange }: { id: string; question: string; value: YesNo; onChange: (v: YesNo) => void }) {
  return (
    <div className="visit-q">
      <span className="wf-label" id={id}>{question}</span>
      <div className="seg" role="radiogroup" aria-labelledby={id}>
        {(["yes", "no"] as const).map((v) => (
          <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? "on" : ""} onClick={() => onChange(v)}>
            {v === "yes" ? "Yes" : "No"}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Admin: record a visit to a shop (is it there, did the water pass, TDS, wholesaler, notes, up to 3 photos), and
 *  look back at earlier visits. A shop can be verified once its latest visit passed (backend/visits.py). */
export default function ShopVisit({ s, onClose, onDone }: { s: AdminSupplier; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [found, setFound] = useState<YesNo>("");
  const [water, setWater] = useState<YesNo>("");
  const [wholesale, setWholesale] = useState<YesNo>("");
  const [tds, setTds] = useState("");
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [past, setPast] = useState<Visit[] | null>(null);
  const [opened, setOpened] = useState<Record<number, string[]>>({}); // photos shown, by visit id

  useEffect(() => {
    api<Visit[]>(`/admin/suppliers/${s.id}/visits`)
      .then(setPast)
      .catch((e) => setErr(e.message));
  }, [s.id]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    if (!found || !water || !wholesale) return setErr("Answer all three questions");
    if (files.length > MAX_PHOTOS) return setErr(`Add at most ${MAX_PHOTOS} photos`);
    setBusy(true);
    try {
      const form = new FormData();
      form.set("shop_found", found);
      form.set("water_ok", water);
      form.set("wholesaler", wholesale);
      form.set("tds", tds);
      form.set("notes", notes);
      for (const f of files) form.append("photos", await shrinkImage(f), "photo.jpg");
      const r = await api<{ passed: boolean; hidden: boolean }>(`/admin/suppliers/${s.id}/visits`, { method: "POST", form });
      toast(r.passed ? `Visit saved: ${s.business_name} passed`
        : r.hidden ? `Visit saved: ${s.business_name} failed and is now hidden from customers`
        : `Visit saved: ${s.business_name} didn't pass`);
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function showPhotos(id: number) {
    try {
      const photos = await api<string[]>(`/admin/visits/${id}/photos`);
      setOpened((o) => ({ ...o, [id]: photos }));
    } catch (e) {
      toast((e as Error).message);
    }
  }

  return (
    <Modal onClose={onClose} label={`Visit to ${s.business_name}`} wide>
      <div className="visit-modal">
        <h2 className="modal-title">Visit to {s.business_name}</h2>
        <p className="modal-note">
          {s.address || "No address given"} · owner {s.owner_name}, {s.contact}. Go there, check the shop is really at this
          address, test a sealed jar with a TDS meter, and see whether they sell wholesale.
        </p>

        <form className="visit-form glass" onSubmit={save}>
          <Ask id="vq-found" question="Was the shop there, at this address?" value={found} onChange={setFound} />
          <Ask id="vq-water" question="Did the water pass the quality check?" value={water} onChange={setWater} />
          <label className="wf-label" htmlFor="vq-tds">
            TDS meter reading in ppm <small>(optional; packaged drinking water should be at most 500)</small>
          </label>
          <input id="vq-tds" className="wf-input wf-input--sm" type="number" inputMode="numeric" min={0} max={5000} step={1}
            placeholder="e.g. 80" value={tds} onChange={(e) => setTds(e.target.value)} />
          <Ask id="vq-whole" question="Is it a wholesaler?" value={wholesale} onChange={setWholesale} />
          <label className="wf-label" htmlFor="vq-notes">Notes <small>(only admins see these)</small></label>
          <textarea id="vq-notes" className="wf-input wf-textarea" rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          <label className="wf-label" htmlFor="vq-photos">Photos <small>(up to {MAX_PHOTOS}: the shop, the jars, the meter)</small></label>
          <input id="vq-photos" className="aadhaar-file" type="file" accept="image/jpeg,image/png,image/webp" multiple
            onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
          {files.length > 0 && <p className="muted visit-files">{files.length} {files.length === 1 ? "photo" : "photos"} chosen</p>}
          {err && <p className="form-err" role="alert">{err}</p>}
          <div className="aadhaar-actions">
            <button type="submit" className="pill pill--navy" disabled={busy}>{busy ? "Saving…" : "Save visit"}</button>
          </div>
        </form>

        <h3 className="visit-h">Earlier visits</h3>
        {!past ? (
          <p className="muted">Loading…</p>
        ) : past.length === 0 ? (
          <p className="muted">None yet.</p>
        ) : (
          <ul className="visit-list">
            {past.map((v) => (
              <li key={v.id} className="glass">
                <p>
                  <b>{dateText(v.visited)}</b> by {v.admin ?? "an admin"}:{" "}
                  {v.shop_found ? "shop found" : <span className="bad">shop not found</span>} ·{" "}
                  {v.water_ok ? "water passed" : <span className="bad">water failed</span>}
                  {v.tds != null && ` · TDS ${v.tds} ppm`} · {v.wholesaler ? "wholesaler" : "not a wholesaler"}
                </p>
                {v.notes && <p className="muted">{v.notes}</p>}
                {v.photos > 0 && !opened[v.id] && (
                  <button type="button" className="link-btn" onClick={() => showPhotos(v.id)}>
                    Show {v.photos} {v.photos === 1 ? "photo" : "photos"}
                  </button>
                )}
                {opened[v.id] && (
                  <div className="visit-photos">
                    {opened[v.id].map((src, i) => (
                      <img key={i} src={src} alt={`Photo ${i + 1} from the visit on ${dateText(v.visited)}`} />
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
