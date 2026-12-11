import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  activityToExternalEvent, externalChangeSettled, jobFailureState,
  JOB_LEASE_MS, planExternalDeletion, planInternalExport,
  planProtectedSettle, planStuckJobReclaim,
  planWebhookDelivery, reconcileDedupeKey, reconcileDeletionCandidates,
  syncWindow, type ExportActivity,
} from "@/lib/connect-sync";
import { fingerprintEvent, sha256Hex } from "@/lib/calendar-connect";

const activity = (over: Partial<ExportActivity> = {}): ExportActivity => ({
  id: "act-1", title: "Smith custody hearing", description: "strategy notes",
  startsAt: new Date("2026-12-15T15:00:00Z"), endsAt: new Date("2026-12-15T16:00:00Z"),
  timezone: "America/Toronto", allDay: false, category: "court",
  docketEntryId: "docket-1", matterId: "matter-1", status: "scheduled", ...over,
});

describe("host export planning (D-4)", () => {
  it("export is confidentiality-stripped, origin-tagged, protected for court/deadline", () => {
    const e = activityToExternalEvent(activity(), "conn-1");
    expect(e.title).toBe("SecurCase appointment");
    expect(e.title).not.toContain("Smith");
    expect(e.description).toBeUndefined();
    expect(e.originTag).toEqual({ source: "syncbridge", connectionId: "conn-1", internalId: "act-1" });
    expect(e.protectedRecord).toBe(true);
    expect(activityToExternalEvent(activity({ category: "meeting", docketEntryId: null }), "c").protectedRecord).toBe(false);
  });

  it("plan: create / skip on fingerprint / update on change / delete vanished", () => {
    const a = activity();
    const fp = fingerprintEvent(activityToExternalEvent(a, "conn-1"));
    expect(planInternalExport([a], [], "conn-1")[0].type).toBe("create");
    const mapping = { id: "m1", internalEventId: "act-1", externalEventId: "ext-1", fingerprint: fp, status: "confirmed" };
    expect(planInternalExport([a], [mapping], "conn-1")[0].type).toBe("skip");
    const moved = activity({ startsAt: new Date("2026-12-15T17:00:00Z"), endsAt: new Date("2026-12-15T18:00:00Z") });
    expect(planInternalExport([moved], [mapping], "conn-1")[0].type).toBe("update");
    expect(planInternalExport([], [mapping], "conn-1")[0].type).toBe("delete");
    // Cancelled mapping re-exports as update (recreate path), not skip.
    expect(planInternalExport([a], [{ ...mapping, status: "cancelled" }], "conn-1")[0].type).toBe("update");
  });

  it("reconcile deletions: only external-origin, in-window, unseen (D-4)", () => {
    const window = syncWindow(new Date("2026-12-11T12:00:00Z"));
    const rows = [
      { externalEventId: "gone", origin: "external", status: "confirmed", startsAt: new Date("2026-12-20T15:00:00Z") },
      { externalEventId: "seen", origin: "external", status: "confirmed", startsAt: new Date("2026-12-20T15:00:00Z") },
      { externalEventId: "ours", origin: "internal", status: "confirmed", startsAt: new Date("2026-12-20T15:00:00Z") },
      { externalEventId: "old", origin: "external", status: "confirmed", startsAt: new Date("2020-01-01T15:00:00Z") },
      { externalEventId: "dead", origin: "external", status: "cancelled", startsAt: new Date("2026-12-20T15:00:00Z") },
    ];
    const out = reconcileDeletionCandidates(rows, new Set(["seen"]), window);
    expect(out.map((r) => r.externalEventId)).toEqual(["gone"]);
    expect(window.start < "2026-12-11" && window.end > "2027-05-01").toBe(true);
  });
});

