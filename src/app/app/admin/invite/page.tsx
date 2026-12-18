// Administration — Add a user (Firm Owner only).
// What exists today, stated honestly:
//   - Clients join through the firm's public registration link
//     (/auth/register?firm=<slug>) — the existing self-registration
//     path. People who already registered show below as pending until
//     the firm accepts them on the Intake page.
//   - Staff are invited with a set-your-own-password link
//     (src/lib/services/staff-invites.ts, Dec 14, 2026). No email
//     provider is connected (src/lib/services/mail.ts), so the link
//     is shown on screen for the owner to share — never claimed as
//     emailed.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { PageHeader, Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getFirmProfile, listPendingUsers, listRoles } from "@/lib/services/admin";
import { listStaffInvites } from "@/lib/services/staff-invites";
import { StaffInvitePanel } from "./staff-invite-panel";
import { AdminTabs } from "../AdminTabs";

export const dynamic = "force-dynamic";

async function InviteContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const [firm, pending, roles, invites] = await Promise.all([
    getFirmProfile(db, actor),
    listPendingUsers(db, actor),
    listRoles(db, actor),
    listStaffInvites(db, actor),
  ]);

  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Bring people into the firm. Clients register themselves through the firm's link; staff join through an invite link you share.</>}
      />
      <AdminTabs />
      <Card className="mb-6">
        <h2>Add a client</h2>
        {firm?.slug ? (
          <>
            <p className="mt-2 text-[15px]">
              Share the firm's registration link:{" "}
              <Link href={`/auth/register?firm=${firm.slug}`} className="font-mono text-[13px] break-all">
                /auth/register?firm={firm.slug}
              </Link>
            </p>
            <p className="mt-2 text-[13px] text-[#5b6577]">
              The person registers, describes their case, and lands as pending. The firm reviews and accepts them from Intake — they see nothing until accepted.
            </p>
          </>
        ) : (
          <p className="mt-2 text-[15px] text-[#5b6577]">
            No registration slug is set, so there is no public sign-up link yet. Set one on the Firm profile tab.
          </p>
        )}
      </Card>
      <Card className="mb-6">
        <h2>Waiting to be accepted — {pending.length}</h2>
        {pending.length === 0 ? (
          <div className="mt-4"><EmptyState title="Nobody waiting" body="People who register through the firm's link appear here until the firm accepts them." /></div>
        ) : (
          <ul className="mt-2 divide-y divide-[#d9dee6]">
            {pending.map((u) => (
              <li key={u.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[15px]">{u.name}</strong>
                  <Pill tone="amber">Pending</Pill>
                </div>
                <p className="mt-0.5 text-[13px] text-[#5b6577]">{u.email} · registered {fmtDateLong(u.createdAt)}</p>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4">
          <Link href="/app/intake"><Button variant="secondary">Review on the Intake page →</Button></Link>
        </div>
      </Card>
      <Card>
        <StaffInvitePanel
          roles={roles}
          invites={invites.map((inv) => ({
            userId: inv.userId, name: inv.name, email: inv.email, roles: inv.roles,
            expired: inv.expired,
            expiresLabel: inv.expiresAt
              ? (inv.expired ? `link expired ${fmtDateLong(inv.expiresAt)}` : `link expires ${fmtDateLong(inv.expiresAt)}`)
              : "no live link — create a new one",
          }))}
        />
        <p className="mt-4 text-[13px] text-[#5b6577]">
          Roles can also be changed later on the Staff &amp; roles tab. A person with no role sees nothing until a role is assigned.
        </p>
        <div className="mt-4">
          <Link href="/app/admin"><Button variant="secondary">← Staff &amp; roles</Button></Link>
        </div>
      </Card>
    </div>
  );
}

export default async function InvitePage() {
  return guardPage(InviteContent);
}
