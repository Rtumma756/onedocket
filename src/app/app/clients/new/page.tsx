// SecurCase Phase 4b — New client (step 1 of the client workflow:
// enquiry → conflict check → acceptance → onboarding → engagement →
// retainer → matter creation → team assignment).
import { requireSession } from "@/lib/session";
import { isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { createClientAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function NewClientPage() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "clients", "write")) {
    return (
      <div>
        <PageHeader title="New client" />
        <Card><p>Your role does not allow adding clients. Ask the Firm Owner or a lawyer.</p></Card>
      </div>
    );
  }
  return (
    <div>
      <PageHeader title="New client" />
      <p className="mb-4 text-[#5b6577]">
        Step 1 of 3 — Add the client · Step 2: run the conflict check · Step 3: open a matter.
      </p>
      <Card className="max-w-xl">
        <ActionForm action={createClientAction} submitLabel="Save client — next: conflict check">
          <Field label="Client type">
            <select name="type" defaultValue="individual" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="individual">Individual</option>
              <option value="business">Business</option>
            </select>
          </Field>
          <Field label="Full name" htmlFor="name">
            <Input id="name" name="name" required placeholder="e.g. Mei Chen" />
            <FormFieldError name="name" />
          </Field>
          <Field label="Email" htmlFor="email" hint="Optional — used for client updates.">
            <Input id="email" name="email" type="email" placeholder="name@example.ca" />
          </Field>
          <Field label="Phone" htmlFor="phone" hint="Optional.">
            <Input id="phone" name="phone" type="tel" placeholder="416-555-0100" />
          </Field>
        </ActionForm>
      </Card>
    </div>
  );
}
