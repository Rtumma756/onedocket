// Profile — contact details, MFA offer, notification preferences,
// sign-out-everywhere (spec §9.4). Replaces the placeholder.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Card, Field, Input, Pill } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getClientProfile } from "@/lib/services/portal";
import { getNotificationPrefs, listNotifications } from "@/lib/services/notifications";
import { mailProviderConnected } from "@/lib/services/mail";
import { PortalNote } from "@/components/portal";
import { updateProfileAction, savePrefsAction, signOutEverywhereAction } from "./actions";

export const dynamic = "force-dynamic";

const NOTIFICATION_TYPES = [
  { type: "message.received", label: "New messages" },
  { type: "document.shared", label: "Documents shared with you" },
  { type: "request.created", label: "New requirements from your lawyer" },
  { type: "request.decided", label: "Requirement decisions" },
  { type: "intake.decided", label: "Case request decisions" },
  { type: "case.updated", label: "Case updates" },
  { type: "invoice.issued", label: "Invoices issued" },
  { type: "payment.succeeded", label: "Payment confirmations" },
  { type: "retainer.low", label: "Retainer below threshold" },
];

async function ProfileContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const db = getDb();
  if (!isClient) {
    const canAdmin = hasPermission(ctx.user.roles, "admin", "read");
    return (
      <div>
        <PageHeader title="Profile"
          subtitle={<>{ctx.user.name} · {ctx.user.email}</>} />
        <Card><p className="text-[15px]">Firm profiles live in Administration. Client notification preferences are the client&apos;s own settings.</p>
          {canAdmin && (
            <p className="mt-3 text-[15px]"><Link href="/app/admin/firm">Open the firm profile →</Link></p>
          )}
          <p className="mt-3 text-[15px]"><Link href="/app/profile/security">Security — passkeys &amp; sessions →</Link></p>
        </Card>
      </div>
    );
  }
  const profile = await getClientProfile(db, actor);
  const prefs = await getNotificationPrefs(db, actor.userId);
  const mailConnected = await mailProviderConnected(db, actor.organizationId);
  const notifications = await listNotifications(db, actor);
  const unread = notifications.filter((n) => !n.readAt).length;
  return (
    <div>
      <PageHeader title="Profile"
        subtitle={<>Your contact details and notification preferences.</>} />
      {!profile.user?.emailVerifiedAt && (
        <Card className="mb-6">
          <p className="text-[15px]">Email verification isn&apos;t set up yet — the firm will confirm your identity when it reviews your case.</p>
        </Card>
      )}
      <Card className="mb-6">
        <h2>Contact details</h2>
        <ActionForm action={updateProfileAction} submitLabel="Save details">
          <Field label="Full name" htmlFor="name"><Input id="name" name="name" required defaultValue={profile.user?.name ?? ""} /></Field>
          <Field label="Email (changing it needs re-verification)" htmlFor="email"><Input id="email" name="email" type="email" required defaultValue={profile.user?.email ?? ""} /></Field>
          <Field label="Phone" htmlFor="phone"><Input id="phone" name="phone" type="tel" defaultValue={profile.client?.phone ?? ""} /></Field>
        </ActionForm>
        <p className="mt-2 text-[13px] text-[#5b6577]">Account status: {profile.user?.status ?? "—"}</p>
      </Card>
      <Card className="mb-6">
        <h2>Extra security</h2>
        {profile.user?.mfaEnabled ? (
          <p className="text-[15px]">Authenticator is on for your account. <Pill tone="green">On</Pill></p>
        ) : (
          <p className="text-[15px]">Add an authenticator for extra security — optional, never required. <Link href="/auth/mfa/setup">Set up an authenticator</Link></p>
        )}
        <p className="mt-3 text-[15px]"><Link href="/app/profile/security">Security — passkeys &amp; sessions →</Link></p>
      </Card>
      <Card className="mb-6">
        <h2>Notifications {unread > 0 ? <Pill tone="amber">{unread} unread</Pill> : null}</h2>
        <p className="mb-3 text-[13px] text-[#5b6577]">In-app notifications arrive here. Email is {mailConnected ? "available — deadline reminders and email retries are processed once a day, not in real time" : "not set up yet — Email notifications aren't set up yet."}</p>
        <ActionForm action={savePrefsAction} submitLabel="Save preferences">
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
              <th className="py-2 pr-2 font-medium">What</th><th className="py-2 pr-2 font-medium">In-app</th><th className="py-2 font-medium">Email</th>
            </tr></thead>
            <tbody>
              {NOTIFICATION_TYPES.map((t) => (
                <tr key={t.type} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="What" className="py-2 pr-2">{t.label}</td>
                  <td data-label="In-app" className="py-2 pr-2"><input type="checkbox" name={`pref:${t.type}:inApp`} defaultChecked={prefs[t.type]?.inApp !== false} /></td>
                  <td data-label="Email" className="py-2">
                    {mailConnected ? <input type="checkbox" name={`pref:${t.type}:email`} defaultChecked={prefs[t.type]?.email !== false} /> : <span className="text-[13px] text-[#5b6577]">Not set up yet</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ActionForm>
        {notifications.length > 0 && (
          <div className="mt-4">
            <h3 className="text-[15px] font-semibold">Recent notifications</h3>
            <ul className="mt-2 divide-y divide-[#d9dee6]">
              {notifications.slice(0, 10).map((n) => (
                <li key={n.id} className="py-2 text-[15px]">
                  {n.title}
                  <div className="text-[13px] text-[#5b6577]">{n.matterReference ? `${n.matterReference} · ` : ""}{n.readAt ? "Read" : "Unread"}</div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>
      <Card>
        <h2>Sign out everywhere</h2>
        <p className="mb-3 text-[15px] text-[#5b6577]">Ends your sessions on every other device except this one.</p>
        <ActionForm action={signOutEverywhereAction} submitLabel="Sign out everywhere else">
          <p className="text-[15px]">This signs out your other sessions. This device stays signed in.</p>
        </ActionForm>
      </Card>
      <PortalNote />
    </div>
  );
}

export default async function ProfilePage() {
  return guardPage(ProfileContent);
}
