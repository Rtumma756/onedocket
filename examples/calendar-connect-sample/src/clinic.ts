/**
 * Clinic domain logic. Talks ONLY to the SyncBridge SDK — it has no idea
 * whether the doctor connected Outlook, Google, Zoom, CalDAV, or an ICS
 * feed, and it never sees a provider token.
 */
import { SyncBridgeClient, type CalendarEvent } from "@syncbridge/sdk";

export const syncBridge = new SyncBridgeClient({
  baseUrl: import.meta.env.VITE_SYNCBRIDGE_BASE_URL ?? "http://localhost:3000",
  // The clinic app's own session token; SyncBridge derives tenant/user
  // server-side from it. Replace with the host app's real auth.
  getAuthToken: async () => localStorage.getItem("clinic-session-token"),
});

export interface AppointmentRequest {
  patientName: string;
  patientEmail: string;
  /** ISO instant, e.g. 2026-12-12T15:00:00Z */
  startsAt: string;
  durationMinutes: number;
  telehealth: boolean;
  /** Which video provider to attach for telehealth visits. */
  meetingProvider: "teams" | "meet" | "zoom";
}

const CLINIC_TZ = "America/Toronto";

/** Book an appointment; exports to the doctor's connected calendar and
 *  attaches a video link for telehealth, per their SyncBridge settings. */
export async function bookAppointment(req: AppointmentRequest): Promise<CalendarEvent> {
  const start = new Date(req.startsAt);
  const end = new Date(start.getTime() + req.durationMinutes * 60_000);
  return syncBridge.createEvent({
    title: `Appointment — ${req.patientName}`,
    start: { dateTime: start.toISOString(), timeZone: CLINIC_TZ },
    end: { dateTime: end.toISOString(), timeZone: CLINIC_TZ },
    attendees: [{ email: req.patientEmail, name: req.patientName }],
    meeting: req.telehealth ? { provider: req.meetingProvider } : undefined,
    exportToConnectedCalendars: true,
  });
}

/** Free 30-minute slots for a doctor next week — busy times only,
 *  SyncBridge never returns other patients' appointment titles. */
export async function findFreeSlots(doctorUserId: string) {
  const from = new Date();
  const to = new Date(from.getTime() + 7 * 24 * 60 * 60_000);
  const { freeSlots } = await syncBridge.queryAvailability({
    userIds: [doctorUserId],
    from: from.toISOString(),
    to: to.toISOString(),
    slotMinutes: 30,
  });
  return freeSlots;
}

export async function todaysAppointments(): Promise<CalendarEvent[]> {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const to = new Date(from.getTime() + 24 * 60 * 60_000);
  return syncBridge.listEvents({ from: from.toISOString(), to: to.toISOString() });
}
