// OneDocket Avatar — client component (needs onError state).
//
// Rendering order, never a blank circle:
//   1. The free DiceBear illustrated avatar, seeded by the person's
//      display name (computed, never stored — there is no photo
//      column on User).
//   2. If the <img> fails to load, hide it and show the deterministic
//      initials circle instead. A URL that has failed once is never
//      retried (no error loop).
//   3. If there is no name and no email at all, the initials circle
//      still renders with "?" — something always shows.
"use client";
import { useState } from "react";
import { avatarSrcFor, displayNameFor, initialsColorFor, initialsForPerson } from "../../lib/avatar";

export function Avatar({
  name,
  email,
  size = 40,
}: {
  name?: string | null;
  email?: string | null;
  size?: number;
}) {
  const displayName = displayNameFor(name, email);
  const src = avatarSrcFor(name, email);
  // The URL that has already failed to load, if any. Kept as the URL
  // (not a boolean) so a different name for the same slot still gets
  // its own attempt, while a failed URL is never retried.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImg = src !== null && src !== failedSrc;

  if (!showImg) {
    const initials = initialsForPerson(name, email);
    const label = displayName || "Unknown user";
    return (
      <span
        aria-label={label}
        className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white"
        style={{
          width: size,
          height: size,
          backgroundColor: initialsColorFor(displayName || "?"),
          fontSize: Math.max(12, Math.round(size * 0.36)),
        }}
      >
        {initials}
      </span>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={`Profile photo of ${displayName}`}
      width={size}
      height={size}
      className="shrink-0 rounded-full object-cover"
      style={{ width: size, height: size }}
      onError={() => setFailedSrc(src)}
    />
  );
}
