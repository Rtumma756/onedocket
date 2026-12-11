/**
 * Clinic domain logic. Talks ONLY to the SyncBridge SDK — it has no idea
 * whether the doctor connected Outlook, Google, Zoom, CalDAV, or an ICS
 * feed, and it never sees a provider token. Payloads match the real
 * shipped API shapes.
 */
import { SyncBridgeClient, type CalendarEvent } from "@syncbridge/sdk";

export const syncBridge = new SyncBridgeClient({
  baseUrl: import.meta.env.VITE_SYNCBRIDGE_BASE_URL ?? "http://localhost:3000/api/calendar-connect",
  getAuthToken: async () => localStorage.getItem("clinic-session-token") ?? undefined,
});

export interface AppointmentRequest {
  patientName: string;
  patientEmail: string;
  startsAt: string;
  durationMinutes: number;
  telehealth: boolean;
  meetingProvider: "teams" | "meet" | "zoom";
}

const CLINIC_TZ = "America/Toronto";

/** Book an appointment on the doctor's first connected calendar,
 *  attaching a video meeting when telehealth is requested. */
export async function bookAppointment(req: AppointmentRequest) {
  const { connections } = await syncBridge.listConnections();
  const connection = connections.find((c) => c.status === "connected" && c.provider !== "ics" && c.provider !== "zoom");
  if (!connection) throw new Error("No calendar connected yet — use Sync calendars first.");
  const start = new Date(req.startsAt);
  const end = new Date(start.getTime() + req.durationMinutes * 60_000);
  const { event } = await syncBridge.createEvent({
    connectionId: connection.id,
    title: `Appointment — ${req.patientName}`,
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
    timezone: CLINIC_TZ,
    attendees: [req.patientEmail],
    meetingProvider: req.telehealth ? req.meetingProvider : undefined,
  });
  return event;
}

/** Own busy blocks next week — busy times only, never titles. */
export async function findBusyBlocks() {
  const from = new Date();
  const to = new Date(from.getTime() + 7 * 24 * 60 * 60_000);
  return syncBridge.checkAvailability({ start: from.toISOString(), end: to.toISOString() });
}

export async function todaysAppointments(): Promise<CalendarEvent[]> {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + 24 * 60 * 60_000);
  const { events } = await syncBridge.listEvents({ start: from.toISOString(), end: to.toISOString() });
  return events;
}
