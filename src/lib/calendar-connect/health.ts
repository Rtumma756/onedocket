/** Integration health monitoring per connection. */
import { CalendarConnectError } from "./errors";
import type { HealthStatus } from "./types";

export interface ConnectionHealth {
  connectionId: string;
  status: HealthStatus;
  lastSuccessAt?: Date;
  lastFailureAt?: Date;
  lastError?: string;
  lastErrorCode?: string;
  consecutiveFailures: number;
  totalSyncs: number;
  totalFailures: number;
  /** Mean latency of recent successful syncs (ms). */
  avgLatencyMs?: number;
  needsReconnect: boolean;
}

export class HealthMonitor {
  private byConnection = new Map<string, ConnectionHealth & { latencySamples: number[] }>();

  private entry(connectionId: string) {
    let e = this.byConnection.get(connectionId);
    if (!e) {
      e = {
        connectionId, status: "unknown", consecutiveFailures: 0,
        totalSyncs: 0, totalFailures: 0, needsReconnect: false, latencySamples: [],
      };
      this.byConnection.set(connectionId, e);
    }
    return e;
  }

  recordSuccess(connectionId: string, latencyMs?: number): ConnectionHealth {
    const e = this.entry(connectionId);
    e.status = "healthy";
    e.lastSuccessAt = new Date();
    e.consecutiveFailures = 0;
    e.totalSyncs += 1;
    e.needsReconnect = false;
    e.lastError = undefined;
    e.lastErrorCode = undefined;
    if (latencyMs !== undefined) {
      e.latencySamples = [...e.latencySamples.slice(-19), latencyMs];
      e.avgLatencyMs = Math.round(e.latencySamples.reduce((a, b) => a + b, 0) / e.latencySamples.length);
    }
    return this.get(connectionId);
  }

  recordFailure(connectionId: string, error: unknown): ConnectionHealth {
    const e = this.entry(connectionId);
    e.lastFailureAt = new Date();
    e.consecutiveFailures += 1;
    e.totalSyncs += 1;
    e.totalFailures += 1;
    e.lastError = error instanceof Error ? error.message : String(error);
    const code = error instanceof CalendarConnectError ? error.code : "unknown";
    e.lastErrorCode = code;
    if (code === "auth_revoked" || code === "auth_expired") {
      e.status = "failing";
      e.needsReconnect = true;
    } else if (e.consecutiveFailures >= 3) {
      e.status = "failing";
    } else {
      e.status = "degraded";
    }
    return this.get(connectionId);
  }

  get(connectionId: string): ConnectionHealth {
    const { latencySamples: _ignored, ...rest } = this.entry(connectionId);
    return { ...rest };
  }

  all(): ConnectionHealth[] {
    return [...this.byConnection.keys()].map((id) => this.get(id));
  }

  /** Map to CalendarConnection.health column values. */
  static toColumn(status: HealthStatus): HealthStatus {
    return status;
  }
}
