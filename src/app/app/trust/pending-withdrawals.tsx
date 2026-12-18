// SecurCase Phase 4c fix round — pending-withdrawals queue (client).
//
// BUG-1: the Approve/Decline success message rendered inside the
// ActionForm, but the form unmounted with its queue item the moment
// the withdrawal was decided — so "Withdrawal approved" / "Withdrawal
// request declined" never appeared.
//
// Why the buttons call the server action DIRECTLY (not via
// ActionForm): the action revalidates the trust page, and React
// batches the form's ok-state update together with that refresh —
// the form unmounts in the same transition, so its ok-state commit
// (and any effect lifting the message out, e.g. ActionForm's
// onResult) never runs. Verified live: with the onResult lift the
// queue cleared but the banner never appeared. Calling the action
// from this component — which never unmounts — and setting the banner
// from the awaited return value is the only timing that survives.
"use client";

import { useState } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { fmtMoney } from "@/lib/utils";
import { Button, Callout, Card, Pill } from "@/components/ui/primitives";
import { approveTrustWithdrawalAction, rejectTrustWithdrawalAction } from "./actions";

// Plain serializable shape — the server page maps the service rows
// (including the formatted request date) into this before passing.
export interface PendingWithdrawalItem {
  requestId: string;
  matterTitle: string;
  matterReference: string;
  amount: number;
  amountCents?: string | null;
  note: string | null;
  requestedById: string;
  requestedByName: string | null;
  requestedAtLabel: string;
  payeeName?: string;
  purposeCode?: string;
}

type DecideAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

function DecisionButton({
  label,
  requestId,
  decide,
  onDecided,
}: {
  label: string;
  requestId: string;
  decide: DecideAction;
  onDecided: (message: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function click() {
    setPending(true);
    setError(null);
    const fd = new FormData();
    fd.set("requestId", requestId);
    const result = await decide({ ok: false }, fd);
    setPending(false);
    if (result.ok && result.message) onDecided(result.message);
    else if (result.error) setError(result.error);
  }
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button type="button" onClick={click} disabled={pending}>
        {pending ? "Saving…" : label}
      </Button>
      {error && (
        <span className="text-[13px] font-medium text-[#b42318]" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

export function PendingWithdrawals({
  pending,
  canApprove,
  currentUserId,
}: {
  pending: PendingWithdrawalItem[];
  canApprove: boolean;
  currentUserId: string;
}) {
  const [banner, setBanner] = useState<string | null>(null);

  return (
    <Card className="mb-6">
      <h2>Withdrawals waiting for approval</h2>
      <p className="text-[13px] text-[#5b6577]">
        Dual control: the person who requested a withdrawal cannot approve it — a second recorded licensee must. Pending amounts are reserved against the balance.
      </p>
      {banner && (
        <div className="mt-3">
          <Callout tone="green">
            <span role="status">{banner}</span>
          </Callout>
        </div>
      )}
      {pending.length === 0 ? (
        <p className="mt-3 text-[15px] text-[#5b6577]">No withdrawals waiting for approval.</p>
      ) : (
        <ul className="mt-3 divide-y divide-[#d9dee6]">
          {pending.map((p) => (
            <li key={p.requestId} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div>
                <div className="font-semibold">
                  {p.amountCents ? fmtMoney(Number(p.amountCents) / 100) : fmtMoney(p.amount)} — {p.matterTitle}{" "}
                  <span className="font-mono text-[13px] font-normal">({p.matterReference})</span>
                </div>
                <div className="text-[13px] text-[#5b6577]">
                  Requested by {p.requestedByName ?? "someone in the firm"} · {p.requestedAtLabel}
                  {p.payeeName ? ` · Payee: ${p.payeeName}` : ""}
                  {p.purposeCode ? ` · Purpose: ${p.purposeCode.replace(/_/g, " ")}` : ""}
                  {p.note ? ` · ${p.note}` : ""}
                </div>
              </div>
              {canApprove && p.requestedById !== currentUserId ? (
                <div className="flex gap-2">
                  <DecisionButton label="Approve" requestId={p.requestId} decide={approveTrustWithdrawalAction} onDecided={setBanner} />
                  <DecisionButton label="Decline" requestId={p.requestId} decide={rejectTrustWithdrawalAction} onDecided={setBanner} />
                </div>
              ) : (
                <Pill tone="amber">Waiting for a second approver</Pill>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
