// SecurCase By-Law 9 Slice 3 service — Form 9A electronic transfers,
// confirmation review/escalation, SigningAuthority, typed source docs,
// read-only trust API data + trust events (#8,#16-#20).
//
// DB approach (Preview only, 2026-12-18): additive Prisma models +
// migration file exist but are NOT applied to the shared/production
// database (separate approval required). slice3Available() probes
// for the tables exactly like Slice 1/2 expand-contract. Before the
// migration applies, records live in a labelled in-memory synthetic
// store scoped per firm; overdraw checks still read real derived
// balances (read-only) minus synthetic active reservations, and
// NOTHING posts to the real trust ledger, creates real reservations,
// or fans out real webhooks. After the migration is approved and
// applied, the same core state machine persists to Postgres, posts
// the disbursement entry + TrustReservation, and emits HMAC-signed
// outbox events (existing api-platform infra, idempotent fan-out).
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere,
  type Actor, type Db,
} from "../access";
import { hasPermission, PermissionDeniedError } from "../permissions";
import { emitOutboxEvent } from "./api-platform";
import {
  accountBalances, assertAvailable, clientBalanceCents, inTx, isLicensee,
  ledgerAvailable, lockScopes, matterBalanceCents, requireFirmTrustRead,
  requireLicenseeApprover, resolveTrustAccount, assertClientSpecific,
  sumActiveReservations,
} from "./trust-ledger";
import {
  addSourceDocument as coreAddDoc, authorizeRequisition as coreAuthorize,
  buildTrustEventPayload, createRequisition as coreCreate, emptySlice3State,
  enterRequisition as coreEnter, escalateOverdueReviews, executeRequisition as coreExecute,
  getRequisition, grantSigningAuthority as coreGrant, markExecutionFailed as coreFail,
  assertNoOverdraw, recordConfirmation as coreConfirmation, recordEvent,
  rejectRequisition as coreReject, reviewConfirmation as coreReview,
  revokeSigningAuthority as coreRevoke, signRequisition as coreSign,
  signedMonthsFromState, Slice3BlockError, slice3FieldErrors, torontoBankingDaysBetween,
  type Availability, type Slice3Actor, type Slice3State,
} from "./trust-slice3-core";

export * from "./trust-slice3-core";

// ---------- availability probe (expand-contract, like Slice 1/2) ----------
export async function slice3Available(db: Db): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.electronic_transfer_requisitions') IS NOT NULL AS ok`;
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}
export const SLICE3_MIGRATION_PENDING_LABEL =
  "By-Law 9 Slice 3 migration is not applied to this database yet — Form 9A records run in a labelled " +
  "Preview-synthetic store until the migration is separately approved and applied.";

// ---------- store ----------
type Delegate = {
  findMany: (args: unknown) => Promise<Record<string, unknown>[]>;
  create: (args: unknown) => Promise<unknown>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
  deleteMany: (args: unknown) => Promise<unknown>;
};
function delegate(db: Db, name: string): Delegate {
  return (db as unknown as Record<string, Delegate>)[name];
}

const memoryStores = new Map<string, Slice3State>();
/** Test hook: reset the Preview-synthetic store for one firm. */
export function resetSlice3MemoryStore(organizationId?: string): void {
  if (organizationId) memoryStores.delete(organizationId);
  else memoryStores.clear();
}

const iso = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString() : String(v);
const dateOrNull = (v: string | null) => (v ? new Date(v) : null);

