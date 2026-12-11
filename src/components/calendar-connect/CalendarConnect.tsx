// SyncBridge (formerly SecurCase Connect) — embeddable component,
// integrated directly into the SecurCase calendar toolbar: visible
// connection status + "Sync Calendar" button opening a configuration
// panel without navigating away. Not a separate integration page.
// Provider-independent UI: talks only to the Connect REST API
// (/api/calendar-connect by default, overridable via apiBase for SDK
// embedding in other apps). White-and-blue SecurCase identity.
// Honesty: providers without configured credentials are labelled
// "Soon" and cannot be connected — never faked as live.
"use client";

import { useCallback, useEffect, useState } from "react";

export type ConnectProviderId = "microsoft" | "google" | "zoom" | "caldav" | "ics";
export type SyncMode = "import_only" | "export_only" | "two_way" | "availability_only";

export interface ProviderInfo {
  id: ConnectProviderId;
  name: string;
  capabilities: string[];
  configured: boolean;
  conferencingOnly?: boolean;
}
export interface ConnectionInfo {
  id: string;
  provider: ConnectProviderId;
  accountEmail: string | null;
  displayName: string | null;
  status: string;
  syncMode: SyncMode;
  busyOnlyPrivate: boolean;
  lastSyncedAt: string | null;
  health: string;
  lastError: string | null;
}
export interface ConnectCalendarInfo {
  id: string;
  externalId: string;
  name: string;
  isPrimary: boolean;
  selected: boolean;
  canWrite: boolean;
}

const PROVIDER_META: Record<ConnectProviderId, { initials: string; color: string; label: string; subtitle: string }> = {
  microsoft: { initials: "O", color: "#2564cf", label: "Outlook & Teams", subtitle: "Work calendar" },
  google: { initials: "31", color: "#1a73e8", label: "Google Calendar", subtitle: "Calendar & Meet" },
  zoom: { initials: "▶", color: "#2d8cff", label: "Zoom", subtitle: "Online meetings" },
  caldav: { initials: "C", color: "#5b6577", label: "CalDAV", subtitle: "Other calendars" },
  ics: { initials: "ICS", color: "#0e7490", label: "Calendar feed", subtitle: "ICS subscription" },
};
const MODE_LABELS: Record<SyncMode, string> = {
  import_only: "Import only",
  export_only: "Export only",
  two_way: "Two-way sync",
  availability_only: "Availability only",
};

export interface SyncBridgeStatus {
  connectedProviders: string[];
  lastSyncedAt: string | null;
  hasError: boolean;
}

