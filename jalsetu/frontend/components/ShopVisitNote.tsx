import type { Supplier } from "@/lib/api";
import { dateText, visitPassed, waterText } from "@/lib/format";

/** On the supplier dashboard until the shop is verified: the admin's visit, coming or done (backend/visits.py). */
export default function ShopVisitNote({ s }: { s: Supplier }) {
  if (s.verified) return null;
  const passed = visitPassed(s);
  return (
    <section className="dash-note glass" aria-labelledby="visit-title">
      <h2 id="visit-title" className="dash-h">
        Shop visit{" "}
        {!s.visited ? (
          <span className="status-pill status-pill--wait">Coming</span>
        ) : passed ? (
          <span className="status-pill status-pill--ok">Passed</span>
        ) : (
          <span className="status-pill status-pill--bad">Didn&apos;t pass</span>
        )}
      </h2>
      {!s.visited ? (
        <p>
          A JalSetu admin will come to your shop to check that it&apos;s there and to test your water with a TDS meter. Keep a
          sealed jar ready. They may call you on {s.contact} first.
        </p>
      ) : passed ? (
        <p>Your shop was visited on {dateText(s.visited)}: {waterText(s)}. Once your Aadhaar is checked too, an admin can verify your shop.</p>
      ) : (
        <p>
          The visit on {dateText(s.visited)} didn&apos;t pass:{" "}
          {s.shop_found ? `the water didn't pass the quality check${s.tds != null ? ` (TDS ${s.tds} ppm)` : ""}` : "your shop couldn't be found at the address in your listing"}.
          JalSetu will contact you to arrange another visit.
        </p>
      )}
    </section>
  );
}
