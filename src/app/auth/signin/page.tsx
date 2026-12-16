"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, Field, Input } from "@/components/ui/primitives";
import { SecurCaseLogo } from "@/components/ui/logo";

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeySupported, setPasskeySupported] = useState<boolean | null>(null);
  const [passkeyNote, setPasskeyNote] = useState("");

  useEffect(() => {
    let live = true;
    import("@simplewebauthn/browser")
      .then((m) => { if (live) setPasskeySupported(m.browserSupportsWebAuthn()); })
      .catch(() => { if (live) setPasskeySupported(false); });
    return () => { live = false; };
  }, []);

  // Passkey sign-in (Phase 1 Slice D): discoverable credential, so no
  // email is needed and nothing reveals whether an account exists.
  // Any failure leaves the password form exactly as it was.
  async function onPasskey() {
    setError("");
    setPasskeyNote("");
    setPasskeyBusy(true);
    try {
      const { startAuthentication } = await import("@simplewebauthn/browser");
      const optsRes = await fetch("/api/auth/passkeys/auth-options", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const options = await optsRes.json().catch(() => ({}));
      if (!optsRes.ok) throw new Error(options.error || "Passkey sign-in is unavailable right now.");
      const response = await startAuthentication({ optionsJSON: options });
      const verifyRes = await fetch("/api/auth/passkeys/auth-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response }),
      });
      const data = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok) throw new Error(data.error || "Passkey sign-in failed.");
      router.push("/app");
      router.refresh();
    } catch (e) {
      const name = (e as Error)?.name;
      setPasskeyNote(
        name === "NotAllowedError"
          ? "No passkey was used — it may have been cancelled, or this device has no passkey for this site yet. Sign in with your password below; you can add a passkey under Profile → Security."
          : `${(e as Error)?.message || "Passkey sign-in failed."} You can still sign in with your password below.`,
      );
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/signin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || "Sign-in failed. Try again.");
        return;
      }
      router.push(data.needsMfa ? "/auth/mfa" : "/app");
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
          <SecurCaseLogo className="justify-center" />
          <p className="mt-1 text-[13px] text-[#5b6577]">Canadian legal practice management · Ontario first</p>
        </div>
        <Card>
          <h1 className="text-[24px]">Sign in</h1>
          <p className="mb-4 text-[13px] text-[#5b6577]">
            Firm users sign in with MFA. Your session is verified on the server — never in the browser.
          </p>
          <form onSubmit={onSubmit} noValidate>
            <Field label="Email" htmlFor="email">
              <Input
                id="email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@yourfirm.ca"
                required
              />
            </Field>
            <Field label="Password" htmlFor="password">
              <Input
                id="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            {error && (
              <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy || passkeyBusy} className="w-full">
              {busy ? "Signing in…" : "Sign in"}
            </Button>
          </form>
          <div className="my-4 flex items-center gap-3" aria-hidden="true">
            <span className="h-px flex-1 bg-[#d9dee6]" />
            <span className="text-[12px] font-medium text-[#8a94a6]">or</span>
            <span className="h-px flex-1 bg-[#d9dee6]" />
          </div>
          {passkeySupported === false ? (
            <p className="text-[13px] text-[#5b6577]">
              Passkeys aren&apos;t supported in this browser — sign in with your password above,
              or open SecurCase in a current Safari, Chrome or Edge.
            </p>
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={busy || passkeyBusy || passkeySupported === null}
              onClick={onPasskey}
              className="w-full"
            >
              {passkeyBusy ? "Waiting for your device…" : "Sign in with a passkey"}
            </Button>
          )}
          {passkeyNote && (
            <p className="mt-3 text-[13px] text-[#5b6577]" role="status">
              {passkeyNote}
            </p>
          )}
          <p className="mt-4 text-[13px] text-[#5b6577]">
            <Link href="/auth/forgot">Forgot password?</Link>
            {" · "}
            New client? Ask the firm for its registration link.
          </p>
          <p className="mt-4 text-[13px] leading-relaxed text-[#5b6577]">
            Demo firm — sign in with any <span className="whitespace-nowrap font-mono">@harbourlaw.example</span>{" "}
            user, with the demo password.
            <br />
            For example: <span className="whitespace-nowrap font-mono">tremblay@harbourlaw.example</span>
            <br />
            Firm users are asked to set up MFA on first sign-in.
          </p>
        </Card>
        <p className="mt-4 text-center text-[13px] text-[#5b6577]">
          <Link href="/">← Back to the homepage</Link>
        </p>
      </div>
    </div>
  );
}
