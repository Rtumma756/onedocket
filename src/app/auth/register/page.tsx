// SecurCase — client self-registration (spec §2). 3 steps, per-firm
// slug link /auth/register?firm=<slug>. Unknown/missing slug → the
// plain invalid-link page (no firm names). Submit shows the SAME
// "registration received" screen whether an account was created or
// the email was already registered (enumeration-safe).
"use client";

import { Suspense, useEffect, useState, type FormEvent } from "react";
import { SecurCaseLogo } from "@/components/ui/logo";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Button, Card, Field, Input, Textarea } from "@/components/ui/primitives";

const CLASSIFICATIONS = ["Civil litigation", "Family", "Real estate", "Corporate", "Other"];

export default function RegisterPage() {
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4"><p className="text-[15px] text-[#5b6577]">Loading…</p></div>}>
      <RegisterForm />
    </Suspense>
  );
}

function RegisterForm() {
  const params = useSearchParams();
  const firm = params.get("firm") ?? "";
  const [step, setStep] = useState(1);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [type, setType] = useState<"individual" | "business">("individual");
  const [businessName, setBusinessName] = useState("");
  const [skipCase, setSkipCase] = useState(false);
  const [classification, setClassification] = useState("Civil litigation");
  const [caseTitle, setCaseTitle] = useState("");
  const [caseDescription, setCaseDescription] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  // R3 — the slug is checked against the server (GET /api/auth/register):
  // an unknown slug shows the invalid-link page, exactly like a missing
  // slug. While checking, the loading state shows. The check fails
  // CLOSED: only an explicit { valid: true } renders the form. On a
  // DB-less Preview the GET returns 503 with no `valid` field, and the
  // old fail-open code silently rendered the step-1 form for a bogus
  // slug with no demo-firm link and no not-found indication (QA Obs,
  // Dec 10). The one exception is the public demo-firm slug, which the
  // homepage already links: it renders the form when the check cannot
  // run (DB down / Preview), so the demo stays reachable there. The
  // POST still refuses an unknown slug server-side, so nothing can
  // register against a bogus firm.
  const DEMO_FIRM_SLUG = "harbour-law";
  const [slugState, setSlugState] = useState<"checking" | "valid" | "invalid">("checking");
  useEffect(() => {
    if (!firm) { setSlugState("invalid"); return; }
    let live = true;
    fetch(`/api/auth/register?slug=${encodeURIComponent(firm)}`)
      .then((r) => r.json().catch(() => ({})))
      .then((d) => { if (live) setSlugState(d.valid === true || firm === DEMO_FIRM_SLUG ? "valid" : "invalid"); })
      .catch(() => { if (live) setSlugState(firm === DEMO_FIRM_SLUG ? "valid" : "invalid"); });
    return () => { live = false; };
  }, [firm]);

  if (slugState === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4"><p className="text-[15px] text-[#5b6577]">Loading…</p></div>
    );
  }

  // No slug, or an unknown slug: the plain invalid-link page — with a
  // proper SecurCase header and a way forward. The demo firm is already
  // public on the homepage, so linking its registration is fine; no
  // other firm name or slug is ever listed here (R3).
  if (slugState === "invalid") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
        <div className="w-full max-w-[420px]">
          <div className="mb-6 text-center">
            <SecurCaseLogo className="justify-center" />
            <p className="mt-1 text-[13px] text-[#5b6577]">Register for SecurCase</p>
          </div>
          <Card>
            <h1 className="text-[24px]">Registration link isn&apos;t valid</h1>
            <p className="mt-2 text-[15px] text-[#5b6577]">
              This registration link isn&apos;t valid. Ask the firm for its registration link.
            </p>
            <p className="mt-4 text-[15px] text-[#5b6577]">
              Want to try SecurCase first?{" "}
              <Link href="/auth/register?firm=harbour-law">Try the demo firm →</Link>
            </p>
            <p className="mt-4 text-[13px] text-[#5b6577]">
              Already registered? <Link href="/auth/signin">Sign in</Link>
              {" · "}
              <Link href="/">← Back to the homepage</Link>
            </p>
          </Card>
        </div>
      </div>
    );
  }

  if (done) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
        <div className="w-full max-w-[420px]">
          <Card>
            <h1 className="text-[24px]">Your registration is received</h1>
            <p className="mt-2 text-[15px] text-[#5b6577]">
              The firm will review it — you can sign in now to track it, and we&apos;ll let you know here when your
              case is accepted.
            </p>
            <p className="mt-4 text-[13px] text-[#5b6577]">
              Email verification isn&apos;t set up yet — the firm will confirm your identity when it reviews your case.
            </p>
            <div className="mt-4"><Link href="/auth/signin"><Button>Sign in to track it</Button></Link></div>
          </Card>
        </div>
      </div>
    );
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (password.length < 10) { setError("Your password needs at least 10 characters."); return; }
    if (password !== confirm) { setError("The two passwords do not match."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: firm, name, email, phone, type, businessName, password,
          intakeClassification: skipCase ? undefined : classification,
          intakeTitle: skipCase ? undefined : caseTitle,
          intakeDescription: skipCase ? undefined : caseDescription,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || "Registration failed. Try again."); return; }
      setDone(true);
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
          <p className="mt-1 text-[13px] text-[#5b6577]">Register with the firm — step {step} of 3</p>
        </div>
        <Card>
          <h1 className="text-[24px]">Register for SecurCase</h1>
          <form onSubmit={onSubmit} noValidate>
            {step === 1 && (
              <>
                <Field label="Full name" htmlFor="name"><Input id="name" value={name} onChange={(e) => setName(e.target.value)} required /></Field>
                <Field label="Email" htmlFor="email"><Input id="email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
                <Field label="Phone (optional)" htmlFor="phone"><Input id="phone" type="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>
                <Field label="I am registering as" htmlFor="type">
                  <select id="type" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" value={type} onChange={(e) => setType(e.target.value as "individual" | "business")}>
                    <option value="individual">An individual</option>
                    <option value="business">A business</option>
                  </select>
                </Field>
                {type === "business" && (
                  <Field label="Business name" htmlFor="businessName"><Input id="businessName" value={businessName} onChange={(e) => setBusinessName(e.target.value)} required /></Field>
                )}
                <Button type="button" className="w-full" onClick={() => { if (!name.trim()) { setError("Enter your name."); return; } if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setError("Enter a valid email address."); return; } setError(""); setStep(2); }}>Next — your case</Button>
              </>
            )}
            {step === 2 && (
              <>
                <p className="mb-4 text-[13px] text-[#5b6577]">Optional — you can register first and start a case later from My Cases.</p>
                <Field label="What is this about?" htmlFor="classification">
                  <select id="classification" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" value={classification} onChange={(e) => setClassification(e.target.value)}>
                    {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </Field>
                <Field label="One-line summary" htmlFor="caseTitle"><Input id="caseTitle" value={caseTitle} onChange={(e) => setCaseTitle(e.target.value)} placeholder="e.g. Test v. Example" /></Field>
                <Field label="A little more detail (optional)" htmlFor="caseDescription"><Textarea id="caseDescription" value={caseDescription} onChange={(e) => setCaseDescription(e.target.value)} rows={3} /></Field>
                <div className="flex gap-2">
                  <Button type="button" variant="secondary" className="flex-1" onClick={() => setStep(1)}>Back</Button>
                  <Button type="button" variant="secondary" className="flex-1" onClick={() => { setSkipCase(true); setStep(3); }}>Skip — register only</Button>
                  <Button type="button" className="flex-1" onClick={() => { setSkipCase(false); setStep(3); }}>Next — password</Button>
                </div>
              </>
            )}
            {step === 3 && (
              <>
                <Field label="Password (at least 10 characters)" htmlFor="password"><Input id="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
                <Field label="Confirm password" htmlFor="confirm"><Input id="confirm" type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></Field>
                <p className="mb-4 text-[13px] text-[#5b6577]">Longer is stronger — no forced symbols. Your password is never shared with the firm.</p>
                {error && <p className="mb-4 text-[13px] font-medium text-[#b42318]" role="alert">{error}</p>}
                <div className="flex gap-2">
                  <Button type="button" variant="secondary" className="flex-1" onClick={() => setStep(2)}>Back</Button>
                  <Button type="submit" disabled={busy} className="flex-1">{busy ? "Registering…" : "Register"}</Button>
                </div>
              </>
            )}
            {step !== 3 && error && <p className="mt-4 text-[13px] font-medium text-[#b42318]" role="alert">{error}</p>}
          </form>
          <p className="mt-4 text-center text-[13px] text-[#5b6577]">Already registered? <Link href="/auth/signin">Sign in</Link></p>
        </Card>
      </div>
    </div>
  );
}
