"use client";
// Accept a staff invite: set your own password from the invite link
// (single-use, 7-day token). After this, sign in normally — firm
// users enrol MFA on first sign-in.
import { Suspense, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Button, Card, Field, Input } from "@/components/ui/primitives";
import { SecurCaseLogo } from "@/components/ui/logo";

export default function InvitePage() {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4"><p className="text-[15px] text-[#5b6577]">Loading…</p></div>}>
      <InviteForm />
    </Suspense>
  );
}

interface Lookup { ok: boolean; error?: string; name?: string; email?: string; firmName?: string; roles?: string[] }

function InviteForm() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/auth/staff-invite?token=${encodeURIComponent(token)}`)
      .then((r) => r.json().catch(() => ({ ok: false, error: "That invite link didn't work." })))
      .then((data) => { if (live) setLookup(data); })
      .catch(() => { if (live) setLookup({ ok: false, error: "Could not reach the server. Try again." }); });
    return () => { live = false; };
  }, [token]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (password.length < 10) { setError("Your password needs at least 10 characters."); return; }
    if (password !== confirm) { setError("The two passwords do not match."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/staff-invite", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "That invite link didn't work."); return; }
      setDone(true);
    } catch { setError("Could not reach the server. Try again."); }
    finally { setBusy(false); }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4 py-8">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <SecurCaseLogo className="justify-center" />
        </div>
        <Card>
          <h1 className="text-[24px]">Join your firm on SecurCase</h1>
          {done ? (
            <p className="mt-2 text-[15px] text-[#5b6577]">
              Your password is set. <Link href="/auth/signin">Sign in</Link> — you will enrol
              two-factor authentication (MFA) on first sign-in, like every firm user.
            </p>
          ) : lookup === null ? (
            <p className="mt-2 text-[15px] text-[#5b6577]">Checking your invite link…</p>
          ) : !lookup.ok ? (
            <p className="mt-2 text-[15px] text-[#b42318]" role="alert">{lookup.error}</p>
          ) : (
            <>
              <p className="mt-2 break-words text-[15px] text-[#5b6577]">
                {lookup.firmName} invited <strong>{lookup.name}</strong> ({lookup.email})
                {lookup.roles && lookup.roles.length > 0 ? <> as {lookup.roles.join(", ")}</> : null}.
                Set your password to finish.
              </p>
              <form onSubmit={onSubmit} noValidate className="mt-4">
                <Field label="Your password (at least 10 characters)" htmlFor="password">
                  <Input id="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
                </Field>
                <Field label="Confirm password" htmlFor="confirm">
                  <Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
                </Field>
                {error && <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">{error}</p>}
                <Button type="submit" disabled={busy} className="min-h-[44px] w-full">
                  {busy ? "Saving…" : "Set password and join"}
                </Button>
              </form>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
