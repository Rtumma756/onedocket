-- OneDocket Phase 4d — Advanced Docketing Calendar.
-- New CalendarActivity table (time blocks). Deliberately NOT an
-- extension of DocketEntry: deadline semantics (Gate G3, escalation,
-- date-only dueAt) must never apply to a scheduled time block.
-- startsAt/endsAt are UTC instants; timezone records the org zone.
-- Recurrence is stored as RRULE text, never as copies.
CREATE TABLE "calendar_activities" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "matterId" UUID,
    "docketEntryId" UUID,
    "title" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'America/Toronto',
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "category" TEXT NOT NULL DEFAULT 'other',
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'scheduled',
    "assigneeId" UUID,
    "recurrenceRule" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calendar_activities_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "calendar_activities_organizationId_idx" ON "calendar_activities"("organizationId");
CREATE INDEX "calendar_activities_matterId_idx" ON "calendar_activities"("matterId");
CREATE INDEX "calendar_activities_docketEntryId_idx" ON "calendar_activities"("docketEntryId");
CREATE INDEX "calendar_activities_assigneeId_idx" ON "calendar_activities"("assigneeId");
CREATE INDEX "calendar_activities_startsAt_idx" ON "calendar_activities"("startsAt");
CREATE INDEX "calendar_activities_status_idx" ON "calendar_activities"("status");

ALTER TABLE "calendar_activities" ADD CONSTRAINT "calendar_activities_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "calendar_activities" ADD CONSTRAINT "calendar_activities_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "calendar_activities" ADD CONSTRAINT "calendar_activities_docketEntryId_fkey" FOREIGN KEY ("docketEntryId") REFERENCES "docket_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "calendar_activities" ADD CONSTRAINT "calendar_activities_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