async function loadPrismaState(db: Db, orgId: string): Promise<Slice3State> {
  const where = { where: { organizationId: orgId } };
  const [reqs, confs, auths, docs, tasks, alerts, events] = await Promise.all([
    delegate(db, "electronicTransferRequisition").findMany(where),
    delegate(db, "bankConfirmation").findMany(where),
    delegate(db, "signingAuthority").findMany(where),
    delegate(db, "trustSourceDocument").findMany(where),
    delegate(db, "trustReviewTask").findMany(where),
    delegate(db, "trustSlice3Alert").findMany(where),
    delegate(db, "trustEventLog").findMany(where),
  ]);
  const mapDates = (row: Record<string, unknown>, fields: string[]) => {
    const out: Record<string, unknown> = { ...row };
    for (const f of fields) out[f] = iso(row[f]);
    if (typeof out.amountCents === "bigint") out.amountCents = out.amountCents.toString();
    return out;
  };
  const state = emptySlice3State();
  state.requisitions = reqs.map((r) => mapDates(r, [
    "requisitionedAt", "signedAt", "enteredAt", "authorizedAt", "executedAt",
    "reviewDueAt", "failedAt", "valueDate", "createdAt", "updatedAt",
  ])) as unknown as Slice3State["requisitions"];
  state.confirmations = confs.map((r) => mapDates(r, [
    "bankExecutedAt", "receivedAt", "reviewedAt", "createdAt",
  ])) as unknown as Slice3State["confirmations"];
  state.authorities = auths.map((r) => {
    const out = mapDates(r, ["effectiveFrom", "effectiveTo", "revokedAt", "createdAt"]);
    for (const f of ["perTransactionCapCents", "aggregateCapCents", "bondedAmountCents"]) {
      if (typeof out[f] === "bigint") out[f] = (out[f] as bigint).toString();
    }
    return out;
  }) as unknown as Slice3State["authorities"];
  state.sourceDocuments = docs.map((r) => mapDates(r, ["createdAt"])) as unknown as Slice3State["sourceDocuments"];
  state.reviewTasks = tasks.map((r) => mapDates(r, ["dueAt", "createdAt"])) as unknown as Slice3State["reviewTasks"];
  state.alerts = alerts.map((r) => mapDates(r, ["createdAt"])) as unknown as Slice3State["alerts"];
  state.events = events.map((r) => mapDates(r, ["createdAt"])) as unknown as Slice3State["events"];
  for (const r of state.requisitions) {
    if (typeof r.version !== "number") r.version = 1;
    if (r.signedById === undefined) r.signedById = null;
  }
  state.sequence = state.requisitions.reduce(
    (m, r) => Math.max(m, Number(r.number.replace(/^9A-/, "")) || 0), 0);
  return state;
}

// H2 row-level persistence: only new/changed rows are written, inside
// the caller's transaction, and requisition updates carry an
// optimistic version guard (updateMany where id+old version). A
// concurrent writer that slipped past the org advisory lock fails
// closed with a concurrency error instead of silently overwriting.
type Row = Record<string, unknown>;
const COLLECTIONS: {
  key: keyof Slice3State; delegate: string; convert: (r: never) => Row;
}[] = [
  { key: "requisitions", delegate: "electronicTransferRequisition", convert: (r: Slice3State["requisitions"][number]) => ({
    ...r, amountCents: BigInt(r.amountCents),
    requisitionedAt: new Date(r.requisitionedAt), signedAt: dateOrNull(r.signedAt),
    enteredAt: dateOrNull(r.enteredAt), authorizedAt: dateOrNull(r.authorizedAt),
    executedAt: dateOrNull(r.executedAt), reviewDueAt: dateOrNull(r.reviewDueAt),
    failedAt: dateOrNull(r.failedAt), valueDate: dateOrNull(r.valueDate),
    createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt),
  }) },
  { key: "confirmations", delegate: "bankConfirmation", convert: (c: Slice3State["confirmations"][number]) => ({
    ...c, amountCents: BigInt(c.amountCents), bankExecutedAt: new Date(c.bankExecutedAt),
    receivedAt: new Date(c.receivedAt), reviewedAt: dateOrNull(c.reviewedAt),
    createdAt: new Date(c.createdAt),
  }) },
  { key: "authorities", delegate: "signingAuthority", convert: (a: Slice3State["authorities"][number]) => ({
    ...a, perTransactionCapCents: BigInt(a.perTransactionCapCents),
    aggregateCapCents: BigInt(a.aggregateCapCents), bondedAmountCents: BigInt(a.bondedAmountCents),
    effectiveFrom: new Date(a.effectiveFrom), effectiveTo: new Date(a.effectiveTo),
    revokedAt: dateOrNull(a.revokedAt), createdAt: new Date(a.createdAt),
  }) },
  { key: "sourceDocuments", delegate: "trustSourceDocument", convert: (d: Slice3State["sourceDocuments"][number]) => ({
    ...d, createdAt: new Date(d.createdAt),
  }) },
  { key: "reviewTasks", delegate: "trustReviewTask", convert: (t: Slice3State["reviewTasks"][number]) => ({
    ...t, dueAt: new Date(t.dueAt), createdAt: new Date(t.createdAt),
  }) },
  { key: "alerts", delegate: "trustSlice3Alert", convert: (a: Slice3State["alerts"][number]) => ({
    ...a, createdAt: new Date(a.createdAt),
  }) },
  { key: "events", delegate: "trustEventLog", convert: (e: Slice3State["events"][number]) => ({
    ...e, createdAt: new Date(e.createdAt),
  }) },
];
export function snapshotSlice3(state: Slice3State): Map<string, string> {
  const snap = new Map<string, string>();
  for (const c of COLLECTIONS) {
    for (const row of state[c.key] as { id: string }[]) {
      snap.set(`${c.key}:${row.id}`, JSON.stringify(row));
    }
  }
  return snap;
}
async function savePrismaDiff(
  db: Db, before: Map<string, string>, state: Slice3State,
): Promise<void> {
  for (const c of COLLECTIONS) {
    for (const row of state[c.key] as { id: string; version?: number }[]) {
      const prior = before.get(`${c.key}:${row.id}`);
      const nowJson = JSON.stringify(row);
      if (prior === nowJson) continue;
      const data = c.convert(row as never);
      if (prior === undefined) {
        // create (never upsert): number/idempotency/dedupe unique
        // indexes fail closed on a concurrent duplicate.
        try {
          await delegate(db, c.delegate).create({ data });
        } catch (e) {
          if (c.key === "events" && (e as { code?: string }).code === "P2002") continue;
          throw e;
        }
      } else {
        const priorRow = JSON.parse(prior) as { version?: number };
        const where: Row = { id: row.id };
        if (c.key === "requisitions") where.version = priorRow.version ?? 1;
        const res = await delegate(db, c.delegate).updateMany({ where, data });
        if (res.count === 0) {
          throw new ValidationError(
            "Blocked: this Form 9A record was changed by someone else at the same time (version check). Reload and try again — nothing was overwritten.",
          );
        }
      }
    }
  }
}

