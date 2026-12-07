// Signed-in home — proves the database round-trip: the signed-in user,
// the organisation, and the matter count all come from the database.
// Anything not yet built is labelled as not built; nothing is presented
// as working before it is.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { loadFirmProof } from "@/lib/firm";
import { countMatterAuditEvents } from "@/lib/audit";
import { visibleMattersWhere } from "@/lib/access";
import { fmtMoneyWhole, plural } from "@/lib/utils";
import { Button, Callout, Card, EmptyState, Pill, StatCard } from "@/components/ui/primitives";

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
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Welcome back, {user.name.split(" ")[0]}.</h1>
          <p className="text-[#5b6577]">
            Signed in as {user.email} · {user.roles.join(", ")} · MFA{" "}
            {user.mfaEnabled ? "on" : "off — set it up"}
          </p>
        </div>
        <Link href="/app/matters">
          <Button>+ New matter</Button>
        </Link>
      </div>

      {proof ? (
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
            action={
              <span>
                <Pill tone="teal">Trust — separate</Pill>
              </span>
            }
          />
          <StatCard
            figure={`${proof.utilization}%`}
            caption="Billable utilisation on your matters"
            action={<Link href="/app/reports">Reports →</Link>}
          />
        </div>
      ) : (
        <EmptyState
          title="No firm data yet"
          body="The database is connected but no organisation or matters were found. Run the seed script to load the demo firm."
        />
      )}

      <Card>
        <h2>Matters</h2>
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
          <strong>What&apos;s built in Phase 4b:</strong> Matters, Clients (with the conflict-check gate), Docketing
          &amp; calendar, Documents (stored in the database), Tasks, and Time &amp; Billing — on top of the Phase 4a
          foundation (design-system components, the data model, the deadline and finance engines, real auth with MFA,
          permissions, and the append-only audit log).{" "}
          <strong>Not built yet:</strong> Trust &amp; Retainers, Reports and Administration (Phase 4c), the AI
          Assistant (Phase 4d) and the client portal (Phase 4e). They are listed in the navigation so you can see
          where they will live, and each one says plainly that it is not built yet.
        </Callout>
      </div>
    </div>
  );
}
