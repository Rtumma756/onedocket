// SecurCase Trust Slice 2 — approve/decline buttons for pending
// transfers and Law Foundation interest payments. Same pattern as
// pending-withdrawals.tsx: call the server action directly from a
// component that never unmounts, so the success banner survives the
// queue item disappearing on revalidate.
"use client";

import { useState } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout, Pill } from "@/components/ui/primitives";
import {
  approveLawFoundationAction, approveTrustTransferAction,
  decideLawFoundationAction, rejectTrustTransferAction,
} from "./actions";

type DecideAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

export interface Slice2DecisionItem {
  id: string;
  label: string;
  detail: string;
  requestedById: string;
}

function DecisionButton({
  label, fields, decide, onDecided,
}: {
  label: string;
  fields: Record<string, string>;
  decide: DecideAction;
  onDecided: (message: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function click() {
    setPending(true);
    setError(null);
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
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
        <span className="text-[13px] font-medium text-[#b42318]" role="alert">{error}</span>
      )}
    </span>
  );
}

export function Slice2Decisions({
  kind, items, canApprove, currentUserId, emptyLabel,
}: {
  kind: "transfer" | "law_foundation";
  items: Slice2DecisionItem[];
  canApprove: boolean;
  currentUserId: string;
  emptyLabel: string;
}) {
  const [banner, setBanner] = useState<string | null>(null);
  const approve = kind === "transfer" ? approveTrustTransferAction : approveLawFoundationAction;
  const decline = kind === "transfer" ? rejectTrustTransferAction : decideLawFoundationAction;
  const idField = kind === "transfer" ? "transferId" : "requestId";
  return (
    <div>
      {banner && (
        <div className="mb-3">
          <Callout tone="green"><span role="status">{banner}</span></Callout>
        </div>
      )}
      {items.length === 0 ? (
        <p className="text-[15px] text-[#5b6577]">{emptyLabel}</p>
      ) : (
        <ul className="divide-y divide-[#d9dee6]">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
              <div className="min-w-0">
                <div className="font-semibold">{item.label}</div>
                <div className="text-[13px] text-[#5b6577]">{item.detail}</div>
              </div>
              {canApprove && item.requestedById !== currentUserId ? (
                <div className="flex gap-2">
                  <DecisionButton label="Approve" fields={{ [idField]: item.id }} decide={approve} onDecided={setBanner} />
                  <DecisionButton
                    label="Decline"
                    fields={kind === "transfer" ? { [idField]: item.id } : { [idField]: item.id, status: "rejected" }}
                    decide={decline}
                    onDecided={setBanner}
                  />
                </div>
              ) : (
                <Pill tone="amber">Waiting for a second approver</Pill>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
