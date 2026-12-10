"use client";
// Set a new password from a reset link (single-use, 1-hour token).
import { Suspense, useState, type FormEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Button, Card, Field, Input } from "@/components/ui/primitives";
import { SecurCaseLogo } from "@/components/ui/logo";

export default function ResetPage() {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4"><p className="text-[15px] text-[#5b6577]">Loading…</p></div>}>
      <ResetForm />
    </Suspense>
  );
}

function ResetForm() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (password.length < 10) { setError("Your password needs at least 10 characters."); return; }
    if (password !== confirm) { setError("The two passwords do not match."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/password-reset", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "confirm", token, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "That link didn't work."); return; }
      setDone(true);
    } catch { setError("Could not reach the server. Try again."); }
    finally { setBusy(false); }
  }
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <SecurCaseLogo className="justify-center" />
        </div>
        <Card>
          <h1 className="text-[24px]">Set a new password</h1>
          {done ? (
            <p className="mt-2 text-[15px] text-[#5b6577]">Your password is changed. Your other sessions were signed out. <Link href="/auth/signin">Sign in</Link>.</p>
          ) : (
            <form onSubmit={onSubmit} noValidate>
              <Field label="New password (at least 10 characters)" htmlFor="password"><Input id="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
              <Field label="Confirm new password" htmlFor="confirm"><Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></Field>
              {error && <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">{error}</p>}
              <Button type="submit" disabled={busy} className="w-full">{busy ? "Saving…" : "Set new password"}</Button>
            </form>
          )}
        </Card>
      </div>
    </div>
  );
}