export interface Slice3Context { state: Slice3State; persisted: boolean }
export async function loadSlice3(db: Db, orgId: string): Promise<Slice3Context> {
  if (await slice3Available(db)) {
    return { state: await loadPrismaState(db, orgId), persisted: true };
  }
  let state = memoryStores.get(orgId);
  if (!state) { state = emptySlice3State(); memoryStores.set(orgId, state); }
  return { state, persisted: false };
}
async function saveSlice3(
  db: Db, ctx: Slice3Context, before: Map<string, string>,
): Promise<void> {
  if (ctx.persisted) await savePrismaDiff(db, before, ctx.state);
}

async function slice3Actor(db: Db, actor: Actor): Promise<Slice3Actor> {
  return { userId: actor.userId, roles: actor.roles, isLicensee: await isLicensee(db, actor.userId) };
}

function toValidation(e: unknown): never {
  // Keep the block code's field mapping: dropping it here is what
  // made refusals (e.g. a 9-digit credit account) surface nowhere
  // beside the field the user must fix (Slice 3 UAT, Dec 23).
  if (e instanceof Slice3BlockError) {
    throw new ValidationError(e.message, slice3FieldErrors(e.code, e.message));
  }
  throw e;
}

async function audit(db: Db, actor: Actor, action: string, entityId: string | null, after: Record<string, unknown>) {
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action,
    entityType: "ElectronicTransferRequisition", entityId,
    after: after as never,
  }).catch(() => undefined);
}

/** Owner/authorizer in-app alerts become real Notifications (in-app
 *  only; email labelled disabled — no provider). Best-effort. */
async function notifyAlerts(db: Db, actor: Actor, ctx: Slice3Context, beforeCount: number) {
  const fresh = ctx.state.alerts.slice(beforeCount);
  for (const alert of fresh) {
    const recipients = new Set<string>();
    if (alert.forUserId) recipients.add(alert.forUserId);
    if (alert.forRole === "owner") {
      const owners = await db.user.findMany({
        where: {
          organizationId: actor.organizationId, status: "active",
          userRoles: { some: { role: { name: "Firm Owner" } } },
        },
        select: { id: true },
      }).catch(() => []);
      for (const o of owners) recipients.add(o.id);
    }
    for (const userId of recipients) {
      await db.notification.create({
        data: {
          userId, type: alert.kind, priority: "High",
          title: alert.message.slice(0, 240), actionRef: "/app/trust/electronic-transfers",
        },
      }).catch(() => undefined);
    }
  }
}

/** Emit new trust events through the existing HMAC outbox — only in
 *  persisted mode. Preview-synthetic events stay log-only and are
 *  labelled as such (never fan out synthetic ids to real webhooks). */
async function flushEvents(db: Db, actor: Actor, ctx: Slice3Context, beforeCount: number) {
  if (!ctx.persisted) return;
  for (const event of ctx.state.events.slice(beforeCount)) {
    // H2: dedupe/idempotency key — a save failure + retry (or a
    // re-flush) finds the existing outbox event instead of fanning
    // the same trust event out twice.
    await emitOutboxEvent(db, {
      organizationId: actor.organizationId, type: event.type,
      entityType: "ElectronicTransferRequisition", entityId: event.entityId,
      dedupeKey: event.dedupeKey,
      data: buildTrustEventPayload({ ...event.payload, dedupeKey: event.dedupeKey }),
    }).then(() => { event.delivery = "outbox"; }).catch(() => undefined);
  }
}

