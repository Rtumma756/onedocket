/**
 * SyncBridge sync-engine scenarios against SIMULATED providers.
 * Covers: initial/incremental/reconcile, both directions, cancel,
 * recurring+exceptions, all-day, DST, multiple accounts, dedup, loop
 * prevention, simultaneous edits, expired/revoked auth, outages, missed +
 * duplicate webhooks, worker crash/retry, protected-record guard,
 * cross-tenant prevention, private=busy, disconnect/reconnect.
 */
import { describe, expect, it } from "vitest";
import {
  createOAuthManager, getAdapter, HealthMonitor, InMemoryInternalEventStore,
  InMemoryMappingStore, InMemorySyncStateStore, runWorkerTick, SyncEngine,
  SyncJobQueue, WebhookReceiver,
  type ConnectionContext, type NormalizedEvent,
} from "../../src/lib/calendar-connect";
import {
  FakeGoogle, FakeIcsFeed, FakeMicrosoft, makeConnection, makeEvent,
} from "./fakes";

const env = {
  CALENDAR_CONNECT_MICROSOFT_CLIENT_ID: "ms-client",
  CALENDAR_CONNECT_MICROSOFT_CLIENT_SECRET: "ms-secret",
  CALENDAR_CONNECT_REDIRECT_URI: "https://app.example.com/api/calendar-connect/oauth/callback",
};

function setup(hooks?: ConstructorParameters<typeof SyncEngine>[0]["hooks"]) {
  const mappings = new InMemoryMappingStore();
  const internal = new InMemoryInternalEventStore();
  const state = new InMemorySyncStateStore();
  const health = new HealthMonitor();
  const engine = new SyncEngine({ mappings, internal, state, health, hooks });
  return { engine, mappings, internal, state, health };
}

function msContext(fake: FakeMicrosoft, connectionOverrides = {}, token = "valid-token"): ConnectionContext {
  const connection = makeConnection(connectionOverrides);
  const host = getAdapter("microsoft", { fetch: fake.fetch, connection });
  return { connection, adapter: host.raw, ctx: host.context(token) };
}

function seedMsEvent(fake: FakeMicrosoft, overrides: Record<string, unknown> = {}): string {
  return fake.seedEvent({
    subject: "External meeting",
    body: { contentType: "text", content: "From Outlook" },
    start: { dateTime: "2026-12-15T15:00:00", timeZone: "UTC" },
    end: { dateTime: "2026-12-15T16:00:00", timeZone: "UTC" },
    attendees: [{ emailAddress: { address: "client@example.com" }, status: { response: "accepted" } }],
    ...overrides,
  });
}

describe("initial import + external -> internal update/cancel", () => {
  it("imports, then applies external edit and cancellation incrementally", async () => {
    const fake = new FakeMicrosoft();
    const id = seedMsEvent(fake);
    const { engine, internal } = setup();
    const cc = msContext(fake);

    const initial = await engine.initialSync(cc, "cal-1");
    expect(initial).toMatchObject({ status: "ok", imported: 1 });
    expect(initial.latencyMs).toBeGreaterThanOrEqual(0);
    let events = await internal.list("org-1");
    expect(events[0].title).toBe("External meeting");

    fake.externalEdit(id, { subject: "External meeting (moved)" });
    const update = await engine.incrementalSync(cc, "cal-1");
    expect(update.updated).toBe(1);
    events = await internal.list("org-1");
    expect(events[0].title).toContain("moved");

    fake.externalDelete(id);
    const cancel = await engine.incrementalSync(cc, "cal-1");
    expect(cancel.deleted).toBe(1);
    expect(await internal.list("org-1")).toEqual([]);
  });

  it("re-import is idempotent (echo/unchanged skipped)", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake);
    const { engine, internal } = setup();
    const cc = msContext(fake);
    await engine.initialSync(cc, "cal-1");
    const again = await engine.initialSync(cc, "cal-1");
    expect(again.imported).toBe(0);
    expect(again.skippedEcho).toBe(1);
    expect((await internal.list("org-1")).length).toBe(1);
  });
});

