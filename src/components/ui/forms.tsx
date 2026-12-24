// SecurCase Phase 4b — shared form components for server actions.
// ActionForm wraps a server action with useActionState: on failure it
// shows the plain-words error in a focused alert directly above the
// submit button (where the user just tapped — a summary at the top of
// a long form is off-screen on a 390px phone and reads as a silent
// refusal, Slice 3 UAT Dec 23) and field errors beside the affected
// field, wired with aria-invalid/aria-describedby. On success
// (non-redirect actions) it renders the
// action's message (BUG 5 fix round) — a silent success looks broken.
// On failure the submitted values are preserved (BUG 6 fix round):
// the server re-render resets uncontrolled inputs to their defaults
// (e.g. a future-date error wiped the typed description and reset the
// date to today), so the last submitted FormData is captured and, when
// an error state arrives, written back into the form's fields (file
// inputs excepted — browsers never allow setting those).
"use client";

import { createContext, useActionState, useContext, useEffect, useId, useRef, type ReactNode } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout } from "./primitives";

type FormAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

const FormStateContext = createContext<ActionState>({ ok: false });
// Unique-per-form prefix so field-error ids (aria-describedby targets)
// never collide when the same field name repeats across forms on a page.
const FormIdContext = createContext("");

// Lets a form that submits without ActionForm (e.g. the create-retainer
// card, which must own its submit so the confirmation survives the form
// unmounting) still render field errors with FormFieldError.
export const FormStateProvider = FormStateContext.Provider;

export function useFormState(): ActionState {
  return useContext(FormStateContext);
}

export function FormFieldError({ name }: { name: string }) {
  const state = useFormState();
  const prefix = useContext(FormIdContext);
  const msg = state.fieldErrors?.[name];
  if (!msg) return null;
  // No role="alert" here: the form-level alert announces the refusal
  // once; this text is the aria-describedby target for its input.
  return (
    <p id={`${prefix}field-error-${name}`} className="mt-1 break-words text-[13px] font-medium text-[#b42318]">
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
  const alertRef = useRef<HTMLDivElement>(null);
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "") + "-";
  const submittedRef = useRef<FormData | null>(null);
  const reportedRef = useRef<ActionState | null>(null);

  // Capture what the user submitted, then dispatch.
  const submit = (fd: FormData) => {
    submittedRef.current = fd;
    formRef.current?.querySelectorAll("[aria-invalid]").forEach((el) => {
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    });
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
    if (!state.error) return;
    const form = formRef.current;
    if (!form) return;
    // Land the user on the refusal: focus + scroll the alert (above
    // the submit button) into view instead of leaving them staring
    // at an unchanged form. preventScroll avoids a double jump when
    // scrollIntoView is available.
    const alert = alertRef.current;
    if (alert) {
      if (typeof alert.scrollIntoView === "function") {
        alert.scrollIntoView({ block: "center", behavior: "smooth" });
        alert.focus({ preventScroll: true });
      } else {
        alert.focus();
      }
    }
    if (!submittedRef.current) return;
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
      if (state.fieldErrors?.[input.name]) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", `${idPrefix}field-error-${input.name}`);
      }
    }
  }, [state, idPrefix]);

  return (
    <FormStateContext.Provider value={state}>
      <FormIdContext.Provider value={idPrefix}>
        <form ref={formRef} action={submit} encType={encType} className={className}>
          {children}
          {state.error && (
            <div
              ref={alertRef}
              role="alert"
              tabIndex={-1}
              className="sc-soft mb-4 max-w-full break-words rounded-[16px] border border-[#f0b8b2] bg-[#fef3f2] px-4 py-3.5 text-[15px] text-[#7a271a] outline-none focus-visible:ring-2 focus-visible:ring-[#b42318]"
            >
              <strong>{state.error}</strong>
              <span className="mt-1 block text-[13px]">
                Nothing was saved. Your entries are still here — fix the highlighted field and try again.
              </span>
            </div>
          )}
          {state.ok && state.message && (
            <div className="mb-4">
              <Callout tone="green">
                <span role="status">{state.message}</span>
              </Callout>
            </div>
          )}
          <Button type="submit" disabled={pending} variant={buttonVariant} className={buttonClassName}>
            {pending ? "Saving…" : submitLabel}
          </Button>
        </form>
      </FormIdContext.Provider>
    </FormStateContext.Provider>
  );
}
