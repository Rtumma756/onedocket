// Administration — API keys & webhooks (Firm Owner only).
// Keys act as their creator (scopes ∩ creator permissions ∩ visible
// matters); webhook payloads are privilege-safe; retries are honoured
// on drain (daily cron on free tier — labelled in the UI).
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { PageHeader } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import {
  listApiCredentials, listWebhookDeliveries, listWebhookSubscriptions,
} from "@/lib/services/api-platform";
import { AdminTabs } from "../AdminTabs";
import { ApiAdmin } from "./api-admin";

export const dynamic = "force-dynamic";

async function ApiAdminContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const [credentials, subscriptions, deliveries] = await Promise.all([
    listApiCredentials(db, actor),
    listWebhookSubscriptions(db, actor),
    listWebhookDeliveries(db, actor, { take: 50 }),
  ]);
  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>API keys and webhooks for integrations. Firm Owner only — every change here is audit-logged.</>}
      />
      <AdminTabs />
      <ApiAdmin credentials={credentials} subscriptions={subscriptions} deliveries={deliveries} />
    </div>
  );
}

export default async function AdminApiPage() {
  return guardPage(ApiAdminContent);
}
