// SecurCase Phase 1 Slice B — deadline reminders scheduler.
//
// Gate G3: only CONFIRMED docket entries remind. Suggested /
// pending-confirmation entries are not consequential until a lawyer
// confirms them, so they never generate a reminder, and a reminder
// never moves a deadline.
//
// Offsets are REMINDER_OFFSETS [14, 7, 3, 1, 0] days before dueAt.
// On each run the closest already-reached offset fires (catch-up
// after a late confirmation sends one reminder, not a burst of every
// missed offset). DeadlineReminder rows dedupe per
// (organizationId, dedupeKey = entry:user:offset:channel), so
// re-runs are idempotent.
//
// Recipients: the responsible lawyer plus matter participants with
// permission. External/client participants are included only when
// the entry is clientVisible (G4), and only in-app — reminder email
// goes to firm users only. Overdue CRITICAL confirmed entries
// escalate once to the firm owner(s), in-app + email.
//
// Scheduling granularity is the daily Vercel cron (free tier): a
// reminder due today is sent on today's drain, not at an exact hour.
// The UI labels this; it is never presented as real-time.
import type { Db } from "../access";
import { CONFLICT_QUARANTINE_STATUS } from "../screening-labels";
import { isApplicableDocketEntry, REMINDER_OFFSETS } from "./docket";
import { notifyUser, parsePrefs } from "./notifications";
import { sendMail, type MailFetch } from "./mail";

export { REMINDER_OFFSETS };

const DAY_MS = 24 * 60 * 60 * 1000;
const EXTERNAL_ROLES = ["External Client", "External Participant"];

/** The offset that should fire for an entry at `now`: the smallest
 *  offset whose remind time has been reached, or null when the first
 *  (14-day) reminder is still in the future. */
export function dueReminderOffset(dueAt: Date, now: Date): number | null {
  const reached = REMINDER_OFFSETS.filter((o) => dueAt.getTime() - o * DAY_MS <= now.getTime());
  return reached.length ? Math.min(...reached) : null;
}

interface Recipient {
  userId: string;
  email: string;
  name: string;
  external: boolean;
  emailPrefsOff: boolean;
}

export interface ReminderRunResult {
  entriesConsidered: number;
  remindersCreated: number;
  inAppSent: number;
  emailsAttempted: number;
  emailsSent: number;
  escalationsCreated: number;
}

async function recordReminder(
  db: Db,
  input: {
    organizationId: string;
    matterId: string;
    docketEntryId: string;
    recipientUserId: string;
    channel: "in_app" | "email";
    offsetDays: number;
    remindAt: Date;
    dedupeKey: string;
  },
): Promise<{ id: string; created: boolean }> {
  const existing = await db.deadlineReminder.findFirst({
    where: { organizationId: input.organizationId, dedupeKey: input.dedupeKey },
    select: { id: true },
  });
  if (existing) return { id: existing.id, created: false };
  try {
    const row = await db.deadlineReminder.create({
      data: { ...input, status: "scheduled" },
      select: { id: true },
    });
    return { id: row.id, created: true };
  } catch {
    const raced = await db.deadlineReminder.findFirst({
      where: { organizationId: input.organizationId, dedupeKey: input.dedupeKey },
      select: { id: true },
    });
    if (raced) return { id: raced.id, created: false };
    throw new Error("Could not record deadline reminder.");
  }
}