describe("job retry / dead-letter (D-2)", () => {
  it("attempts accumulate to dead_letter at maxAttempts, backoff grows", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    expect(jobFailureState(1, 8, now, 0).status).toBe("failed");
    expect(jobFailureState(7, 8, now, 0).status).toBe("failed");
    expect(jobFailureState(8, 8, now, 0).status).toBe("dead_letter");
    const early = jobFailureState(1, 8, now, 0).runAfter.getTime() - now.getTime();
    const late = jobFailureState(5, 8, now, 0).runAfter.getTime() - now.getTime();
    expect(late).toBeGreaterThan(early);
  });
  it("reconcile dedupe key is stable within a 6h bucket", () => {
    const a = reconcileDedupeKey("c1", new Date("2026-12-11T01:00:00Z"));
    const b = reconcileDedupeKey("c1", new Date("2026-12-11T05:59:00Z"));
    const c = reconcileDedupeKey("c1", new Date("2026-12-11T06:01:00Z"));
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe("protected settle semantics (D-5)", () => {
  // Protected internal-origin mapping for the court activity above,
  // as export left it: fingerprint of the stripped external form.
  const a = activity();
  const internalFp = fingerprintEvent(activityToExternalEvent(a, "conn-1"));
  const mapping = {
    title: a.title, startsAt: a.startsAt, endsAt: a.endsAt, status: "confirmed",
    origin: "internal", fingerprint: internalFp, internalEventId: "act-1",
  };
  // External copy moved +2h; parked change carries its fingerprint.
  const movedStarts = "2026-12-15T17:00:00.000Z", movedEnds = "2026-12-15T18:00:00.000Z";
  const externalFp = "fp-external-moved";
  const parkedMove = {
    title: "SecurCase appointment", startsAt: movedStarts, endsAt: movedEnds,
    status: "confirmed", deleted: false, fingerprint: externalFp,
  };
  const exportMapping = (over: Record<string, unknown> = {}) => ({
    id: "m1", internalEventId: "act-1", externalEventId: "ext-1",
    fingerprint: internalFp, status: "confirmed", ...over,
  });

  it("confirm change: activity moves, fingerprint advances, next sync does not re-park", () => {
    const plan = planProtectedSettle(mapping, parkedMove, "confirm");
    expect(plan.activity).toEqual({ startsAt: new Date(movedStarts), endsAt: new Date(movedEnds) });
    expect(plan.mapping.fingerprint).toBe(externalFp);
    expect(plan.mapping.title).toBe(a.title); // internal title kept
    expect(plan.settledFingerprint).toBe(externalFp);
    // Next import of the same external state is settled, not parked.
    expect(externalChangeSettled(
      { fingerprint: plan.mapping.fingerprint, status: plan.mapping.status, protectedRecord: true },
      externalFp, "confirmed",
    )).toBe(true);
    // A *different* later external change still parks.
    expect(externalChangeSettled(
      { fingerprint: plan.mapping.fingerprint, status: plan.mapping.status, protectedRecord: true },
      "fp-someone-moved-it-again", "confirmed",
    )).toBe(false);
  });

  it("reject change: internal untouched, fingerprint advances, export reverts external", () => {
    const plan = planProtectedSettle(mapping, parkedMove, "reject");
    expect(plan.activity).toBeNull();
    expect(plan.mapping.startsAt).toEqual(a.startsAt);
    expect(plan.mapping.status).toBe("confirmed");
    expect(plan.mapping.fingerprint).toBe(externalFp);
    // Next import of the rejected state does not re-park…
    expect(externalChangeSettled(
      { fingerprint: plan.mapping.fingerprint, status: plan.mapping.status, protectedRecord: true },
      externalFp, "confirmed",
    )).toBe(true);
    // …and export plans an update pushing the internal state back out.
    const actions = planInternalExport([a], [exportMapping({ fingerprint: plan.mapping.fingerprint })], "conn-1");
    expect(actions.map((x) => x.type)).toEqual(["update"]);
  });

  it("reject settles even when external status differs from mapping status", () => {
    const parkedTentative = { ...parkedMove, status: "tentative", fingerprint: "fp-tentative" };
    const plan = planProtectedSettle(mapping, parkedTentative, "reject");
    expect(externalChangeSettled(
      { fingerprint: plan.mapping.fingerprint, status: plan.mapping.status, protectedRecord: true },
      "fp-tentative", "tentative",
    )).toBe(true);
    // Non-protected mappings keep the strict status check.
    expect(externalChangeSettled(
      { fingerprint: "fp-tentative", status: "confirmed", protectedRecord: false },
      "fp-tentative", "tentative",
    )).toBe(false);
  });

  it("confirm deletion: activity + mapping cancelled, export does not resurrect", () => {
    const plan = planProtectedSettle(mapping, { deleted: true, status: "cancelled" }, "confirm");
    expect(plan.activity).toEqual({ status: "cancelled" });
    expect(plan.mapping.status).toBe("cancelled");
    expect(plan.deletion).toBe(true);
    // Tombstone/reconcile on the next sync: settled, never re-parked.
    expect(planExternalDeletion({ status: plan.mapping.status, protectedRecord: true })).toBe("skip");
    expect(externalChangeSettled(
      { fingerprint: plan.mapping.fingerprint, status: "cancelled", protectedRecord: true },
      "fp-anything", "cancelled",
    )).toBe(true);
    // Export: cancelled activity absent from the scheduled list…
    expect(planInternalExport([], [exportMapping({ status: "cancelled" })], "conn-1")).toEqual([]);
    // …and even if a cancelled activity row is passed in, no create/update.
    expect(planInternalExport(
      [activity({ status: "cancelled" })], [exportMapping({ status: "cancelled" })], "conn-1",
    )).toEqual([]);
    expect(planInternalExport([activity({ status: "cancelled" })], [], "conn-1")).toEqual([]);
  });

  it("reject deletion: activity stays, mapping cancelled, export recreates external copy", () => {
    const plan = planProtectedSettle(mapping, { deleted: true, status: "cancelled" }, "reject");
    expect(plan.activity).toBeNull();
    expect(plan.mapping.status).toBe("cancelled");
    // No re-park from tombstone/reconcile…
    expect(planExternalDeletion({ status: plan.mapping.status, protectedRecord: true })).toBe("skip");
    // …and export plans an update (404 -> recreate) for the still-
    // scheduled activity against the cancelled mapping.
    const actions = planInternalExport([a], [exportMapping({ status: plan.mapping.status })], "conn-1");
    expect(actions.map((x) => x.type)).toEqual(["update"]);
  });

  it("external deletion planning: protected parks, plain cancels, cancelled skips", () => {
    expect(planExternalDeletion({ status: "confirmed", protectedRecord: true })).toBe("park");
    expect(planExternalDeletion({ status: "confirmed", protectedRecord: false })).toBe("cancel");
    expect(planExternalDeletion({ status: "cancelled", protectedRecord: true })).toBe("skip");
    expect(planExternalDeletion({ status: "cancelled", protectedRecord: false })).toBe("skip");
  });

  it("legacy parked change without fingerprint: confirm still moves, deletion still cancels", () => {
    const legacy = { startsAt: movedStarts, endsAt: movedEnds, status: "confirmed", deleted: false };
    const plan = planProtectedSettle(mapping, legacy, "confirm");
    expect(plan.settledFingerprint).toBeNull();
    expect(plan.activity).toEqual({ startsAt: new Date(movedStarts), endsAt: new Date(movedEnds) });
    // Export then resets the fingerprint from the moved activity.
    const moved = activity({ startsAt: new Date(movedStarts), endsAt: new Date(movedEnds) });
    expect(planInternalExport([moved], [exportMapping()], "conn-1")[0].type).toBe("update");
  });
});

describe("stuck running job reclaim (D-2 residual)", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const job = (over: Record<string, unknown> = {}) => ({
    status: "running", lockedAt: new Date(now.getTime() - JOB_LEASE_MS - 1000),
    attempts: 2, maxAttempts: 8, ...over,
  });

  it("running past the lease is reclaimed due immediately", () => {
    expect(planStuckJobReclaim(job(), now)).toMatchObject({ status: "failed", runAfter: now });
  });
  it("running within the lease, or not running, is left alone", () => {
    expect(planStuckJobReclaim(job({ lockedAt: new Date(now.getTime() - 60_000) }), now)).toBeNull();
    expect(planStuckJobReclaim(job({ status: "queued" }), now)).toBeNull();
    expect(planStuckJobReclaim(job({ status: "succeeded" }), now)).toBeNull();
  });
  it("attempts exhausted dead-letters instead of retrying forever", () => {
    expect(planStuckJobReclaim(job({ attempts: 8 }), now)?.status).toBe("dead_letter");
  });
  it("missing lockedAt falls back to updatedAt", () => {
    expect(planStuckJobReclaim(
      job({ lockedAt: null, updatedAt: new Date(now.getTime() - JOB_LEASE_MS - 1) }), now,
    )?.status).toBe("failed");
    expect(planStuckJobReclaim(job({ lockedAt: null }), now)).toBeNull();
  });
});

describe("webhook delivery planning (D-1)", () => {
  const msSub = { connectionId: "conn-ms", externalId: "sub-1", clientStateHash: sha256Hex("state-secret") };
  const msBody = (clientState: string, subscriptionId = "sub-1") =>
    JSON.stringify({ value: [{ subscriptionId, clientState, changeType: "updated", resource: "me/events/1" }] });

  it("microsoft: unauthenticated/empty queues nothing; valid queues only its connection", () => {
    expect(planWebhookDelivery({ provider: "microsoft", headers: {}, bodyText: "{}", subs: [msSub] }))
      .toMatchObject({ httpStatus: 400, queueConnectionIds: [] });
    expect(planWebhookDelivery({ provider: "microsoft", headers: {}, bodyText: msBody("wrong"), subs: [msSub] }))
      .toMatchObject({ httpStatus: 401, queueConnectionIds: [] });
    expect(planWebhookDelivery({ provider: "microsoft", headers: {}, bodyText: msBody("state-secret", "unknown-sub"), subs: [msSub] }))
      .toMatchObject({ httpStatus: 202, queueConnectionIds: [] });
    const ok = planWebhookDelivery({ provider: "microsoft", headers: {}, bodyText: msBody("state-secret"), subs: [msSub] });
    expect(ok.httpStatus).toBe(200);
    expect(ok.queueConnectionIds).toEqual(["conn-ms"]);
    expect(ok.deliveryId).toBeTruthy();
  });

  it("microsoft validation handshake echoes token, queues nothing", () => {
    expect(planWebhookDelivery({
      provider: "microsoft", headers: {}, bodyText: "", subs: [],
      query: { validationToken: "tok-123" },
    })).toMatchObject({ httpStatus: 200, validationToken: "tok-123", queueConnectionIds: [] });
  });

  it("google: channel token checked against matching subscription only", () => {
    const sub = { connectionId: "conn-g", externalId: "chan-1", clientStateHash: sha256Hex("chan-token") };
    const headers = (token: string, state = "exists") => ({
      "x-goog-channel-id": "chan-1", "x-goog-channel-token": token,
      "x-goog-resource-state": state, "x-goog-resource-uri": "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    });
    expect(planWebhookDelivery({ provider: "google", headers: headers("wrong"), bodyText: "", subs: [sub] }))
      .toMatchObject({ httpStatus: 401, queueConnectionIds: [] });
    expect(planWebhookDelivery({ provider: "google", headers: headers("chan-token", "sync"), bodyText: "", subs: [sub] }))
      .toMatchObject({ httpStatus: 200, queueConnectionIds: [] });
    expect(planWebhookDelivery({ provider: "google", headers: headers("chan-token"), bodyText: "", subs: [sub] }))
      .toMatchObject({ httpStatus: 200, queueConnectionIds: ["conn-g"] });
    expect(planWebhookDelivery({ provider: "google", headers: { "x-goog-channel-id": "nope" }, bodyText: "", subs: [sub] }))
      .toMatchObject({ httpStatus: 202, queueConnectionIds: [] });
  });

  it("zoom: HMAC over raw body required; attributed by host, never fan-out", () => {
    const secret = "zoom-secret";
    const body = JSON.stringify({ event: "meeting.updated", payload: { object: { id: 123, host_id: "host-1" } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
    const headers = { "x-zm-signature": sig, "x-zm-request-timestamp": ts };
    expect(planWebhookDelivery({ provider: "zoom", headers: {}, bodyText: body, subs: [], zoomSecret: secret, zoomConnectionIds: ["conn-z"] }))
      .toMatchObject({ httpStatus: 401, queueConnectionIds: [] });
    expect(planWebhookDelivery({ provider: "zoom", headers, bodyText: body, subs: [], zoomSecret: secret, zoomConnectionIds: ["conn-z"] }))
      .toMatchObject({ httpStatus: 200, queueConnectionIds: ["conn-z"] });
    expect(planWebhookDelivery({ provider: "zoom", headers, bodyText: body, subs: [], zoomSecret: secret, zoomConnectionIds: [] }))
      .toMatchObject({ httpStatus: 200, queueConnectionIds: [] });
    // url_validation challenge
    const challenge = JSON.stringify({ event: "endpoint.url_validation", payload: { plainToken: "plain-1" } });
    const plan = planWebhookDelivery({ provider: "zoom", headers: {}, bodyText: challenge, subs: [], zoomSecret: secret });
    expect(plan.zoomChallenge?.plainToken).toBe("plain-1");
    expect(plan.zoomChallenge?.encryptedToken).toBe(
      createHmac("sha256", secret).update("plain-1").digest("hex"),
    );
  });

  it("ics/caldav webhooks are not a thing: 404, queue nothing", () => {
    expect(planWebhookDelivery({ provider: "ics", headers: {}, bodyText: "{}", subs: [] }))
      .toMatchObject({ httpStatus: 404, queueConnectionIds: [] });
  });
});
