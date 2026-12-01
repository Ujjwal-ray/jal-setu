// Razorpay's payment window ("Checkout"). Its script is loaded from Razorpay only when someone presses Pay.

type Success = { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string };
type Checkout = { open: () => void; on: (event: string, handler: (r: unknown) => void) => void };

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => Checkout;
  }
}

const SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";

function load(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((done, failed) => {
    const s = document.createElement("script");
    s.src = SCRIPT;
    s.onload = () => done();
    s.onerror = () => failed(new Error("Couldn't load the payment window. Check your connection and try again"));
    document.body.appendChild(s);
  });
}

/** Open Razorpay's window for a payment JalSetu already started (/orders/:id/pay), showing UPI only.
 *  Resolves with Razorpay's proof of payment, or null if the customer closed the window. */
export async function razorpayPay(p: { key: string; order_id: string; amount_paise: number; shop: string; name: string; phone: string }) {
  await load();
  return new Promise<Success | null>((done, failed) => {
    // A failed try leaves Razorpay's window open so the customer can try again, so it mustn't end things here: a
    // later try that succeeds still reaches `handler`. Only closing the window after a failure counts as failed.
    let triedAndFailed = false;
    const checkout = new window.Razorpay!({
      key: p.key,
      order_id: p.order_id,
      amount: p.amount_paise,
      currency: "INR",
      name: "JalSetu",
      description: `Water jars from ${p.shop}`,
      prefill: { name: p.name, contact: p.phone },
      theme: { color: "#0c3a84" },
      config: { display: { blocks: { upi: { name: "Pay by UPI", instruments: [{ method: "upi" }] } }, sequence: ["block.upi"], preferences: { show_default_blocks: false } } },
      // The window closes by itself after 15 minutes. The server sets aside the fees a payment keeps back for an hour
      // (backend/payments.py RESERVE_SECONDS), so a payment can't go through after that and keep them back twice.
      timeout: 15 * 60,
      handler: (r: Success) => done(r),
      modal: {
        ondismiss: () =>
          triedAndFailed
            ? failed(new Error("The payment didn't go through. Try again, or pay in cash. If money left your account, your bank returns it"))
            : done(null),
      },
    });
    checkout.on("payment.failed", () => {
      triedAndFailed = true;
    });
    checkout.open();
  });
}