describe("internal -> external push, update, cancel + loop prevention", () => {
  it("pushes with origin tag; the echo coming back is skipped, not duplicated", async () => {
    const fake = new FakeMicrosoft();
    const { engine, internal, mappings } = setup();
    const cc = msContext(fake);
    const event = await internal.upsert("org-1", makeEvent());

    const push = await engine.pushEvent(cc, "cal-1", event);
    expect(push.externalId).toBeTruthy();
    expect(fake.events.size).toBe(1);
    const external = [...fake.events.values()][0];
    expect(JSON.stringify(external)).toContain("syncbridge:v1:conn-1:");

    // Provider echoes our event back on next sync -> skipped as echo.
    const pull = await engine.incrementalSync(cc, "cal-1");
    expect(pull.imported).toBe(0);
    expect(pull.skippedEcho).toBe(1);
    expect((await internal.list("org-1")).length).toBe(1);
    expect((await mappings.listByConnection("conn-1")).length).toBe(1);

    // Update pushes PATCH to the same external id.
    const edited = { ...event, title: "Client meeting v2" };
    await internal.upsert("org-1", edited);
    const push2 = await engine.pushEvent(cc, "cal-1", edited);
    expect(push2.externalId).toBe(push.externalId);
    expect(push2.updated).toBe(1);
    expect(fake.events.size).toBe(1);

    // External edit of our event imports (not treated as echo).
    fake.externalEdit(push.externalId!, { subject: "Client renamed it" });
    const pull2 = await engine.incrementalSync(cc, "cal-1");
    expect(pull2.updated).toBe(1);
    expect((await internal.list("org-1"))[0].title).toBe("Client renamed it");

    // Cancel propagates.
    const del = await engine.deleteExternal(cc, "cal-1", event.internalId!);
    expect(del.deleted).toBe(1);
    expect(fake.events.size).toBe(0);
  });

  it("duplicate invitation push is refused", async () => {
    const fake = new FakeMicrosoft();
    const { engine, internal, mappings } = setup();
    const cc = msContext(fake);
    const first = await internal.upsert("org-1", makeEvent({
      organizer: { email: "lawyer@example.com", responseStatus: "organizer" },
    }));
    await engine.pushEvent(cc, "cal-1", first);
    // Internal store now needs the externalId recorded for the guard to see it.
    const [mapping] = await mappings.listByConnection("conn-1");
    await internal.upsert("org-1", { ...first, externalId: mapping.externalEventId });
    const dupe = makeEvent({
      internalId: "internal-2",
      organizer: { email: "lawyer@example.com", responseStatus: "organizer" },
    });
    await expect(engine.pushEvent(cc, "cal-1", dupe)).rejects.toMatchObject({ code: "duplicate_invitation" });
    expect(fake.events.size).toBe(1);
  });
});

describe("bidirectional + simultaneous edits", () => {
  it("field-merges when both sides edit different fields", async () => {
    const fake = new FakeMicrosoft();
    const id = seedMsEvent(fake);
    const { engine, internal } = setup();
    const cc = msContext(fake);
    await engine.initialSync(cc, "cal-1");
    const [local] = await internal.list("org-1");
    await internal.upsert("org-1", { ...local, title: "Local retitle" });
    fake.externalEdit(id, { location: { displayName: "Remote room" } });
    const report = await engine.incrementalSync(cc, "cal-1");
    expect(report.updated).toBe(1);
    const [merged] = await internal.list("org-1");
    expect(merged.title).toBe("Local retitle");
    expect(merged.location).toBe("Remote room");
  });
});

describe("multiple accounts + dedup", () => {
  it("two connections sync independently; same iCalUid deduped per connection", async () => {
    const fakeA = new FakeMicrosoft();
    const fakeB = new FakeMicrosoft();
    seedMsEvent(fakeA, { subject: "Account A event" });
    seedMsEvent(fakeB, { subject: "Account B event" });
    const { engine, internal, mappings } = setup();
    await engine.initialSync(msContext(fakeA, { id: "conn-a", accountEmail: "a@example.com" }), "cal-1");
    await engine.initialSync(msContext(fakeB, { id: "conn-b", accountEmail: "b@example.com" }), "cal-1");
    const titles = (await internal.list("org-1")).map((e) => e.title).sort();
    expect(titles).toEqual(["Account A event", "Account B event"]);
    expect((await mappings.listByConnection("conn-a")).length).toBe(1);
    expect((await mappings.listByConnection("conn-b")).length).toBe(1);

    // Same invite (same iCalUId) appearing under a second external id dedupes.
    const fake = new FakeMicrosoft();
    fake.seedEvent({
      id: "ms-x1", iCalUId: "shared-uid@example.com", subject: "Shared invite",
      start: { dateTime: "2026-12-15T15:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-15T16:00:00", timeZone: "UTC" },
    });
    fake.seedEvent({
      id: "ms-x2", iCalUId: "shared-uid@example.com", subject: "Shared invite",
      start: { dateTime: "2026-12-15T15:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-15T16:00:00", timeZone: "UTC" },
    });
    const second = setup();
    const report = await second.engine.initialSync(msContext(fake), "cal-1");
    expect(report.imported).toBe(1);
    expect(report.skippedDuplicate).toBe(1);
  });
});

