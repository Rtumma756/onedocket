/**
 * SyncBridge core unit tests (SIMULATED providers; no live calls here).
 */
import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyBusyOnlyPrivate, backoffMs, buildAuthorizationUrl, CalendarConnectClient,
  classifyIncoming, codeChallengeFor, createOAuthManager, decryptSecret,
  dedupKey, encryptJson, decryptJson, encryptSecret, expandRecurring,
  fingerprintEvent, generateCodeVerifier, generateState, hashState,
  HealthMonitor, isCalendarConnectEnabled, isDuplicateInvitation, makeKeyring,
  nextRunAfter, normalizeEvent, originMarker, parseIcs, PROVIDERS,
  resolveConflict, rotateSecret, runWorkerTick, serializeIcs, sha256Hex,
  SyncJobQueue, validateWebhook, WebhookReceiver, withOriginMarker,
  extractOriginTag, zonedWallTimeToUtc, CalendarConnectError,
} from "../../src/lib/calendar-connect";
import { FakeGoogle, FakeMicrosoft, FakeZoom, SAMPLE_ICS, makeConnection, makeEvent } from "./fakes";

const env = {
  CALENDAR_CONNECT_MICROSOFT_CLIENT_ID: "ms-client",
  CALENDAR_CONNECT_MICROSOFT_CLIENT_SECRET: "ms-secret",
  CALENDAR_CONNECT_GOOGLE_CLIENT_ID: "g-client",
  CALENDAR_CONNECT_GOOGLE_CLIENT_SECRET: "g-secret",
  CALENDAR_CONNECT_ZOOM_CLIENT_ID: "z-client",
  CALENDAR_CONNECT_ZOOM_CLIENT_SECRET: "z-secret",
  CALENDAR_CONNECT_REDIRECT_URI: "https://app.example.com/api/calendar-connect/oauth/callback",
};

describe("feature flag", () => {
  it("defaults off, accepts true/1/yes/on", () => {
    expect(isCalendarConnectEnabled({})).toBe(false);
    expect(isCalendarConnectEnabled({ CALENDAR_CONNECT_ENABLED: "false" })).toBe(false);
    for (const v of ["true", "1", "yes", "ON"]) {
      expect(isCalendarConnectEnabled({ CALENDAR_CONNECT_ENABLED: v })).toBe(true);
    }
  });
});

describe("encrypted credential storage (AES-256-GCM, versioned)", () => {
  const key1 = randomBytes(32).toString("base64");
  const key2 = randomBytes(32).toString("base64");

  it("round-trips and never contains plaintext", () => {
    const blob = encryptSecret("refresh-token-abc", key1);
    expect(blob.startsWith("cc1.v1.")).toBe(true);
    expect(blob).not.toContain("refresh-token-abc");
    expect(decryptSecret(blob, key1)).toBe("refresh-token-abc");
    // random IV: same plaintext encrypts differently
    expect(encryptSecret("refresh-token-abc", key1)).not.toBe(blob);
  });

  it("rejects tampered ciphertext and wrong keys", () => {
    const blob = encryptSecret("secret", key1);
    const tampered = blob.slice(0, -2) + (blob.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptSecret(tampered, key1)).toThrow();
    expect(() => decryptSecret(blob, key2)).toThrow();
  });

  it("supports key rotation: old blobs decrypt, rotate re-encrypts to current", () => {
    const old = encryptSecret("tokens", makeKeyring({ v1: key1 }, "v1"));
    const ring = makeKeyring({ v1: key1, v2: key2 }, "v2");
    expect(decryptSecret(old, ring)).toBe("tokens");
    const rotated = rotateSecret(old, ring);
    expect(rotated.startsWith("cc1.v2.")).toBe(true);
    expect(decryptSecret(rotated, ring)).toBe("tokens");
    expect(rotateSecret(rotated, ring)).toBe(rotated);
  });

  it("encrypts JSON token bundles; env keyring refuses when unset", () => {
    const ring = makeKeyring({ v1: key1 });
    const blob = encryptJson({ accessToken: "a", refreshToken: "r" }, ring);
    expect(decryptJson(blob, ring)).toEqual({ accessToken: "a", refreshToken: "r" });
    const saved = process.env.CALENDAR_CONNECT_ENCRYPTION_KEY;
    delete process.env.CALENDAR_CONNECT_ENCRYPTION_KEY;
    try {
      expect(() => encryptSecret("x")).toThrow(/CALENDAR_CONNECT_ENCRYPTION_KEY/);
    } finally {
      if (saved) process.env.CALENDAR_CONNECT_ENCRYPTION_KEY = saved;
    }
  });
});

