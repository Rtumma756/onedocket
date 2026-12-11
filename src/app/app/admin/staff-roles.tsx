// Administration — Staff & roles list (client).
//
// LOW-1 (Dec 10 UAT): the revoke confirmation never appeared. The role
// pill — and any form inside it — unmounts the moment the action
// revalidates the page, so a message rendered inside that form is gone
// before it ever shows; the assign form, which stays mounted, kept
// showing its stale "Role assigned." instead. So both role actions are
// called DIRECTLY from this component — which never unmounts — and the
// awaited result is shown in one shared banner above the list, so the
// status line always reflects the most recent action, assign or revoke.
// Same timing as the trust approve/decline queue in
// src/app/app/trust/pending-withdrawals.tsx: ActionForm's onResult lift
// cannot survive this unmount either (its ok-state commit is batched
// with the refresh). The last-owner guard and all permission logic live
// in the service layer and are untouched here — this file only renders
// and reports.
"use client";

import { useState, type FormEvent } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout, EmptyState, Pill } from "@/components/ui/primitives";
import { assignRoleAction, revokeRoleAction } from "./actions";
import type { FirmUserRow } from "@/lib/services/admin";

// Portal roles come from client self-registration — the Firm Owner
// never assigns them to staff here.
const STAFF_ROLES = ["Firm Owner", "Managing Partner", "Lawyer", "Paralegal", "Legal Assistant", "Accounting Staff", "Law Clerk"];

function statusPill(status: string) {
  switch (status) {
    case "active": return <Pill tone="green">Active</Pill>;
    case "pending": return <Pill tone="amber">Pending — not yet accepted</Pill>;
    case "suspended": return <Pill tone="red">Suspended</Pill>;
    case "invited": return <Pill tone="info">Invited</Pill>;
    default: return <Pill tone="info">{status}</Pill>;
  }
}

export function StaffRoles({
  users,
  roles,
  ownerCount,
}: {
  users: FirmUserRow[];
  roles: { id: string; name: string }[];
  ownerCount: number;
}) {
  // The most recent role action's result — one banner for assign and
  // revoke alike, so a revoke never leaves a stale "Role assigned."
  // on screen.
  const [notice, setNotice] = useState<ActionState | null>(null);
  // Which control is mid-flight ("assign:<userId>" / "revoke:<userId>:<roleId>").
  const [busy, setBusy] = useState<string | null>(null);

  const assignable = roles.filter((r) => STAFF_ROLES.includes(r.name));

  async function submitAssign(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const key = `assign:${String(fd.get("userId") ?? "")}`;
    setBusy(key);
    const result = await assignRoleAction({ ok: false }, fd);
    setBusy(null);
    setNotice(result);
  }

  async function revoke(userId: string, roleId: string) {
    const key = `revoke:${userId}:${roleId}`;
    setBusy(key);
    const fd = new FormData();
    fd.set("userId", userId);
    fd.set("roleId", roleId);
    const result = await revokeRoleAction({ ok: false }, fd);
    setBusy(null);
    setNotice(result);
  }

  return (
    <div>
      {notice && (notice.ok || notice.error) && (
        <div className="mb-4">
          <Callout tone={notice.ok ? "green" : "amber"}>
            <span role="status">{notice.ok ? notice.message : notice.error}</span>
          </Callout>
        </div>
      )}
      <h2>Staff — {users.length} user{users.length === 1 ? "" : "s"}</h2>
      <p className="mt-1 text-[13px] text-[#5b6577]">
        A user with no role sees nothing until a role is assigned. Removing a role takes effect on the next sign-in.
        {ownerCount === 1 && " This firm has one Firm Owner — that role cannot be removed until another owner is assigned."}
      </p>
      {users.length === 0 ? (
        <div className="mt-4"><EmptyState title="No staff yet" body="Add a user to bring them into the firm." /></div>
      ) : (
        <ul className="mt-4 divide-y divide-[#d9dee6]">
          {users.map((u) => {
            const held = new Set(u.roles.map((r) => r.id));
            const available = assignable.filter((r) => !held.has(r.id));
            const isSoleOwner = u.roles.some((r) => r.name === "Firm Owner") && ownerCount <= 1;
            return (
              <li key={u.id} className="py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[15px]">{u.name}</strong>
                  {statusPill(u.status)}
                  {u.roles.length === 0 && <Pill tone="amber">No role — sees nothing</Pill>}
                </div>
                <p className="mt-0.5 text-[13px] text-[#5b6577]">{u.email}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {u.roles.map((r) => (
                    <span key={r.id} className="inline-flex items-center gap-1 rounded-full bg-[#eef1f6] px-2.5 py-0.5 text-[12px] font-medium text-[#3d4b63]">
                      {r.name}
                      {!(r.name === "Firm Owner" && isSoleOwner) && (
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-6 min-h-0 px-2 text-[12px]"
                          disabled={busy === `revoke:${u.id}:${r.id}`}
                          onClick={() => revoke(u.id, r.id)}
                        >
                          {busy === `revoke:${u.id}:${r.id}` ? "Saving…" : "× Remove"}
                        </Button>
                      )}
                    </span>
                  ))}
                </div>
                {available.length > 0 && (
                  <div className="mt-3 max-w-md">
                    <form onSubmit={submitAssign}>
                      <input type="hidden" name="userId" value={u.id} />
                      <label htmlFor={`role-${u.id}`} className="mb-1 block text-[13px] font-medium text-[#1a2233]">Assign a role to {u.name}</label>
                      <select
                        id={`role-${u.id}`}
                        name="roleId"
                        required
                        className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                      >
                        {available.map((r) => (
                          <option key={r.id} value={r.id}>{r.name}</option>
                        ))}
                      </select>
                      <Button type="submit" disabled={busy === `assign:${u.id}`} className="mt-2">
                        {busy === `assign:${u.id}` ? "Saving…" : "Assign role"}
                      </Button>
                    </form>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
