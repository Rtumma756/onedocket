// OneDocket Phase 4b — Client detail: profile, conflict-check gate,
// contacts, and the client's matters.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, orgTimezone, visibleMattersWhere } from "@/lib/access";
import { Button, Callout, Card, EmptyState, Field, Input, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { addContactAction, clearConflictAction, deleteContactAction, runConflictCheckAction, updateClientAction } from "../actions";

export const dynamic = "force-dynamic";

interface ConflictMatch {
  kind: string;
  label: string;
  detail: string;
}

export default async function ClientDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const client = await db.client.findFirst({
    where: { id, organizationId: ctx.user.organizationId },
    // BUG 8 (4b rerun): the Matters section listed every matter of the
    // client, including ones the viewer cannot see. Only visible matters
    // are listed — the client profile itself is not matter-scoped, so the
    // page still renders (with zero matters for a viewer who sees none).
    include: { contacts: { orderBy: { name: "asc" } }, matters: { where: visibleMattersWhere(actor), orderBy: { createdAt: "desc" }, include: { responsibleLawyer: { select: { name: true } } } }, user: { select: { id: true, name: true, email: true, status: true } } },
  });
  if (!client) notFound();
  const canWrite = hasPermission(ctx.user.roles, "clients", "write");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  const lastCheck = await db.auditEvent.findFirst({
    where: { organizationId: ctx.user.organizationId, action: "client.conflict_check", entityId: client.id },
    orderBy: { at: "desc" },
  });
  const matches = (lastCheck?.after as { matches?: ConflictMatch[] } | null)?.matches ?? [];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>{client.name}</h1>
          <p className="text-[#5b6577]">
            {client.type === "business" ? "Business" : "Individual"} client · {client.email ?? "no email"} · {client.phone ?? "no phone"}
          </p>
        </div>
        {client.conflictCheckStatus === "passed" && canWrite && (
          <Link href={`/app/matters/new?clientId=${client.id}`}>
            <Button>+ Open a matter</Button>
          </Link>
        )}
      </div>

      {/* Portal account (self-registration build) */}
      <Card className="mb-6">
        <h2>Portal account</h2>
        <p className="text-[15px]">
          Registration source: {client.source === "self_registered" ? "Self-registered" : "Firm-created"}
          {client.user ? (
            <> · Portal user: {client.user.name} ({client.user.email}) — status {client.user.status}</>
          ) : (
            <> · No portal account linked yet.</>
          )}
        </p>
        <p className="mt-2 text-[13px] text-[#5b6577]">Suspending the portal account blocks sign-in (the user sees the generic &ldquo;Invalid email or password&rdquo;). Ask the user before suspending — it ends their portal access.</p>
      </Card>

      {/* Conflict check — the gate before any matter opens. */}
      <Card className="mb-6">
        <h2>Conflict check</h2>
        <p className="mb-3 text-[15px]">
          {client.conflictCheckStatus === "passed" && (
            <><Pill tone="green">Passed</Pill> <span className="ml-2 text-[#5b6577]">Checked {fmtDateLong(client.conflictCheckedAt, tz)} — matters can be opened for this client.</span></>
          )}
          {client.conflictCheckStatus === "conflict" && (
            <><Pill tone="red">Conflict flagged</Pill> <span className="ml-2 text-[#5b6577]">No matter can open until a lawyer reviews the matches and clears the flag.</span></>
          )}
          {client.conflictCheckStatus === "pending" && (
            <><Pill tone="amber">Pending</Pill> <span className="ml-2 text-[#5b6577]">Under review — no matter can open yet.</span></>
          )}
          {client.conflictCheckStatus === "not_run" && (
            <><Pill tone="info">Not run yet</Pill> <span className="ml-2 text-[#5b6577]">Run the check before opening a matter.</span></>
          )}
        </p>
        {matches.length > 0 && (
          <ul className="mb-3 list-disc pl-5 text-[15px]">
            {matches.map((m, i) => (
              <li key={i}>
                <strong>{m.label}</strong> — {m.detail}
              </li>
            ))}
          </ul>
        )}
        {canWrite && (
          <div className="flex flex-wrap gap-2">
            <ActionForm action={runConflictCheckAction} submitLabel="Run conflict check">
              <input type="hidden" name="clientId" value={client.id} />
            </ActionForm>
            {client.conflictCheckStatus === "conflict" && isLawyer && (
              <ActionForm action={clearConflictAction} submitLabel="Clear flag after review">
                <input type="hidden" name="clientId" value={client.id} />
              </ActionForm>
            )}
          </div>
        )}
        {!canWrite && (
          <p className="text-[13px] text-[#5b6577]">Only firm staff can run the conflict check.</p>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Contacts */}
        <Card>
          <h2>Contacts</h2>
          {client.contacts.length === 0 ? (
            <EmptyState title="No contacts yet" body="Add the people involved — client staff, opposing counsel, witnesses, experts." />
          ) : (
            <ul className="mb-4 divide-y divide-[#d9dee6]">
              {client.contacts.map((c) => (
                <li key={c.id} className="flex items-start justify-between gap-2 py-2">
                  <div>
                    <div className="font-semibold">{c.name}</div>
                    <div className="text-[13px] text-[#5b6577]">
                      {c.role ?? "Contact"}{c.email ? ` · ${c.email}` : ""}{c.phone ? ` · ${c.phone}` : ""}
                    </div>
                  </div>
                  {canWrite && (
                    <ActionForm action={deleteContactAction} submitLabel="Remove">
                      <input type="hidden" name="contactId" value={c.id} />
                    </ActionForm>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canWrite && (
            <details>
              <summary className="cursor-pointer text-[15px] font-semibold text-[#1d4ed8]">+ Add a contact</summary>
              <div className="mt-3">
                <ActionForm action={addContactAction} submitLabel="Add contact">
                  <input type="hidden" name="clientId" value={client.id} />
                  <Field label="Name" htmlFor="contact-name">
                    <Input id="contact-name" name="name" required placeholder="e.g. Dana O'Connor" />
                    <FormFieldError name="name" />
                  </Field>
                  <Field label="Role" htmlFor="contact-role" hint="Client staff, opposing counsel, witness, expert.">
                    <Input id="contact-role" name="role" placeholder="Opposing counsel" />
                  </Field>
                  <Field label="Email" htmlFor="contact-email">
                    <Input id="contact-email" name="email" type="email" />
                  </Field>
                  <Field label="Phone" htmlFor="contact-phone">
                    <Input id="contact-phone" name="phone" type="tel" />
                  </Field>
                </ActionForm>
              </div>
            </details>
          )}
        </Card>

        {/* Matters for this client */}
        <Card>
          <h2>Matters ({client.matters.length})</h2>
          {client.matters.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">
              No matters yet. {client.conflictCheckStatus === "passed" ? "Open the first one from the button above." : "Run the conflict check first — no matter opens until it passes."}
            </p>
          ) : (
            <ul className="divide-y divide-[#d9dee6]">
              {client.matters.map((m) => (
                <li key={m.id} className="py-2">
                  <Link href={`/app/matters/${m.id}`} className="font-semibold">{m.title}</Link>
                  <div className="text-[13px] text-[#5b6577]">
                    <span className="font-mono">{m.reference}</span> · {m.status} · {m.responsibleLawyer?.name ?? "No responsible lawyer yet"}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* Edit profile */}
      {canWrite && (
        <Card className="mt-6 max-w-xl">
          <h2>Edit client</h2>
          <ActionForm action={updateClientAction} submitLabel="Save changes">
            <input type="hidden" name="clientId" value={client.id} />
            <Field label="Client type">
              <select name="type" defaultValue={client.type} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="individual">Individual</option>
                <option value="business">Business</option>
              </select>
            </Field>
            <Field label="Full name" htmlFor="edit-name">
              <Input id="edit-name" name="name" defaultValue={client.name} required />
              <FormFieldError name="name" />
            </Field>
            <Field label="Email" htmlFor="edit-email">
              <Input id="edit-email" name="email" type="email" defaultValue={client.email ?? ""} />
            </Field>
            <Field label="Phone" htmlFor="edit-phone">
              <Input id="edit-phone" name="phone" type="tel" defaultValue={client.phone ?? ""} />
            </Field>
          </ActionForm>
        </Card>
      )}

      <div className="mt-6">
        <Callout>
          <strong>Workflow:</strong> enquiry → conflict check → acceptance → onboarding → engagement → retainer →
          matter creation → team assignment. The conflict check above is the gate — a matter cannot open until it
          passes.
        </Callout>
      </div>
    </div>
  );
}
