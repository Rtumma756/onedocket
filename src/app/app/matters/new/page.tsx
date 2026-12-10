// SecurCase Phase 4b — New matter, 3-step wizard (W4 pattern).
// Step 1: pick the client (only clients whose conflict check passed
// can open a matter — the gate). Step 2: matter details. Step 3:
// review and create. Back preserves completed information (values ride
// in the query string / hidden fields).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Button, Card, Callout, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { createMatterAction } from "../actions";
import { MATTER_CLASSIFICATIONS } from "@/lib/services/matters";

export const dynamic = "force-dynamic";

const STEPS = ["1 · Client", "2 · Details", "3 · Review & create"];

function Stepper({ step }: { step: number }) {
  return (
    <ol className="mb-6 flex flex-wrap gap-2" aria-label="Progress">
      {STEPS.map((s, i) => (
        <li
          key={s}
          className={`rounded-full px-3 py-1 text-[13px] font-medium ${i + 1 === step ? "bg-[#1d4ed8] text-white" : i + 1 < step ? "bg-[#e6f4ec] text-[#177245]" : "bg-[#eef1f6] text-[#3d4b63]"}`}
          aria-current={i + 1 === step ? "step" : undefined}
        >
          {s}
        </li>
      ))}
    </ol>
  );
}

