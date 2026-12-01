"use client";

import { useState } from "react";
import { api, type User } from "@/lib/api";
import ForgotPassword from "./ForgotPassword";
import Modal from "./Modal";
import RoundButton from "./RoundButton";
import SignupCode from "./SignupCode";

/** What /register answers: a code was emailed (sign-up step 1; sent_to is the address half hidden), or, with email
 *  checks switched off, the new account. */
type RegisterReply = { token?: string; user?: User; delivery?: "email" | "console"; sent_to?: string };

export type AuthRequest = { phone?: string; message?: string; register?: boolean; onDone?: (u: User) => void };

/** The site is open on this same computer (npm run dev), not online. The demo logins are only shown then. The admin's
 *  password is never shown: a new database gets a random one, printed in the backend's terminal (backend/db.py). */
const onOwnComputer = () =>
  typeof window !== "undefined" && ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);

export default function AuthModal({
  req,
  onClose,
  onDone,
}: {
  req: AuthRequest;
  onClose: () => void;
  onDone: (token: string, user: User) => void;
}) {
  const [register, setRegister] = useState(!!req.register);
  const [forgot, setForgot] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState<"user" | "supplier">("user");
  const [jarPrice, setJarPrice] = useState(""); // suppliers only: every shop sets its own price
  const [phone, setPhone] = useState(req.phone || "");
  const [email, setEmail] = useState(""); // sign-up only: where the 6-digit codes are sent
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // sign-up waiting for the emailed code
  const [verify, setVerify] = useState<{ testMode: boolean; sentTo: string } | null>(null);

  /** Sign-up step 1, and "Send a new code": the server emails a code, and the box moves on to asking for it. */
  async function startSignup() {
    const j = await api<RegisterReply>("/register", {
      method: "POST",
      body: { name, role, phone: phone.trim(), email: email.trim(), password, ...(role === "supplier" ? { jar_price: jarPrice } : {}) },
    });
    if (j.token && j.user) onDone(j.token, j.user); // email checks are switched off on the server
    else setVerify({ testMode: j.delivery === "console", sentTo: j.sent_to || email.trim() });
  }

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    setErr("");
    setBusy(true);
    try {
      if (register) {
        await startSignup();
      } else {
        const j = await api<{ token: string; user: User }>("/login", { method: "POST", body: { phone: phone.trim(), password } });
        onDone(j.token, j.user);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} variant="water" label={forgot ? "Reset password" : verify ? "Verify phone" : register ? "Create account" : "Sign in"}>
      {forgot ? (
        <ForgotPassword phone={phone} onBack={() => setForgot(false)} onDone={onDone} />
      ) : verify ? (
        <SignupCode
          phone={phone.trim()}
          sentTo={verify.sentTo}
          password={password}
          testMode={verify.testMode}
          onResend={startSignup}
          onBack={() => setVerify(null)}
          onDone={onDone}
        />
      ) : (
        <form className="water-form water-form--modal" onSubmit={submit}>
          <h2 className="modal-title">{register ? "Create your account" : "Sign in to JalSetu"}</h2>
          {req.message && <p className="modal-note">{req.message}</p>}
          {register && (
            <>
              <label className="wf-label" htmlFor="a-name">Your name</label>
              <input id="a-name" className="wf-input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required />
              <span className="wf-label">I am a</span>
              <div className="seg" role="radiogroup" aria-label="Account type">
                <button type="button" role="radio" aria-checked={role === "user"} className={role === "user" ? "on" : ""} onClick={() => setRole("user")}>
                  Customer
                </button>
                <button type="button" role="radio" aria-checked={role === "supplier"} className={role === "supplier" ? "on" : ""} onClick={() => setRole("supplier")}>
                  Supplier
                </button>
              </div>
              {role === "supplier" && (
                <>
                  <label className="wf-label" htmlFor="a-price">Your price for one 20 L jar (₹)</label>
                  <input id="a-price" className="wf-input" type="number" inputMode="numeric" min={1} max={1000} step="any"
                    placeholder="e.g. 40" value={jarPrice} onChange={(e) => setJarPrice(e.target.value)} required />
                </>
              )}
            </>
          )}
          <label className="wf-label" htmlFor="a-phone">Phone number{register && <small> (you sign in with it)</small>}</label>
          <input id="a-phone" className="wf-input" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="username" placeholder="10-digit mobile" required />
          {register && (
            <>
              <label className="wf-label" htmlFor="a-email">Email <small>(we send your 6-digit codes here)</small></label>
              <input id="a-email" className="wf-input" type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                autoComplete="email" inputMode="email" placeholder="name@gmail.com" required />
            </>
          )}
          <label className="wf-label" htmlFor="a-pass">Password</label>
          <input id="a-pass" className="wf-input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={register ? "new-password" : "current-password"} required />
          {err && <p className="form-err" role="alert">{err}</p>}
          <div className="wf-actions">
            <RoundButton type="submit" disabled={busy} size="md">
              {busy ? "…" : register ? "Create" : "Sign in"}
            </RoundButton>
          </div>
          {!register && (
            <button type="button" className="link-btn" onClick={() => { setErr(""); setForgot(true); }}>
              Forgot password?
            </button>
          )}
          <button type="button" className="link-btn" onClick={() => setRegister(!register)}>
            {register ? "I already have an account" : "New here? Create an account"}
          </button>
          {!register && onOwnComputer() && (
            <p className="demo-hint">
              Demo logins (shown only on your own computer): customer <b>9000000001</b> / demo123 · supplier <b>9000000100</b> / supplier123
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
