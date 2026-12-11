/**
 * Durable background sync job model + worker logic.
 *
 * The host persists jobs in ConnectSyncJob; this module defines the shape,
 * retry policy (exponential backoff + jitter, honouring provider
 * Retry-After), dead-lettering, crash recovery (stale lease reclaim), and a
 * reference in-memory queue implementing the same semantics for tests.
 */
import { randomUUID } from "node:crypto";
import { CalendarConnectError } from "./errors";
import type { SyncJob, SyncJobKind } from "./types";

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** 0..1 fraction of jitter. Default 0.25. */
  jitterRatio?: number;
  random?: () => number;
}

/** Exponential backoff with full-range jitter: base * 2^(attempt-1), capped. */
export function backoffMs(attempt: number, opts: BackoffOptions = {}): number {
  const base = opts.baseMs ?? 5_000;
  const max = opts.maxMs ?? 30 * 60_000;
  const jitterRatio = opts.jitterRatio ?? 0.25;
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  const jitter = exp * jitterRatio * (opts.random ?? Math.random)();
  return Math.round(exp + jitter);
}

export function nextRunAfter(attempt: number, opts: BackoffOptions & { retryAfterMs?: number; now?: Date } = {}): Date {
  const now = opts.now ?? new Date();
  // Provider Retry-After wins when it asks for a longer wait.
  const delay = Math.max(backoffMs(attempt, opts), opts.retryAfterMs ?? 0);
  return new Date(now.getTime() + delay);
}

export interface EnqueueInput {
  tenantId: string;
  connectionId?: string | null;
  kind: SyncJobKind;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  runAfter?: Date;
  /** Same dedupeKey while queued/running => returns the existing job. */
  dedupeKey?: string;
}

export interface JobStore {
  enqueue(input: EnqueueInput): Promise<SyncJob>;
  /** Claim due jobs (status queued, runAfter <= now), marking them running+lockedAt. */
  claimDue(now: Date, limit: number): Promise<SyncJob[]>;
  complete(id: string, result?: unknown): Promise<void>;
  fail(id: string, error: unknown, opts?: BackoffOptions): Promise<SyncJob>;
  /** Reclaim jobs whose worker crashed: running with lockedAt older than lease. */
  recoverStale(now: Date, leaseMs: number): Promise<number>;
  list(filter?: { connectionId?: string; status?: SyncJob["status"] }): Promise<SyncJob[]>;
  deadLetters(): Promise<SyncJob[]>;
}

export class SyncJobQueue implements JobStore {
  private jobs = new Map<string, SyncJob>();
  constructor(private defaults: BackoffOptions & { maxAttempts?: number } = {}) {}

  async enqueue(input: EnqueueInput): Promise<SyncJob> {
    if (input.dedupeKey) {
      const existing = [...this.jobs.values()].find(
        (j) => j.dedupeKey === input.dedupeKey && (j.status === "queued" || j.status === "running"),
      );
      if (existing) return existing;
    }
    const now = new Date();
    const job: SyncJob = {
      id: randomUUID(),
      tenantId: input.tenantId,
      connectionId: input.connectionId ?? null,
      kind: input.kind,
      status: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? this.defaults.maxAttempts ?? 8,
      runAfter: input.runAfter ?? now,
      lockedAt: null,
      lastError: null,
      payload: input.payload ?? {},
      dedupeKey: input.dedupeKey,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  async claimDue(now: Date, limit: number): Promise<SyncJob[]> {
    const due = [...this.jobs.values()]
      .filter((j) => j.status === "queued" && j.runAfter.getTime() <= now.getTime())
      .sort((a, b) => a.runAfter.getTime() - b.runAfter.getTime())
      .slice(0, limit);
    for (const job of due) {
      job.status = "running";
      job.lockedAt = now;
      job.attempts += 1;
      job.updatedAt = now;
    }
    return due;
  }

  async complete(id: string, result?: unknown): Promise<void> {
    const job = this.mustGet(id);
    job.status = "succeeded";
    job.lockedAt = null;
    job.result = result;
    job.lastError = null;
    job.updatedAt = new Date();
  }

  async fail(id: string, error: unknown, opts: BackoffOptions = {}): Promise<SyncJob> {
    const job = this.mustGet(id);
    const message = error instanceof Error ? error.message : String(error);
    job.lastError = message;
    job.lockedAt = null;
    job.updatedAt = new Date();
    const nonRetryable =
      error instanceof CalendarConnectError && ["auth_revoked", "validation", "cross_tenant", "protected_record", "read_only"].includes(error.code);
    if (nonRetryable || job.attempts >= job.maxAttempts) {
      job.status = "dead_letter";
    } else {
      job.status = "queued";
      job.runAfter = nextRunAfter(job.attempts, {
        ...this.defaults, ...opts,
        retryAfterMs: error instanceof CalendarConnectError ? error.retryAfterMs : undefined,
      });
    }
    return job;
  }

  async recoverStale(now: Date, leaseMs: number): Promise<number> {
    let recovered = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running" && job.lockedAt && now.getTime() - job.lockedAt.getTime() > leaseMs) {
        // Worker crashed mid-job: requeue (or dead-letter if attempts exhausted).
        job.lockedAt = null;
        job.lastError = "worker lease expired (crash recovery)";
        job.status = job.attempts >= job.maxAttempts ? "dead_letter" : "queued";
        job.runAfter = now;
        job.updatedAt = now;
        recovered += 1;
      }
    }
    return recovered;
  }

  async list(filter?: { connectionId?: string; status?: SyncJob["status"] }): Promise<SyncJob[]> {
    return [...this.jobs.values()].filter(
      (j) => (!filter?.connectionId || j.connectionId === filter.connectionId) && (!filter?.status || j.status === filter.status),
    );
  }

  async deadLetters(): Promise<SyncJob[]> {
    return this.list({ status: "dead_letter" });
  }

  private mustGet(id: string): SyncJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown sync job ${id}`);
    return job;
  }
}

export type JobHandler = (job: SyncJob) => Promise<unknown>;

/**
 * One worker tick: recover crashed jobs, claim due jobs, run them.
 * Returns per-job outcomes; failures are rescheduled/dead-lettered by policy.
 * Safe to call from cron / route handler / long-running worker alike.
 */
export async function runWorkerTick(
  queue: JobStore,
  handler: JobHandler,
  opts: { now?: Date; limit?: number; leaseMs?: number } = {},
): Promise<{ recovered: number; succeeded: string[]; failed: string[]; deadLettered: string[] }> {
  const now = opts.now ?? new Date();
  const recovered = await queue.recoverStale(now, opts.leaseMs ?? 5 * 60_000);
  const due = await queue.claimDue(now, opts.limit ?? 10);
  const succeeded: string[] = [];
  const failed: string[] = [];
  const deadLettered: string[] = [];
  for (const job of due) {
    try {
      const result = await handler(job);
      await queue.complete(job.id, result);
      succeeded.push(job.id);
    } catch (e) {
      const after = await queue.fail(job.id, e);
      failed.push(job.id);
      if (after.status === "dead_letter") deadLettered.push(job.id);
    }
  }
  return { recovered, succeeded, failed, deadLettered };
}