async function deliverToRecipient(
  db: Db,
  args: {
    organizationId: string;
    matterId: string;
    matterReference: string;
    docketEntryId: string;
    entryTitle: string;
    dueAt: Date;
    offsetDays: number;
    dedupePrefix: string;
    recipient: Recipient;
    inAppTitle: string;
    priority: string;
    env?: Record<string, string | undefined>;
    fetchFn?: MailFetch;
    now: Date;
  },
  out: ReminderRunResult,
): Promise<void> {
  const { recipient } = args;
  // In-app channel (everyone, subject to their own preference).
  const inApp = await recordReminder(db, {
    organizationId: args.organizationId,
    matterId: args.matterId,
    docketEntryId: args.docketEntryId,
    recipientUserId: recipient.userId,
    channel: "in_app",
    offsetDays: args.offsetDays,
    remindAt: args.now,
    dedupeKey: `${args.dedupePrefix}:${recipient.userId}:in_app`,
  });
  if (inApp.created) {
    out.remindersCreated++;
    const created = await notifyUser(db, {
      userId: recipient.userId,
      matterId: args.matterId,
      type: "deadline_reminder",
      priority: args.priority,
      title: args.inAppTitle,
      actionRef: `deadline-reminder:${args.dedupePrefix}:${recipient.userId}`,
    });
    await db.deadlineReminder.update({
      where: { id: inApp.id },
      data: { status: created ? "sent" : "cancelled", sentAt: created ? args.now : null },
    });
    if (created) out.inAppSent++;
  }
  // Email channel: firm users only, honouring the email preference.
  if (recipient.external || recipient.emailPrefsOff) return;
  const email = await recordReminder(db, {
    organizationId: args.organizationId,
    matterId: args.matterId,
    docketEntryId: args.docketEntryId,
    recipientUserId: recipient.userId,
    channel: "email",
    offsetDays: args.offsetDays,
    remindAt: args.now,
    dedupeKey: `${args.dedupePrefix}:${recipient.userId}:email`,
  });
  if (!email.created) return;
  out.remindersCreated++;
  out.emailsAttempted++;
  const result = await sendMail(
    db,
    args.organizationId,
    {
      to: recipient.email,
      template: "deadline_reminder",
      // Link-only body: name + due date, no matter/entry detail.
      data: { name: recipient.name, dueDate: args.dueAt.toISOString().slice(0, 10) },
      recipientUserId: recipient.userId,
      dedupeKey: `deadline-reminder:${args.dedupePrefix}:${recipient.userId}`,
      entityType: "DocketEntry",
      entityId: args.docketEntryId,
    },
    { env: args.env, fetchFn: args.fetchFn },
  );
  await db.deadlineReminder.update({
    where: { id: email.id },
    data: {
      // A queued/failed email keeps retrying via EmailDelivery drain;
      // no_provider is recorded there honestly. The reminder row
      // reflects the first attempt's outcome.
      status: result.sent ? "sent" : "failed",
      sentAt: result.sent ? args.now : null,
    },
  });
  if (result.sent) out.emailsSent++;
}

/** One scheduler run across all organisations. Idempotent: a second
 *  run at the same time creates nothing new. */
