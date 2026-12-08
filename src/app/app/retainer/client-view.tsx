// OneDocket Phase 4e — the client view of /app/retainer ("Retainer
// Balance" in the client navigation). The same derived figures as the
// firm Retainers page (listRetainers, scoped to the client's visible
// matters — i.e. their own), but none of the firm UI: no create form,
// no link to the firm trust page, and matter links go to the portal
// case page, not the firm matter page. A client with no retainer sees
// the honest empty state, never another client's figures.
import Link from "next/link";
import { getDb } from "@/lib/db";
import { fmtMoneyWhole } from "@/lib/utils";
import { Callout, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { listRetainers, TRUST_VALIDATION_NOTE } from "@/lib/services/trust";
import type { Actor } from "@/lib/access";
import { PortalNote } from "@/components/portal";

export async function ClientRetainerView({ actor }: { actor: Actor }) {
  const retainers = await listRetainers(getDb(), actor);

  return (
    <div>
      <div className="mb-3">
        <h1>
          Retainer Balance <Pill tone="amber">Beta</Pill>
        </h1>
        <p className="text-[#5b6577]">
          The money you have in trust with the firm, per case. The balance is derived from the trust ledger — never
          stored.
        </p>
      </div>

      <div className="mb-4">
        <p className="mb-3 text-[15px] text-[#5b6577]">
          Online payment isn&apos;t set up yet — contact your lawyer to pay. When your lawyer sets a retainer, you can top it up here once payment is connected.
        </p>
        <Callout tone="amber">
          <strong>{TRUST_VALIDATION_NOTE}.</strong> Retainer balances come from the trust ledger — high-level
          validation by Ana, Ontario lawyer; one more review round pending.
        </Callout>
      </div>

      {retainers.length === 0 ? (
        <EmptyState
          title="No retainer yet"
          body="When your lawyer records a retainer for one of your cases, its balance appears here."
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Case</th>
                <th className="py-2 pr-2 font-medium">Initial retainer</th>
                <th className="py-2 pr-2 font-medium">Trust balance</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {retainers.map((r) => (
                <tr key={r.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Case" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/my-cases/${r.matterId}`}>{r.matterTitle}</Link>
                    <div className="text-[13px] font-normal text-[#5b6577]">
                      <span className="font-mono">{r.matterReference}</span>
                    </div>
                  </td>
                  <td data-label="Initial retainer" className="py-3 pr-2">{fmtMoneyWhole(r.amount)}</td>
                  <td data-label="Trust balance" className="py-3 pr-2 font-semibold">
                    {fmtMoneyWhole(r.balance)}
                    <div className="text-[13px] font-normal text-[#5b6577]">
                      received {fmtMoneyWhole(r.received)} · used {fmtMoneyWhole(r.used)}
                    </div>
                  </td>
                  <td data-label="Status" className="py-3">
                    {r.belowThreshold ? (
                      <Pill tone="amber">Below threshold — replenish</Pill>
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
      <p className="mt-4 text-[15px] text-[#5b6577]">
        To top up a retainer, contact your lawyer — replenishments are recorded by the firm.
      </p>
      <PortalNote />
    </div>
  );
}