describe("OAuth connection manager (PKCE + state, rotation, revoke)", () => {
  it("builds authorization URLs with PKCE S256 + state for all OAuth providers", () => {
    for (const provider of ["microsoft", "google", "zoom"] as const) {
      const verifier = generateCodeVerifier();
      const url = new URL(buildAuthorizationUrl(provider, {
        state: "state-123", codeChallenge: codeChallengeFor(verifier), env,
      }));
      expect(url.searchParams.get("state")).toBe("state-123");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toBe(codeChallengeFor(verifier));
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("redirect_uri")).toBe(env.CALENDAR_CONNECT_REDIRECT_URI);
    }
    const google = new URL(buildAuthorizationUrl("google", { state: "s", codeChallenge: "c", env }));
    expect(google.searchParams.get("access_type")).toBe("offline");
  });

  it("beginAuthorization mints a persistable state record (hash only)", () => {
    const manager = createOAuthManager("microsoft", { env });
    const { authorizationUrl, state, stateRecord } = manager.beginAuthorization({
      tenantId: "org-1", userId: "user-1", connectionId: "conn-1",
    });
    expect(authorizationUrl).toContain("login.microsoftonline.com");
    expect(stateRecord.stateHash).toBe(hashState(state));
    expect(stateRecord.stateHash).not.toBe(state);
    expect(stateRecord.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(generateState()).not.toBe(generateState());
  });

  it("exchanges code, refreshes with rotation, old refresh token dies", async () => {
    const fake = new FakeMicrosoft();
    const manager = createOAuthManager("microsoft", { env, fetch: fake.fetch });
    const tokens = await manager.exchangeCode({ code: "good-code", codeVerifier: "verifier" });
    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
    const refreshed = await manager.refreshTokens(tokens.refreshToken!, tokens);
    expect(refreshed.refreshToken).not.toBe(tokens.refreshToken);
    await expect(manager.refreshTokens(tokens.refreshToken!)).rejects.toMatchObject({ code: "auth_revoked" });
  });

  it("connection failure: bad code is a typed error", async () => {
    const fake = new FakeGoogle();
    const manager = createOAuthManager("google", { env, fetch: fake.fetch });
    await expect(manager.exchangeCode({ code: "bad-code", codeVerifier: "v" }))
      .rejects.toBeInstanceOf(CalendarConnectError);
  });

  it("revoke works for Google/Zoom; Microsoft honestly reports no endpoint", async () => {
    const google = new FakeGoogle();
    const gManager = createOAuthManager("google", { env, fetch: google.fetch });
    const gTokens = await gManager.exchangeCode({ code: "ok", codeVerifier: "v" });
    expect(await gManager.revokeTokens(gTokens)).toBe(true);
    expect(google.revoked).toBe(true);

    const zoom = new FakeZoom();
    const zManager = createOAuthManager("zoom", { env, fetch: zoom.fetch });
    const zTokens = await zManager.exchangeCode({ code: "ok", codeVerifier: "v" });
    expect(await zManager.revokeTokens(zTokens)).toBe(true);

    const msManager = createOAuthManager("microsoft", { env, fetch: new FakeMicrosoft().fetch });
    expect(await msManager.revokeTokens(gTokens)).toBe(false);
  });

  it("ensureFreshTokens refreshes only when expiring and persists rotation", async () => {
    const fake = new FakeMicrosoft();
    const manager = createOAuthManager("microsoft", { env, fetch: fake.fetch });
    const fresh = { accessToken: "valid-token", refreshToken: "refresh-1", expiresAt: Date.now() + 3600_000, tokenType: "Bearer" };
    expect(await manager.ensureFreshTokens(fresh)).toBe(fresh);
    let persisted: unknown;
    const expiring = { ...fresh, expiresAt: Date.now() + 1000 };
    const renewed = await manager.ensureFreshTokens(expiring, async (t) => { persisted = t; });
    expect(renewed.accessToken).not.toBe("valid-token");
    expect(persisted).toBe(renewed);
    await expect(manager.ensureFreshTokens({ ...expiring, refreshToken: undefined }))
      .rejects.toMatchObject({ code: "auth_expired" });
  });

  it("PROVIDERS metadata: zoom conferencingOnly, ics read-only, configured(env)", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["microsoft", "google", "zoom", "caldav", "ics"]);
    const zoom = PROVIDERS.find((p) => p.id === "zoom")!;
    expect(zoom.conferencingOnly).toBe(true);
    expect(zoom.capabilities.calendar).toBe(false);
    expect(PROVIDERS.find((p) => p.id === "ics")!.capabilities.readOnly).toBe(true);
    expect(PROVIDERS.find((p) => p.id === "microsoft")!.configured(env)).toBe(true);
    expect(PROVIDERS.find((p) => p.id === "microsoft")!.configured({})).toBe(false);
    expect(PROVIDERS.find((p) => p.id === "caldav")!.configured({})).toBe(true);
  });
});

