// SecurCase Phase 4e — My Case detail. One case, everything the
// client may see about it: status and progress, the dates the firm
// has shared, the documents the firm has shared, the retainer
// balance, and the issued invoices. Never shown: internal notes,
// drafts, privileged strategy, time-entry detail, other clients,
// the audit trail. W3 detail pattern: header card, then content +
// right-side Details rail (stacks below under 1280px).
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Card, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { Avatar } from "@/components/ui/avatar";
import { TRUST_VALIDATION_NOTE } from "@/lib/services/trust";
import { getPortalMatterOrNull, nextBestAction, listUpdatesFeed } from "@/lib/services/portal";
import { listMyRequests } from "@/lib/services/requests";
import { DocketStatusPill, MatterStatusPill, PortalNote, ProgressBar, formatActivityTime, NextBestAction, UpdatesFeed } from "@/components/portal";

export const dynamic = "force-dynamic";

export default async function MyCaseDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const matter = await getPortalMatterOrNull(db, actor, id);
  if (!matter) notFound();
  const orgTimezone =
    (await db.organization.findUnique({ where: { id: ctx.user.organizationId }, select: { timezone: true } }))
      ?.timezone ?? "America/Toronto";
  const nba = await nextBestAction(db, actor, matter.id);
  const updates = await listUpdatesFeed(db, actor, matter.id);
  const myRequests = (await listMyRequests(db, actor)).filter((r) => r.matterId === matter.id);
  const openRequests = myRequests.filter((r) => r.status === "open" || r.status === "submitted");

  return (
    <div>
      {/* Header card (W3): entity name + id + status pill. */}
      <Card className="mb-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1>{matter.title}</h1>
            <p className="text-[#5b6577]">
              <span className="font-mono text-[13px]">{matter.reference}</span>
              {matter.classification ? ` · ${matter.classification}` : ""}
              {matter.court ? ` · ${matter.court}` : ""}
              {matter.fileNumber ? ` · File ${matter.fileNumber}` : ""}
            </p>
            <p className="mt-1 text-[13px] text-[#5b6577]">
              Stage: {matter.stage ?? "—"} · Opened {fmtDateLong(matter.openedAt)}
            </p>
          </div>
          <MatterStatusPill status={matter.status} />
        </div>
      </Card>

      {nba && (
        <div className="mb-6"><NextBestAction text={nba.text} href={nba.href} /></div>
      )}
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="grid min-w-0 gap-6">
          {/* Updates feed */}
          <Card>
            <h2>Updates</h2>
            <UpdatesFeed entries={updates} />
          </Card>

          {/* Requests from your lawyer */}
          <Card>
            <h2>Things your lawyer needs from you</h2>
            {openRequests.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">Nothing needed right now.</p>
            ) : (
              <p className="mt-2 text-[15px]">{openRequests.length} open {openRequests.length === 1 ? "request" : "requests"} — <Link href="/app/my-tasks">Open Tasks &amp; Requests</Link></p>
            )}
          </Card>

          {/* Progress */}
          <Card>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h2>Progress</h2>
              <Pill tone={matter.progress.pct === 100 ? "green" : "info"}>
                {matter.progress.total === 0
                  ? "No tasks yet"
                  : `${matter.progress.done} of ${matter.progress.total} tasks done · ${matter.progress.pct}%`}
              </Pill>
            </div>
            <div className="mt-3">
              <ProgressBar done={matter.progress.done} total={matter.progress.total} pct={matter.progress.pct} />
            </div>
            <p className="mt-2 text-[13px] text-[#5b6577]">
              Progress counts the work steps on your case that are done. Your lawyer updates it as the case moves.
            </p>
          </Card>

          {/* Upcoming dates the firm has shared */}
          <Card>
            <h2>Upcoming dates</h2>
            {matter.deadlines.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">No upcoming dates have been shared for this case yet.</p>
            ) : (
              <table className="od-responsive mt-2 w-full border-collapse text-[15px]">
                <thead>
                  <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">Date</th>
                    <th className="py-2 pr-2 font-medium">What</th>
                    <th className="py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {matter.deadlines.map((d) => (
                    <tr key={d.id} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="Date" className="py-3 pr-2 font-semibold">
                        {fmtDateLong(d.dueAt)}
                        {d.critical ? <div className="mt-1"><Pill tone="amber">Critical</Pill></div> : null}
                      </td>
                      <td data-label="What" className="py-3 pr-2">{d.title}</td>
                      <td data-label="Status" className="py-3">
                        <DocketStatusPill status={d.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-2 text-[13px] text-[#5b6577]">
              Dates your lawyer has marked as shared with you. A date marked Suggested is not confirmed yet.
            </p>
          </Card>

          {/* Meetings & court dates */}
          <Card>
            <h2>Meetings &amp; court dates</h2>
            {matter.upcomingActivities.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">No meetings or court dates scheduled.</p>
            ) : (
              <table className="od-responsive mt-2 w-full border-collapse text-[15px]">
                <thead>
                  <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">When</th>
                    <th className="py-2 pr-2 font-medium">What</th>
                    <th className="py-2 font-medium">Type</th>
                  </tr>
                </thead>
                <tbody>
                  {matter.upcomingActivities.map((a) => (
                    <tr key={a.id} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="When" className="py-3 pr-2 font-semibold">
                        {a.allDay ? fmtDateLong(a.startsAt) : formatActivityTime(a.startsAt, orgTimezone)}
                        {a.allDay ? <div className="text-[13px] font-normal text-[#5b6577]">All day</div> : null}
                      </td>
                      <td data-label="What" className="py-3 pr-2">{a.title}</td>
                      <td data-label="Type" className="py-3">
                        <Pill tone="info">{a.category === "court" ? "Court" : "Meeting"}</Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          {/* Shared documents */}
          <Card>
            <h2>Documents shared with you</h2>
            {matter.documents.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">No documents have been shared for this case yet.</p>
            ) : (
              <table className="od-responsive mt-2 w-full border-collapse text-[15px]">
                <thead>
                  <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">Document</th>
                    <th className="py-2 pr-2 font-medium">Type</th>
                    <th className="py-2 font-medium">Shared</th>
                  </tr>
                </thead>
                <tbody>
                  {matter.documents.map((d) => (
                    <tr key={d.id} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="Document" className="py-3 pr-2 font-semibold">
                        <Link href={`/api/documents/${d.id}/download`}>{d.name}</Link>
                      </td>
                      <td data-label="Type" className="py-3 pr-2">
                        {d.folder}
                        {d.classification ? ` · ${d.classification}` : ""}
                      </td>
                      <td data-label="Shared" className="py-3 pr-2">{fmtDateLong(d.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-2 text-[13px] text-[#5b6577]">
              Only the documents your lawyer has shared appear here. Internal notes and drafts are never shared.
            </p>
          </Card>

          {/* Retainer balance — derived from the trust ledger */}
          <Card>
            <h2>Retainer balance</h2>
            <div className="mt-3 grid gap-4 sm:grid-cols-3">
              <div>
                <div className="text-[13px] text-[#8a94a6]">Received into trust</div>
                <div className="text-[20px] font-bold">{fmtMoneyWhole(matter.retainer.received)}</div>
              </div>
              <div>
                <div className="text-[13px] text-[#8a94a6]">Used</div>
                <div className="text-[20px] font-bold">{fmtMoneyWhole(matter.retainer.used)}</div>
              </div>
              <div>
                <div className="text-[13px] text-[#8a94a6]">Balance held in trust</div>
                <div className="text-[20px] font-bold">{fmtMoneyWhole(matter.retainer.balance)}</div>
              </div>
            </div>
            <p className="mt-2 text-[13px] text-[#5b6577]">
              {matter.retainer.belowThreshold
                ? "Your retainer balance is below the threshold your lawyer set — they will be in touch about topping it up."
                : "Your retainer is funded. Money held in trust is separate from fees — it is never treated as earned revenue."}
            </p>
            <p className="mt-2 text-[13px] text-[#5b6577]">{TRUST_VALIDATION_NOTE}.</p>
          </Card>

          {/* Issued invoices */}
          <Card>
            <h2>Invoices</h2>
            {matter.invoices.length === 0 ? (
              <p className="mt-2 text-[15px] text-[#5b6577]">No invoices issued for this case yet.</p>
            ) : (
              <table className="od-responsive mt-2 w-full border-collapse text-[15px]">
                <thead>
                  <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                    <th className="py-2 pr-2 font-medium">Invoice</th>
                    <th className="py-2 pr-2 font-medium">Total</th>
                    <th className="py-2 pr-2 font-medium">Paid</th>
                    <th className="py-2 pr-2 font-medium">Outstanding</th>
                    <th className="py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {matter.invoices.map((inv) => (
                    <tr key={inv.id} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="Invoice" className="py-3 pr-2 font-semibold">
                        <span className="font-mono">{inv.number}</span>
                        <div className="text-[13px] font-normal text-[#5b6577]">
                          Issued {inv.issuedAt ? fmtDateLong(inv.issuedAt) : "—"}
                          {inv.dueAt ? ` · Due ${fmtDateLong(inv.dueAt)}` : ""}
                        </div>
                      </td>
                      <td data-label="Total" className="py-3 pr-2">{fmtMoneyWhole(inv.total)}</td>
                      <td data-label="Paid" className="py-3 pr-2">{fmtMoneyWhole(inv.paid)}</td>
                      <td data-label="Outstanding" className="py-3 pr-2 font-semibold">{fmtMoneyWhole(inv.outstanding)}</td>
                      <td data-label="Status" className="py-3">
                        <Pill tone={inv.status === "Paid" ? "green" : "amber"}>{inv.status}</Pill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-2 text-[13px] text-[#5b6577]">
              Only issued invoices appear here. To pay an outstanding invoice, contact your lawyer — payments are
              recorded by the firm.
            </p>
          </Card>
        </div>

        {/* Right-side details rail. */}
        <aside>
          <Card>
            <h2>Details</h2>
            <div className="mt-3 flex items-center gap-3">
              <Avatar name={matter.responsibleLawyerName} size={48} />
              <div>
                <div className="text-[13px] text-[#8a94a6]">Your lawyer</div>
                <div className="text-[15px] font-semibold">{matter.responsibleLawyerName ?? "Not assigned"}</div>
              </div>
            </div>
            <dl className="mt-4 space-y-3 text-[15px]">
              <div>
                <dt className="text-[13px] text-[#8a94a6]">Reference</dt>
                <dd className="font-mono text-[13px]">{matter.reference}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-[#8a94a6]">Area</dt>
                <dd>{matter.classification ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-[#8a94a6]">Court</dt>
                <dd>{matter.court ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-[#8a94a6]">File number</dt>
                <dd>{matter.fileNumber ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-[#8a94a6]">Fee arrangement</dt>
                <dd>{matter.feeArrangement}</dd>
              </div>
              <div>
                <dt className="text-[13px] text-[#8a94a6]">Opened</dt>
                <dd>{fmtDateLong(matter.openedAt)}</dd>
              </div>
            </dl>
          </Card>
        </aside>
      </div>
      <PortalNote />
    </div>
  );
}
