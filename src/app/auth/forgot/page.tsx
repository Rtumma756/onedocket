"use client";
// Forgot password — honest fallback until a mail provider is
// connected: "Ask the firm to reset your password." (UAT R18)
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Button, Card, Field, Input } from "@/components/ui/primitives";
import { SecurCaseLogo } from "@/components/ui/logo";

export default function ForgotPage() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch("/api/auth/password-reset", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "request", email }),
      });
      const data = await res.json().catch(() => ({}));
      setMessage(data.message || "If that email is registered, a reset link is on its way.");
    } catch {
      setMessage("Could not reach the server. Ask the firm to reset your password.");
    } finally { setBusy(false); }
  }
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <SecurCaseLogo className="justify-center" />
        </div>
        <Card>
          <h1 className="text-[24px]">Forgot your password?</h1>
          {message ? (
            <p className="mt-2 text-[15px] text-[#5b6577]">{message}</p>
          ) : (
            <form onSubmit={onSubmit} noValidate>
              <Field label="Email" htmlFor="email"><Input id="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
              <Button type="submit" disabled={busy} className="w-full">{busy ? "Sending…" : "Send a reset link"}</Button>
            </form>
          )}
          <p className="mt-4 text-center text-[13px] text-[#5b6577]"><Link href="/auth/signin">← Back to sign in</Link></p>
        </Card>
      </div>
    </div>
  );
}
