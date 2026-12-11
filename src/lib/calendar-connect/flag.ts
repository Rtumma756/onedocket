import { CalendarConnectError } from "./errors";

/** Feature flag: CALENDAR_CONNECT_ENABLED=true|1|yes|on (default off). */
export function isCalendarConnectEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.CALENDAR_CONNECT_ENABLED ?? "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function assertCalendarConnectEnabled(env: Record<string, string | undefined> = process.env): void {
  if (!isCalendarConnectEnabled(env)) {
    throw new CalendarConnectError("feature_disabled", "SyncBridge is disabled (CALENDAR_CONNECT_ENABLED is not set)");
  }
}