describe("mapping: fingerprint, dedup, loop prevention, invitations, privacy", () => {
  it("fingerprint is content-stable and change-sensitive", () => {
    const a = makeEvent();
    const b = makeEvent({ externalId: "other-id", providerVersion: "etag-9" });
    expect(fingerprintEvent(a)).toBe(fingerprintEvent(b));
    expect(fingerprintEvent(makeEvent({ title: "Changed" }))).not.toBe(fingerprintEvent(a));
    expect(dedupKey(makeEvent({ iCalUid: "UID@x" }))).toBe("icaluid:uid@x");
  });

  it("origin marker round-trips and classifies echoes vs external edits", () => {
    const tag = { source: "syncbridge" as const, connectionId: "conn-1", internalId: "internal-1" };
    const pushed = makeEvent({ description: withOriginMarker("Discuss matter", tag), originTag: tag });
    expect(extractOriginTag(pushed)).toEqual(tag);
    expect(originMarker(tag)).toContain("syncbridge:v1:conn-1:internal-1");
    const mapping = {
      tenantId: "org-1", connectionId: "conn-1", externalEventId: "ms-1",
      protectedRecord: false, origin: "internal" as const,
      fingerprint: fingerprintEvent(makeEvent()),
      title: "Client meeting", startsAt: "2026-12-15T15:00:00Z", endsAt: "2026-12-15T16:00:00Z",
      timezone: "America/Toronto", allDay: false, visibility: "default", status: "confirmed",
    };
    expect(classifyIncoming(pushed, mapping, "conn-1")).toBe("echo");
    const edited = { ...pushed, title: "Moved by client" };
    expect(classifyIncoming(edited, mapping, "conn-1")).toBe("external_edit_of_ours");
    expect(classifyIncoming(makeEvent(), undefined, "conn-1")).toBe("new");
  });

  it("duplicate invitation detection ignores self and cancellations", () => {
    const existing = [makeEvent({ internalId: "a" }), makeEvent({ internalId: "b", status: "cancelled" })];
    expect(isDuplicateInvitation(makeEvent({ internalId: "c" }), existing)?.internalId).toBe("a");
    expect(isDuplicateInvitation(makeEvent({ internalId: "a" }), existing)).toBeUndefined();
    expect(isDuplicateInvitation(makeEvent({ internalId: "c", attendees: [] }), existing)).toBeUndefined();
  });

  it("private events become busy-only; public pass through", () => {
    const priv = applyBusyOnlyPrivate(makeEvent({
      visibility: "private", title: "Dentist", meeting: { provider: "zoom", joinUrl: "https://zoom.us/j/1" },
    }));
    expect(priv.title).toBe("Busy");
    expect(priv.description).toBeUndefined();
    expect(priv.attendees).toEqual([]);
    expect(priv.meeting).toBeUndefined();
    expect(applyBusyOnlyPrivate(makeEvent()).title).toBe("Client meeting");
  });

  it("normalizeEvent fills defaults", () => {
    const e = normalizeEvent({
      title: "  X ", start: { kind: "date", date: "2026-12-25" }, end: { kind: "date", date: "2026-12-26" },
    });
    expect(e.title).toBe("X");
    expect(e.allDay).toBe(true);
    expect(e.status).toBe("confirmed");
  });
});

