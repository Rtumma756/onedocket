// Messages — thread list. Client: own matters. Firm: visible matters,
// unread first, plus drafts awaiting approval (lawyer only).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listThreads, listDraftsForApproval } from "@/lib/services/messages";
import { PortalNote } from "@/components/portal";
import { approveMessageAction, discardDraftAction } from "./actions";

export const dynamic = "force-dynamic";

async function MessagesContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const threads = await listThreads(getDb(), actor);
  const drafts = await listDraftsForApproval(getDb(), actor);
  return (
    <div>
      <div className="mb-3"><h1>Messages</h1><p className="text-[#5b6577]">{isClient ? "Messages with your lawyer, one thread per case." : "Client messages, unread first."}</p></div>
      {drafts.length > 0 && (
        <Card className="mb-6">
          <h2>Drafts awaiting approval</h2>
          <ul className="mt-2 divide-y divide-[#d9dee6]">
            {drafts.map((d) => (
              <li key={d.id} className="py-3">
                <p className="text-[15px]"><strong>{d.matterReference}</strong> — {d.matterTitle} · from {d.authorName ?? "staff"}</p>
                <p className="text-[15px] text-[#5b6577]">{d.body}</p>
                <div className="mt-2 flex gap-2">
                  <ActionForm action={approveMessageAction} submitLabel="Approve & send"><input type="hidden" name="communicationId" value={d.id} /></ActionForm>
                  <ActionForm action={discardDraftAction} submitLabel="Discard"><input type="hidden" name="communicationId" value={d.id} /></ActionForm>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {threads.length === 0 ? (
        <EmptyState title="No messages yet" body={isClient ? "When your lawyer messages you about a case, the thread appears here." : "No client threads yet."} />
      ) : (
        <Card>
          <ul className="divide-y divide-[#d9dee6]">
            {threads.map((t) => (
              <li key={t.id} className="py-3">
                <Link href={`/app/messages/${t.matterId}`} className="font-semibold">{t.matterTitle}</Link>
                <span className="ml-2 font-mono text-[13px] text-[#5b6577]">{t.matterReference}</span>
                {t.unreadCount > 0 && <span className="ml-2"><Pill tone="amber">{t.unreadCount} unread</Pill></span>}
                {t.draftsAwaitingApproval > 0 && <span className="ml-2"><Pill tone="info">{t.draftsAwaitingApproval} draft{t.draftsAwaitingApproval === 1 ? "" : "s"} waiting</Pill></span>}
                {t.lastMessage && (
                  <p className="text-[13px] text-[#5b6577]">{t.lastMessage.authorName ?? "—"}: {t.lastMessage.body.slice(0, 100)} · {fmtDateLong(t.lastMessage.createdAt)}</p>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <PortalNote />
    </div>
  );
}

export default async function MessagesPage() {
  return guardPage(MessagesContent);
}
