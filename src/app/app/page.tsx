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
      <PageHeader title={<>Welcome back, {user.name.split(" ")[0]}.</>}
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
            caption="Open matters you can see"
            action={<Link href="/app/matters">See matters →</Link>}
          />
          <StatCard
            figure={fmtMoneyWhole(proof.totalWorkValue)}
            caption={`Total work value on your matters · billed ${fmtMoneyWhole(proof.billed)} + unbilled ${fmtMoneyWhole(proof.unbilled)}`}
            action={<Link href="/app/time-billing">Time & billing →</Link>}
          />
          <StatCard
            figure={fmtMoneyWhole(proof.trust.balance)}
            caption="Trust balance on your matters — separate, never fees"
            // Finding #5: do not link a user to a page they would be
            // denied on — the Trust link is gated on trust.read.
            action={hasPermission(user.roles, "trust", "read") ? <Link href="/app/trust">Trust & retainers →</Link> : undefined}
          />
          <StatCard
            figure={`${proof.utilization}%`}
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
          <strong>What&apos;s built in Phase 4e:</strong> the client portal — My Cases (own matters, status, progress,
          shared dates, shared documents, retainer balance, invoices), My Documents, Appointments and Billing &amp;
          Payments for client-role users, with the firm pages closed to them — on top of Phase 4c (Trust &amp;
          Retainers, Reports, case-outline view), Phase 4b (Matters, Clients, Docketing &amp; calendar, Documents,
          Tasks, Time &amp; Billing) and the Phase 4a foundation. <strong>Not built yet:</strong> Administration (a
          later phase), the AI Assistant (Phase 4d), and the portal&apos;s Messages, Tasks &amp; Requests and Profile
          sections (a later phase). They are listed in the navigation so you can see where they will live, and each
          one says plainly that it is not built yet.
        </Callout>
      </div>
    </div>
  );
}