describe("conflict resolution", () => {
  const base = makeEvent({ updatedAt: "2026-12-01T00:00:00Z" });
  it("identical fingerprints are not a conflict", () => {
    expect(resolveConflict(base, makeEvent()).outcome).toBe("identical");
  });
  it("field merge combines non-overlapping simultaneous edits", () => {
    const local = makeEvent({ title: "Local title", updatedAt: "2026-12-02T00:00:00Z" });
    const remote = makeEvent({ location: "Remote room", updatedAt: "2026-12-02T01:00:00Z" });
    const result = resolveConflict(local, remote, { base });
    expect(result.outcome).toBe("merged");
    expect(result.event.title).toBe("Local title");
    expect(result.event.location).toBe("Remote room");
    expect(result.conflictingFields).toEqual([]);
  });
  it("overlapping edits resolve by last-write-wins and are reported", () => {
    const local = makeEvent({ title: "Local", updatedAt: "2026-12-03T00:00:00Z" });
    const remote = makeEvent({ title: "Remote", updatedAt: "2026-12-02T00:00:00Z" });
    const result = resolveConflict(local, remote, { base });
    expect(result.conflictingFields).toContain("title");
    expect(result.event.title).toBe("Local");
  });
  it("cancellation wins; manual strategy parks", () => {
    const cancelled = makeEvent({ status: "cancelled" });
    expect(resolveConflict(makeEvent({ title: "Edit" }), cancelled, { base }).outcome).toBe("remote");
    expect(resolveConflict(makeEvent({ title: "A" }), makeEvent({ title: "B" }), { strategy: "manual" }).outcome).toBe("manual");
    expect(resolveConflict(makeEvent({ title: "A" }), makeEvent({ title: "B" }), { strategy: "local_wins" }).outcome).toBe("local");
  });
});

describe("durable jobs: backoff, jitter, dedup, dead-letter, crash recovery", () => {
  it("backoff grows exponentially with jitter and honours Retry-After", () => {
    const noJitter = { random: () => 0, baseMs: 1000 };
    expect(backoffMs(1, noJitter)).toBe(1000);
    expect(backoffMs(2, noJitter)).toBe(2000);
    expect(backoffMs(3, noJitter)).toBe(4000);
    expect(backoffMs(20, noJitter)).toBe(30 * 60_000);
    expect(backoffMs(1, { baseMs: 1000, random: () => 1 })).toBe(1250);
    const now = new Date("2026-12-11T00:00:00Z");
    expect(nextRunAfter(1, { ...noJitter, retryAfterMs: 90_000, now }).getTime() - now.getTime()).toBe(90_000);
  });

  it("enqueue dedupes, worker retries then dead-letters", async () => {
    const queue = new SyncJobQueue({ baseMs: 1, random: () => 0 });
    const a = await queue.enqueue({ tenantId: "org-1", connectionId: "conn-1", kind: "incremental", dedupeKey: "sync:conn-1", maxAttempts: 2 });
    const b = await queue.enqueue({ tenantId: "org-1", connectionId: "conn-1", kind: "incremental", dedupeKey: "sync:conn-1" });
    expect(b.id).toBe(a.id);

    let calls = 0;
    const failing = async () => { calls += 1; throw new CalendarConnectError("provider_outage", "down"); };
    const tick1 = await runWorkerTick(queue, failing);
    expect(tick1.failed).toEqual([a.id]);
    // make due again and fail -> dead letter at maxAttempts
    const [job] = await queue.list();
    job.runAfter = new Date(0);
    const tick2 = await runWorkerTick(queue, failing);
    expect(tick2.deadLettered).toEqual([a.id]);
    expect(calls).toBe(2);
    expect((await queue.deadLetters()).length).toBe(1);
  });

  it("worker crash: stale running jobs are recovered and completed", async () => {
    const queue = new SyncJobQueue();
    const job = await queue.enqueue({ tenantId: "org-1", kind: "reconcile" });
    const [claimed] = await queue.claimDue(new Date(), 1);
    expect(claimed.id).toBe(job.id);
    expect(claimed.status).toBe("running");
    // simulate crash: lease from 10 minutes ago
    claimed.lockedAt = new Date(Date.now() - 10 * 60_000);
    const tick = await runWorkerTick(queue, async () => ({ ok: true }), { leaseMs: 5 * 60_000 });
    expect(tick.recovered).toBe(1);
    expect(tick.succeeded).toEqual([job.id]);
  });

  it("non-retryable errors dead-letter immediately", async () => {
    const queue = new SyncJobQueue();
    await queue.enqueue({ tenantId: "org-1", kind: "incremental" });
    const tick = await runWorkerTick(queue, async () => {
      throw new CalendarConnectError("auth_revoked", "revoked");
    });
    expect(tick.deadLettered.length).toBe(1);
  });
});

