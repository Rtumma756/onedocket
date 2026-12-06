// Firm figures for the public homepage and the signed-in app home.
//
// PUBLIC HOMEPAGE (loadHomepageProof): the figures are STATIC DEMO
// CONSTANTS — fixed illustrative numbers, clearly marked DEMO — and the
// function never touches the database. The previous version queried the
// first organisation's live ledger and published its aggregate figures
// on the public, unauthenticated homepage (QA Bug 4, Phase 4a fix
// round); that pattern would publish a real firm's figures. The public
// page must never query live firm aggregates.
//
// SIGNED-IN APP HOME (loadFirmProof): the live, organisation-scoped
// figures for the signed-in user's own firm, computed from that org's
// ledger. Only ever called behind authentication.
import { getDb, isDatabaseConfigured } from "./db";
import { firmTotals, type FirmTotals } from "./engines/finance";

export interface HomepageProof extends FirmTotals {
  matterCount: number;
  organizationName: string;
}

// DEMO PROOF — fixed illustrative figures for the public homepage.
// These are the canonical seed's reconciliation figures, frozen as
// constants so the public page shows the same shape of proof without
// reading any firm's live data. DEMO ONLY: they describe the demo firm
// (Harbour Law LLP) as an example, never a real ledger. If the canonical
// seed figures change, update these and the test in
// tests/homepage-proof.test.ts fails until you do.
export const DEMO_HOMEPAGE_PROOF: HomepageProof = {
  billed: 29200,
  unbilled: 6650,
  totalWorkValue: 35850,
  recordedHours: 99.5,
  nonBillHours: 8,
  totalHours: 107.5,
  utilization: 93,
  collected: 13400,
  outstanding: 15800,
  invoiced: 29200,
  paymentsTotal: 13400,
  trust: { received: 18500, used: 4600, balance: 13900 },
  matterCount: 6,
  organizationName: "Harbour Law LLP",
};

// Public homepage proof: static demo constants only. No database access.
export async function loadHomepageProof(): Promise<HomepageProof> {
  return DEMO_HOMEPAGE_PROOF;
}

// Signed-in app home proof: live figures for one organisation, computed
// from that org's own ledger. Returns null when no database is
// connected or the org has no data.
export async function loadFirmProof(organizationId: string): Promise<HomepageProof | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const db = getDb();
    const org = await db.organization.findUnique({ where: { id: organizationId } });
    if (!org) return null;
    const [matters, entries, invoices, payments, trustTx] = await Promise.all([
      db.matter.findMany({ where: { organizationId: org.id } }),
      db.timeEntry.findMany({ where: { matter: { organizationId: org.id } } }),
      db.invoice.findMany({ where: { matter: { organizationId: org.id } }, include: { items: true } }),
      db.payment.findMany({ where: { invoice: { matter: { organizationId: org.id } } } }),
      db.trustTransaction.findMany({ where: { trustAccount: { organizationId: org.id } } }),
    ]);
    const totals = firmTotals(
      matters.map((m) => ({ id: m.id, budget: m.budget, feeArrangement: m.feeArrangement })),
      entries.map((e) => ({
        matterId: e.matterId,
        date: e.date.toISOString().slice(0, 10),
        category: e.activity,
        hours: Number(e.hours),
        status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
        billing: e.billing,
        owner: e.userId ?? undefined,
      })),
      invoices.map((i) => ({ matterId: i.matterId, total: i.items.reduce((a, it) => a + it.amount, 0), status: i.status })),
      payments.map((p) => ({ amount: p.amount })),
      trustTx.map((t) => ({ matterId: t.matterId ?? "", type: t.type, amount: t.amount })),
    );
    return { ...totals, matterCount: matters.length, organizationName: org.name };
  } catch {
    return null;
  }
}
