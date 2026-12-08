// OneDocket Phase 4c — Retainers. One retainer per matter; the
// balance is DERIVED from the trust ledger for the matter (received −
// used), never stored. A retainer whose derived balance falls below
// its threshold shows the replenish alert.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { guardPage, requireOrgPermission, visibleMattersWhere } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Callout, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listRetainers, TRUST_VALIDATION_NOTE } from "@/lib/services/trust";
import { isClientActor } from "@/lib/services/portal";
import { CreateRetainerCard } from "./create-retainer";
import { ClientRetainerView } from "./client-view";

export const dynamic = "force-dynamic";

async function RetainerPageContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  // Phase 4e: a client-role user gets the portal retainer view — their
  // own balances, no firm UI — instead of the firm Retainers page.
  if (isClientActor(ctx.user.roles)) return <ClientRetainerView actor={actor} />;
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
        <h1>
          Retainers <Pill tone="amber">Beta</Pill>
        </h1>
        <p className="text-[#5b6577]">
          One retainer per matter. The balance is derived from the trust ledger — never stored — and the alert fires
          when it falls below the threshold you set.
        </p>
      </div>

      <div className="mb-4">
        <Callout tone="amber">
          <strong>{TRUST_VALIDATION_NOTE}.</strong> Retainer balances come from the trust ledger — high-level
          validation by Ana, Ontario lawyer; one more review round pending.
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
        // BUG-1: the create card is a client wrapper that stays mounted
        // — the "Retainer created" confirmation lives in its banner, so
        // it survives the form being replaced once the last matter gets
        // a retainer.
        <CreateRetainerCard
          mattersWithoutRetainer={mattersWithoutRetainer.map((m) => ({ id: m.id, title: m.title, reference: m.reference }))}
        />
      )}
    </div>
  );
}

// BUG-3: a permission denial while this page loads renders the
// plain-words 403 page (src/app/forbidden.tsx), not a generic 500.
export default async function RetainerPage() {
  return guardPage(RetainerPageContent);
}
