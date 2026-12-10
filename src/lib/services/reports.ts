// SecurCase Phase 4c — Reports service.
//
// Every figure is DERIVED from the same ledger the rest of the app
// reads (time entries, invoices + items, payments, trust transactions)
// through the finance engine — never stored totals, never typed-in
// showcase numbers. Every input is filtered to the viewer's visible
// matters first (visibleMattersWhere), so a scoped user sees only
// their matters' figures — the same rule as the home page.
import {
  firmTotals, matterFinance, summarizeBI, summarizeFinance,
  type FirmTotals,
} from "../engines/finance";
import { requireOrgPermission, visibleMattersWhere, type Actor, type Db } from "../access";

export interface ArAgeingBucket {
  label: string;
  count: number;
  amount: number;
}

export interface ArRow {
  invoiceId: string;
  number: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  clientName: string;
  dueAt: Date | null;
  daysOverdue: number | null;
  outstanding: number;
}

export interface ReportsData {
  totals: FirmTotals;
  matterCount: number;
  byCategory: { category: string; hours: number; dollars: number; billed: number; unbilled: number }[];
  ageing: ArAgeingBucket[];
  arRows: ArRow[];
  perMatter: {
    matterId: string;
    reference: string;
    title: string;
    clientName: string;
    billed: number;
    unbilled: number;
    collected: number;
    outstanding: number;
    trustBalance: number;
    trustReceived: number;
    trustUsed: number;
  }[];
  byLawyer: { name: string; dollars: number; hours: number }[];
  byArea: { area: string; dollars: number; hours: number }[];
  asOf: string;
}

function daysBetween(a: Date, b: Date): number {
  return Math.floor((a.getTime() - b.getTime()) / 86_400_000);
}

