"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Callout, Card, Field, Input, Pill } from "@/components/ui/primitives";

// MFA enrolment — 3 steps (the 3-step UI rule): 1. Scan · 2. Verify · 3. Save backup codes.
// Firm users MUST complete this before reaching the app.
export default function MfaSetupPage() {
  const router = useRouter();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [manualSecret, setManualSecret] = useState("");
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function begin() {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/setup/begin", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Could not start MFA setup. Try again.");
        return;
      }
      setQrDataUrl(data.qrDataUrl);
      setManualSecret(data.manualSecret);
      setStep(2);
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/mfa/setup/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "That code did not match. Check your authenticator app and try again.");
        return;
      }
      setBackupCodes(data.backupCodes || []);
      setStep(3);
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4 py-8">
      <div className="w-full max-w-[520px]">
        <div className="mb-6 text-center">
          <Link href="/" className="text-[20px] font-bold text-[#1b2a4a] hover:no-underline">
            One<span className="text-[#1d4ed8]">Docket</span>
          </Link>
        </div>
        <Card>
          <h1 className="text-[24px]">Set up two-factor authentication</h1>
          <p className="mb-4 text-[13px] text-[#5b6577]">
            MFA is required for firm users. Three steps — scan, verify, save your backup codes.
          </p>

          <div className="mb-6 flex gap-2">
            <Pill tone={step >= 1 ? "info" : "info"}>1 · Scan</Pill>
            <Pill tone={step >= 2 ? "info" : "info"}>2 · Verify</Pill>
            <Pill tone={step >= 3 ? "green" : "info"}>3 · Backup codes</Pill>
          </div>

          {step === 1 && (
            <div>
              <p className="mb-4 text-[15px]">
                You&apos;ll use an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, or any
                TOTP app). Start setup to get your QR code.
              </p>
              {error && (
                <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">
                  {error}
                </p>
              )}
              <Button onClick={begin} disabled={busy} className="w-full">
                {busy ? "Starting…" : "Start setup — show my QR code"}
              </Button>
            </div>
          )}

          {step === 2 && (
            <form onSubmit={confirm} noValidate>
              {qrDataUrl && (
                <div className="mb-4 flex justify-center rounded-[8px] border border-[#d9dee6] bg-white p-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={qrDataUrl} alt="QR code to scan with your authenticator app" width={200} height={200} />
                </div>
              )}
              <p className="mb-4 text-[13px] text-[#5b6577]">
                Or enter this secret by hand in your authenticator app:{" "}
                <span className="font-mono text-[13px] font-semibold text-[#1a2233]">{manualSecret}</span>
              </p>
              <Field label="6-digit code from your authenticator app" htmlFor="code">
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
                {busy ? "Verifying…" : "Verify and finish setup"}
              </Button>
            </form>
          )}

          {step === 3 && (
            <div>
              <Callout tone="amber">
                <strong>Save these backup codes now.</strong> Each one signs you in once if you lose your
                authenticator. They are shown only this once.
              </Callout>
              <div className="mt-4 grid grid-cols-2 gap-2">
                {backupCodes.map((c) => (
                  <div key={c} className="rounded-[6px] border border-[#d9dee6] bg-[#f2f4f7] px-3 py-2 text-center font-mono text-[13px]">
                    {c}
                  </div>
                ))}
              </div>
              <Button
                className="mt-6 w-full"
                onClick={() => {
                  router.push("/app");
                  router.refresh();
                }}
              >
                I saved my backup codes — continue to OneDocket
              </Button>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