export default async function NewMatterPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "matters", "write")) {
    return (
      <div>
        <PageHeader title="New matter" />
        <Card><p>Your role does not allow opening matters. Ask the Firm Owner or a lawyer.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const step = sp.step === "2" ? 2 : sp.step === "3" ? 3 : 1;
  const db = getDb();

  if (step === 1) {
    const clients = await db.client.findMany({
      where: { organizationId: ctx.user.organizationId },
      orderBy: { name: "asc" },
    });
    const passed = clients.filter((c) => c.conflictCheckStatus === "passed");
    const blocked = clients.filter((c) => c.conflictCheckStatus !== "passed");
    return (
      <div>
        <PageHeader title="Open a new matter" />
        <Stepper step={1} />
        {passed.length === 0 ? (
          <Card>
            <p className="text-[15px]">
              No client is ready yet — a matter can only open for a client whose conflict check has passed.
            </p>
            <p className="mt-2 text-[#5b6577]">
              {blocked.length ? "Run the conflict check on a client first." : "Add a client first."}
            </p>
            <div className="mt-4 flex gap-2">
              <Link href="/app/clients"><Button variant="secondary">Go to Clients</Button></Link>
              <Link href="/app/clients/new"><Button>+ New client</Button></Link>
            </div>
          </Card>
        ) : (
          <Card className="max-w-xl">
            <form method="get" action="/app/matters/new">
              <input type="hidden" name="step" value="2" />
              <Field label="Client" htmlFor="clientId" hint="Only clients whose conflict check passed are listed.">
                <select id="clientId" name="clientId" required className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  {passed.map((c) => (
                    <option key={c.id} value={c.id} selected={sp.clientId === c.id}>{c.name}</option>
                  ))}
                </select>
              </Field>
              {blocked.length > 0 && (
                <p className="mb-4 text-[13px] text-[#5b6577]">
                  Not ready yet: {blocked.map((c) => `${c.name} (${c.conflictCheckStatus === "not_run" ? "conflict check not run" : "conflict flagged"})`).join(", ")} —{" "}
                  <Link href="/app/clients">run their conflict check</Link>.
                </p>
              )}
              <Button type="submit">Continue to details</Button>
            </form>
          </Card>
        )}
      </div>
    );
  }

  const client = sp.clientId
    ? await db.client.findFirst({ where: { id: sp.clientId, organizationId: ctx.user.organizationId } })
    : null;
  if (!client) {
    return (
      <div>
        <PageHeader title="Open a new matter" />
        <Stepper step={step} />
        <Card><p>Choose a client first.</p><div className="mt-4"><Link href="/app/matters/new"><Button variant="secondary">← Back to step 1</Button></Link></div></Card>
      </div>
    );
  }
  if (client.conflictCheckStatus !== "passed") {
    return (
      <div>
        <PageHeader title="Open a new matter" />
        <Stepper step={step} />
        <Callout tone="amber">
          <strong>The conflict check for {client.name} has not passed.</strong> No matter can open until it does —{" "}
          <Link href={`/app/clients/${client.id}`}>run the check on the client page</Link>.
        </Callout>
        <div className="mt-4"><Link href="/app/matters/new"><Button variant="secondary">← Back to step 1</Button></Link></div>
      </div>
    );
  }

  const lawyers = await db.user.findMany({
    where: { organizationId: ctx.user.organizationId, status: "active", userRoles: { some: { role: { name: { in: ["Lawyer", "Firm Owner", "Managing Partner"] } } } } },
    orderBy: { name: "asc" },
  });

  if (step === 2) {
    return (
      <div>
        <PageHeader title="Open a new matter" />
        <Stepper step={2} />
        <p className="mb-4 text-[#5b6577]">Client: <strong className="text-[#1a2233]">{client.name}</strong> · conflict check passed.</p>
        <Card className="max-w-xl">
          <form method="get" action="/app/matters/new">
            <input type="hidden" name="step" value="3" />
            <input type="hidden" name="clientId" value={client.id} />
            <Field label="Matter title" htmlFor="title" hint="e.g. Chen v. Northview Holdings">
              <Input id="title" name="title" required defaultValue={sp.title ?? ""} placeholder="Chen v. Northview Holdings" />
            </Field>
            <Field label="Classification" htmlFor="classification">
              <select id="classification" name="classification" defaultValue={sp.classification ?? "Civil litigation"} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                {MATTER_CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="Jurisdiction" htmlFor="jurisdiction">
              <select id="jurisdiction" name="jurisdiction" defaultValue="ON" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="ON">Ontario (ON)</option>
              </select>
            </Field>
            <Field label="Court" htmlFor="court" hint="Optional.">
              <Input id="court" name="court" defaultValue={sp.court ?? ""} placeholder="Ontario Superior Court of Justice" />
            </Field>
            <Field label="Court file number" htmlFor="fileNumber" hint="Optional.">
              <Input id="fileNumber" name="fileNumber" defaultValue={sp.fileNumber ?? ""} placeholder="CV-26-000000" />
            </Field>
            <Field label="Responsible lawyer" htmlFor="responsibleLawyerId">
              <select id="responsibleLawyerId" name="responsibleLawyerId" defaultValue={sp.responsibleLawyerId ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="">No responsible lawyer yet</option>
                {lawyers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </Field>
            <Field label="Stage" htmlFor="stage" hint="Optional — e.g. Discovery, Pleadings.">
              <Input id="stage" name="stage" defaultValue={sp.stage ?? ""} placeholder="Pleadings" />
            </Field>
            <Field label="Fee arrangement" htmlFor="feeArrangement">
              <select id="feeArrangement" name="feeArrangement" defaultValue={sp.feeArrangement ?? "Hourly"} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="Hourly">Hourly</option>
                <option value="Fixed fee">Fixed fee</option>
                <option value="Contingency">Contingency</option>
              </select>
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Fee budget ($)" htmlFor="budget" hint="0 = no budget.">
                <Input id="budget" name="budget" type="number" min="0" defaultValue={sp.budget ?? "0"} />
              </Field>
              <Field label="Fixed fee ($)" htmlFor="fixedFee">
                <Input id="fixedFee" name="fixedFee" type="number" min="0" defaultValue={sp.fixedFee ?? "0"} />
              </Field>
              <Field label="Hourly rate ($)" htmlFor="hourlyRate">
                <Input id="hourlyRate" name="hourlyRate" type="number" min="0" defaultValue={sp.hourlyRate ?? ""} placeholder="300" />
              </Field>
            </div>
            <Field label="Trigger event" htmlFor="triggerEvent" hint="Optional — the event deadlines are calculated from, e.g. Statement of claim served.">
              <Input id="triggerEvent" name="triggerEvent" defaultValue={sp.triggerEvent ?? ""} placeholder="Statement of claim served" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Trigger date" htmlFor="triggerDate">
                <Input id="triggerDate" name="triggerDate" type="date" defaultValue={sp.triggerDate ?? ""} />
              </Field>
              <Field label="Service time" htmlFor="triggerTime" hint="After 4 p.m. counts as served the next day (Rule 3.01).">
                <Input id="triggerTime" name="triggerTime" type="time" defaultValue={sp.triggerTime ?? "12:00"} />
              </Field>
            </div>
            <Field label="Notes" htmlFor="notes" hint="Optional internal notes.">
              <textarea id="notes" name="notes" rows={3} defaultValue={sp.notes ?? ""} className="w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 py-2 text-[15px]" />
            </Field>
            <div className="flex gap-2">
              <Link href="/app/matters/new"><Button variant="secondary" type="button">← Back</Button></Link>
              <Button type="submit">Review matter</Button>
            </div>
          </form>
        </Card>
      </div>
    );
  }

  // Step 3 — review & create.
  const fields: [string, string][] = [
    ["Client", client.name],
    ["Matter title", sp.title ?? "—"],
    ["Classification", sp.classification ?? "—"],
    ["Jurisdiction", sp.jurisdiction ?? "ON"],
    ["Court", sp.court || "—"],
    ["Court file number", sp.fileNumber || "—"],
    ["Responsible lawyer", lawyers.find((l) => l.id === sp.responsibleLawyerId)?.name ?? "—"],
    ["Stage", sp.stage || "—"],
    ["Fee arrangement", sp.feeArrangement ?? "Hourly"],
    ["Fee budget", sp.budget ? `$${sp.budget}` : "$0"],
    ["Fixed fee", sp.fixedFee ? `$${sp.fixedFee}` : "$0"],
    ["Hourly rate", sp.hourlyRate ? `$${sp.hourlyRate}/h` : "—"],
    ["Trigger event", sp.triggerEvent || "—"],
    ["Trigger date", sp.triggerDate || "—"],
    ["Service time", sp.triggerTime || "—"],
  ];
  return (
    <div>
      <PageHeader title="Open a new matter" />
      <Stepper step={3} />
      <Card className="max-w-xl">
        <h2>Review before creating</h2>
        <dl className="mb-4">
          {fields.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4 border-b border-[#d9dee6] py-2 last:border-0">
              <dt className="text-[#5b6577]">{k}</dt>
              <dd className="text-right font-medium">{v}</dd>
            </div>
          ))}
        </dl>
        <p className="mb-4 text-[13px] text-[#5b6577]">
          The matter gets the next firm reference (OD-{new Date().getFullYear()}-NNNN) — unique to your firm. The
          responsible lawyer is added as a participant automatically, as are you as the creator — so a matter
          with no responsible lawyer yet still stays visible to you.
        </p>
        <ActionForm action={createMatterAction} submitLabel="Create matter">
          <input type="hidden" name="clientId" value={client.id} />
          {["title", "classification", "jurisdiction", "court", "fileNumber", "responsibleLawyerId", "stage", "feeArrangement", "budget", "fixedFee", "hourlyRate", "triggerEvent", "triggerDate", "triggerTime", "notes"].map((f) => (
            <input key={f} type="hidden" name={f} value={sp[f] ?? ""} />
          ))}
          <FormFieldError name="clientId" />
          <FormFieldError name="title" />
        </ActionForm>
        <div className="mt-3">
          <Link href={`/app/matters/new?step=2&clientId=${client.id}&${new URLSearchParams(Object.fromEntries(Object.entries(sp).filter(([, v]) => v !== undefined) as [string, string][])).toString()}`}>
            <Button variant="secondary" type="button">← Back to details</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