describe("recurring + exceptions, all-day, timezones (ICS import)", () => {
  it("imports series master + exception + all-day from a feed", async () => {
    const fake = new FakeIcsFeed();
    const { engine, internal } = setup();
    const connection = makeConnection({ provider: "ics", syncMode: "import_only" });
    const host = getAdapter("ics", { fetch: fake.fetch, connection });
    const cc: ConnectionContext = {
      connection, adapter: host.raw,
      ctx: host.context({ icsUrl: "https://example.com/feed.ics" }),
    };
    const report = await engine.initialSync(cc, "ics-subscription");
    expect(report.status).toBe("ok");
    const events = await internal.list("org-1");
    const weekly = events.find((e) => e.recurrence?.rrule);
    expect(weekly?.recurrence?.exdates?.length).toBe(1);
    expect(events.some((e) => e.recurrence?.recurrenceId)).toBe(true);
    expect(events.some((e) => e.allDay && e.title === "Christmas Day")).toBe(true);
    // private dentist imported busy-only (busyOnlyPrivate default on)
    expect(events.some((e) => e.title === "Busy")).toBe(true);
    expect(events.some((e) => e.title === "Dentist")).toBe(false);
  });

  it("google recurring event with EXDATE imports normalized", async () => {
    const fake = new FakeGoogle();
    fake.seedEvent({
      summary: "Weekly sync",
      start: { dateTime: "2026-12-07T09:00:00-05:00", timeZone: "America/Toronto" },
      end: { dateTime: "2026-12-07T10:00:00-05:00", timeZone: "America/Toronto" },
      recurrence: ["RRULE:FREQ=WEEKLY;COUNT=6", "EXDATE;TZID=America/Toronto:20261221T090000"],
      status: "confirmed",
    });
    const { engine, internal } = setup();
    const connection = makeConnection({ provider: "google" });
    const host = getAdapter("google", { fetch: fake.fetch, connection });
    const report = await engine.initialSync(
      { connection, adapter: host.raw, ctx: host.context("valid-token") },
      "lawyer@example.com",
    );
    expect(report.imported).toBe(1);
    const [event] = await internal.list("org-1");
    expect(event.recurrence?.rrule).toContain("FREQ=WEEKLY");
    expect(event.recurrence?.exdates?.length).toBe(1);
    expect(event.timeZone).toBe("America/Toronto");
  });
});