export function CalendarConnect({
  apiBase = "/api/calendar-connect",
  onChanged,
  status,
}: {
  apiBase?: string;
  onChanged?: () => void;
  status?: SyncBridgeStatus;
}) {
  const [open, setOpen] = useState(false);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [calendars, setCalendars] = useState<Record<string, ConnectCalendarInfo[]>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [icsUrl, setIcsUrl] = useState("");
  const [caldav, setCaldav] = useState({ serverUrl: "", username: "", password: "" });
  const [showForm, setShowForm] = useState<ConnectProviderId | null>(null);

  const load = useCallback(async () => {
    try {
      const [p, c] = await Promise.all([
        fetch(`${apiBase}/providers`).then((r) => r.json()),
        fetch(`${apiBase}/connections`).then((r) => r.json()),
      ]);
      setProviders(p.providers ?? []);
      setConnections(c.connections ?? []);
    } catch {
      setError("Could not load calendar connections. Check your connection and try again.");
    }
  }, [apiBase]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  async function act(key: string, fn: () => Promise<Response>, done?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const res = await fn();
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error?.message ?? "Something went wrong. Please try again.");
      if (body.authorizationUrl) {
        window.location.href = body.authorizationUrl;
        return;
      }
      if (done) setNotice(done);
      await load();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(null);
    }
  }

  const connect = (provider: ConnectProviderId) =>
    act(`connect-${provider}`, () =>
      fetch(`${apiBase}/connections`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider,
          syncMode: "two_way",
          ...(provider === "ics" ? { icsUrl } : {}),
          ...(provider === "caldav" ? { caldav } : {}),
        }),
      }),
    "Connected. Your appointments will appear in this calendar automatically; sync continues in the background when this panel is closed.");

  const patch = (id: string, body: Record<string, unknown>, done?: string) =>
    act(`patch-${id}`, () =>
      fetch(`${apiBase}/connections/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }), done);

  async function loadCalendars(id: string) {
    const res = await fetch(`${apiBase}/connections/${id}/calendars`);
    const body = await res.json().catch(() => ({}));
    if (res.ok) setCalendars((prev) => ({ ...prev, [id]: body.calendars ?? [] }));
  }

  return (
    <>
      <span className="flex w-full flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="inline-flex h-11 min-h-[44px] items-center gap-2 rounded-full border border-[#d9dee6] bg-white px-5 text-[15px] font-semibold text-[#1a2233] shadow-sm hover:bg-[#f8fafc] max-[599px]:min-h-[48px]"
        >
          <span aria-hidden className="text-[17px] leading-none">⟳</span>
          Sync calendars
          {status?.hasError && (
            <span aria-label="Sync needs attention" title="Sync needs attention — open Sync Calendar" className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#fffaeb] text-[12px] font-bold text-[#b54708]">!</span>
          )}
        </button>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[14px] font-medium" aria-label="Sync status">
          {status?.hasError ? (
            <span className="text-[#b54708]">⚠ Needs attention</span>
          ) : status && status.connectedProviders.length > 0 ? (
            <span className="text-[#067647]">✓ Up to date</span>
          ) : (
            <span className="text-[#5b6577]">Not connected</span>
          )}
        </span>
      </span>
      {open && (
        <div className="fixed inset-0 z-50 bg-black/30" role="dialog" aria-modal="true" aria-label="SyncBridge — sync your calendar" onClick={() => setOpen(false)}>
          <div
            className="absolute bottom-3 right-3 top-3 w-[calc(100%-24px)] max-w-[440px] overflow-y-auto rounded-[24px] border border-[#eef1f6] bg-white p-6 shadow-2xl transition-transform duration-300 ease-out"
            style={{ animation: "syncbridge-slide-in 280ms ease-out" }}
            onClick={(e) => e.stopPropagation()}
          >
            <style>{`@keyframes syncbridge-slide-in { from { transform: translateX(100%);} to { transform: translateX(0);} }`}</style>
            <div className="mb-1 flex items-start justify-between gap-3">
              <h2 className="text-[22px] font-bold text-[#1a2233]">Connected calendars</h2>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="rounded-[6px] border border-[#d9dee6] px-2 py-1 text-[15px]">✕</button>
            </div>
            <p className="mb-6 text-[15px] text-[#5b6577]">Keep your schedule in sync.</p>
            {error && <div className="mb-3 rounded-[8px] bg-[#fef3f2] px-3 py-2 text-[14px] text-[#b42318]" role="alert">{error}</div>}
            {notice && <div className="mb-3 rounded-[8px] bg-[#ecfdf3] px-3 py-2 text-[14px] text-[#067647]">{notice}</div>}

            <div className="flex flex-col gap-3">
              {providers.map((p) => {
                const meta = PROVIDER_META[p.id];
                const mine = connections.filter((c) => c.provider === p.id);
                return (
                  <section key={p.id} className="border-b border-[#eef1f6] py-4" aria-label={p.name}>
                    <div className="flex flex-wrap items-center gap-3">
                      <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] text-[14px] font-bold text-white" style={{ background: meta.color }}>
                        {meta.initials}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[17px] font-semibold text-[#1a2233]">{meta.label}</div>
                        <div className="text-[14px] text-[#5b6577]">{meta.subtitle}</div>
                        
                      </div>
                      {mine.some((c) => c.status === "connected") ? (
                        <span aria-label="Connected" className="flex h-7 w-7 items-center justify-center rounded-full bg-[#067647] text-[15px] font-bold text-white">✓</span>
                      ) : (
                        <button
                          type="button"
                          disabled={!p.configured || busy !== null}
                          onClick={() => (p.id === "ics" || p.id === "caldav" ? setShowForm(showForm === p.id ? null : p.id) : connect(p.id))}
                          className="min-h-[44px] px-2 text-[16px] font-semibold text-[#1d4ed8] disabled:cursor-not-allowed disabled:text-[#8a94a6]"
                        >
                          {busy === `connect-${p.id}` ? "Connecting…" : p.configured ? "Connect" : "Soon"}
                        </button>
                      )}
                    </div>
                    {!p.configured && (
                      <p className="mt-2 text-[13px] text-[#5b6577]">Not available yet — ask your firm administrator.</p>
                    )}
                    {showForm === p.id && p.id === "ics" && (
                      <div className="mt-3 flex flex-col gap-2">
                        <label className="text-[14px] font-semibold" htmlFor="ics-url">Calendar feed URL (ICS)</label>
                        <input id="ics-url" value={icsUrl} onChange={(e) => setIcsUrl(e.target.value)} placeholder="https://…/calendar.ics" className="h-11 rounded-[8px] border border-[#d9dee6] px-3 text-[15px]" />
                        <button type="button" disabled={!icsUrl.trim() || busy !== null} onClick={() => connect("ics")} className="min-h-[44px] rounded-full bg-[#1d4ed8] px-4 text-[14px] font-semibold text-white disabled:opacity-50">
                          Subscribe (import only)
                        </button>
                      </div>
                    )}
                    {showForm === p.id && p.id === "caldav" && (
                      <div className="mt-3 flex flex-col gap-2">
                        <label className="text-[14px] font-semibold" htmlFor="caldav-url">CalDAV server URL</label>
                        <input id="caldav-url" value={caldav.serverUrl} onChange={(e) => setCaldav({ ...caldav, serverUrl: e.target.value })} placeholder="https://caldav.example.com" className="h-11 rounded-[8px] border border-[#d9dee6] px-3 text-[15px]" />
                        <label className="text-[14px] font-semibold" htmlFor="caldav-user">Username</label>
                        <input id="caldav-user" autoComplete="username" value={caldav.username} onChange={(e) => setCaldav({ ...caldav, username: e.target.value })} className="h-11 rounded-[8px] border border-[#d9dee6] px-3 text-[15px]" />
                        <label className="text-[14px] font-semibold" htmlFor="caldav-pass">App password</label>
                        <input id="caldav-pass" type="password" autoComplete="current-password" value={caldav.password} onChange={(e) => setCaldav({ ...caldav, password: e.target.value })} className="h-11 rounded-[8px] border border-[#d9dee6] px-3 text-[15px]" />
                        <button type="button" disabled={!caldav.serverUrl.trim() || !caldav.username.trim() || !caldav.password || busy !== null} onClick={() => connect("caldav")} className="min-h-[44px] rounded-full bg-[#1d4ed8] px-4 text-[14px] font-semibold text-white disabled:opacity-50">
                          Connect CalDAV
                        </button>
                      </div>
                    )}

                    {mine.map((c) => (
                      <div key={c.id} className="mt-3 py-1">
                        <div className="flex flex-wrap items-center gap-2 text-[14px]">
                          <span className="font-semibold text-[#1a2233]">{c.accountEmail ?? c.displayName ?? "Connected account"}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[12px] font-semibold ${c.status === "connected" ? "bg-[#ecfdf3] text-[#067647]" : "bg-[#fffaeb] text-[#b54708]"}`}>
                            {c.status}
                          </span>
                          <span className="text-[#5b6577]">
                            {c.lastSyncedAt ? `Last synced ${new Date(c.lastSyncedAt).toLocaleString("en-CA")}` : "Not synced yet"}
                          </span>
                        </div>
                        {c.lastError && <p className="mt-1 text-[13px] text-[#b42318]">{c.lastError}</p>}
                        <details className="mt-2">
                          <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-2 text-[15px] text-[#5b6577]">⚙ Manage sync settings <span aria-hidden className="ml-auto">›</span></summary>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <label className="text-[13px] font-semibold" htmlFor={`mode-${c.id}`}>Sync</label>
                          <select
                            id={`mode-${c.id}`}
                            value={c.syncMode}
                            onChange={(e) => patch(c.id, { syncMode: e.target.value }, "Sync preference saved.")}
                            className="h-10 rounded-[8px] border border-[#d9dee6] bg-white px-2 text-[14px]"
                          >
                            {(Object.keys(MODE_LABELS) as SyncMode[])
                              .filter((m) => p.id !== "ics" || m === "import_only" || m === "availability_only")
                              .map((m) => (
                                <option key={m} value={m}>{MODE_LABELS[m]}</option>
                              ))}
                          </select>
                          <label className="flex min-h-[44px] items-center gap-2 text-[13px]">
                            <input
                              type="checkbox"
                              checked={c.busyOnlyPrivate}
                              onChange={(e) => patch(c.id, { busyOnlyPrivate: e.target.checked }, "Privacy preference saved.")}
                              className="h-5 w-5"
                            />
                            Private appointments as busy blocks
                          </label>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <button type="button" onClick={() => loadCalendars(c.id)} className="min-h-[44px] rounded-full border border-[#d9dee6] bg-white px-4 text-[14px] font-semibold">
                            Choose calendars
                          </button>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => act(`sync-${c.id}`, () => fetch(`${apiBase}/sync`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectionId: c.id }) }), "Sync finished.")}
                            className="min-h-[44px] rounded-full border border-[#d9dee6] bg-white px-4 text-[14px] font-semibold disabled:opacity-50"
                          >
                            {busy === `sync-${c.id}` ? "Syncing…" : "Sync now"}
                          </button>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => act(`reconnect-${c.id}`, () => fetch(`${apiBase}/connections/${c.id}/reconnect`, { method: "POST" }))}
                            className="min-h-[44px] rounded-full border border-[#d9dee6] bg-white px-4 text-[14px] font-semibold disabled:opacity-50"
                          >
                            Reconnect
                          </button>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => {
                              if (window.confirm("Disconnect this calendar? Imported appointments stay in SecurCase, but syncing stops.")) {
                                void act(`disconnect-${c.id}`, () => fetch(`${apiBase}/connections/${c.id}`, { method: "DELETE" }), "Disconnected.");
                              }
                            }}
                            className="min-h-[44px] rounded-full border border-[#fecdca] bg-white px-4 text-[14px] font-semibold text-[#b42318] disabled:opacity-50"
                          >
                            Disconnect
                          </button>
                        </div>
                        {calendars[c.id] && (
                          <fieldset className="mt-3">
                            <legend className="text-[13px] font-semibold">Calendars to sync</legend>
                            {calendars[c.id].length === 0 && <p className="text-[13px] text-[#5b6577]">No calendars found yet — sync first.</p>}
                            {calendars[c.id].map((cal) => (
                              <label key={cal.id} className="flex min-h-[44px] items-center gap-2 text-[14px]">
                                <input
                                  type="checkbox"
                                  checked={cal.selected}
                                  className="h-5 w-5"
                                  onChange={(e) => {
                                    const next = calendars[c.id].map((x) => (x.id === cal.id ? { ...x, selected: e.target.checked } : x));
                                    setCalendars((prev) => ({ ...prev, [c.id]: next }));
                                    void patch(c.id, { selectedCalendarIds: next.filter((x) => x.selected).map((x) => x.externalId) }, "Calendar selection saved.");
                                  }}
                                />
                                {cal.name}{cal.isPrimary ? " (primary)" : ""}{cal.canWrite ? "" : " — read-only"}
                              </label>
                            ))}
                          </fieldset>
                        )}
                        </details>
                      </div>
                    ))}
                  </section>
                );
              })}
              {providers.length === 0 && !error && <p className="text-[14px] text-[#5b6577]">Loading providers…</p>}
            </div>
            <p className="mt-6 text-[12px] text-[#5b6577]">
              Court dates and deadlines always stay as set in SecurCase.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
