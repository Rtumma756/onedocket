// OneDocket Phase 4b — Start/stop timer. Runs in the browser; the
// start time survives a reload (localStorage). On stop, the elapsed
// time is submitted as a time entry through the same server action as
// manual entry — the same validations apply.
"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createTimeEntryAction } from "../time-billing/actions";
import { Button } from "@/components/ui/primitives";

const STORAGE_KEY = "onedocket-timer";

export function TimerWidget({ matters, activities, today }: { matters: { id: string; reference: string; title: string }[]; activities: string[]; today: string }) {
  const [matterId, setMatterId] = useState(matters[0]?.id ?? "");
  const [activity, setActivity] = useState(activities[0] ?? "Research");
  const [description, setDescription] = useState("");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as { startedAt: number; matterId: string; activity: string; description: string };
        setStartedAt(saved.startedAt);
        setMatterId(saved.matterId);
        setActivity(saved.activity);
        setDescription(saved.description);
      }
    } catch {
      // No saved timer — start fresh.
    }
  }, []);

  useEffect(() => {
    if (startedAt == null) return;
    const tick = () => setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    tick();
    tickRef.current = setInterval(tick, 1000);
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
    };
  }, [startedAt]);

  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  const hh = Math.floor(elapsed / 3600);

  function start() {
    if (!matterId || !description.trim()) {
      setMessage("Pick a matter and describe the work before starting the timer.");
      return;
    }
    const now = Date.now();
    setStartedAt(now);
    setElapsed(0);
    setMessage(null);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ startedAt: now, matterId, activity, description }));
    } catch {
      // Storage unavailable — the timer still runs in this tab.
    }
  }

  function stop() {
    if (startedAt == null) return;
    const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60000));
    const fd = new FormData();
    fd.set("matterId", matterId);
    // The entry date is the ORG zone's today, passed in as a prop — the
    // UTC date is tomorrow in Toronto after 19:00, and the engine's
    // future-date guard (org zone) would refuse the stop.
    fd.set("date", today);
    fd.set("activity", activity);
    fd.set("description", description);
    fd.set("durationMin", String(minutes));
    fd.set("rateOption", "Activity");
    fd.set("status", "Billable");
    startTransition(async () => {
      const result = await createTimeEntryAction({ ok: false }, fd);
      if (result.ok) {
        setMessage(`Timer stopped — ${minutes} minute${minutes === 1 ? "" : "s"} logged. ${result.message ?? ""}`);
        setStartedAt(null);
        setElapsed(0);
        setDescription("");
        try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
      } else {
        setMessage(result.error ?? "Could not save that time entry.");
      }
    });
  }

  return (
    <div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-[15px] font-semibold">
          Matter
          <select value={matterId} onChange={(e) => setMatterId(e.target.value)} disabled={startedAt != null} className="mt-1 h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px] font-normal">
            {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
          </select>
        </label>
        <label className="block text-[15px] font-semibold">
          Activity
          <select value={activity} onChange={(e) => setActivity(e.target.value)} disabled={startedAt != null} className="mt-1 h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px] font-normal">
            {activities.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
      </div>
      <label className="mt-3 block text-[15px] font-semibold">
        What are you working on?
        <input value={description} onChange={(e) => setDescription(e.target.value)} disabled={startedAt != null} placeholder="e.g. Drafting statement of defence" className="mt-1 h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px] font-normal" />
      </label>
      <div className="mt-4 flex flex-wrap items-center gap-4">
        {startedAt == null ? (
          <Button type="button" onClick={start} disabled={matters.length === 0}>Start timer</Button>
        ) : (
          <>
            <Button type="button" onClick={stop} disabled={pending}>{pending ? "Saving…" : "Stop & log time"}</Button>
            <span className="font-mono text-[24px] font-bold tabular-nums" aria-live="polite">
              {hh > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`}
            </span>
            <span className="text-[13px] text-[#5b6577]">running — survives a page reload</span>
          </>
        )}
      </div>
      {message && <p className="mt-3 text-[15px]" role="status">{message}</p>}
    </div>
  );
}
