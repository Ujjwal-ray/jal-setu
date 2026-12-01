"use client";

import { useState } from "react";
import { api, type Order, type PayStart, type PayToSeller } from "@/lib/api";
import { rupee } from "@/lib/format";
import { razorpayPay } from "@/lib/razorpay";
import { useApp } from "./AppProvider";
import Modal from "./Modal";

const PAID_BY: Record<NonNullable<Order["payment_method"]>, string> = { upi: "Paid online", qr: "Paid by UPI", cash: "Paid in cash" };

/** The seller's QR code and UPI ID, with a button that opens a UPI app on a phone (backend/upi.py). */
function UpiModal({ p, onClose, onPaid, busy }: { p: PayToSeller; onClose: () => void; onPaid: () => void; busy: boolean }) {
  const { toast } = useApp();
  const copy = () =>
    navigator.clipboard
      .writeText(p.upi_id)
      .then(() => toast("UPI ID copied"))
      .catch(() => toast("Couldn't copy. Type it in your UPI app"));
  return (
    <Modal onClose={onClose} label={`Pay ${p.business_name} by UPI`}>
      <div className="upi-pay">
        <h2 className="modal-title">Pay {p.business_name}</h2>
        <p className="upi-amount">{rupee(p.amount)}</p>
        <img className="upi-qr" src={p.qr} alt={`UPI QR code of ${p.business_name}`} />
        <p className="muted">Scan with GPay, PhonePe, Paytm or any UPI app, and pay exactly {rupee(p.amount)}.</p>
        <a className="pill pill--navy upi-app" href={p.link}>Open my UPI app</a>
        <p className="muted upi-small">On a phone, this opens your UPI app with the shop and amount filled in.</p>
        <p className="upi-id">
          UPI ID <b>{p.upi_id}</b>{" "}
          <button type="button" className="link-btn" onClick={copy}>Copy</button>
        </p>
        <button className="pill pill--ok" onClick={onPaid} disabled={busy}>I&apos;ve paid {rupee(p.amount)}</button>
        <p className="upi-small">
          The money goes straight to the shop. Tap <b>I&apos;ve paid</b> once your UPI app says it went through, so you
          aren&apos;t asked to pay again. The shop then confirms it, and this page updates by itself.
        </p>
      </div>
    </Modal>
  );
}

/** Demo mode only (JALSETU_PAYMENTS=demo): a pretend online payment, so the whole flow can be tried. No money moves. */
function DemoModal({ p, onClose, onPaid }: { p: PayStart; onClose: () => void; onPaid: () => void }) {
  return (
    <Modal onClose={onClose} label="Pretend payment">
      <div className="upi-pay">
        <h2 className="modal-title">Pretend payment</h2>
        <p className="upi-amount">{rupee(p.amount)}</p>
        <p className="muted">
          Test mode: no money moves. With Razorpay switched on, {rupee(p.supplier_amount)} would go to {p.business_name} and the rest to JalSetu.
        </p>
        <button className="pill pill--ok" onClick={onPaid}>Pay {rupee(p.amount)} (pretend)</button>
      </div>
    </Modal>
  );
}

/** On My requests, for one order: "I've received my jars", then paying by UPI to the seller (only while their
 *  shop is open), online through Razorpay, or in cash. */
export default function PayOrder({ o, onChange }: { o: Order; onChange: () => void }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  const [upi, setUpi] = useState<PayToSeller | null>(null);
  const [demo, setDemo] = useState<PayStart | null>(null);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    try {
      await task();
    } catch (e) {
      toast((e as Error).message);
      onChange(); // the shop may have closed, or the request been paid, meanwhile
    } finally {
      setBusy(false);
    }
  }

  const received = () =>
    run(async () => {
      await api(`/orders/${o.id}/received`, { method: "POST" });
      toast("Thanks! Now you can pay");
      onChange();
    });

  const openUpi = () => run(async () => setUpi(await api<PayToSeller>(`/orders/${o.id}/pay-to-seller`)));

  const confirm = async (p: PayStart, payment_id: string, signature?: string) => {
    await api(`/orders/${o.id}/pay/verify`, { method: "POST", body: { provider_order_id: p.provider_order_id, payment_id, signature } });
    toast("Paid. Thank you!");
    onChange();
  };

  // the customer paid the shop directly: say so, and every other way to pay closes until the shop confirms
  const sayPaid = (how: "cash" | "qr") =>
    run(async () => {
      await api(`/orders/${o.id}/i-paid`, { method: "POST", body: { method: how } });
      setUpi(null);
      toast(`Thanks! ${o.business_name} will confirm they got it`);
      onChange();
    });

  const unsayPaid = () =>
    run(async () => {
      await api(`/orders/${o.id}/i-paid`, { method: "DELETE" });
      toast("OK. You can pay now");
      onChange();
    });

  const payOnline = () =>
    window.confirm(`Pay ${rupee(o.to_pay)} online now? Only do this if you haven't already paid ${o.business_name} in cash or by UPI.`) &&
    run(async () => {
      const p = await api<PayStart>(`/orders/${o.id}/pay`, { method: "POST" });
      if (p.provider === "demo") return setDemo(p);
      const r = await razorpayPay({ key: p.key!, order_id: p.provider_order_id, amount_paise: p.amount_paise, shop: p.business_name, name: p.name, phone: p.phone });
      if (r) await confirm(p, r.razorpay_payment_id, r.razorpay_signature);
    });

  if (o.payment_status === null) return null; // requests from before JalSetu took payments
  if (o.payment_status === "paid") return <span className="status-pill status-pill--ok">{PAID_BY[o.payment_method ?? "cash"]}</span>;
  if (!o.received_at) {
    if (o.status !== "out_for_delivery" && o.status !== "delivered") return null;
    return (
      <label className="tick">
        <input type="checkbox" checked={false} disabled={busy} onChange={received} />
        <span>I&apos;ve received my jars</span>
      </label>
    );
  }
  if (o.customer_paid) {
    return (
      <>
        <span className="status-pill status-pill--wait">
          You paid {o.customer_paid === "cash" ? "in cash" : "by UPI"} · waiting for the shop to confirm
        </span>
        <button className="link-btn" onClick={unsayPaid} disabled={busy}>I haven&apos;t paid yet</button>
      </>
    );
  }
  return (
    <>
      {o.claim_rejected_at && (
        <span className="pay-note pay-note--warn">
          {o.business_name} says your payment didn&apos;t arrive. Check your UPI app or call them before you pay again.
        </span>
      )}
      {o.seller_upi && o.shop_verified &&
        (o.shop_open ? (
          <button className="pill pill--navy" onClick={openUpi} disabled={busy}>Pay {rupee(o.to_pay)} by UPI</button>
        ) : (
          <span className="pay-note">The shop is closed now: UPI payment opens when it opens</span>
        ))}
      {o.can_pay_online && <button className="pill pill--ghost" onClick={payOnline} disabled={busy}>Pay online</button>}
      <button className="pill pill--ghost" onClick={() => sayPaid("cash")} disabled={busy}>I paid {rupee(o.to_pay)} in cash</button>
      {upi && <UpiModal p={upi} onClose={() => setUpi(null)} onPaid={() => sayPaid("qr")} busy={busy} />}
      {demo && (
        <DemoModal
          p={demo}
          onClose={() => setDemo(null)}
          onPaid={() => run(async () => {
            await confirm(demo, "demo_" + Math.random().toString(36).slice(2, 10));
            setDemo(null);
          })}
        />
      )}
    </>
  );
}
