// Firm figures for the public homepage — computed from the seed ledger,
// never hardcoded. Returns null when no database is connected, so the
// homepage renders a plain "database not connected" state instead of
// fake figures.
import { getDb, isDatabaseConfigured } from "./db";
import { firmTotals, type FirmTotals } from "./engines/finance";

export interface HomepageProof extends FirmTotals {
  matterCount: number;
  organizationName: string;
}

export async function loadHomepageProof(): Promise<HomepageProof | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const db = getDb();
    const org = await db.organization.findFirst({ orderBy: { createdAt: "asc" } });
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