/** H2 (Preview + same-instance persisted): serialize Slice 3
 *  mutations per firm so two concurrent authorizations cannot both
 *  pass the overdraw check on stale availability. Persisted mode
 *  additionally takes a cross-instance pg advisory xact lock inside
 *  one transaction per mutation (H2 rework). */
const slice3Locks = new Map<string, Promise<unknown>>();
export function withSlice3Lock<T>(organizationId: string, fn: () => Promise<T>): Promise<T> {
  const prior = slice3Locks.get(organizationId) ?? Promise.resolve();
  const next = prior.then(fn, fn);
  slice3Locks.set(organizationId, next.catch(() => undefined));
  return next;
}

// M7 RBAC shape: Lawyer/Managing Partner hold trust-approve but not
// trust-write in the global matrix (segregation elsewhere). For Form
// 9A a licensee approver must also be able to create/sign/enter/
// execute/confirm (single-licensee mode), so Slice 3 write accepts
// trust-write OR (licensee + trust-approve) — without widening the
// global matrix for other trust paths. Grant/revoke additionally
// require trust-admin (Firm Owner holds it).
export async function requireSlice3Write(db: Db, actor: Actor): Promise<void> {
  if (hasPermission(actor.roles, "trust", "write")) return;
  if (hasPermission(actor.roles, "trust", "approve") && await isLicensee(db, actor.userId)) return;
  throw new PermissionDeniedError("trust.write",
    "Your role does not allow this Form 9A action. Licensees with a trust-approve role and trust-write staff can prepare/enter Form 9A records.");
}
export function requireSlice3Admin(actor: Actor): void {
  requireOrgPermission(actor, "trust", "admin");
}

async function run<T>(
  db: Db, actor: Actor, action: string,
  fn: (ctx: Slice3Context, me: Slice3Actor, tx: Db) => Promise<T> | T,
  requisitionId?: string,
): Promise<T> {
  const execute = async (tx: Db, persisted: boolean): Promise<T> => {
    const ctx = persisted
      ? { state: await loadPrismaState(tx, actor.organizationId), persisted: true }
      : await loadSlice3(tx, actor.organizationId);
    // M6: every requisition mutation re-checks within-firm matter
    // access for THAT requisition's matter, not just create.
    if (requisitionId) {
      const r = getRequisition(ctx.state, actor.organizationId, requisitionId);
      await matterAccessFor(tx, actor, r.matterId);
    }
    const me = await slice3Actor(tx, actor);
    const alertsBefore = ctx.state.alerts.length;
    const eventsBefore = ctx.state.events.length;
    const before = snapshotSlice3(ctx.state);
    const result = await fn(ctx, me, tx);
    await saveSlice3(tx, ctx, before);
    // Stash for post-commit fan-out/notify/audit.
    (execute as { last?: unknown }).last = { ctx, alertsBefore, eventsBefore, result };
    return result;
  };
  return withSlice3Lock(actor.organizationId, async () => {
    try {
      let result: T;
      if (await slice3Available(db)) {
        // H2: ONE transaction per mutation — org advisory lock
        // (cross-instance), state load, core mutation, reservation/
        // ledger writes inside fn, row-diff save with version guard.
        // Any failure rolls back everything; webhook fan-out happens
        // only after commit, deduped by event dedupeKey.
        result = await inTx(db, async (tx) => {
          await lockScopes(tx, actor.organizationId, { customKeys: ["slice3-form9a"] });
          return execute(tx, true);
        });
      } else {
        result = await execute(db, false);
      }
      const last = (execute as { last?: { ctx: Slice3Context; alertsBefore: number; eventsBefore: number } }).last!;
      const { ctx, alertsBefore, eventsBefore } = last;
      await flushEvents(db, actor, ctx, eventsBefore);
      if (ctx.persisted && ctx.state.events.length > eventsBefore) {
        const before = snapshotSlice3(ctx.state);
        // delivery flags changed in memory; persist just those rows
        for (const e of ctx.state.events.slice(eventsBefore)) {
          before.set(`events:${e.id}`, JSON.stringify({ ...e, delivery: "preview_log_only" }));
        }
        await savePrismaDiff(db, before, ctx.state).catch(() => undefined);
      }
      await notifyAlerts(db, actor, ctx, alertsBefore);
      const entityId = (result as { id?: string })?.id ?? null;
      await audit(db, actor, action, entityId, { persisted: ctx.persisted });
      return result;
    } catch (e) {
      if (e instanceof Slice3BlockError) {
        await audit(db, actor, "trust.blocked", null, { attempted: action, code: e.code, reason: e.message });
      }
      toValidation(e);
    }
  });
}