export async function loadReports(db: Db, actor: Actor): Promise<ReportsData> {
  requireOrgPermission(actor, "reports", "read");
  const visible = await db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } });
  const visibleIds = visible.map((m) => m.id);
  const today = new Date();
  const todayISO = today.toISOString().slice(0, 10);
  const [matters, entries, invoices, payments, trustTx, users] = await Promise.all([
    db.matter.findMany({
      where: { id: { in: visibleIds } },
      include: { client: { select: { name: true } } },
      orderBy: { reference: "asc" },
    }),
    db.timeEntry.findMany({ where: { matterId: { in: visibleIds } } }),
    db.invoice.findMany({
      where: { matterId: { in: visibleIds } },
      include: { items: true, payments: true, matter: { select: { title: true, reference: true } } },
      orderBy: { createdAt: "desc" },
    }),
    db.payment.findMany({ where: { invoice: { matterId: { in: visibleIds } } } }),
    db.trustTransaction.findMany({ where: { matterId: { in: visibleIds } } }),
    db.user.findMany({ where: { organizationId: actor.organizationId }, select: { id: true, name: true } }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u.name]));

  const entryLikes = entries.map((e) => ({
    matterId: e.matterId,
    date: e.date.toISOString().slice(0, 10),
    category: e.activity,
    hours: Number(e.hours),
    status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
    billing: e.billing,
    owner: e.userId ?? undefined,
    rate: e.rate ?? undefined,
  }));
  const invoiceLikes = invoices.map((i) => ({
    matterId: i.matterId,
    total: i.items.reduce((a, it) => a + it.amount, 0),
    status: i.status,
  }));
  const totals = firmTotals(
    matters.map((m) => ({ id: m.id, budget: m.budget, feeArrangement: m.feeArrangement })),
    entryLikes,
    invoiceLikes,
    payments.map((p) => ({ amount: p.amount })),
    trustTx.map((t) => ({ matterId: t.matterId ?? "", type: t.type, amount: t.amount })),
  );

  // Time by category — the same summarizeFinance the matter page uses.
  const fin = summarizeFinance(entryLikes, 0, 0);
  const byCategory = Object.entries(fin.byCat)
    .map(([category, b]) => ({ category, hours: b.hours, dollars: b.dollars, billed: b.billed, unbilled: b.unbilled }))
    .filter((c) => c.hours > 0 || c.dollars > 0)
    .sort((a, b) => b.dollars - a.dollars);

  // AR ageing — Sent invoices only, aged by due date. Outstanding is
  // the derived invoice total minus payments recorded against it.
  const buckets: ArAgeingBucket[] = [
    { label: "Not yet due", count: 0, amount: 0 },
    { label: "1–30 days overdue", count: 0, amount: 0 },
    { label: "31–60 days overdue", count: 0, amount: 0 },
    { label: "61–90 days overdue", count: 0, amount: 0 },
    { label: "Over 90 days overdue", count: 0, amount: 0 },
  ];
  const arRows: ArRow[] = [];
  for (const inv of invoices) {
    if (inv.status !== "Sent") continue;
    const total = inv.items.reduce((a, it) => a + it.amount, 0);
    const paid = inv.payments.reduce((a, p) => a + p.amount, 0);
    const outstanding = total - paid;
    if (outstanding <= 0) continue;
    const daysOverdue = inv.dueAt ? daysBetween(today, inv.dueAt) : null;
    const bucket =
      daysOverdue == null || daysOverdue <= 0 ? 0
      : daysOverdue <= 30 ? 1
      : daysOverdue <= 60 ? 2
      : daysOverdue <= 90 ? 3 : 4;
    buckets[bucket].count += 1;
    buckets[bucket].amount += outstanding;
    arRows.push({
      invoiceId: inv.id,
      number: inv.number,
      matterId: inv.matterId,
      matterTitle: inv.matter.title,
      matterReference: inv.matter.reference,
      clientName: matters.find((m) => m.id === inv.matterId)?.client.name ?? "—",
      dueAt: inv.dueAt,
      daysOverdue,
      outstanding,
    });
  }
  arRows.sort((a, b) => (b.daysOverdue ?? -1) - (a.daysOverdue ?? -1));

  // Per-matter rollup — matterFinance per matter, same engine as the
  // matter detail page, so the report can never disagree with it.
  const perMatter = matters.map((m) => {
    const f = matterFinance(
      { id: m.id, budget: m.budget, feeArrangement: m.feeArrangement },
      entryLikes,
      invoiceLikes,
      trustTx.map((t) => ({ matterId: t.matterId ?? "", type: t.type, amount: t.amount })),
    );
    return {
      matterId: m.id,
      reference: m.reference,
      title: m.title,
      clientName: m.client.name,
      billed: f.billed,
      unbilled: f.unbilled,
      collected: f.collected,
      outstanding: f.outstanding,
      trustBalance: f.trust.balance,
      trustReceived: f.trust.received,
      trustUsed: f.trust.used,
    };
  });

  // Work by lawyer and by area — summarizeBI slices over the same
  // visible entries, so the slices reconcile with the totals above.
  const bi = summarizeBI(
    matters.map((m) => ({ id: m.id, name: m.title, client: m.client.name, practiceArea: m.classification ?? undefined, budget: m.budget, feeArrangement: m.feeArrangement })),
    entryLikes,
    {},
    users.map((u) => ({ id: u.id })),
  );
  const byLawyer = Object.entries(bi.byLawyer)
    .map(([ownerId, v]) => ({ name: userById.get(ownerId) ?? ownerId, dollars: v.dollars, hours: v.hours }))
    .filter((r) => r.dollars > 0 || r.hours > 0)
    .sort((a, b) => b.dollars - a.dollars);
  const byArea = Object.entries(bi.byArea)
    .map(([area, v]) => ({ area, dollars: v.dollars, hours: v.hours }))
    .filter((r) => r.dollars > 0 || r.hours > 0)
    .sort((a, b) => b.dollars - a.dollars);

  return {
    totals,
    matterCount: matters.length,
    byCategory,
    ageing: buckets,
    arRows,
    perMatter,
    byLawyer,
    byArea,
    asOf: todayISO,
  };
}
