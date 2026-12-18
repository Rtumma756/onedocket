// Administration — Invite staff (client).
// No email sender is wired (free tier), so the set-password link is
// shown here for the Firm Owner to share — labelled honestly as
// "no email was sent", never as an emailed invite.
"use client";

import { useState, type FormEvent } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout, EmptyState, Field, Input, Pill } from "@/components/ui/primitives";
import { createStaffInviteAction, reissueStaffInviteAction, revokeStaffInviteAction } from "../actions";

export interface InviteRowView {
  userId: string;
  name: string;
  email: string;
  roles: string[];
  expiresLabel: string;
  expired: boolean;
}

const STAFF_ROLES = ["Firm Owner", "Managing Partner", "Lawyer", "Paralegal", "Legal Assistant", "Accounting Staff", "Law Clerk"];

export function StaffInvitePanel({
  roles, invites,
}: {
  roles: { id: string; name: string }[];
  invites: InviteRowView[];
}) {
  const [notice, setNotice] = useState<ActionState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const assignable = roles.filter((r) => STAFF_ROLES.includes(r.name));
  const fullLink = notice?.invitePath
    ? `${typeof window !== "undefined" ? window.location.origin : ""}${notice.invitePath}`
    : null;

  async function run(key: string, fn: () => Promise<ActionState>): Promise<ActionState> {
    setBusy(key);
    setCopied(false);
    try {
      const result = await fn();
      setNotice(result);
      return result;
    } catch {
      const result: ActionState = { ok: false, error: "Could not reach the server. Nothing was changed — try again." };
      setNotice(result);
      return result;
    } finally {
      setBusy(null);
    }
  }

  async function onCreate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const result = await run("create", () => createStaffInviteAction({ ok: false }, fd));
    if (result.ok) form.reset();
  }

  async function onRow(userId: string, kind: "reissue" | "revoke") {
    if (kind === "revoke" && !window.confirm("Cancel this invite? The link will stop working.")) return;
    const fd = new FormData();
    fd.set("userId", userId);
    await run(`${kind}:${userId}`, () =>
      kind === "reissue" ? reissueStaffInviteAction({ ok: false }, fd) : revokeStaffInviteAction({ ok: false }, fd));
  }

  async function copyLink() {
    if (!fullLink) return;
    try {
      await navigator.clipboard.writeText(fullLink);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div>
      <h2>Invite staff</h2>
      <p className="mt-2 text-[15px]">
        Create a staff account with a set-your-own-password link. They pick their password,
        then sign in and enrol MFA like every firm user.
      </p>
      <div className="mt-3">
          <Callout tone="amber">
            No email sender is wired up yet, so SecurCase cannot email the invite.
            The link appears here after you create it — share it yourself.
            It works once and expires in 7 days.
        </Callout>
      </div>
      {notice && (notice.ok || notice.error) && (
        <div className="mt-4">
          <Callout tone={notice.ok ? "green" : "amber"}>
            <span role="status">{notice.ok ? notice.message : notice.error}</span>
            {notice.ok && fullLink && (
              <span className="mt-3 block">
                <span className="block break-all rounded-[8px] bg-white px-3 py-2 font-mono text-[13px]">{fullLink}</span>
                <Button type="button" variant="secondary" className="mt-2" onClick={copyLink}>
                  {copied ? "Copied" : "Copy invite link"}
                </Button>
              </span>
            )}
          </Callout>
        </div>
      )}
      <form onSubmit={onCreate} className="mt-4 max-w-md">
        <Field label="Their name" htmlFor="invite-name">
          <Input id="invite-name" name="name" autoComplete="off" required />
        </Field>
        <Field label="Their email" htmlFor="invite-email">
          <Input id="invite-email" name="email" type="email" autoComplete="off" required />
        </Field>
        <Field label="Staff role" htmlFor="invite-role">
          <select
            id="invite-role" name="roleId" required defaultValue=""
            className="h-11 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[16px]"
          >
            <option value="" disabled>Pick a role</option>
            {assignable.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        </Field>
        <Button type="submit" disabled={busy === "create"} className="min-h-[44px]">
          {busy === "create" ? "Creating…" : "Create invite link"}
        </Button>
      </form>

      <h3 className="mt-8 text-[17px] font-semibold">Pending staff invites — {invites.length}</h3>
      {invites.length === 0 ? (
        <div className="mt-3"><EmptyState title="No pending invites" body="Staff you invite appear here until they set their password." /></div>
      ) : (
        <ul className="mt-2 divide-y divide-[#d9dee6]">
          {invites.map((inv) => (
            <li key={inv.userId} className="py-3">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="break-words text-[15px]">{inv.name}</strong>
                <Pill tone={inv.expired ? "red" : "info"}>{inv.expired ? "Link expired" : "Invited"}</Pill>
                {inv.roles.map((r) => <Pill key={r} tone="info">{r}</Pill>)}
              </div>
              <p className="mt-0.5 break-all text-[13px] text-[#5b6577]">{inv.email} · {inv.expiresLabel}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button type="button" variant="secondary" className="min-h-[44px]"
                  disabled={busy === `reissue:${inv.userId}`}
                  onClick={() => onRow(inv.userId, "reissue")}>
                  {busy === `reissue:${inv.userId}` ? "Creating…" : "New link"}
                </Button>
                <Button type="button" variant="ghost" className="min-h-[44px]"
                  disabled={busy === `revoke:${inv.userId}`}
                  onClick={() => onRow(inv.userId, "revoke")}>
                  {busy === `revoke:${inv.userId}` ? "Cancelling…" : "Cancel invite"}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
