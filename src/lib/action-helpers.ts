// SecurCase Phase 4b — server-action plumbing shared by the 4b pages.
// Every mutation goes through a server action that:
//   1. resolves the signed-in actor (requireSession — MFA gates apply),
//   2. calls a service in src/lib/services (which enforces permissions,
//      organisation scoping and writes the audit event),
//   3. returns a plain-words error state on failure (never a stack
//      trace), or redirects on success.
import { requireSession } from "./session";
import { getDb } from "./db";
import { PermissionDeniedError } from "./permissions";
import { ValidationError, type Actor } from "./access";

export interface ActionState {
  ok: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
  message?: string;
  /** Conflict warnings a save ran into (calendar only): the caller
   *  shows them and re-submits with override to save anyway. */
  conflicts?: { kind: string; message: string }[];
  /** Staff invite result: path to prefix with the current origin,
   *  shown on screen because no email sender is wired. */
  invitePath?: string;
  inviteEmail?: string;
  mailSent?: boolean;
}

export const INITIAL_STATE: ActionState = { ok: false };

export async function getActor(): Promise<Actor> {
  const ctx = await requireSession();
  return { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
}

export function toActionState(e: unknown): ActionState {
  // BUG 2 (4b fix round): Next.js redirect() throws a NEXT_REDIRECT error
  // to unwind the server action — it is control flow, not a failure.
  // Every redirecting action calls redirect() inside try/catch, so this
  // rethrow is the single place that keeps all of them working: without
  // it the redirect is swallowed, the user sees "Something went wrong"
  // while the record WAS created, and a retry creates a duplicate.
  // The digest check is used (not the next/dist import) so it works in
  // every Next.js runtime that issues NEXT_REDIRECT digests.
  if (
    e instanceof Error &&
    typeof (e as unknown as { digest?: unknown }).digest === "string" &&
    (e as unknown as { digest: string }).digest.startsWith("NEXT_REDIRECT")
  ) {
    throw e;
  }
  if (e instanceof ValidationError) {
    return { ok: false, error: e.message, fieldErrors: e.fieldErrors };
  }
  // Calendar conflict gate: warnings are not a failure — the panel shows
  // them and offers "Save anyway". The ConflictError type lives in the
  // calendar service; it is recognised here by name + warnings shape so
  // this shared helper stays free of the calendar import.
  if (
    e instanceof Error &&
    e.name === "ConflictError" &&
    Array.isArray((e as unknown as { warnings?: unknown }).warnings)
  ) {
    return {
      ok: false,
      error: "This clashes with something already scheduled — check the warnings and save anyway if it is intended.",
      conflicts: (e as unknown as { warnings: { kind: string; message: string }[] }).warnings,
    };
  }
  if (e instanceof PermissionDeniedError) {
    return { ok: false, error: e.reason || e.message };
  }
  if (e instanceof Error && e.message.includes("Unique constraint")) {
    return { ok: false, error: "That record already exists — a reference or number collided. Try again." };
  }
  console.error("[action]", e);
  return { ok: false, error: "Something went wrong saving that. Nothing was changed — try again." };
}

export function db() {
  return getDb();
}

/** Parse a whole-dollar amount from a form field ("1,250" or "1250"). */
export function parseMoney(raw: FormDataEntryValue | null): number | undefined {
  if (raw == null) return undefined;
  const n = Number(String(raw).replace(/[,$\s]/g, ""));
  return Number.isFinite(n) ? n : undefined;
}

export function formStr(fd: FormData, name: string): string {
  return String(fd.get(name) ?? "").trim();
}

export function formOpt(fd: FormData, name: string): string | undefined {
  const v = String(fd.get(name) ?? "").trim();
  return v || undefined;
}