describe("auth expiry, revocation, outage, rate limit", () => {
  it("expired access token -> refresh -> sync succeeds", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake);
    const manager = createOAuthManager("microsoft", { env, fetch: fake.fetch });
    let tokens = await manager.exchangeCode({ code: "ok", codeVerifier: "v" });
    fake.expireAccessTokens();
    tokens = { ...tokens, expiresAt: Date.now() - 1000 };
    tokens = await manager.ensureFreshTokens(tokens);
    const { engine } = setup();
    const report = await engine.initialSync(msContext(fake, {}, tokens.accessToken), "cal-1");
    expect(report).toMatchObject({ status: "ok", imported: 1 });
  });

  it("revoked permissions surface as revoked status + health needsReconnect", async () => {
    const fake = new FakeMicrosoft();
    fake.failNext(401, { body: JSON.stringify({ error: "token revoked" }) });
    const { engine, health } = setup();
    const report = await engine.initialSync(msContext(fake), "cal-1");
    expect(report.status).toBe("revoked");
    expect(health.get("conn-1").needsReconnect).toBe(true);
  });

  it("outage + rate limit classify with retryAfter; job retry recovers", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake);
    const { engine, internal } = setup();
    const cc = msContext(fake);
    fake.failNext(429, { headers: { "Retry-After": "5" } });
    const limited = await engine.initialSync(cc, "cal-1");
    expect(limited.status).toBe("rate_limited");
    expect(limited.retryAfterMs).toBe(5000);

    const queue = new SyncJobQueue({ baseMs: 1, random: () => 0 });
    await queue.enqueue({ tenantId: "org-1", connectionId: "conn-1", kind: "incremental", dedupeKey: "sync:conn-1" });
    fake.failNext(503);
    const handler = async () => {
      const report = await engine.incrementalSync(cc, "cal-1");
      if (report.status !== "ok") throw new Error(`sync ${report.status}`);
      return report;
    };
    const tick1 = await runWorkerTick(queue, handler);
    expect(tick1.failed.length).toBe(1);
    const [job] = await queue.list();
    job.runAfter = new Date(0);
    const tick2 = await runWorkerTick(queue, handler);
    expect(tick2.succeeded.length).toBe(1);
    expect((await internal.list("org-1")).length).toBe(1);
  });

  it("expired sync cursor falls back to full resync", async () => {
    const fake = new FakeGoogle();
    fake.seedEvent({
      summary: "Event", status: "confirmed",
      start: { dateTime: "2026-12-15T15:00:00Z" }, end: { dateTime: "2026-12-15T16:00:00Z" },
    });
    const { engine, state } = setup();
    const connection = makeConnection({ provider: "google" });
    const host = getAdapter("google", { fetch: fake.fetch, connection });
    const cc: ConnectionContext = { connection, adapter: host.raw, ctx: host.context("valid-token") };
    await state.setCursor("conn-1", "lawyer@example.com", "expired");
    const report = await engine.incrementalSync(cc, "lawyer@example.com");
    expect(report).toMatchObject({ status: "ok", imported: 1 });
  });
});

describe("webhooks: duplicate + missed (reconciliation)", () => {
  it("duplicate webhook deduped; missed webhook caught by reconcile", async () => {
    const fake = new FakeMicrosoft();
    const id = seedMsEvent(fake);
    const { engine, internal } = setup();
    const cc = msContext(fake);
    await engine.initialSync(cc, "cal-1");

    const receiver = new WebhookReceiver();
    const body = JSON.stringify({ value: [{ subscriptionId: "s1", changeType: "deleted", clientState: "x", resourceData: { id } }] });
    expect(receiver.receive("microsoft", {}, body, { clientState: "x" }).accepted).toBe(true);
    expect(receiver.receive("microsoft", {}, body, { clientState: "x" }).duplicate).toBe(true);

    // Webhook was never actually processed (missed): external delete happens,
    // reconciliation full-pull must remove the local copy.
    fake.externalDelete(id);
    const report = await engine.reconcile(cc, "cal-1");
    expect(report.deleted).toBe(1);
    expect(await internal.list("org-1")).toEqual([]);
  });
});

describe("protected-record guard + matter association hooks", () => {
  it("external change/delete to a protected record is parked, never applied", async () => {
    const fake = new FakeMicrosoft();
    const id = seedMsEvent(fake, { subject: "Court hearing" });
    const { engine, internal, mappings } = setup({
      resolveMatterAssociation: (event) => (event.title.includes("Court") ? "matter-42" : null),
      guardProtectedRecord: (event, action, { mapping }) => {
        const isProtected = mapping?.protectedRecord || event.title.includes("Court");
        return isProtected && action !== "import"
          ? { allow: false, reason: "protected deadline: lawyer re-confirmation required" }
          : { allow: true };
      },
    });
    const cc = msContext(fake);
    await engine.initialSync(cc, "cal-1");
    const [mapping] = await mappings.listByConnection("conn-1");
    expect(mapping.matterId).toBe("matter-42");
    await mappings.upsert({ ...mapping, protectedRecord: true });

    fake.externalEdit(id, { subject: "Court hearing (moved by court)" });
    const update = await engine.incrementalSync(cc, "cal-1");
    expect(update.parkedProtected).toBe(1);
    expect((await internal.list("org-1"))[0].title).toBe("Court hearing");
    const [parked] = await mappings.listByConnection("conn-1");
    expect(parked.pendingExternalChange).toBeTruthy();

    fake.externalDelete(id);
    const del = await engine.incrementalSync(cc, "cal-1");
    expect(del.parkedProtected).toBe(1);
    expect((await internal.list("org-1")).length).toBe(1);
  });
});

