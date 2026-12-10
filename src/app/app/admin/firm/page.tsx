// Administration — Firm profile (Firm Owner only).
// Name, province, timezone and the registration slug. The slug
// drives the public client-registration link
// /auth/register?firm=<slug> — it must stay unique and URL-safe.
// Saved through updateFirmProfile (audit-logged, firm.update).
// This is the page /app/profile points firm users to.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { PageHeader, Button, Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { CANADIAN_PROVINCES, CANADIAN_TIMEZONES, getFirmProfile } from "@/lib/services/admin";
import { AdminTabs } from "../AdminTabs";
import { updateFirmAction } from "../actions";

export const dynamic = "force-dynamic";

const PROVINCE_NAMES: Record<string, string> = {
  ON: "Ontario", QC: "Quebec", BC: "British Columbia", AB: "Alberta", MB: "Manitoba",
  SK: "Saskatchewan", NS: "Nova Scotia", NB: "New Brunswick", NL: "Newfoundland and Labrador",
  PE: "Prince Edward Island", YT: "Yukon", NT: "Northwest Territories", NU: "Nunavut",
};

const TIMEZONE_LABELS: Record<string, string> = {
  "America/Toronto": "Eastern — Toronto",
  "America/Vancouver": "Pacific — Vancouver",
  "America/Edmonton": "Mountain — Edmonton",
  "America/Winnipeg": "Central — Winnipeg",
  "America/Halifax": "Atlantic — Halifax",
  "America/St_Johns": "Newfoundland — St. John's",
  "America/Regina": "Central (no DST) — Regina",
  "America/Montreal": "Eastern — Montreal",
  "America/Ottawa": "Eastern — Ottawa",
};

async function FirmContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const firm = await getFirmProfile(getDb(), actor);
  if (!firm) return <Card><p className="text-[15px]">Your firm record was not found.</p></Card>;

  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Firm profile — the name clients see, and the settings every deadline and date in the firm is computed from.</>}
      />
      <AdminTabs />
      <Card className="mb-6">
        <h2>Firm profile</h2>
        <ActionForm action={updateFirmAction} submitLabel="Save firm profile">
          <Field label="Firm name" htmlFor="name">
            <Input id="name" name="name" required maxLength={120} defaultValue={firm.name} />
          </Field>
          <Field label="Province / territory" htmlFor="province">
            <select id="province" name="province" required defaultValue={firm.province} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              {CANADIAN_PROVINCES.map((p) => (
                <option key={p} value={p}>{PROVINCE_NAMES[p] ?? p}</option>
              ))}
            </select>
          </Field>
          <Field label="Timezone — deadlines and calendar times use this" htmlFor="timezone">
            <select id="timezone" name="timezone" required defaultValue={firm.timezone} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              {CANADIAN_TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>{TIMEZONE_LABELS[tz] ?? tz}</option>
              ))}
            </select>
          </Field>
          <Field label="Registration slug — the client sign-up link uses this" htmlFor="slug">
            <Input id="slug" name="slug" maxLength={60} defaultValue={firm.slug ?? ""} placeholder="e.g. harbour-law" />
          </Field>
          <p className="mt-1 text-[13px] text-[#5b6577]">
            Lowercase letters, numbers and hyphens only. Leave blank for no public registration link.
            Changing the slug breaks the old link — share the new one from the Add a user tab.
          </p>
        </ActionForm>
      </Card>
      <Card>
        <h2>Registration link</h2>
        {firm.slug ? (
          <p className="mt-2 text-[15px]">
            Clients register at{" "}
            <Link href={`/auth/register?firm=${firm.slug}`} className="font-mono text-[13px] break-all">
              /auth/register?firm={firm.slug}
            </Link>
          </p>
        ) : (
          <p className="mt-2 text-[15px] text-[#5b6577]">No registration slug is set, so there is no public sign-up link. Set a slug above to turn it on.</p>
        )}
        <p className="mt-2 text-[13px] text-[#5b6577]">Firm created {fmtDateLong(firm.createdAt)}.</p>
        <p className="mt-2 text-[13px] text-[#5b6577]">
          Profile changes are written to the audit log (firm.update) — see the Audit log tab.
        </p>
      </Card>
      <div className="mt-4">
        <Link href="/app/admin"><Button variant="secondary">← Back to Staff &amp; roles</Button></Link>
      </div>
    </div>
  );
}

export default async function FirmPage() {
  return guardPage(FirmContent);
}
