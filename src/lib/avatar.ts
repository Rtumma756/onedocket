// SecurCase — avatars.
//
// Avatars are COMPUTED, never stored: there is no photo column on User
// (Dec 7, 2026 recovery — a shipped avatarUrl column without its
// migration on the hosted DB broke every user query and sign-in). Demo
// users get a free DiceBear illustrated avatar
// (https://api.dicebear.com — no key, no account, deterministic per
// name). The DiceBear avatar is the DEFAULT, seeded by the person's
// display name. Only when the image itself fails to load — or there is
// no name/email at all — does the deterministic initials circle show,
// so a blank circle is never rendered. No paid service, no FLUX
// credits, no photos of real people for the fictional demo users.
export function dicebearAvatarUrl(name: string): string {
  return `https://api.dicebear.com/9.x/avataaars/svg?seed=${encodeURIComponent(name)}`;
}

/** Local-part of an email ("p.nair" from "p.nair@harbourlaw.example"). */
function emailLocalPart(email?: string | null): string {
  const e = (email ?? "").trim();
  if (!e) return "";
  const at = e.indexOf("@");
  return (at >= 0 ? e.slice(0, at) : e).trim();
}

/** Display name for seeding / labelling: the name when present, else the
 *  email local-part, else "". Never throws on null/empty input. */
export function displayNameFor(name?: string | null, email?: string | null): string {
  const n = (name ?? "").trim();
  if (n) return n;
  return emailLocalPart(email);
}

/** Initials for the last-resort fallback circle: from the name when
 *  present, else derived from the email local-part ("p.nair" -> "PN",
 *  "whitfield" -> "WH"), else "?" — something must always show. */
export function initialsForPerson(name?: string | null, email?: string | null): string {
  const n = (name ?? "").trim();
  if (n) return initialsFor(n);
  const local = emailLocalPart(email);
  if (!local) return "?";
  return initialsFor(local.replace(/[._\-+]+/g, " "));
}

/** The <img> src an Avatar should use: the free DiceBear illustrated
 *  avatar seeded by display name — so an avatar renders even though
 *  the DB stores no photo. Null only when there is no name and no
 *  email at all, in which case the caller renders the "?" initials
 *  circle. */
export function avatarSrcFor(
  name?: string | null,
  email?: string | null,
): string | null {
  const display = displayNameFor(name, email);
  if (!display) return null;
  return dicebearAvatarUrl(display);
}

/** Initials from a display name: "A. Whitfield" -> "AW", "J. Patel" -> "JP". */
export function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  const first = parts[0].replace(/[^A-Za-z]/g, "");
  const last = parts[parts.length - 1].replace(/[^A-Za-z]/g, "");
  return `${(first[0] ?? parts[0][0] ?? "?").toUpperCase()}${(last[0] ?? "?").toUpperCase()}`;
}

// Muted design-system tones for the initials fallback — deterministic
// per name so the same person always gets the same colour.
const INITIALS_PALETTE = ["#1b2a4a", "#1d4ed8", "#0f766e", "#177245", "#8a5a00", "#3d4b63"] as const;

export function initialsColorFor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return INITIALS_PALETTE[hash % INITIALS_PALETTE.length];
}