// ---------- read model ----------
export async function getSlice3Overview(db: Db, actor: Actor) {
  requireFirmTrustRead(actor);
  return withSlice3Lock(actor.organizationId, async () => {
    const sweep = async (tx: Db, persisted: boolean) => {
      const ctx = persisted
        ? { state: await loadPrismaState(tx, actor.organizationId), persisted: true }
        : await loadSlice3(tx, actor.organizationId);
      const alertsBefore = ctx.state.alerts.length;
      const eventsBefore = ctx.state.events.length;
      const before = snapshotSlice3(ctx.state);
      escalateOverdueReviews(ctx.state, actor.organizationId);
      await saveSlice3(tx, ctx, before);
      return { ctx, alertsBefore, eventsBefore };
    };
    const { ctx, alertsBefore, eventsBefore } = await slice3Available(db)
      ? await inTx(db, async (tx) => {
          await lockScopes(tx, actor.organizationId, { customKeys: ["slice3-form9a"] });
          return sweep(tx, true);
        })
      : await sweep(db, false);
    await flushEvents(db, actor, ctx, eventsBefore);
    await notifyAlerts(db, actor, ctx, alertsBefore);
    // M6: within-firm visibility — only requisitions on matters the
    // actor may see; Owner alerts only to Firm Owner (or the named
    // user); authorities only to Firm Owner or the holder.
    const visibleMatters = await db.matter.findMany({
      where: visibleMattersWhere(actor), select: { id: true },
    }).catch(() => [] as { id: string }[]);
    const matterIds = new Set(visibleMatters.map((m) => m.id));
    const firmWide = actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner");
    const requisitions = ctx.state.requisitions
      .filter((r) => firmWide || matterIds.has(r.matterId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const reqIds = new Set(requisitions.map((r) => r.id));
    const isOwner = actor.roles.includes("Firm Owner");
    return {
      persisted: ctx.persisted,
      requisitions,
      confirmations: ctx.state.confirmations.filter((c) => reqIds.has(c.requisitionId)),
      authorities: ctx.state.authorities.filter((a) => isOwner || a.userId === actor.userId),
      sourceDocuments: ctx.state.sourceDocuments.filter((d) => d.requisitionId && reqIds.has(d.requisitionId)),
      reviewTasks: ctx.state.reviewTasks.filter((t) => t.status === "open" && reqIds.has(t.requisitionId)),
      alerts: [...ctx.state.alerts]
        .filter((a) => a.forUserId === actor.userId || (a.forRole === "owner" ? isOwner : a.requisitionId ? reqIds.has(a.requisitionId) : isOwner))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30),
      events: [...ctx.state.events]
        .filter((e) => reqIds.has(e.entityId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30),
    };
  });
}

// ---------- mutations ----------
export async function createForm9a(db: Db, actor: Actor, input: Parameters<typeof coreCreate>[3]) {
  await requireSlice3Write(db, actor);
  const access = await matterAccessFor(db, actor, input.matterId);
  if (access.matter.clientId !== input.clientId) {
    throw new ValidationError("That matter belongs to a different client — the requisition client must match the matter.");
  }
  if (await ledgerAvailable(db)) {
    const account = await resolveTrustAccount(db, actor, input.debitAccountId);
    assertClientSpecific(account, input.clientId);
  }
  const result = await run(db, actor, "trust.form9a.created", (ctx, me) =>
    coreCreate(ctx.state, actor.organizationId, me, input));
  return result.requisition;
}

export async function signForm9a(db: Db, actor: Actor, id: string, signature: string) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.signed", (ctx, me) =>
    coreSign(ctx.state, actor.organizationId, me, id, signature), id);
}

export async function addForm9aSourceDoc(
  db: Db, actor: Actor, input: { requisitionId: string; docType: string; reference: string },
) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.source_doc", (ctx, me) =>
    coreAddDoc(ctx.state, actor.organizationId, me, input), input.requisitionId);
}

export async function enterForm9a(db: Db, actor: Actor, id: string, entryReference: string) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.entered", (ctx, me) =>
    coreEnter(ctx.state, actor.organizationId, me, id, { entryReference }), id);
}

/** Availability per scope: real derived balances (read-only) minus
 *  real active reservations minus Preview-synthetic active Form 9A
 *  reservations, so two synthetic authorizations cannot overdraw. */
