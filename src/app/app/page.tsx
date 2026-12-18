// Signed-in home — proves the database round-trip: the signed-in user,
// the organisation, and the matter count all come from the database.
// Anything not yet built is labelled as not built; nothing is presented
// as working before it is.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { loadFirmProof } from "@/lib/firm";
import { countMatterAuditEvents } from "@/lib/audit";
import { visibleMattersWhere } from "@/lib/access";
import { fmtMoneyWhole, plural } from "@/lib/utils";
import { TRUST_VALIDATION_NOTE } from "@/lib/services/trust";
import {PageHeader,  Button, Callout, Card, EmptyState, Pill, StatCard } from "@/components/ui/primitives";

// KPI icon tiles (QA D2): one consistent inline-SVG set — same 24px
// viewBox, stroke width and round caps as the landing trust-bar icons —
// instead of unicode glyphs, which render inconsistently per platform.
// Decorative only (aria-hidden via the StatCard tile); figures unchanged.
function KpiIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}
const KPI_ICONS = {
  matters: "M4 8a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8Z",
  workValue: "M12 3v18M16.2 6.4c-.9-1-2.4-1.6-4.2-1.6-2.3 0-4.2 1.2-4.2 3 0 4.2 8.4 2.4 8.4 6.2 0 1.8-1.9 3-4.2 3-1.9 0-3.5-.7-4.4-1.9",
  trust: "M12 4v15M7 21h10M12 7H5m7 0h7M5 7 2.8 13a3.4 3.4 0 0 0 4.4 0L5 7Zm14 0-2.2 6a3.4 3.4 0 0 0 4.4 0L19 7Z",
  utilisation: "M4 20V4m0 16h16M7 15l4-4 3 3 5-6m-4 0h4v4",
};

export const dynamic = "force-dynamic";

