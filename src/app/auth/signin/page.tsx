"use client";

import { useState, type FormEvent } from "react";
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
            <Button type="submit" disabled={busy} className="w-full">
              {busy ? "Signing in…" : "Sign in"}
            </Button>
          </form>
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
