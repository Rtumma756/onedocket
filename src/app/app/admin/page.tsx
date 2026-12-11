// Administration — Staff & roles (Firm Owner only).
// Lists every firm user with their roles; assign / revoke go through
// the audited functions in src/lib/admin.ts. A user with no role sees
// nothing until assigned (least privilege); the firm's only Firm
// Owner cannot be removed. Portal roles (External Client /
// External Participant) are granted by registration, not assigned here.
// The list itself lives in ./staff-roles (client): its shared banner
// must survive the revoke unmount, so the forms live there.
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { PageHeader, Card } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listFirmUsers, listRoles } from "@/lib/services/admin";
import { AdminTabs } from "./AdminTabs";
import { StaffRoles } from "./staff-roles";

export const dynamic = "force-dynamic";

async function AdminContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const [users, roles] = await Promise.all([listFirmUsers(db, actor), listRoles(db, actor)]);
  const ownerCount = users.filter((u) => u.roles.some((r) => r.name === "Firm Owner")).length;

  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Staff, roles and permissions, firm profile and the firm-wide audit log. Firm Owner only — every change here is audit-logged.</>}
      />
      <AdminTabs />
      <Card>
        <StaffRoles users={users} roles={roles} ownerCount={ownerCount} />
      </Card>
      <p className="mt-4 text-[13px] text-[#5b6577]">
        Role changes are written to the audit log (role.assign / role.revoke) — see the Audit log tab.
      </p>
    </div>
  );
}

export default async function AdminPage() {
  return guardPage(AdminContent);
}
