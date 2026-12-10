// Administration — Staff & roles (Firm Owner only).
// Lists every firm user with their roles; assign / revoke go through
// the audited functions in src/lib/admin.ts. A user with no role sees
// nothing until assigned (least privilege); the firm's only Firm
// Owner cannot be removed. Portal roles (External Client /
// External Participant) are granted by registration, not assigned here.
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { PageHeader, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listFirmUsers, listRoles } from "@/lib/services/admin";
import { AdminTabs } from "./AdminTabs";
import { assignRoleAction, revokeRoleAction } from "./actions";

export const dynamic = "force-dynamic";

// Portal roles come from client self-registration — the Firm Owner
// never assigns them to staff here.
const STAFF_ROLES = ["Firm Owner", "Managing Partner", "Lawyer", "Paralegal", "Legal Assistant", "Accounting Staff", "Law Clerk"];

function statusPill(status: string) {
  switch (status) {
    case "active": return <Pill tone="green">Active</Pill>;
    case "pending": return <Pill tone="amber">Pending — not yet accepted</Pill>;
    case "suspended": return <Pill tone="red">Suspended</Pill>;
    case "invited": return <Pill tone="info">Invited</Pill>;
    default: return <Pill tone="info">{status}</Pill>;
  }
}

async function AdminContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const [users, roles] = await Promise.all([listFirmUsers(db, actor), listRoles(db, actor)]);
  const assignable = roles.filter((r) => STAFF_ROLES.includes(r.name));
  const ownerCount = users.filter((u) => u.roles.some((r) => r.name === "Firm Owner")).length;

  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Staff, roles and permissions, firm profile and the firm-wide audit log. Firm Owner only — every change here is audit-logged.</>}
      />
      <AdminTabs />
      <Card>
        <h2>Staff — {users.length} user{users.length === 1 ? "" : "s"}</h2>
        <p className="mt-1 text-[13px] text-[#5b6577]">
          A user with no role sees nothing until a role is assigned. Removing a role takes effect on the next sign-in.
          {ownerCount === 1 && " This firm has one Firm Owner — that role cannot be removed until another owner is assigned."}
        </p>
        {users.length === 0 ? (
          <div className="mt-4"><EmptyState title="No staff yet" body="Add a user to bring them into the firm." /></div>
        ) : (
          <ul className="mt-4 divide-y divide-[#d9dee6]">
            {users.map((u) => {
              const held = new Set(u.roles.map((r) => r.id));
              const available = assignable.filter((r) => !held.has(r.id));
              const isSoleOwner = u.roles.some((r) => r.name === "Firm Owner") && ownerCount <= 1;
              return (
                <li key={u.id} className="py-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-[15px]">{u.name}</strong>
                    {statusPill(u.status)}
                    {u.roles.length === 0 && <Pill tone="amber">No role — sees nothing</Pill>}
                  </div>
                  <p className="mt-0.5 text-[13px] text-[#5b6577]">{u.email}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {u.roles.map((r) => (
                      <span key={r.id} className="inline-flex items-center gap-1 rounded-full bg-[#eef1f6] px-2.5 py-0.5 text-[12px] font-medium text-[#3d4b63]">
                        {r.name}
                        {!(r.name === "Firm Owner" && isSoleOwner) && (
                          <ActionForm action={revokeRoleAction} submitLabel="× Remove" buttonVariant="ghost" buttonClassName="h-6 min-h-0 px-2 text-[12px]" className="inline">
                            <input type="hidden" name="userId" value={u.id} />
                            <input type="hidden" name="roleId" value={r.id} />
                          </ActionForm>
                        )}
                      </span>
                    ))}
                  </div>
                  {available.length > 0 && (
                    <div className="mt-3 max-w-md">
                      <ActionForm action={assignRoleAction} submitLabel="Assign role">
                        <input type="hidden" name="userId" value={u.id} />
                        <label htmlFor={`role-${u.id}`} className="mb-1 block text-[13px] font-medium text-[#1a2233]">Assign a role to {u.name}</label>
                        <select
                          id={`role-${u.id}`}
                          name="roleId"
                          required
                          className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
                        >
                          {available.map((r) => (
                            <option key={r.id} value={r.id}>{r.name}</option>
                          ))}
                        </select>
                      </ActionForm>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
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
