import { useEffect, useState } from "react";
import { SyncBridge } from "@syncbridge/react";
import type { CalendarEvent, Connection } from "@syncbridge/sdk";
import { bookAppointment, syncBridge, todaysAppointments } from "./clinic";

/**
 * Maple Clinic scheduling — an unrelated host app.
 * SyncBridge is embedded directly in this app's toolbar (white-and-blue):
 * connection status is always visible, and the "Sync Calendar" button opens
 * the configuration panel/modal in place. No integrations page, no leaving
 * the scheduler.
 */
export default function App() {
  const [appointments, setAppointments] = useState<CalendarEvent[]>([]);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = async () => {
    setAppointments(await todaysAppointments());
    setConnections(await syncBridge.listConnections());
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
        event.meeting
          ? `Booked. Video link: ${event.meeting.joinUrl}`
          : "Booked (no video provider connected yet — use Sync Calendar).",
      );
      await refresh();
    } catch (err) {
      // e.g. meeting_provider_not_connected until Zoom is registered/connected.
      setNotice(err instanceof Error ? err.message : "Booking failed.");
    }
  };

  const connected = connections.filter((c) => c.status === "active");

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
        {/* Status dot + "Sync Calendar" button + in-place config panel. */}
        <SyncBridge
          client={syncBridge}
          buttonLabel="Sync Calendar"
          theme={{ accent: "#1d6fe0" }}
          onConnectionsChanged={(next) => {
            setConnections(next);
            void refresh();
          }}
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
                {new Date(a.start.dateTime).toLocaleTimeString()} — {a.title}
                {a.meeting && (
                  <>
                    {" "}
                    · <a href={a.meeting.joinUrl}>Join video visit</a>
                  </>
                )}
                {a.syncState === "pending" && " · syncing…"}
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
