// SecurCase Phase 4c fix round — create-retainer card (client).
//
// BUG-1: the "Retainer created" message rendered inside the
// ActionForm, but the form was replaced by "Every matter you can see
// already has a retainer." the moment the last matter without a
// retainer got one — so the confirmation never appeared.
//
// Why this card submits the server action DIRECTLY (not via
// ActionForm): the action revalidates the page, and React batches the
// form's ok-state update together with that refresh — the form
// unmounts in the same transition, so its ok-state commit (and any
// effect lifting the message out, e.g. ActionForm's onResult) never
// runs. Verified live on the approve flow. Awaiting the action here —
// this component never unmounts — and setting the banner from the
// returned state is the only timing that survives. Field errors still
// render through FormFieldError via FormStateProvider.
"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout, Card, Field } from "@/components/ui/primitives";
import { FormFieldError, FormStateProvider } from "@/components/ui/forms";
import { createRetainerAction } from "./actions";

export interface RetainerMatterOption {
  id: string;
  title: string;
  reference: string;
}

export function CreateRetainerCard({ mattersWithoutRetainer }: { mattersWithoutRetainer: RetainerMatterOption[] }) {
  const [banner, setBanner] = useState<string | null>(null);
  const [result, setResult] = useState<ActionState>({ ok: false });
  const [pending, setPending] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    const r = await createRetainerAction({ ok: false }, new FormData(e.currentTarget));
    setPending(false);
    setResult(r);
    if (r.ok && r.message) setBanner(r.message);
  }

  return (
    <Card>
      <h2>Create a retainer</h2>
      <p className="mb-3 text-[13px] text-[#5b6577]">
        The initial amount is deposited into trust as a receipt in the same step. A matter that already has a
        retainer cannot get a second one — replenish it from the Trust page instead.
      </p>
      {banner && (
        <div className="mb-4">
          <Callout tone="green">
            <span role="status">{banner}</span>
          </Callout>
        </div>
      )}
      {mattersWithoutRetainer.length === 0 ? (
        <p className="text-[15px] text-[#5b6577]">Every matter you can see already has a retainer.</p>
      ) : (
        <FormStateProvider value={result}>
          <form onSubmit={submit}>
            {result.error && (
              <div className="mb-4">
                <Callout tone="amber">
                  <strong>{result.error}</strong>
                </Callout>
              </div>
            )}
            <Field label="Matter" htmlFor="retainer-matter">
              <select name="matterId" id="retainer-matter" required className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                {mattersWithoutRetainer.map((m) => <option key={m.id} value={m.id}>{m.title} ({m.reference})</option>)}
              </select>
            </Field>
            <Field label="Initial retainer amount ($)" htmlFor="retainer-amount">
              <input name="amount" id="retainer-amount" inputMode="decimal" required placeholder="5000" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
              <FormFieldError name="amount" />
            </Field>
            <Field label="Alert when the balance falls below ($) — optional" htmlFor="retainer-threshold">
              <input name="thresholdAlertAt" id="retainer-threshold" inputMode="decimal" placeholder="1250" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
              <FormFieldError name="thresholdAlertAt" />
            </Field>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Create retainer"}
            </Button>
          </form>
        </FormStateProvider>
      )}
      <div className="mt-4">
        <Link href="/app/trust"><Button variant="secondary">← Back to Trust</Button></Link>
      </div>
    </Card>
  );
}
