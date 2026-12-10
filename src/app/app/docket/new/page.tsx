// SecurCase Phase 4b — New deadline: rule-calculated (the engine
// computes the date and records the counting) or manual.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { RULE_SETS, isLitigationClassification } from "@/lib/engines/rules";
import {PageHeader,  Button, Card, Callout, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { createManualEntryAction, createRuleEntryAction } from "../actions";
import { DOCKET_TYPES } from "@/lib/services/docket";
import { visibleMattersWhere } from "@/lib/access";

export const dynamic = "force-dynamic";

export default async function NewDocketPage({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "docket", "write")) {
    return (
      <div>
        <PageHeader title="Add a deadline" />
        <Card><p>Your role does not allow adding deadlines.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" } });
  const matter = sp.matterId ? matters.find((m) => m.id === sp.matterId) ?? null : null;
  const jur = matter?.jurisdiction ?? "ON";
  const ruleSet = RULE_SETS[jur];
  // Civil-procedure rules apply to litigation matters only. A
  // non-litigation matter (incorporation, conveyance, family) is offered
  // only the firm-rule lines — the engine knows no corporate or
  // conveyancing deadlines, so it offers none rather than wrong ones.
  // The service enforces the same rule server-side.
  const litigation = isLitigationClassification(matter?.classification ?? null);
  const ruleLines = ruleSet ? (litigation ? ruleSet.lines : ruleSet.lines.filter((l) => l.firmRule)) : [];

  return (
    <div>
      <PageHeader title="Add a deadline" />
      <p className="mb-4 text-[#5b6577]">
        Every new deadline starts as <strong>suggested</strong> — a lawyer must confirm it before it becomes
        consequential (Gate G3).
      </p>

      <Card className="mb-6 max-w-xl">
        <form method="get" action="/app/docket/new">
          <Field label="Matter" htmlFor="matterId">
            <select id="matterId" name="matterId" required defaultValue={matter?.id ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">Choose a matter…</option>
              {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="secondary">Choose matter</Button>
        </form>
      </Card>

      {!matter ? (
        <Callout>Choose a matter above to add a deadline to it.</Callout>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card>
            <h2>From a rule</h2>
            <p className="mb-3 text-[13px] text-[#5b6577]">
              {ruleSet ? `${ruleSet.citation} · version ${ruleSet.version} · DEMO — not lawyer-verified` : "No rule set for this jurisdiction."}
              {!litigation && " This is a non-litigation matter, so only the firm's internal-review rule applies — the engine has no corporate, conveyancing or family deadlines."}
            </p>
            {ruleSet && (
              <ActionForm action={createRuleEntryAction} submitLabel="Calculate & add deadline">
                <input type="hidden" name="matterId" value={matter.id} />
                <Field label="Rule" htmlFor="ruleLineId">
                  <select id="ruleLineId" name="ruleLineId" required className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                    {ruleLines.map((l) => (
                      <option key={l.id} value={l.id}>{l.name} ({l.days} days{l.critical ? " · Critical" : ""})</option>
                    ))}
                    {litigation && (
                      <option value={`${jur.toLowerCase()}-limitation`}>{ruleSet.limitation.name} ({ruleSet.limitation.years} years)</option>
                    )}
                  </select>
                  <FormFieldError name="ruleLineId" />
                </Field>
                <Field label="Trigger date" htmlFor="triggerDate" hint="The date the clock starts from — e.g. the date the claim was served.">
                  <Input id="triggerDate" name="triggerDate" type="date" required defaultValue={matter.triggerDate ? matter.triggerDate.toISOString().slice(0, 10) : ""} />
                  <FormFieldError name="triggerDate" />
                </Field>
                <Field label="Service time" htmlFor="serviceTime" hint="Service after 4 p.m. counts as served the next day (Rule 3.01).">
                  <Input id="serviceTime" name="serviceTime" type="time" defaultValue={matter.triggerTime ?? "12:00"} />
                </Field>
                <Field label="Title (optional — defaults to the rule name)" htmlFor="rule-title">
                  <Input id="rule-title" name="title" placeholder="e.g. Serve statement of defence" />
                </Field>
                <div className="mb-4 flex flex-wrap gap-4 text-[15px]">
                  <label className="flex items-center gap-1.5"><input type="checkbox" name="critical" /> Critical deadline</label>
                  <label className="flex items-center gap-1.5"><input type="checkbox" name="clientVisible" /> Share with client</label>
                </div>
              </ActionForm>
            )}
          </Card>

          <Card>
            <h2>By hand</h2>
            <p className="mb-3 text-[13px] text-[#5b6577]">No rule calculation — the date you enter is the date.</p>
            <ActionForm action={createManualEntryAction} submitLabel="Add manual deadline">
              <input type="hidden" name="matterId" value={matter.id} />
              <Field label="Title" htmlFor="manual-title">
                <Input id="manual-title" name="title" required placeholder="e.g. Client meeting" />
                <FormFieldError name="title" />
              </Field>
              <Field label="Type" htmlFor="manual-type">
                <select id="manual-type" name="type" defaultValue="manual" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  {DOCKET_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </Field>
              <Field label="Due date" htmlFor="dueAt">
                <Input id="dueAt" name="dueAt" type="date" required />
                <FormFieldError name="dueAt" />
              </Field>
              <div className="mb-4 flex flex-wrap gap-4 text-[15px]">
                <label className="flex items-center gap-1.5"><input type="checkbox" name="critical" /> Critical deadline</label>
                <label className="flex items-center gap-1.5"><input type="checkbox" name="clientVisible" /> Share with client</label>
              </div>
            </ActionForm>
          </Card>
        </div>
      )}
      <div className="mt-6">
        <Link href="/app/docket"><Button variant="secondary" type="button">← Back to Docket</Button></Link>
      </div>
    </div>
  );
}
