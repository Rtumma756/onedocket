// OneDocket Phase 4c — Retainers. One retainer per matter; the
// balance is DERIVED from the trust ledger for the matter (received −
// used), never stored. A retainer whose derived balance falls below
// its threshold shows the replenish alert.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { requireOrgPermission, visibleMattersWhere } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Callout, Card, EmptyState, Field, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listRetainers, TRUST_NOT_VALIDATED } from "@/lib/services/trust";
import { createRetainerAction } from "./actions";

export const dynamic = "force-dynamic";

export default async function RetainerPage() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  requireOrgPermission(actor, "trust", "read");
  const db = getDb();
  const [retainers, matters] = await Promise.all([
    listRetainers(db, actor),
    db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { reference: "asc" }, select: { id: true, title: true, reference: true } }),
  ]);
  const canWrite = hasPermission(ctx.user.roles, "trust", "write");
  const retainerMatterIds = new Set(retainers.map((r) => r.matterId));
  const mattersWithoutRetainer = matters.filter((m) => !retainerMatterIds.has(m.id));

  return (
    <div>
      <div className="mb-3">
        <h1>Retainers</h1>
        <p className="text-[#5b6577]">
          One retainer per matter. The balance is derived from the trust ledger — never stored — and the alert fires
          when it falls below the threshold you set.
        </p>
      </div>

      <div className="mb-4">
        <Callout tone="amber">
          <strong>{TRUST_NOT_VALIDATED}.</strong> Retainer balances come from the trust ledger; the ledger has not
          been reviewed by an Ontario lawyer for legal-accounting rules.
        </Callout>
      </div>

      {retainers.length === 0 ? (
        <EmptyState title="No retainers yet" body="Create a retainer against a matter — the initial amount goes into trust as a receipt." />
      ) : (
        <Card className="mb-6">
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Initial retainer</th>
                <th className="py-2 pr-2 font-medium">Trust balance</th>
                <th className="py-2 pr-2 font-medium">Threshold</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {retainers.map((r) => (
                <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Matter" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/matters/${r.matterId}`}>{r.matterTitle}</Link>
                    <div className="text-[13px] font-normal text-[#5b6577]">{r.clientName} · <span className="font-mono">{r.matterReference}</span></div>
                  </td>
                  <td data-label="Initial retainer" className="py-3 pr-2">{fmtMoneyWhole(r.amount)}</td>
                  <td data-label="Trust balance" className="py-3 pr-2 font-semibold">
                    {fmtMoneyWhole(r.balance)}
                    <div className="text-[13px] font-normal text-[#5b6577]">received {fmtMoneyWhole(r.received)} · used {fmtMoneyWhole(r.used)}</div>
                  </td>
                  <td data-label="Threshold" className="py-3 pr-2">{r.thresholdAlertAt == null ? "—" : fmtMoneyWhole(r.thresholdAlertAt)}</td>
                  <td data-label="Status" className="py-3">
                    {r.belowThreshold ? (
                      <>
                        <Pill tone="amber">Below threshold — replenish</Pill>
                        <div className="mt-1"><Link href="/app/trust">Record a replenishment →</Link></div>
                      </>
                    ) : (
                      <Pill tone="green">Funded</Pill>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {canWrite && (
        <Card>
          <h2>Create a retainer</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            The initial amount is deposited into trust as a receipt in the same step. A matter that already has a
            retainer cannot get a second one — replenish it from the Trust page instead.
          </p>
          {mattersWithoutRetainer.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">Every matter you can see already has a retainer.</p>
          ) : (
            <ActionForm action={createRetainerAction} submitLabel="Create retainer">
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
            </ActionForm>
          )}
          <div className="mt-4">
            <Link href="/app/trust"><Button variant="secondary">← Back to Trust</Button></Link>
          </div>
        </Card>
      )}
    </div>
  );
}
