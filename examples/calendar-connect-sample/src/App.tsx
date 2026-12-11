import { useEffect, useState } from "react";
import { CalendarConnect } from "@syncbridge/react";
import type { CalendarEvent, Connection } from "@syncbridge/sdk";
import { bookAppointment, syncBridge, todaysAppointments } from "./clinic";

/**
 * Maple Clinic scheduling — an unrelated host app.
 * SyncBridge is embedded directly in this app's toolbar (white-and-blue):
 * a "Sync calendars" pill + text status, opening the configuration panel
 * in place. No integrations page, no leaving the scheduler.
 */
export default function App() {
  const [appointments, setAppointments] = useState<CalendarEvent[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = async () => {
    setAppointments(await todaysAppointments());
    setConnections((await syncBridge.listConnections()).connections);
  };

  useEffect(() => {
    void refresh().catch(() =>
      setNotice("Could not reach SyncBridge. Is VITE_SYNCBRIDGE_BASE_URL set?"),
    );
  }, []);

  const bookDemoTelehealth = async () => {
    try {
      const event = await bookAppointment({
        patientName: "Demo Patient",
        patientEmail: "patient@example.com",
        startsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        durationMinutes: 30,
        telehealth: true,
        meetingProvider: "zoom",
      });
      setNotice(
        event.meetingUrl
          ? `Booked. Video link: ${event.meetingUrl}`
          : "Booked (no video link returned — check the connected provider).",
      );
      await refresh();
    } catch (err) {
      // e.g. meeting_provider_not_connected until Zoom is registered/connected.
      setNotice(err instanceof Error ? err.message : "Booking failed.");
    }
  };

  const connected = connections.filter((c) => c.status === "connected");

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", background: "#fff", color: "#0f2a4a" }}>
      {/* Host app toolbar — SyncBridge lives here, not on a settings page. */}
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          padding: "10px 16px",
          background: "#ffffff",
          borderBottom: "2px solid #1d6fe0",
        }}
      >
        <strong style={{ color: "#1d6fe0" }}>Maple Clinic — Scheduling</strong>
        <span style={{ marginLeft: "auto", fontSize: 13, color: "#4a6b8a" }}>
          {connected.length > 0
            ? `Connected: ${connected.map((c) => c.provider).join(", ")}`
            : "No calendar connected"}
        </span>
        {/* "Sync calendars" pill + text status + in-place config panel. */}
        <CalendarConnect
          status={{
            connectedProviders: connected.map((c) => c.provider),
            lastSyncedAt: connected[0]?.lastSyncedAt ?? null,
            hasError: connections.some((c) => c.status === "error" || c.status === "revoked"),
          }}
          onChanged={() => void refresh()}
        />
      </header>

      <main style={{ padding: 16, maxWidth: 720 }}>
        <h1 style={{ fontSize: 20 }}>Today&apos;s appointments</h1>
        {notice && (
          <p role="status" style={{ background: "#eaf3ff", padding: 10, borderRadius: 8 }}>
            {notice}
          </p>
        )}
        {appointments.length === 0 ? (
          <p>No appointments today. Connect a calendar with “Sync Calendar” to see synced events.</p>
        ) : (
          <ul>
            {appointments.map((a) => (
              <li key={a.id}>
                {new Date(a.startsAt).toLocaleTimeString()} — {a.title}
                {a.meetingUrl && (
                  <>
                    {" "}
                    · <a href={a.meetingUrl}>Join video visit</a>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        <button
          onClick={() => void bookDemoTelehealth()}
          style={{
            background: "#1d6fe0",
            color: "#fff",
            border: 0,
            borderRadius: 8,
            padding: "10px 16px",
            cursor: "pointer",
          }}
        >
          Book demo telehealth visit (+1 hour)
        </button>
      </main>
    </div>
  );
}
