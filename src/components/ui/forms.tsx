// SecurCase Phase 4b — shared form components for server actions.
// ActionForm wraps a server action with useActionState: on failure it
// shows the plain-words error at the top and field errors beside the
// affected field. On success (non-redirect actions) it renders the
// action's message (BUG 5 fix round) — a silent success looks broken.
// On failure the submitted values are preserved (BUG 6 fix round):
// the server re-render resets uncontrolled inputs to their defaults
// (e.g. a future-date error wiped the typed description and reset the
// date to today), so the last submitted FormData is captured and, when
// an error state arrives, written back into the form's fields (file
// inputs excepted — browsers never allow setting those).
"use client";

import { createContext, useActionState, useContext, useEffect, useRef, type ReactNode } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout } from "./primitives";

type FormAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

const FormStateContext = createContext<ActionState>({ ok: false });

// Lets a form that submits without ActionForm (e.g. the create-retainer
// card, which must own its submit so the confirmation survives the form
// unmounting) still render field errors with FormFieldError.
export const FormStateProvider = FormStateContext.Provider;

export function useFormState(): ActionState {
  return useContext(FormStateContext);
}

export function FormFieldError({ name }: { name: string }) {
  const state = useFormState();
  const msg = state.fieldErrors?.[name];
  if (!msg) return null;
  return (
    <p className="mt-1 text-[13px] font-medium text-[#b42318]" role="alert">
      {msg}
    </p>
  );
}

export function ActionForm({
  action,
  submitLabel,
  children,
  className,
  encType,
  onResult,
  buttonVariant,
  buttonClassName,
}: {
  action: FormAction;
  submitLabel: string;
  children: ReactNode;
  className?: string;
  encType?: "multipart/form-data" | "application/x-www-form-urlencoded";
  // BUG-1 (Phase 4c fix round): the success/error message renders
  // inside this form, but some forms unmount on success (the
  // approve/decline forms leave with their queue item; the
  // create-retainer form is replaced once the last matter gets one),
  // so the message never appears. Pass onResult to lift the result to
  // a banner that survives the unmount — the parent renders it
  // outside the conditional. Fired once per result state.
  // LIMIT (verified live): this only fires when the form stays
  // mounted long enough for its ok-state commit to render. When the
  // action revalidates the page, React batches the ok-state update
  // with the refresh and the form unmounts in the same transition —
  // the effect never runs. The unmounting cases (trust approve/decline,
  // create retainer) therefore call their server action directly from
  // the surviving parent instead; onResult remains for forms that stay
  // mounted.
  onResult?: (state: ActionState) => void;
  // Admin UI (Dec 10): small inline actions (e.g. "Remove" on a role
  // chip) need a compact button. Defaults keep every existing form
  // exactly as it was.
  buttonVariant?: "primary" | "secondary" | "danger" | "ghost";
  buttonClassName?: string;
}) {
  const [state, formAction, pending] = useActionState(action, { ok: false });
  const formRef = useRef<HTMLFormElement>(null);
  const submittedRef = useRef<FormData | null>(null);
  const reportedRef = useRef<ActionState | null>(null);

  // Capture what the user submitted, then dispatch.
  const submit = (fd: FormData) => {
    submittedRef.current = fd;
    formAction(fd);
  };

  // BUG-1: lift the result out of the form so a parent banner can
  // show it after this form unmounts. Fires once per result state
  // (ok or error); the initial { ok: false } state never fires.
  useEffect(() => {
    if (!onResult) return;
    if (!state.ok && !state.error) return;
    if (reportedRef.current === state) return;
    reportedRef.current = state;
    onResult(state);
  }, [state, onResult]);

  // BUG 6: when the action fails, restore the submitted values into the
  // form fields so valid work is not lost. Runs only on an error state;
  // a success leaves the form as the action left it.
  useEffect(() => {
    if (!state.error || !submittedRef.current) return;
    const form = formRef.current;
    if (!form) return;
    const fd = submittedRef.current;
    for (const el of Array.from(form.elements)) {
      const input = el as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
      if (!input.name || fd.get(input.name) == null) continue;
      if (input instanceof HTMLInputElement && input.type === "file") continue;
      if (input instanceof HTMLInputElement && (input.type === "checkbox" || input.type === "radio")) {
        input.checked = fd.getAll(input.name).includes(input.value);
      } else if (input instanceof HTMLSelectElement && input.multiple) {
        const values = fd.getAll(input.name).map(String);
        for (const opt of Array.from(input.options)) opt.selected = values.includes(opt.value);
      } else {
        input.value = String(fd.get(input.name) ?? "");
      }
    }
  }, [state]);

  return (
    <FormStateContext.Provider value={state}>
      <form ref={formRef} action={submit} encType={encType} className={className}>
        {state.error && (
          <div className="mb-4">
            <Callout tone="amber">
              <strong>{state.error}</strong>
            </Callout>
          </div>
        )}
        {state.ok && state.message && (
          <div className="mb-4">
            <Callout tone="green">
              <span role="status">{state.message}</span>
            </Callout>
          </div>
        )}
        {children}
        <Button type="submit" disabled={pending} variant={buttonVariant} className={buttonClassName}>
          {pending ? "Saving…" : submitLabel}
        </Button>
      </form>
    </FormStateContext.Provider>
  );
}
