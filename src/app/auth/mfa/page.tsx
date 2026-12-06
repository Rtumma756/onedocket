"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, Field, Input } from "@/components/ui/primitives";

export default function MfaPage() {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "That code did not match. Try again.");
        return;
      }
      router.push("/app");
      router.refresh();
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <Link href="/" className="text-[20px] font-bold text-[#1b2a4a] hover:no-underline">
            One<span className="text-[#1d4ed8]">Docket</span>
          </Link>
        </div>
        <Card>
          <h1 className="text-[24px]">Two-factor check</h1>
          <p className="mb-4 text-[13px] text-[#5b6577]">
            Enter the 6-digit code from your authenticator app. A backup code works too — each one can be used once.
          </p>
          <form onSubmit={onSubmit} noValidate>
            <Field label="Code" htmlFor="code">
              <Input
                id="code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="123 456"
                required
              />
            </Field>
            {error && (
              <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "Checking…" : "Verify and continue"}
            </Button>
          </form>
          <p className="mt-4 text-[13px] text-[#5b6577]">
            Lost your authenticator? Ask your Firm Owner to reset your MFA — there is no self-service bypass.
          </p>
        </Card>
      </div>
    </div>
  );
}
