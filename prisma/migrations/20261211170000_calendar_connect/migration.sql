-- CreateTable
CREATE TABLE "calendar_connections" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "providerAccountId" TEXT,
    "accountEmail" TEXT,
    "displayName" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "syncMode" TEXT NOT NULL DEFAULT 'two_way',
    "busyOnlyPrivate" BOOLEAN NOT NULL DEFAULT true,
    "encryptedTokens" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "scopes" JSONB NOT NULL DEFAULT '[]',
    "syncCursor" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "health" TEXT NOT NULL DEFAULT 'unknown',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calendar_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connect_calendars" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "selected" BOOLEAN NOT NULL DEFAULT false,
    "syncMode" TEXT,
    "color" TEXT,
    "timezone" TEXT,
    "canWrite" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connect_calendars_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connect_event_mappings" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "calendarId" UUID,
    "externalEventId" TEXT NOT NULL,
    "externalICalUid" TEXT,
    "internalEventId" TEXT,
    "matterId" UUID,
    "protectedRecord" BOOLEAN NOT NULL DEFAULT false,
    "origin" TEXT NOT NULL DEFAULT 'external',
    "fingerprint" TEXT NOT NULL,
    "providerVersion" TEXT,
    "title" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'America/Toronto',
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "visibility" TEXT NOT NULL DEFAULT 'default',
    "status" TEXT NOT NULL DEFAULT 'confirmed',
    "recurrenceRule" TEXT,
    "meetingUrl" TEXT,
    "meetingProvider" TEXT,
    "pendingExternalChange" JSONB,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connect_event_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connect_sync_jobs" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "connectionId" UUID,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 8,
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connect_sync_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connect_webhook_subscriptions" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "externalId" TEXT,
    "resource" TEXT,
    "clientStateHash" TEXT,
    "expiresAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connect_webhook_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connect_oauth_states" (
    "id" UUID NOT NULL,
    "stateHash" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "codeVerifierEncrypted" TEXT,
    "redirectAfter" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connect_oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "calendar_connections_organizationId_userId_idx" ON "calendar_connections"("organizationId", "userId");

-- CreateIndex
CREATE INDEX "calendar_connections_provider_status_idx" ON "calendar_connections"("provider", "status");

-- CreateIndex
CREATE UNIQUE INDEX "connect_calendars_connectionId_externalId_key" ON "connect_calendars"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "connect_event_mappings_organizationId_startsAt_idx" ON "connect_event_mappings"("organizationId", "startsAt");

-- CreateIndex
CREATE INDEX "connect_event_mappings_matterId_idx" ON "connect_event_mappings"("matterId");

-- CreateIndex
CREATE INDEX "connect_event_mappings_externalICalUid_idx" ON "connect_event_mappings"("externalICalUid");

-- CreateIndex
CREATE UNIQUE INDEX "connect_event_mappings_connectionId_externalEventId_key" ON "connect_event_mappings"("connectionId", "externalEventId");

-- CreateIndex
CREATE INDEX "connect_sync_jobs_status_runAfter_idx" ON "connect_sync_jobs"("status", "runAfter");

-- CreateIndex
CREATE INDEX "connect_sync_jobs_organizationId_idx" ON "connect_sync_jobs"("organizationId");

-- CreateIndex
CREATE INDEX "connect_webhook_subscriptions_connectionId_idx" ON "connect_webhook_subscriptions"("connectionId");

-- CreateIndex
CREATE UNIQUE INDEX "connect_oauth_states_stateHash_key" ON "connect_oauth_states"("stateHash");

-- CreateIndex
CREATE INDEX "connect_oauth_states_expiresAt_idx" ON "connect_oauth_states"("expiresAt");

-- AddForeignKey
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_calendars" ADD CONSTRAINT "connect_calendars_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "calendar_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_event_mappings" ADD CONSTRAINT "connect_event_mappings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_event_mappings" ADD CONSTRAINT "connect_event_mappings_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "calendar_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_event_mappings" ADD CONSTRAINT "connect_event_mappings_calendarId_fkey" FOREIGN KEY ("calendarId") REFERENCES "connect_calendars"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_event_mappings" ADD CONSTRAINT "connect_event_mappings_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_sync_jobs" ADD CONSTRAINT "connect_sync_jobs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_sync_jobs" ADD CONSTRAINT "connect_sync_jobs_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "calendar_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_webhook_subscriptions" ADD CONSTRAINT "connect_webhook_subscriptions_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "calendar_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

