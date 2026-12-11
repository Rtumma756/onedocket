/**
 * SSRF guard for user-supplied calendar URLs (ICS feeds, CalDAV servers).
 * Applied at connect time AND on every fetch/redirect/href followed for
 * those URLs (QA D-11). Residual: DNS rebinding (a public name resolving
 * to a private IP) cannot be fully closed without a resolving fetch
 * agent; redirect + literal-host checks close the practical paths.
 */

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) || // link-local incl. cloud metadata
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
    a >= 240
  );
}

export function isBlockedCalendarHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".intranet")) return true;
  if (host.includes(":")) return true; // all IPv6 literals (incl. ::1, fe80::, fd00::)
  if (isPrivateIpv4(host)) return true;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  return false;
}

/** https only (webcal:// upgraded to https://), no private hosts, no URL credentials. */
export function assertSafeCalendarUrl(raw: string): URL {
  let url: URL;
  const normalized = (raw ?? "").trim().replace(/^webcal:\/\//i, "https://");
  try { url = new URL(normalized); } catch { throw new Error("That URL is not valid."); }
  if (url.protocol !== "https:") throw new Error("Only https calendar URLs are supported.");
  if (url.username || url.password) throw new Error("Remove credentials from the URL.");
  if (isBlockedCalendarHost(url.hostname)) throw new Error("That calendar host is not allowed.");
  return url;
}

/** Validate a server-returned CalDAV href before following it with
 *  credentials attached: https, unblocked host, and same host as the
 *  configured server (or the discovery-redirect host when known). */
export function assertSafeCaldavHref(href: string, serverUrl: string, allowHost?: string): URL {
  const resolved = new URL(href, serverUrl.endsWith("/") ? serverUrl : `${serverUrl}/`).toString();
  const url = assertSafeCalendarUrl(resolved);
  const serverHost = new URL(serverUrl).hostname.toLowerCase();
  if (url.hostname.toLowerCase() !== serverHost && url.hostname.toLowerCase() !== (allowHost ?? "").toLowerCase()) {
    throw new Error("CalDAV server returned a calendar URL on a different host; refusing to send credentials there.");
  }
  return url;
}

/** fetch for user-supplied calendar URLs: manual redirects (each hop
 *  re-validated), timeout, response-size cap. */
export async function safeCalendarFetch(
  url: string,
  init: RequestInit = {},
  opts: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number; fetchFn?: typeof fetch } = {},
): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  let current = assertSafeCalendarUrl(url).toString();
  for (let hop = 0; hop <= (opts.maxRedirects ?? 5); hop++) {
    const res = await fetchFn(current, {
      ...init,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      current = assertSafeCalendarUrl(new URL(location, current).toString()).toString();
      continue;
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new Error("Calendar response is too large.");
    if (!res.body) return res;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Calendar response is too large.");
      }
      chunks.push(value);
    }
    const out = new Response(Buffer.concat(chunks.map((c) => Buffer.from(c))), {
      status: res.status, statusText: res.statusText, headers: res.headers,
    });
    // Preserve the final (post-redirect) URL: CalDAV discovery needs to
    // know which host the server redirected to before trusting hrefs.
    try { Object.defineProperty(out, "url", { value: current }); } catch { /* read-only in some runtimes */ }
    return out;
  }
  throw new Error("Calendar URL redirected too many times.");
}

/** Wrap a fetch so every call goes through the SSRF guard. Used by the
 *  ICS/CalDAV adapters, whose URLs are user-supplied. */
export function guardedCalendarFetch(fetchFn: typeof fetch = fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    safeCalendarFetch(String(input), init ?? {}, { fetchFn })) as typeof fetch;
}
