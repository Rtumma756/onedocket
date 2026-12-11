/** Typed errors + HTTP status classification shared by every adapter. */

export type CalendarConnectErrorCode =
  | "auth_expired"
  | "auth_revoked"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "provider_outage"
  | "network"
  | "validation"
  | "unsupported"
  | "read_only"
  | "protected_record"
  | "cross_tenant"
  | "duplicate_invitation"
  | "sync_cursor_expired"
  | "feature_disabled"
  | "unknown";

export class CalendarConnectError extends Error {
  code: CalendarConnectErrorCode;
  status?: number;
  retryAfterMs?: number;
  provider?: string;
  constructor(code: CalendarConnectErrorCode, message: string, opts?: { status?: number; retryAfterMs?: number; provider?: string }) {
    super(message);
    this.name = "CalendarConnectError";
    this.code = code;
    this.status = opts?.status;
    this.retryAfterMs = opts?.retryAfterMs;
    this.provider = opts?.provider;
  }
  get retryable(): boolean {
    return ["rate_limited", "provider_outage", "network", "auth_expired"].includes(this.code);
  }
}

export function classifyHttpStatus(status: number, bodyText = ""): CalendarConnectErrorCode {
  const body = bodyText.toLowerCase();
  if (body.includes("invalid_grant")) return "auth_revoked";
  if (status === 401) return body.includes("revoked") || body.includes("invalid_grant") ? "auth_revoked" : "auth_expired";
  if (status === 403) return body.includes("revoked") || body.includes("insufficient") ? "auth_revoked" : "forbidden";
  if (status === 404) return "not_found";
  if (status === 409 || status === 412) return "conflict";
  if (status === 410) return "sync_cursor_expired";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_outage";
  if (status >= 400) return "validation";
  return "unknown";
}

export function parseRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const v = headers.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** Read a response body with a hard size cap (QA D-11). */
export async function readCappedText(res: Response, maxBytes = 10 * 1024 * 1024): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new Error("Provider response is too large.");
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Provider response is too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export async function throwForResponse(res: Response, provider: string, what: string): Promise<never> {
  let text = "";
  try { text = await readCappedText(res, 64 * 1024); } catch { /* ignore */ }
  const code = classifyHttpStatus(res.status, text);
  // Never echo provider bodies wholesale (may contain tokens); keep a short hint.
  const hint = text.slice(0, 200).replace(/"(access_token|refresh_token|password)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"');
  throw new CalendarConnectError(code, `${provider} ${what} failed (${res.status}): ${hint}`, {
    status: res.status,
    retryAfterMs: parseRetryAfterMs(res.headers),
    provider,
  });
}

/** fetch wrapper: network failures become typed `network` errors. */
export async function providerFetch(
  fetchFn: typeof fetch,
  provider: string,
  what: string,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let res: Response;
  try {
    // Timeout on every provider call (QA D-11): a hung provider must
    // not hang the sync function to its platform cap.
    res = await fetchFn(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new CalendarConnectError("network", `${provider} ${what} network error: ${(e as Error).message}`, { provider });
  }
  if (!res.ok) await throwForResponse(res, provider, what);
  return res;
}

export async function providerJson<T>(
  fetchFn: typeof fetch,
  provider: string,
  what: string,
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await providerFetch(fetchFn, provider, what, url, init);
  if (res.status === 204) return undefined as T;
  const text = await readCappedText(res);
  return (text ? JSON.parse(text) : undefined) as T;
}

export function bearerHeaders(token?: string, extra?: Record<string, string>): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extra,
  };
}