export async function form9aAvailability(
  db: Db, actor: Actor, state: Slice3State,
  r: { debitAccountId: string; clientId: string; matterId: string; id: string },
  persisted = false,
): Promise<Availability> {
  // M1: in persisted mode the real TrustReservation created at
  // authorize is already subtracted inside availableCents /
  // sumActiveReservations — subtracting the synthetic copy too
  // double-counted and falsely blocked. Synthetic subtraction is
  // Preview-only, where no real reservation exists.
  const synthetic = (filter: (x: Slice3State["requisitions"][number]) => boolean) =>
    persisted ? 0n : state.requisitions
      .filter((x) => x.id !== r.id && x.reservationStatus === "active" && filter(x))
      .reduce((s, x) => s + BigInt(x.amountCents), 0n);
  if (!(await ledgerAvailable(db))) {
    // No ledger on this DB: synthetic-only balances are zero, so any
    // authorization hard-blocks on overdraw rather than inventing funds.
    const zero = { client: 0n, matter: 0n, account: 0n, clientAccount: 0n, matterAccount: 0n };
    return zero;
  }
  const [client, matter, account, clientAcctReserved, matterAcctReserved] = await Promise.all([
    clientBalanceCents(db, actor.organizationId, r.clientId),
    matterBalanceCents(db, actor.organizationId, r.matterId),
    accountBalances(db, actor.organizationId, r.debitAccountId),
    sumActiveReservations(db, actor.organizationId, { clientId: r.clientId, financialAccountId: r.debitAccountId }),
    sumActiveReservations(db, actor.organizationId, { matterId: r.matterId, financialAccountId: r.debitAccountId }),
  ]);
  // client x account / matter x account derived balances
  const entries = await db.trustLedgerEntry.findMany({
    where: { organizationId: actor.organizationId, financialAccountId: r.debitAccountId },
    select: { clientId: true, matterId: true, direction: true, amountCents: true },
  });
  const signed = (rows: typeof entries) =>
    rows.reduce((s, e) => s + (e.direction === "receipt" ? e.amountCents : -e.amountCents), 0n);
  const clientAccountBalance = signed(entries.filter((e) => e.clientId === r.clientId));
  const matterAccountBalance = signed(entries.filter((e) => e.matterId === r.matterId));
  return {
    client: client.availableCents - synthetic((x) => x.clientId === r.clientId),
    matter: matter.availableCents - synthetic((x) => x.matterId === r.matterId),
    account: account.availableCents - synthetic((x) => x.debitAccountId === r.debitAccountId),
    clientAccount: clientAccountBalance - clientAcctReserved -
      synthetic((x) => x.clientId === r.clientId && x.debitAccountId === r.debitAccountId),
    matterAccount: matterAccountBalance - matterAcctReserved -
      synthetic((x) => x.matterId === r.matterId && x.debitAccountId === r.debitAccountId),
  };
}

export async function authorizeForm9a(db: Db, actor: Actor, id: string, signature: string) {
  requireOrgPermission(actor, "trust", "approve");
  return run(db, actor, "trust.form9a.authorized", async (ctx, me, tx) => {
    const r = getRequisition(ctx.state, actor.organizationId, id);
    const availability = await form9aAvailability(tx, actor, ctx.state, r, ctx.persisted);
    const authorized = coreAuthorize(ctx.state, actor.organizationId, me, id, { signature, availability });
    if (ctx.persisted) {
      // Real TrustReservation so Slice 1 availability sees the hold.
      const reservation = await tx.trustReservation.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: r.debitAccountId,
          clientId: r.clientId, matterId: r.matterId, amountCents: BigInt(r.amountCents),
          sourceType: "form9a_requisition", status: "active",
          expiresAt: new Date(Date.now() + 5 * 24 * 3600 * 1000),
        },
      });
      authorized.reservationId = reservation.id;
    }
    return authorized;
  }, id);
}

export async function rejectForm9a(db: Db, actor: Actor, id: string, reason: string) {
  requireOrgPermission(actor, "trust", "approve");
  return run(db, actor, "trust.form9a.rejected", async (ctx, me, tx) => {
    const r = coreReject(ctx.state, actor.organizationId, me, id, reason);
    if (ctx.persisted && r.reservationId) {
      await tx.trustReservation.updateMany({
        where: { id: r.reservationId, status: "active" },
        data: { status: "released", releasedReason: reason },
      });
    }
    return r;
  }, id);
}