export default async function AppHome() {
  const ctx = await requireSession();
  const { user } = ctx;

  if (!isDatabaseConfigured()) {
    return (
      <div>
        <h1>Home</h1>
        <Callout tone="amber">
          <strong>Database not connected.</strong> This deployment has no database attached, so no firm data can be
          shown. Connect a database to see your matters, deadlines and figures.
        </Callout>
        <p className="mt-4 text-[15px] text-[#5b6577]">
          Signed in as {user.name} ({user.email}) · {user.roles.join(", ")}.
        </p>
      </div>
    );
  }

  const db = getDb();
  // The home figures are scoped to the viewing user (loadFirmProof):
  // a user who can open 1 matter sees that matter's figures, never the
  // firm's totals. The Matters table below was already viewer-scoped
  // (BUG 8); the StatCards above it were org-wide, which is the
  // inconsistency this round fixes.
  const actor = { userId: user.id, organizationId: user.organizationId, roles: user.roles };
  const [matterCount, proof, visibleMatters] = await Promise.all([
    db.matter.count({ where: visibleMattersWhere(actor) }),
    loadFirmProof(user.organizationId, actor),
    db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } }),
  ]);
  // NIT-1 (Dec 7 follow-up round): the audit count is scoped to the
  // viewer — only events on matters they can see. The old org-wide
  // count let a scoped user infer firm-wide activity.
  const auditCount = await countMatterAuditEvents(
    db,
    user.organizationId,
    visibleMatters.map((m) => m.id),
  );
  const matters = await db.matter.findMany({
    where: visibleMattersWhere(actor),
    orderBy: { createdAt: "asc" },
    take: 6,
    include: { client: true },
  });

  return (
    <div>
      <PageHeader title={<>Welcome back, {user.name}.</>}
        subtitle={<>Signed in as {user.email} · {user.roles.join(", ")} · MFA{" "}
            {user.mfaEnabled ? "on" : "off — set it up"}</>}
        actions={<>{/* Finding #5 (Phase 4c fix round): the "+ New matter" button
            used to show to EVERYONE and linked to the matters list,
            not the creation form. It is now gated on matters.write
            and links to /app/matters/new — a user who cannot create a
            matter sees no button at all. */}
        {hasPermission(user.roles, "matters", "write") && (
          <Link href="/app/matters/new">
            <Button>+ New matter</Button>
          </Link>
        )}</>} />

      {proof ? (
        <>
        <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard
            figure={String(proof.matterCount)}
            icon={<KpiIcon d={KPI_ICONS.matters} />}
            caption="Open matters you can see"
            action={<Link href="/app/matters">See matters →</Link>}
          />
          <StatCard
            figure={fmtMoneyWhole(proof.totalWorkValue)}
            icon={<KpiIcon d={KPI_ICONS.workValue} />}
            caption={`Total work value on your matters · billed ${fmtMoneyWhole(proof.billed)} + unbilled ${fmtMoneyWhole(proof.unbilled)}`}
            action={<Link href="/app/time-billing">Time & billing →</Link>}
          />
          <StatCard
            figure={fmtMoneyWhole(proof.trust.balance)}
            icon={<KpiIcon d={KPI_ICONS.trust} />}
            caption="Trust balance on your matters — separate, never fees"
            // Finding #5: do not link a user to a page they would be
            // denied on — the Trust link is gated on trust.read.
            action={hasPermission(user.roles, "trust", "read") ? <Link href="/app/trust">Trust & retainers →</Link> : undefined}
          />
          <StatCard
            figure={`${proof.utilization}%`}
            icon={<KpiIcon d={KPI_ICONS.utilisation} />}
            caption="Billable utilisation on your matters"
            // Finding #5: same gate for Reports (reports.read).
            action={hasPermission(user.roles, "reports", "read") ? <Link href="/app/reports">Reports →</Link> : undefined}
          />
        </div>
        {/* BUG-2: the trust figure above carries the G1 label — high-level
            validation by Ana, Ontario lawyer; one more review round pending
            (Gate G1 open). */}
        <p className="mb-6 -mt-3 text-[13px] text-[#5b6577]">{TRUST_VALIDATION_NOTE}.</p>
        </>
      ) : (
        <EmptyState
          title="No firm data yet"
          body="The database is connected but no organisation or matters were found. Run the seed script to load the demo firm."
        />
      )}

      <Card>
        <div className="flex items-center justify-between">
          <h2>My Matters</h2>
          <Link href="/app/matters" className="text-[13px]">
            View All →
          </Link>
        </div>
        <p className="text-[13px] text-[#5b6577]">
          {plural(matterCount, "matter")} · {plural(auditCount, "audit event")} on your matters · Data from the database, just now.
        </p>
        {matters.length === 0 ? (
          <EmptyState title="No matters yet" body="Open your first matter to get started." />
        ) : (
          <table className="od-responsive mt-4 w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Client</th>
                <th className="py-2 pr-2 font-medium">Reference</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {matters.map((m) => (
                <tr key={m.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Matter" className="py-3 pr-2 font-semibold">
                    {m.title}
                  </td>
                  <td data-label="Client" className="py-3 pr-2">
                    {m.client.name}
                  </td>
                  <td data-label="Reference" className="py-3 pr-2 font-mono text-[13px]">
                    {m.reference}
                  </td>
                  <td data-label="Status" className="py-3">
                    <Pill tone={m.status === "open" ? "green" : "info"}>{m.status === "open" ? "Open" : m.status}</Pill>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <div className="mt-6">
        <Callout>
          <strong>What&apos;s built:</strong> the client portal — My Cases (own matters, status, progress,
          shared dates, shared documents, retainer balance, invoices), My Documents, Appointments, Billing &amp;
          Payments, Messages, Tasks &amp; Requests and Profile for client-role users, with the firm pages closed to
          them — on top of Trust &amp; Retainers, Reports, case-outline view, Matters, Clients, Docketing &amp;
          calendar, Documents, Tasks, Time &amp; Billing, the AI Assistant, and Administration (staff &amp; roles,
          firm profile, firm-wide audit log, add a user) for the Firm Owner.
        </Callout>
      </div>
    </div>
  );
}
