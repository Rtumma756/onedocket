// OneDocket Phase 4b — shared form components for server actions.
// ActionForm wraps a server action with useActionState: on failure it
// shows the plain-words error at the top and field errors beside the
// affected field (valid work is preserved — the form is not cleared).
// On success the action redirects, so no success state is needed here.
"use client";

import { createContext, useActionState, useContext, type ReactNode } from "react";
import type { ActionState } from "@/lib/action-helpers";
import { Button, Callout } from "./primitives";

type FormAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

const FormStateContext = createContext<ActionState>({ ok: false });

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
}: {
  action: FormAction;
  submitLabel: string;
  children: ReactNode;
  className?: string;
  encType?: "multipart/form-data" | "application/x-www-form-urlencoded";
}) {
  const [state, formAction, pending] = useActionState(action, { ok: false });
  return (
    <FormStateContext.Provider value={state}>
      <form action={formAction} encType={encType} className={className}>
        {state.error && (
          <div className="mb-4">
            <Callout tone="amber">
              <strong>{state.error}</strong>
            </Callout>
          </div>
        )}
        {children}
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : submitLabel}
        </Button>
      </form>
    </FormStateContext.Provider>
  );
}
