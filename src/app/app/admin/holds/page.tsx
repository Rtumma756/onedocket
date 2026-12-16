// Administration — legal holds, retention & quarantine (Firm Owner
// only; requireSession MFA gates, service-layer owner gate).
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong, orgTimezone } from "@/lib/access";
import { PageHeader } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listHolds, listRetentionPolicies } from "@/lib/services/holds";
import { BASIC_SCREENING_LABEL, listQuarantine } from "@/lib/services/scan";
import { AdminTabs } from "../AdminTabs";
import { HoldsAdmin } from "./holds-admin";

export const dynamic = "force-dynamic";

async function HoldsContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const tz = await orgTimezone(db, actor.organizationId);
  const [holds, policies, quarantine, matters, clients] = await Promise.all([
    listHolds(db, actor),
    listRetentionPolicies(db, actor),
    listQuarantine(db, actor),
    db.matter.findMany({
      where: { organizationId: actor.organizationId },
      select: { id: true, reference: true, title: true }, orderBy: { reference: "asc" }, take: 500,
    }),
    db.client.findMany({
      where: { organizationId: actor.organizationId },
      select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500,
    }),
  ]);
  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Legal holds, retention and the upload quarantine queue. {BASIC_SCREENING_LABEL}. Firm Owner only — every change is audit-logged.</>}
      />
      <AdminTabs />
      <HoldsAdmin
        holds={holds.map((h) => ({
          id: h.id, name: h.name, reason: h.reason, status: h.status,
          scopeLabel: h.scopeParsed.type === "org" ? "Whole firm"
            : h.scopeParsed.type === "client" ? "Client"
            : h.scopeParsed.type === "document" ? "Document"
            : h.matter ? `${h.matter.reference} — ${h.matter.title}` : "Matter",
          placedAt: fmtDateLong(h.placedAt, tz), placedBy: h.placedBy.name,
          releasedAt: h.releasedAt ? fmtDateLong(h.releasedAt, tz) : null,
        }))}
        policies={policies.map((p) => ({
          id: p.id, name: p.name, entityType: p.entityType,
          retainDays: p.retainDays, action: p.action, status: p.status,
        }))}
        quarantine={quarantine.map((q) => ({
          kind: q.kind, id: q.id, name: q.name, matterReference: q.matterReference,
          scanStatus: q.scanStatus, scanDetail: q.scanDetail,
          scannedAt: q.scannedAt ? fmtDateLong(q.scannedAt, tz) : null, sizeBytes: q.sizeBytes,
        }))}
        matters={matters.map((m) => ({ id: m.id, label: `${m.reference} — ${m.title}` }))}
        clients={clients}
      />
    </div>
  );
}

export default async function AdminHoldsPage() {
  return guardPage(HoldsContent);
}
