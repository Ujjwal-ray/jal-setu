"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type MyPayments, type MyUpi } from "@/lib/api";
import { rupee, when } from "@/lib/format";
import { shrinkImage } from "@/lib/image";
import { useApp } from "./AppProvider";
import { Icon } from "./Icons";

/** On the supplier dashboard: the seller's UPI ID and QR code ("scanner"), which customers pay them with while the
 *  shop is open (backend/upi.py), and the JalSetu commission they owe from orders paid to them directly. */
export default function SellerUpi({ verified, onHidden, paidKey }: {
  verified: boolean;
  onHidden: () => void;
  /** changes whenever an order is paid or delivered, so "You owe JalSetu" is fetched again */
  paidKey: string;
}) {
  const { toast } = useApp();
  const [upi, setUpi] = useState<MyUpi | null | undefined>(undefined); // undefined while loading
  const [money, setMoney] = useState<MyPayments | null>(null);
  const [editing, setEditing] = useState(false);
  const [upiId, setUpiId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(() => {
    api<MyUpi | null>("/my-upi").then((u) => {
      setUpi(u);
      setUpiId(u?.upi_id ?? "");
    }).catch((e) => toast(e.message));
  }, [toast]);
  useEffect(load, [load]);

  // what the seller owes: again each time an order is paid or delivered (Cash received / UPI received)
  useEffect(() => {
    api<MyPayments | null>("/my-payments").then(setMoney).catch(() => {});
  }, [paidKey]);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => {
      URL.revokeObjectURL(url);
      setPreview(null);
    };
  }, [file]);

  // Cancel forgets everything typed or chosen, so a later save can't send a QR picture the seller gave up on
  function cancel() {
    setEditing(false);
    setErr("");
    setFile(null);
    setPassword("");
    setUpiId(upi?.upi_id ?? "");
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const form = new FormData();
      form.set("upi_id", upiId.trim());
      form.set("password", password);
      if (file) form.set("qr", await shrinkImage(file), "qr.jpg");
      const saved = await api<MyUpi>("/my-upi", { method: "POST", form });
      setUpi(saved);
      setEditing(false);
      setFile(null);
      setPassword("");
      if (saved.hidden_for?.length) {
        toast("Saved. Your shop is hidden until an admin checks your new UPI details");
        onHidden(); // the dashboard shows the shop as waiting for an admin
      } else {
        toast("Payment details saved");
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (upi === undefined) return null;
  const showForm = !upi || editing;
  return (
    <section className="dash-note glass" aria-labelledby="upi-title">
      <h2 id="upi-title" className="dash-h">
        Payment details{" "}
        {upi ? <span className="verified"><Icon.check width={16} height={16} /> UPI ready</span> : <span className="status-pill status-pill--wait">Needed</span>}
      </h2>
      {upi && !editing && (
        <div className="upi-mine">
          <img className="upi-thumb" src={upi.qr} alt="Your UPI QR code" />
          <div>
            <p>
              Customers pay you by UPI at <b>{upi.upi_id}</b>, by scanning this QR code. They only see it while your shop is open.
              When the money arrives, tap <b>UPI received</b> on their request.
            </p>
            <p className="muted">Last changed {when(upi.updated)}</p>
            <button type="button" className="link-btn" onClick={() => setEditing(true)}>Change UPI ID or QR code</button>
          </div>
        </div>
      )}
      {showForm && (
        <form className="aadhaar-form" onSubmit={save}>
          {upi && verified && (
            <p className="upi-owed">
              An admin checked your UPI ID and QR code when they verified your shop. If you change either, customers won&apos;t
              see your shop until an admin checks the new ones.
            </p>
          )}
          {!upi && (
            <p>
              Add your UPI ID and your UPI QR code (the &quot;scanner&quot; customers scan with GPay, PhonePe or Paytm). Customers
              pay you with them after their jars arrive. Your shop can&apos;t be verified without them.
            </p>
          )}
          <label className="wf-label" htmlFor="upi-id">UPI ID <small>(shown in your UPI app, like name@okhdfcbank)</small></label>
          <input id="upi-id" className="wf-input" value={upiId} onChange={(e) => setUpiId(e.target.value)} autoComplete="off" required />
          <label className="wf-label" htmlFor="upi-qr">
            Picture of your UPI QR code {upi && <small>(leave empty to keep the current one)</small>}
          </label>
          <input id="upi-qr" className="aadhaar-file" type="file" accept="image/jpeg,image/png,image/webp"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)} required={!upi} />
          {preview && <img className="aadhaar-preview" src={preview} alt="The QR code you chose" />}
          <label className="wf-label" htmlFor="upi-pass">Your password <small>(these decide where customers&apos; money goes)</small></label>
          <input id="upi-pass" className="wf-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          {err && <p className="form-err" role="alert">{err}</p>}
          <div className="aadhaar-actions">
            <button type="submit" className="pill pill--navy" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
            {upi && <button type="button" className="pill pill--ghost" onClick={cancel}>Cancel</button>}
          </div>
        </form>
      )}
      {money && money.owed > 0 && (
        <p className="upi-owed">
          You owe JalSetu <b>{rupee(money.owed)}</b> commission ({rupee(money.fee_per_jar)} a jar on orders paid to you in cash or by UPI,
          and on delivered orders not paid online within 2 days, even if you didn&apos;t tap <b>Cash received</b>).
          Pay it to JalSetu; the admin records it here.
        </p>
      )}
    </section>
  );
}
