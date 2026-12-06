// OneDocket Phase 4b — server-action plumbing shared by the 4b pages.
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
}

export const INITIAL_STATE: ActionState = { ok: false };

export async function getActor(): Promise<Actor> {
  const ctx = await requireSession();
  return { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
}

export function toActionState(e: unknown): ActionState {
  if (e instanceof ValidationError) {
    return { ok: false, error: e.message, fieldErrors: e.fieldErrors };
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