export async function executeForm9a(
  db: Db, actor: Actor, id: string,
  input: { bankReference: string; valueDate?: Date; backdateReason?: string; backdateApprovedById?: string },
) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.executed", async (ctx, me, tx) => {
    const before = getRequisition(ctx.state, actor.organizationId, id);
    const valueDate = input.valueDate ?? new Date();
    // H3: backdate approver must be an org-scoped, active licensee
    // with a trust-approve role, and never the executor themself
    // (requireLicenseeApprover enforces all of that; core re-checks
    // self-approval). Validated whenever an approver is named, and
    // required by core when backdating >5 Toronto banking days.
    let approverIsLicensee = false;
    if (input.backdateApprovedById) {
      await requireLicenseeApprover(
        tx, actor, input.backdateApprovedById, "trust.form9a.backdate",
        "Backdating a Form 9A execution more than 5 business days",
      );
      approverIsLicensee = true;
    } else if (torontoBankingDaysBetween(valueDate, new Date()) > 5) {
      throw new ValidationError(
        "Blocked: backdating more than 5 business days needs a recorded reason and approval by a different licensee in your firm who holds a trust-approve role.",
      );
    }
    // H2: availability is RE-CHECKED at execute, before any mutation
    // — an expired reservation no longer subtracts, so authorize-time
    // availability alone could overdraw by execution time. Preview
    // checks synthetic availability (own reservation excluded);
    // persisted mode re-checks inside the posting transaction below
    // via Slice 1 assertAvailable (own reservation excluded).
    if (before.status === "authorized" && !ctx.persisted) {
      const availability = await form9aAvailability(tx, actor, ctx.state, before, false);
      try {
        assertNoOverdraw(BigInt(before.amountCents), availability);
      } catch (e) {
        if (e instanceof Slice3BlockError) {
          throw new Slice3BlockError(e.code, `${e.message} (Re-checked at execution — funds available at authorization are no longer available.)`);
        }
        throw e;
      }
    }
    const r = coreExecute(ctx.state, actor.organizationId, me, id, {
      bankReference: input.bankReference, valueDate: input.valueDate,
      // H3 wiring: signed months from trust.reconciliation.signed
      // events in the event log (Slice 4 source; empty until then).
      signedMonths: signedMonthsFromState(ctx.state, actor.organizationId),
      backdateReason: input.backdateReason, backdateApprovedById: input.backdateApprovedById,
      backdateApproverIsLicensee: approverIsLicensee,
    });
    if (ctx.persisted) {
      // Post the disbursement to the real ledger, linked to the 9A;
      // consume the reservation. (Preview-synthetic mode never does
      // this — real balances stay untouched, labelled in the UI.)
      // H2: ONE transaction — advisory locks (meaningful only inside
      // a tx), Slice 1 availability re-check excluding this
      // requisition's own reservation, idempotent ledger create
      // (form9a:<id>), reservation consume. If the transaction
      // fails, nothing posts and the requisition state is not saved
      // (run() saves only after this returns).
      const entryId = await inTx(tx, async (tx) => {
        await lockScopes(tx, actor.organizationId, {
          accountId: r.debitAccountId, clientId: r.clientId, matterId: r.matterId,
        });
        const existing = await tx.trustLedgerEntry.findFirst({
          where: { organizationId: actor.organizationId, idempotencyKey: `form9a:${r.id}` },
          select: { id: true },
        });
        if (existing) return existing.id;
        await assertAvailable(tx, actor.organizationId, {
          accountId: r.debitAccountId, clientId: r.clientId, matterId: r.matterId,
          amountCents: BigInt(r.amountCents),
          excludeReservationId: r.reservationId ?? undefined,
        });
        const entry = await tx.trustLedgerEntry.create({
          data: {
            organizationId: actor.organizationId, financialAccountId: r.debitAccountId,
            clientId: r.clientId, matterId: r.matterId,
            direction: "disbursement", entryKind: "disbursement",
            amountCents: BigInt(r.amountCents), method: r.method,
            documentNumber: r.bankReference, counterpartyName: r.creditAccountHolder,
            counterpartyType: "third_party", purposeCode: r.purposeCode,
            purposeDetail: `Form 9A ${r.number}${r.purposeDetail ? ` — ${r.purposeDetail}` : ""}`,
            valueDate: r.valueDate ? new Date(r.valueDate) : new Date(),
            idempotencyKey: `form9a:${r.id}`,
            postedById: actor.userId, authorizedById: r.authorizedById,
          },
        });
        if (r.reservationId) {
          await tx.trustReservation.updateMany({
            where: { id: r.reservationId, status: "active" }, data: { status: "consumed" },
          });
        }
        return entry.id;
      });
      r.ledgerEntryId = entryId;
    }
    recordEvent(ctx.state, actor.organizationId, "trust.disbursement.posted", r.id,
      `disbursement:${r.id}`,
      { requisitionId: r.id, ledgerEntryId: r.ledgerEntryId, amountCents: r.amountCents, method: r.method });
    return r;
  }, id);
}

