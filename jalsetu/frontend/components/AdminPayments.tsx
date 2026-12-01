"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AdminPayments as Data } from "@/lib/api";
import { rupee, when } from "@/lib/format";
import { useApp } from "./AppProvider";

type Row = Data["suppliers"][number];

const MODE: Record<string, string> = {
  off: "Razorpay is off, so customers pay sellers directly (UPI or cash)",
  demo: "Razorpay is in pretend mode (no money moves)",
  razorpay: "Razorpay is on",
};

/** Admin → Payments: JalSetu's commission, what each seller owes from orders paid to them directly (cash or UPI to
 *  their own QR), recording what they pay, Razorpay payout accounts, and the latest Razorpay payments. */
export default function AdminPayments({ refresh = 0 }: { refresh?: number }) {
  const { toast } = useApp();
  const [data, setData] = useState<Data | null>(null);
  const [settling, setSettling] = useState<Row | null>(null);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [account, setAccount] = useState<{ id: number; value: string } | null>(null);
  const [busy, setBusy] = useState(false); // a payment is being recorded: a double-click mustn't record it twice

  // quiet: a failed refresh stays silent, because the admin page already shows a red bar when the server is down
  const load = useCallback((quiet = false) => {
    api<Data>("/admin/payments").then(setData).catch((e) => {
      if (!quiet) toast(e.message);
    });
  }, [toast]);
  // `refresh` changes with the admin page's 30-second refresh and its "Refresh now", so these figures keep up too
  const first = useRef(true);
  useEffect(() => {
    load(!first.current);
    first.current = false;
  }, [load, refresh]);

  async function settle(e: React.FormEvent) {
    e.preventDefault();
    if (!settling || busy) return;
    setBusy(true);
    try {
      await api(`/admin/suppliers/${settling.id}/settlements`, { method: "POST", body: { amount, note } });
      toast(`Recorded ${rupee(Number(amount))} from ${settling.business_name}`);
      setSettling(null);
      load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function saveAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!account) return;
    try {
      await api(`/admin/suppliers/${account.id}/payout-account`, { method: "POST", body: { account: account.value.trim() } });
      toast("Razorpay account saved");
      setAccount(null);
      load();
    } catch (e) {
      toast((e as Error).message);
    }
  }

  if (!data) return <p className="muted center">Loading…</p>;
  const razorpay = data.mode === "razorpay";
  return (
    <>
      <p className="admin-sum">
        JalSetu earns {rupee(data.fee_per_jar)} a jar, added to each customer&apos;s bill. Commission earned so far:{" "}
        <b>{rupee(data.fees_earned)}</b>. {MODE[data.mode] ?? data.mode}. A delivered order that isn&apos;t paid online
        within 2 days counts as paid to the seller, so its commission is owed even if they never tap <i>Cash received</i>.
        To let a seller off one whose customer didn&apos;t pay, use <i>Record payment</i> with a note.
      </p>
      <div className="table-wrap glass">
        <table className="admin-table">
          <thead>
            <tr>
              <th>Seller</th>
              <th>Paid to the seller</th>
              <th>Paid through Razorpay</th>
              <th className="num">Commission owed</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.suppliers.map((s) => (
              <tr key={s.id}>
                <td>
                  <b>{s.business_name}</b>
                  <small>{s.upi_id ? `UPI ${s.upi_id}` : "No UPI details yet"}</small>
                  {razorpay && (
                    account?.id === s.id ? (
                      <form className="pay-inline" onSubmit={saveAccount}>
                        <input className="wf-input wf-input--sm" placeholder="acc_…" value={account.value}
                          onChange={(e) => setAccount({ id: s.id, value: e.target.value })} aria-label="Razorpay linked account ID" />
                        <button className="pill pill--navy" type="submit">Save</button>
                      </form>
                    ) : (
                      <small>
                        Razorpay: {s.payout_account ?? "no account"}{" "}
                        <button className="link-btn" type="button" onClick={() => setAccount({ id: s.id, value: s.payout_account ?? "" })}>change</button>
                      </small>
                    )
                  )}
                </td>
                <td>
                  {s.cash_count} cash · {s.qr_count} UPI
                  {s.unmarked_count > 0 && ` · ${s.unmarked_count} never marked paid`}
                  <small>commission on these: {rupee(s.cash_fees + s.unmarked_fees)}</small>
                  {s.stuck_count > 0 && (
                    <small className="bad">
                      {s.stuck_count} {s.stuck_count === 1 ? "order" : "orders"} accepted or sent out over 2 days ago and never
                      finished: call the {s.stuck_count === 1 ? "customer" : "customers"} to check they got their jars
                    </small>
                  )}
                </td>
                <td>
                  {s.online_count ? `${s.online_count} · ${rupee(s.online_amount)}` : "–"}
                  {s.online_count > 0 && <small>{rupee(s.sent_to_supplier)} sent on to the seller</small>}
                </td>
                <td className="num">
                  <span className={s.owed > 0 ? "bad" : undefined}>{rupee(s.owed)}</span>
                  {(s.recovered > 0 || s.settled > 0) && <small>{rupee(s.recovered)} kept back · {rupee(s.settled)} paid</small>}
                </td>
                <td>
                  {s.owed > 0 && (
                    <button className="pill pill--ghost" onClick={() => { setSettling(s); setAmount(String(s.owed)); setNote(""); }}>
                      Record payment
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {settling && (
        <form className="reset-help glass pay-settle" onSubmit={settle}>
          <p>
            <b>{settling.business_name}</b> owes {rupee(settling.owed)}. How much did they pay JalSetu?
          </p>
          <div className="reset-help-row">
            <input className="wf-input wf-input--sm" type="number" min={0.01} max={settling.owed} step="any" value={amount}
              onChange={(e) => setAmount(e.target.value)} aria-label="Amount paid in rupees" required />
            <input className="wf-input" placeholder="Note, e.g. UPI ref 4123…" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
            <button className="pill pill--navy" type="submit" disabled={busy}>{busy ? "Recording…" : "Record"}</button>
            <button className="pill pill--ghost" type="button" onClick={() => setSettling(null)}>Cancel</button>
          </div>
        </form>
      )}

      <h2 className="admin-h">Latest Razorpay payments</h2>
      {data.recent.length === 0 ? (
        <div className="gate glass"><p>No online payments through Razorpay yet.</p></div>
      ) : (
        <div className="table-wrap glass">
          <table className="admin-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Request</th>
                <th className="num">Paid</th>
                <th className="num">To the seller</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.recent.map((p) => (
                <tr key={p.id}>
                  <td>{when(p.paid_at ?? p.created)}<small>{p.provider_payment_id}</small></td>
                  <td>#{p.order_id} · {p.customer}<small>{p.business_name}</small></td>
                  <td className="num money">{rupee(p.amount)}</td>
                  <td className="num">{rupee(p.supplier_amount)}{p.fee_recovered > 0 && <small>{rupee(p.fee_recovered)} commission kept back</small>}</td>
                  <td>
                    {p.status === "duplicate" ? (
                      <span className="status-pill status-pill--bad">Paid twice: refund it in Razorpay</span>
                    ) : (
                      <span className="status-pill status-pill--ok">Paid</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