describe("cross-tenant prevention + confidentiality", () => {
  it("refuses to push another tenant's event through a connection", async () => {
    const fake = new FakeMicrosoft();
    const { engine } = setup();
    const cc = msContext(fake);
    await expect(engine.pushEvent(cc, "cal-1", makeEvent({ tenantId: "org-2" })))
      .rejects.toMatchObject({ code: "cross_tenant" });
    expect(fake.events.size).toBe(0);
  });

  it("private external events import as busy-only when busyOnlyPrivate", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake, { subject: "Therapy", sensitivity: "private" });
    const { engine, internal } = setup();
    await engine.initialSync(msContext(fake), "cal-1");
    const [event] = await internal.list("org-1");
    expect(event.title).toBe("Busy");
    expect(event.attendees).toEqual([]);
  });

  it("import_only connections refuse push; export_only refuse import", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake);
    const { engine } = setup();
    const importOnly = msContext(fake, { syncMode: "import_only" });
    await expect(engine.pushEvent(importOnly, "cal-1", makeEvent()))
      .rejects.toMatchObject({ code: "unsupported" });
    const exportOnly = msContext(fake, { id: "conn-2", syncMode: "export_only" });
    const report = await engine.initialSync(exportOnly, "cal-1");
    expect(report.imported).toBe(0);
    expect(report.errors.join(" ")).toContain("does not import");
  });
});

describe("disconnect / reconnect", () => {
  it("revoke kills tokens; reconnect with fresh tokens syncs again", async () => {
    const fake = new FakeGoogle();
    fake.seedEvent({
      summary: "Event", status: "confirmed",
      start: { dateTime: "2026-12-15T15:00:00Z" }, end: { dateTime: "2026-12-15T16:00:00Z" },
    });
    const manager = createOAuthManager("google", {
      env: {
        CALENDAR_CONNECT_GOOGLE_CLIENT_ID: "g", CALENDAR_CONNECT_GOOGLE_CLIENT_SECRET: "s",
        CALENDAR_CONNECT_REDIRECT_URI: env.CALENDAR_CONNECT_REDIRECT_URI,
      },
      fetch: fake.fetch,
    });
    const tokens = await manager.exchangeCode({ code: "ok", codeVerifier: "v" });
    const { engine, internal } = setup();
    const connection = makeConnection({ provider: "google" });
    const host = getAdapter("google", { fetch: fake.fetch, connection });
    const cc = (token: string): ConnectionContext => ({ connection, adapter: host.raw, ctx: host.context(token) });

    expect((await engine.initialSync(cc(tokens.accessToken), "lawyer@example.com")).imported).toBe(1);

    await manager.revokeTokens(tokens);
    const afterRevoke = await engine.incrementalSync(cc(tokens.accessToken), "lawyer@example.com");
    expect(afterRevoke.status).toBe("auth_expired");

    // Reconnect: fresh OAuth grant (fake accepts new code after revoke flag reset by host flow)
    fake.revoked = false;
    const fresh = await manager.exchangeCode({ code: "ok-again", codeVerifier: "v" });
    const reconnected = await engine.incrementalSync(cc(fresh.accessToken), "lawyer@example.com");
    expect(reconnected.status).toBe("ok");
    expect((await internal.list("org-1")).length).toBe(1);
  });

  it("connection failure: bad credentials never import", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake);
    const { engine, internal } = setup();
    const report = await engine.initialSync(msContext(fake, {}, "wrong-token"), "cal-1");
    expect(report.status).toBe("auth_expired");
    expect(await internal.list("org-1")).toEqual([]);
  });
});

describe("onEventImported hook can transform/skip", () => {
  it("skips events the host filters out", async () => {
    const fake = new FakeMicrosoft();
    seedMsEvent(fake, { subject: "Spam invite" });
    seedMsEvent(fake, { subject: "Real meeting" });
    const { engine, internal } = setup({
      onEventImported: (event: NormalizedEvent) => (event.title.includes("Spam") ? null : event),
    });
    const report = await engine.initialSync(msContext(fake), "cal-1");
    expect(report.imported).toBe(1);
    expect((await internal.list("org-1"))[0].title).toBe("Real meeting");
  });
});
