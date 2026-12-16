"use client";

// Security page interactions (Phase 1 Slice D): add/remove passkeys
// (WebAuthn ceremony via @simplewebauthn/browser), revoke other
// sessions. Unsupported browsers get an honest note; nothing here can
// break password+TOTP sign-in.
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Card, Field, Input, Pill } from "@/components/ui/primitives";

export interface CredentialItem {
  id: string;
  name: string | null;
  deviceType: string | null;
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SessionItem {
  id: string;
  current: boolean;
  authMethod: string | null;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  mfaVerified: boolean;
}

function fmt(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function authLabel(method: string | null): string {
  switch (method) {
    case "passkey": return "Passkey";
    case "password_totp": return "Password + authenticator";
    case "password": return "Password";
    default: return "Signed in earlier";
  }
}

function deviceLabel(ua: string | null): string {
  if (!ua) return "Unknown device";
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android device";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows PC";
  if (/Linux/i.test(ua)) return "Linux device";
  return "Browser";
}

async function postJson(url: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, data };
}

export function SecurityClient({
  credentials,
  sessions,
  canAddPasskey,
  rpID,
}: {
  credentials: CredentialItem[];
  sessions: SessionItem[];
  canAddPasskey: boolean;
  rpID: string;
}) {
  const router = useRouter();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [passkeyName, setPasskeyName] = useState("");
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState("");

  useEffect(() => {
    let live = true;
    import("@simplewebauthn/browser")
      .then((m) => { if (live) setSupported(m.browserSupportsWebAuthn()); })
      .catch(() => { if (live) setSupported(false); });
    return () => { live = false; };
  }, []);

  async function addPasskey() {
    setError(""); setMessage(""); setBusy("add");
    try {
      const { startRegistration } = await import("@simplewebauthn/browser");
      const opts = await postJson("/api/auth/passkeys/register-options");
      if (!opts.ok) throw new Error(String(opts.data.error || "Could not start passkey setup."));
      const response = await startRegistration({ optionsJSON: opts.data as never });
      const verify = await postJson("/api/auth/passkeys/register-verify", {
        response,
        name: passkeyName.trim() || undefined,
      });
      if (!verify.ok) throw new Error(String(verify.data.error || "Passkey setup failed."));
      setPasskeyName("");
      setMessage("Passkey added. Your other sessions were signed out for safety.");
      router.refresh();
    } catch (e) {
      const name = (e as Error)?.name;
      setError(
        name === "NotAllowedError"
          ? "Passkey setup was cancelled or timed out. Nothing was changed — try again when ready."
          : (e as Error)?.message || "Passkey setup failed. Nothing was changed.",
      );
    } finally {
      setBusy("");
    }
  }

  async function removePasskey(id: string) {
    setError(""); setMessage(""); setBusy(`remove:${id}`);
    try {
      const isTotp = /^\d{6}$/.test(stepUp.replace(/\s/g, ""));
      const res = await postJson("/api/auth/passkeys/remove", {
        id,
        ...(isTotp ? { totpCode: stepUp.replace(/\s/g, "") } : { password: stepUp }),
      });
      if (!res.ok) throw new Error(String(res.data.error || "Could not remove that passkey."));
      setRemovingId(null);
      setStepUp("");
      setMessage("Passkey removed. Your other sessions were signed out for safety.");
      router.refresh();
    } catch (e) {
      setError((e as Error)?.message || "Could not remove that passkey.");
    } finally {
      setBusy("");
    }
  }

  async function revokeOthers() {
    setError(""); setMessage(""); setBusy("revoke");
    try {
      const res = await postJson("/api/auth/sessions/revoke-others");
      if (!res.ok) throw new Error(String(res.data.error || "Could not sign out your other sessions."));
      const n = Number(res.data.revoked ?? 0);
      setMessage(n === 0 ? "No other sessions to sign out." : `Signed out ${n} other session${n === 1 ? "" : "s"}. This device stays signed in.`);
      router.refresh();
    } catch (e) {
      setError((e as Error)?.message || "Could not sign out your other sessions.");
    } finally {
      setBusy("");
    }
  }

  const others = sessions.filter((s) => !s.current).length;

  return (
    <>
      {error && (
        <p className="mb-4 rounded-[8px] bg-[#fef3f2] px-3 py-2 text-[14px] font-medium text-[#b42318]" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="mb-4 rounded-[8px] bg-[#ecfdf3] px-3 py-2 text-[14px] font-medium text-[#027a48]" role="status">
          {message}
        </p>
      )}

      <Card className="mb-6">
        <h2>Your passkeys</h2>
        {credentials.length === 0 ? (
          <p className="mt-2 text-[15px] text-[#344054]">
            No passkeys yet. Add one to sign in with Face ID, fingerprint or your device PIN —
            no password, and it counts as MFA.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-[#eaecf0]">
            {credentials.map((c) => (
              <li key={c.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words text-[15px] font-semibold text-[#1a2233]">
                    {c.name || "Passkey"}
                  </span>
                  {c.backedUp ? <Pill tone="info">Synced</Pill> : <Pill tone="amber">This device only</Pill>}
                </div>
                <p className="mt-1 text-[13px] text-[#5b6577]">
                  Added {fmt(c.createdAt)} · Last used {fmt(c.lastUsedAt)}
                  {c.transports.length > 0 ? ` · ${c.transports.join(", ")}` : ""}
                </p>
                {removingId === c.id ? (
                  <div className="mt-3">
                    <Field
                      label="Confirm it's you — password or 6-digit authenticator code"
                      htmlFor={`stepup-${c.id}`}
                      hint="Removing a passkey also signs out your other sessions."
                    >
                      <Input
                        id={`stepup-${c.id}`}
                        type="password"
                        autoComplete="current-password"
                        value={stepUp}
                        onChange={(e) => setStepUp(e.target.value)}
                      />
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="danger"
                        disabled={busy !== "" || stepUp.trim() === ""}
                        onClick={() => removePasskey(c.id)}
                      >
                        {busy === `remove:${c.id}` ? "Removing…" : "Remove this passkey"}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy !== ""}
                        onClick={() => { setRemovingId(null); setStepUp(""); }}
                      >
                        Keep it
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    variant="ghost"
                    className="mt-1 px-0 text-[#b42318]"
                    disabled={busy !== ""}
                    onClick={() => { setRemovingId(c.id); setStepUp(""); setError(""); }}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 border-t border-[#eaecf0] pt-4">
          {supported === false ? (
            <p className="text-[15px] text-[#344054]">
              This browser doesn&apos;t support passkeys. You can still sign in with your password
              and authenticator, or open SecurCase in a current Safari, Chrome or Edge to add one.
            </p>
          ) : !canAddPasskey ? (
            <p className="text-[15px] text-[#344054]">
              Set up an authenticator first (above) — firm accounts keep it as the recovery path,
              then you can add a passkey here.
            </p>
          ) : (
            <>
              <Field label="Name this passkey (optional)" htmlFor="passkey-name" hint={`It will work on ${rpID} only.`}>
                <Input
                  id="passkey-name"
                  value={passkeyName}
                  onChange={(e) => setPasskeyName(e.target.value)}
                  placeholder="e.g. iPhone"
                  maxLength={80}
                />
              </Field>
              <Button disabled={busy !== "" || supported === null} onClick={addPasskey} className="w-full sm:w-auto">
                {busy === "add" ? "Waiting for your device…" : "Add a passkey"}
              </Button>
            </>
          )}
        </div>
      </Card>

      <Card>
        <h2>Active sessions</h2>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          Sessions last 12 hours. Sign out everywhere else if a device is lost or shared.
        </p>
        <ul className="mt-2 divide-y divide-[#eaecf0]">
          {sessions.map((s) => (
            <li key={s.id} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[15px] font-semibold text-[#1a2233]">{deviceLabel(s.userAgent)}</span>
                {s.current && <Pill tone="green">This device</Pill>}
                <Pill tone="info">{authLabel(s.authMethod)}</Pill>
                {!s.mfaVerified && <Pill tone="amber">MFA not finished</Pill>}
              </div>
              <p className="mt-1 break-words text-[13px] text-[#5b6577]">
                Last seen {fmt(s.lastSeenAt)} · Signed in {fmt(s.createdAt)}
                {s.ipAddress ? ` · IP ${s.ipAddress}` : ""}
              </p>
            </li>
          ))}
        </ul>
        <Button
          variant="secondary"
          className="mt-4 w-full sm:w-auto"
          disabled={busy !== "" || others === 0}
          onClick={revokeOthers}
        >
          {busy === "revoke"
            ? "Signing out…"
            : others === 0
              ? "No other sessions"
              : `Sign out ${others} other session${others === 1 ? "" : "s"}`}
        </Button>
      </Card>
    </>
  );
}