export async function failForm9aExecution(db: Db, actor: Actor, id: string, evidence: string) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.execution_failed", async (ctx, me, tx) => {
    const r = coreFail(ctx.state, actor.organizationId, me, id, evidence);
    if (ctx.persisted && r.reservationId) {
      await tx.trustReservation.updateMany({
        where: { id: r.reservationId, status: "active" },
        data: { status: "released", releasedReason: "Bank execution failed", failureEvidence: evidence },
      });
    }
    return r;
  }, id);
}

export async function recordForm9aConfirmation(
  db: Db, actor: Actor, id: string,
  input: Parameters<typeof coreConfirmation>[4],
) {
  await requireSlice3Write(db, actor);
  return run(db, actor, "trust.form9a.confirmation", async (ctx, me, tx) => {
    // M3: debit-account compare against the masked account number on
    // file for the requisition's debit trust account (when captured;
    // legacy accounts without it are labelled unverifiable in the UI,
    // never silently passed).
    const r = getRequisition(ctx.state, actor.organizationId, id);
    let expectedDebitAccountMasked: string | null = null;
    if (await ledgerAvailable(tx)) {
      const account = await tx.financialAccount.findFirst({
        where: { id: r.debitAccountId, organizationId: actor.organizationId },
        select: { accountNumberMasked: true },
      }).catch(() => null);
      expectedDebitAccountMasked = account?.accountNumberMasked ?? null;
    }
    return coreConfirmation(ctx.state, actor.organizationId, me, id, {
      ...input, expectedDebitAccountMasked,
    });
  }, id);
}

export async function reviewForm9a(db: Db, actor: Actor, id: string, input: Parameters<typeof coreReview>[4]) {
  requireOrgPermission(actor, "trust", "approve");
  return run(db, actor, "trust.form9a.reviewed", (ctx, me) =>
    coreReview(ctx.state, actor.organizationId, me, id, input), id);
}

export async function grantAuthority(db: Db, actor: Actor, input: Parameters<typeof coreGrant>[3]) {
  requireSlice3Admin(actor);
  const target = await db.user.findFirst({
    where: { id: input.userId, organizationId: actor.organizationId }, select: { id: true },
  });
  if (!target) throw new ValidationError("That user is not in your firm.");
  const targetIsLicensee = await isLicensee(db, input.userId);
  return run(db, actor, "trust.signing_authority.granted", (ctx, me) =>
    coreGrant(ctx.state, actor.organizationId, me, { ...input, targetIsLicensee }));
}

export async function revokeAuthority(db: Db, actor: Actor, authorityId: string, reason: string) {
  requireSlice3Admin(actor);
  return run(db, actor, "trust.signing_authority.revoked", (ctx, me) =>
    coreRevoke(ctx.state, actor.organizationId, me, authorityId, reason));
}

// ---------- read-only API data (trust.read; no write path) ----------
export async function listForm9aForApi(db: Db, actor: Actor) {
  requireFirmTrustRead(actor);
  const ctx = await loadSlice3(db, actor.organizationId);
  const firmWide = actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner");
  const visibleMatters = firmWide ? [] : await db.matter.findMany({
    where: visibleMattersWhere(actor), select: { id: true },
  }).catch(() => [] as { id: string }[]);
  const matterIds = new Set(visibleMatters.map((m) => m.id));
  const visible = ctx.state.requisitions.filter((r) => firmWide || matterIds.has(r.matterId));
  const visibleIds = new Set(visible.map((r) => r.id));
  return {
    persisted: ctx.persisted,
    requisitions: visible.map((r) => ({
      id: r.id, number: r.number, status: r.status, mode: r.mode, method: r.method,
      amountCents: r.amountCents, debitAccountId: r.debitAccountId,
      clientId: r.clientId, matterId: r.matterId, purposeCode: r.purposeCode,
      signedAt: r.signedAt, enteredAt: r.enteredAt, authorizedAt: r.authorizedAt,
      executedAt: r.executedAt, reviewDueAt: r.reviewDueAt, ledgerEntryId: r.ledgerEntryId,
    })),
    events: ctx.state.events.filter((e) => visibleIds.has(e.entityId)).map((e) => ({
      id: e.id, type: e.type, entityId: e.entityId, payload: e.payload,
      delivery: e.delivery, createdAt: e.createdAt,
    })),
  };
}
