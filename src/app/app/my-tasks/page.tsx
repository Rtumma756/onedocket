// Tasks & Requests — the client's request list. Open first (overdue
// at the top), then submitted, then completed. Firm users see the
// requests on matters they can see.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Card, EmptyState } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listMyRequests, listFirmRequests } from "@/lib/services/requests";
import { PortalNote, RequestStatusPill } from "@/components/portal";

export const dynamic = "force-dynamic";

async function MyTasksContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const requests = isClient ? await listMyRequests(getDb(), actor) : await listFirmRequests(getDb(), actor);
  return (
    <div>
      <div className="mb-3"><h1>Tasks &amp; Requests</h1><p className="text-[#5b6577]">{isClient ? "Things your lawyer needs from you." : "Requirements sent to clients."}</p></div>
      {requests.length === 0 ? (
        <EmptyState title="Nothing needed right now" body={isClient ? "When your lawyer needs something from you, it appears here with a due date." : "No requests yet."} />
      ) : (
        <>
          <p className="mb-3 text-[13px] text-[#5b6577]">{requests.length} {requests.length === 1 ? "request" : "requests"}</p>
          <Card>
            <ul className="divide-y divide-[#d9dee6]">
              {requests.map((r) => (
                <li key={r.id} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/app/my-tasks/${r.id}`} className="font-semibold">{r.title}</Link>
                    <RequestStatusPill status={r.status} overdue={r.overdue} />
                  </div>
                  <p className="text-[13px] text-[#5b6577]">
                    {r.matterTitle} · <span className="font-mono">{r.matterReference}</span>
                    {r.dueAt ? ` · Due ${fmtDateLong(r.dueAt)}${r.overdue ? " — overdue" : ""}` : " · No due date"}
                  </p>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
      <PortalNote />
    </div>
  );
}

export default async function MyTasksPage() {
  return guardPage(MyTasksContent);
}