describe("webhook validation + dedup", () => {
  it("microsoft: validation handshake + clientState check", () => {
    const handshake = validateWebhook("microsoft", {}, "", { query: { validationToken: "tok-1" } });
    expect(handshake.valid).toBe(true);
    expect(handshake.validationToken).toBe("tok-1");

    const body = JSON.stringify({ value: [{ subscriptionId: "sub-1", changeType: "updated", resource: "me/events/ms-1", clientState: "s3cret", resourceData: { id: "ms-1" } }] });
    const ok = validateWebhook("microsoft", {}, body, { clientStateHash: sha256Hex("s3cret") });
    expect(ok.valid).toBe(true);
    expect(ok.changes[0]).toMatchObject({ changeType: "updated", externalId: "ms-1" });
    expect(validateWebhook("microsoft", {}, body, { clientState: "wrong" }).valid).toBe(false);
  });

  it("google: channel token + sync handshake state", () => {
    const headers = {
      "x-goog-channel-token": "tok", "x-goog-resource-state": "sync",
      "x-goog-channel-id": "chan-1", "x-goog-resource-uri": "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      "x-goog-message-number": "1",
    };
    const result = validateWebhook("google", headers, "", { clientState: "tok" });
    expect(result.valid).toBe(true);
    expect(result.changes[0].changeType).toBe("sync");
    expect(validateWebhook("google", headers, "", { clientState: "nope" }).valid).toBe(false);
  });

  it("zoom: HMAC signature, replay window, url_validation challenge", () => {
    const secret = "zoom-secret";
    const challenge = validateWebhook("zoom", {}, JSON.stringify({
      event: "endpoint.url_validation", payload: { plainToken: "plain-1" },
    }), { secret });
    expect(challenge.zoomChallenge?.encryptedToken).toBe(
      createHmac("sha256", secret).update("plain-1").digest("hex"),
    );
    const body = JSON.stringify({ event: "meeting.updated", payload: { object: { id: 123 } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
    const ok = validateWebhook("zoom", { "x-zm-signature": signature, "x-zm-request-timestamp": ts }, body, { secret });
    expect(ok.valid).toBe(true);
    expect(ok.changes[0].externalId).toBe("123");
    expect(validateWebhook("zoom", { "x-zm-signature": "v0=bad", "x-zm-request-timestamp": ts }, body, { secret }).valid).toBe(false);
    const oldTs = String(Math.floor(Date.now() / 1000) - 3600);
    const oldSig = `v0=${createHmac("sha256", secret).update(`v0:${oldTs}:${body}`).digest("hex")}`;
    expect(validateWebhook("zoom", { "x-zm-signature": oldSig, "x-zm-request-timestamp": oldTs }, body, { secret }).valid).toBe(false);
  });

  it("duplicate deliveries are deduped by the receiver", () => {
    const receiver = new WebhookReceiver();
    const body = JSON.stringify({ value: [{ subscriptionId: "s", changeType: "created", clientState: "x", resourceData: { id: "ms-9" } }] });
    const first = receiver.receive("microsoft", {}, body, { clientState: "x" });
    const second = receiver.receive("microsoft", {}, body, { clientState: "x" });
    expect(first.accepted).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.accepted).toBe(false);
  });
});

describe("health monitoring", () => {
  it("tracks healthy/degraded/failing and reconnect need", () => {
    const health = new HealthMonitor();
    health.recordSuccess("conn-1", 120);
    expect(health.get("conn-1")).toMatchObject({ status: "healthy", avgLatencyMs: 120 });
    health.recordFailure("conn-1", new CalendarConnectError("provider_outage", "down"));
    expect(health.get("conn-1").status).toBe("degraded");
    health.recordFailure("conn-1", new CalendarConnectError("auth_revoked", "revoked"));
    expect(health.get("conn-1")).toMatchObject({ status: "failing", needsReconnect: true });
    health.recordSuccess("conn-1", 80);
    expect(health.get("conn-1")).toMatchObject({ status: "healthy", needsReconnect: false, consecutiveFailures: 0 });
  });
});

describe("ICS parse / serialize / expand (RRULE, EXDATE, all-day, TZID, DST)", () => {
  it("parses masters, exceptions, all-day, private", () => {
    const events = parseIcs(SAMPLE_ICS);
    expect(events.length).toBe(4);
    const weekly = events.find((e) => e.recurrence?.rrule)!;
    expect(weekly.title).toBe("Weekly standup");
    expect(weekly.recurrence?.rrule).toContain("FREQ=WEEKLY");
    expect(weekly.recurrence?.exdates?.length).toBe(1);
    expect(weekly.timeZone).toBe("America/Toronto");
    // Dec 7 09:00 Toronto (EST, UTC-5) = 14:00Z
    expect(weekly.start).toMatchObject({ kind: "dateTime", iso: "2026-12-07T14:00:00.000Z" });
    const exception = events.find((e) => e.recurrence?.recurrenceId)!;
    expect(exception.title).toContain("moved");
    const holiday = events.find((e) => e.allDay)!;
    expect(holiday.start).toEqual({ kind: "date", date: "2026-12-25" });
    expect(holiday.showAs).toBe("free");
    expect(events.find((e) => e.visibility === "private")?.title).toBe("Dentist");
  });

  it("expansion honours EXDATE and substitutes exceptions", () => {
    const events = parseIcs(SAMPLE_ICS);
    const expanded = expandRecurring(events, new Date("2026-12-01T00:00:00Z"), new Date("2027-01-31T00:00:00Z"));
    const standups = expanded.filter((e) => e.title.startsWith("Weekly standup"));
    // COUNT=6 from Dec 7: 7,14,21,28,Jan4,Jan11 minus EXDATE Dec21 = 5, Dec14 moved to 11:00 Toronto
    expect(standups.length).toBe(5);
    const moved = standups.find((e) => e.title.includes("moved"))!;
    expect(moved.start).toMatchObject({ iso: "2026-12-14T16:00:00.000Z" });
    expect(standups.some((e) => e.start.kind === "dateTime" && e.start.iso.startsWith("2026-12-21"))).toBe(false);
  });

  it("weekly 9am Toronto stays 9am across spring DST", () => {
    const ics = [
      "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:dst-1",
      "DTSTART;TZID=America/Toronto:20260302T090000",
      "DTEND;TZID=America/Toronto:20260302T100000",
      "SUMMARY:DST check", "RRULE:FREQ=WEEKLY;COUNT=3", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const expanded = expandRecurring(parseIcs(ics), new Date("2026-03-01T00:00:00Z"), new Date("2026-03-31T00:00:00Z"));
    const isos = expanded.map((e) => (e.start as { iso: string }).iso);
    // Mar 2 EST (UTC-5) => 14:00Z; Mar 9/16 EDT (UTC-4, DST starts Mar 8 2026) => 13:00Z
    expect(isos).toEqual(["2026-03-02T14:00:00.000Z", "2026-03-09T13:00:00.000Z", "2026-03-16T13:00:00.000Z"]);
    expect(zonedWallTimeToUtc({ y: 2026, mo: 3, d: 9, h: 9, mi: 0, s: 0 }, "America/Toronto").toISOString())
      .toBe("2026-03-09T13:00:00.000Z");
  });

  it("serialize -> parse round-trips", () => {
    const original = makeEvent({ recurrence: { rrule: "FREQ=DAILY;COUNT=3" } });
    const [parsed] = parseIcs(serializeIcs([original]));
    expect(parsed.title).toBe(original.title);
    expect(parsed.recurrence?.rrule).toBe("FREQ=DAILY;COUNT=3");
    expect(parsed.attendees[0].email).toBe("client@example.com");
    expect(parsed.start).toMatchObject({ iso: "2026-12-15T15:00:00.000Z" });
  });
});

describe("SDK client (13 ops against the REST contract)", () => {
  it("maps every op to the coordinator routes and parses errors", async () => {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes("/events/missing")) {
        return new Response(JSON.stringify({ error: { code: "not_found", message: "no such event" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true, connections: [], calendars: [], events: [], busy: [], free: true, connection: { id: "c1" }, event: { id: "e1", title: "x" }, meeting: { id: "m1", meetingId: "m1", url: "https://zoom.us/j/1", joinUrl: "https://zoom.us/j/1", provider: "zoom" }, results: [], jobs: [], providers: [] }), { status: 200 });
    };
    const client = new CalendarConnectClient({ baseUrl: "https://app.example.com/api/calendar-connect", fetch: fakeFetch as typeof fetch });
    await client.connectProvider({ provider: "microsoft", syncMode: "two_way" });
    await client.disconnectProvider("c1");
    await client.listConnections();
    await client.listCalendars("c1");
    await client.listEvents({ start: "2026-12-01T00:00:00Z", end: "2026-12-31T00:00:00Z", connectionId: "c1" });
    await client.createEvent({ connectionId: "c1", title: "x", startsAt: "2026-12-15T15:00:00Z", endsAt: "2026-12-15T16:00:00Z", attendees: ["a@example.com"] });
    await client.updateEvent("e1", { title: "y" });
    await client.deleteEvent("e1");
    await client.checkAvailability({ start: "2026-12-15T00:00:00Z", end: "2026-12-16T00:00:00Z" });
    await client.createMeeting({ connectionId: "c1", title: "x", startsAt: "2026-12-15T15:00:00Z", endsAt: "2026-12-15T16:00:00Z", attendees: ["a@example.com"] });
    await client.syncNow("c1");
    await client.getSyncStatus();
    const sub = client.subscribeToEventChanges(() => undefined, { pollMs: 60_000 });
    sub.unsubscribe();

    const seen = calls.map((c) => `${c.method} ${c.url.replace("https://app.example.com/api/calendar-connect", "")}`);
    expect(seen).toContain("POST /connections");
    expect(seen).toContain("DELETE /connections/c1");
    expect(seen).toContain("GET /connections");
    expect(seen).toContain("GET /connections/c1/calendars");
    expect(seen.some((s) => s.startsWith("GET /events?"))).toBe(true);
    expect(seen).toContain("POST /events");
    expect(seen).toContain("PATCH /events/e1");
    expect(seen).toContain("DELETE /events/e1");
    expect(seen).toContain("POST /availability");
    expect(seen).toContain("POST /meetings");
    expect(seen).toContain("POST /sync");
    expect(seen).toContain("GET /sync/status");

    // Payloads match the real routes field-for-field (QA D-14).
    const bodyOf = (path: string) => calls.find((c) => c.url.endsWith(path))?.body as Record<string, unknown>;
    expect(bodyOf("/events")).toMatchObject({ connectionId: "c1", startsAt: "2026-12-15T15:00:00Z", endsAt: "2026-12-15T16:00:00Z", attendees: ["a@example.com"] });
    expect(bodyOf("/events")).not.toHaveProperty("start");
    expect(bodyOf("/meetings")).toMatchObject({ connectionId: "c1", startsAt: "2026-12-15T15:00:00Z", attendees: ["a@example.com"] });
    expect(bodyOf("/meetings")).not.toHaveProperty("provider");
    expect(bodyOf("/availability")).toEqual({ start: "2026-12-15T00:00:00Z", end: "2026-12-16T00:00:00Z" });
    expect(bodyOf("/sync")).toEqual({ connectionId: "c1" });

    await expect(client.deleteEvent("missing")).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(makeConnection().provider).toBe("microsoft");
  });
});
