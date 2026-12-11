/**
 * SyncBridge — provider-independent calendar + conferencing sync core.
 * Import from "@/lib/calendar-connect". REST contract: ./CONTRACT.md
 *
 * HOST QUICK START
 * ----------------
 *   import {
 *     PROVIDERS, isCalendarConnectEnabled,
 *     encryptSecret, decryptSecret,
 *     createOAuthManager, buildAuthorizationUrl, exchangeCode, refreshTokens, revokeTokens,
 *     getAdapter, parseIcs, fetchIcsEvents, caldavConnect,
 *     normalizeEvent, fingerprintEvent, resolveConflict,
 *     SyncJobQueue, backoffMs, nextRunAfter, runWorkerTick,
 *     validateWebhook, WebhookReceiver,
 *     SyncEngine, CalendarConnectClient,
 *   } from "@/lib/calendar-connect";
 *
 * - PROVIDERS: [{ id, name, capabilities, conferencingOnly, configured(env) }]
 * - encryptSecret(plain, keyEnv?) / decryptSecret(cipher, keyEnv?)
 *     AES-256-GCM, versioned; key from CALENDAR_CONNECT_ENCRYPTION_KEY when omitted.
 * - OAuth: createOAuthManager(provider) or the functional wrappers.
 *     manager.beginAuthorization({tenantId,userId,...}) -> {authorizationUrl, stateRecord}
 *     persist stateRecord (ConnectOAuthState); callback: exchangeCode(...).
 * - getAdapter(provider, {fetch?, baseUrl?, connection?}) -> host facade:
 *     listCalendars(tokens), listEvents(tokens,{calendarId,cursor,start,end}),
 *     createEvent(tokens,{calendarId,event}), updateEvent(tokens,{calendarId,externalId,event}),
 *     deleteEvent(tokens,{calendarId,externalId}), createMeeting(tokens,input),
 *     checkAvailability(tokens,{emails,start,end}), validateConnection(tokens), .raw
 *     tokens = TokenSet | accessToken string | {serverUrl,username,password} | {icsUrl}
 * - parseIcs(text) -> NormalizedEvent[]; fetchIcsEvents(url, opts?)
 * - caldavConnect({serverUrl,username,password,includeEvents?}) -> {calendars, events?}
 * - SyncEngine: initial/incremental/reconcile pull + pushEvent/deleteExternal,
 *     with hooks (onEventImported, resolveMatterAssociation,
 *     guardProtectedRecord, confidentialityFilter) — no legal logic in core.
 * - CalendarConnectClient: SDK for the /api/calendar-connect REST API (13 ops).
 */

export * from "./types";
export * from "./errors";
export * from "./flag";
export * from "./ssrf";
export * from "./crypto";
export * from "./time";
export * from "./mapping";
export * from "./conflict";
export * from "./oauth";
export * from "./jobs";
export * from "./health";
export * from "./webhooks";
export * from "./ics";
export * from "./registry";
export * from "./sync";
export * from "./client";
export { MicrosoftAdapter, graphEventToNormalized, normalizedToGraphEvent } from "./adapters/microsoft";
export { GoogleAdapter, googleEventToNormalized, normalizedToGoogleEvent } from "./adapters/google";
export { ZoomAdapter, zoomMeetingToNormalized, ZOOM_PSEUDO_CALENDAR_ID } from "./adapters/zoom";
export { CalDavAdapter, caldavConnect, type CaldavConnectInput } from "./adapters/caldav";
export { IcsAdapter, fetchIcsEvents, normalizeIcsUrl, ICS_PSEUDO_CALENDAR_ID, type FetchIcsOptions } from "./adapters/ics";