export async function runDeadlineReminders(
  db: Db,
  opts: { now?: Date; env?: Record<string, string | undefined>; fetchFn?: MailFetch } = {},
): Promise<ReminderRunResult> {
  const now = opts.now ?? new Date();
  const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const horizon = new Date(startOfToday.getTime() + 15 * DAY_MS);
  const out: ReminderRunResult = {
    entriesConsidered: 0, remindersCreated: 0, inAppSent: 0,
    emailsAttempted: 0, emailsSent: 0, escalationsCreated: 0,
  };

  // Confirmed only (G3), due today or within the 14-day window.
  const entries = await db.docketEntry.findMany({
    where: { status: "confirmed", dueAt: { gte: startOfToday, lt: horizon } },
    include: {
      matter: {
        select: {
          id: true, organizationId: true, reference: true, classification: true, status: true,
          responsibleLawyerId: true,
          participants: { select: { userId: true, role: true, permissions: true } },
        },
      },
      rule: { select: { firmRule: true } },
    },
  });

  for (const entry of entries) {
    // Conflict-quarantined matters are frozen — no reminders/escalations.
    if (entry.matter.status === CONFLICT_QUARANTINE_STATUS) continue;
    if (!isApplicableDocketEntry(entry, entry.matter.classification)) continue;
    const offset = dueReminderOffset(entry.dueAt, now);
    if (offset === null) continue;
    out.entriesConsidered++;

    // Candidate user ids: responsible lawyer + participants.
    const participantPerms = new Map<string, { role: string; permissions: string[] }>();
    for (const p of entry.matter.participants) {
      if (p.userId) {
        participantPerms.set(p.userId, {
          role: p.role,
          permissions: Array.isArray(p.permissions) ? (p.permissions as string[]) : [],
        });
      }
    }
    const candidateIds = new Set<string>(participantPerms.keys());
    if (entry.matter.responsibleLawyerId) candidateIds.add(entry.matter.responsibleLawyerId);
    if (candidateIds.size === 0) continue;

    const users = await db.user.findMany({
      where: { id: { in: [...candidateIds] }, organizationId: entry.matter.organizationId, status: "active" },
      select: {
        id: true, email: true, name: true, notificationPrefs: true,
        userRoles: { select: { role: { select: { name: true } } } },
      },
    });

    for (const user of users) {
      const roles = user.userRoles.map((r) => r.role.name);
      const participant = participantPerms.get(user.id);
      const external =
        roles.some((r) => EXTERNAL_ROLES.includes(r)) || participant?.role === "client";
      const isResponsible = entry.matter.responsibleLawyerId === user.id;
      if (external) {
        // G4: client only when the entry is client-visible.
        if (!entry.clientVisible) continue;
      } else if (!isResponsible) {
        // Firm participants need a matter permission to be reminded.
        const perms = participant?.permissions ?? [];
        if (!perms.some((p) => p === "matters.read" || p.startsWith("docket."))) continue;
      }
      const prefs = parsePrefs(user.notificationPrefs);
      const when = offset === 0 ? "due today" : `due in ${offset} day${offset === 1 ? "" : "s"}`;
      await deliverToRecipient(db, {
        organizationId: entry.matter.organizationId,
        matterId: entry.matter.id,
        matterReference: entry.matter.reference,
        docketEntryId: entry.id,
        entryTitle: entry.title,
        dueAt: entry.dueAt,
        offsetDays: offset,
        dedupePrefix: `docket:${entry.id}:${offset}`,
        recipient: {
          userId: user.id, email: user.email, name: user.name, external,
          emailPrefsOff: prefs["deadline_reminder"]?.email === false,
        },
        inAppTitle: `Deadline ${when}: ${entry.title} (${entry.matter.reference})`,
        priority: offset <= 1 || entry.critical ? "High" : "Medium",
        env: opts.env, fetchFn: opts.fetchFn, now,
      }, out);
    }
  }

  // Overdue critical escalation: confirmed + critical + past due,
  // once per entry to each active Firm Owner in the organisation.
  const overdueCritical = await db.docketEntry.findMany({
    where: { status: "confirmed", critical: true, dueAt: { lt: startOfToday } },
    include: {
      matter: { select: { id: true, organizationId: true, reference: true, classification: true, status: true } },
      rule: { select: { firmRule: true } },
    },
  });
  for (const entry of overdueCritical) {
    // Conflict-quarantined matters are frozen — no overdue-critical
    // escalation either (QA fix round 3; the due-window loop above
    // already skipped them).
    if (entry.matter.status === CONFLICT_QUARANTINE_STATUS) continue;
    if (!isApplicableDocketEntry(entry, entry.matter.classification)) continue;
    const owners = await db.user.findMany({
      where: {
        organizationId: entry.matter.organizationId,
        status: "active",
        userRoles: { some: { role: { name: "Firm Owner" } } },
      },
      select: { id: true, email: true, name: true, notificationPrefs: true },
    });
    for (const owner of owners) {
      const before = out.remindersCreated;
      const prefs = parsePrefs(owner.notificationPrefs);
      await deliverToRecipient(db, {
        organizationId: entry.matter.organizationId,
        matterId: entry.matter.id,
        matterReference: entry.matter.reference,
        docketEntryId: entry.id,
        entryTitle: entry.title,
        dueAt: entry.dueAt,
        offsetDays: -1,
        dedupePrefix: `docket:${entry.id}:overdue-critical`,
        recipient: {
          userId: owner.id, email: owner.email, name: owner.name, external: false,
          emailPrefsOff: prefs["deadline_reminder"]?.email === false,
        },
        inAppTitle: `OVERDUE critical deadline: ${entry.title} (${entry.matter.reference}) — was due ${entry.dueAt.toISOString().slice(0, 10)}`,
        priority: "High",
        env: opts.env, fetchFn: opts.fetchFn, now,
      }, out);
      if (out.remindersCreated > before) out.escalationsCreated++;
    }
  }

  return out;
}
