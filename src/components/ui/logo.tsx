// SecurCase brand mark — shield with scales, in the reference hero's
// style (blue shield, white scales). "Case" is blue, with the ® mark.
// Used by the public header, the auth screens and the app shell so the
// wordmark is identical everywhere.
import Link from "next/link";
import { cn } from "../../lib/utils";

export function SecurCaseMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      className={cn("h-8 w-8 shrink-0", className)}
      role="img"
    >
      <path
        d="M16 1.5 28.5 5.8v9.1c0 7.8-5.4 12.9-12.5 15.1C8.9 27.8 3.5 22.7 3.5 14.9V5.8L16 1.5Z"
        fill="#1d4ed8"
      />
      <path
        d="M16 4.2 26 7.6v7.3c0 6.3-4.3 10.6-10 12.4-5.7-1.8-10-6.1-10-12.4V7.6L16 4.2Z"
        fill="#2563eb"
      />
      {/* Scales of justice — white, centred in the shield. */}
      <g stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" fill="none">
        <path d="M16 8.5v13" />
        <path d="M9.5 10.5h13" />
        <path d="M16 8.5 16 8.5" />
        <path d="M13 21.5h6" />
        <path d="M9.5 10.5 7 15.5" />
        <path d="M9.5 10.5 12 15.5" />
        <path d="M22.5 10.5 20 15.5" />
        <path d="M22.5 10.5 25 15.5" />
      </g>
      <path d="M6.2 15.5h6.6l-3.3 2.6-3.3-2.6Z" fill="#ffffff" />
      <path d="M19.2 15.5h6.6l-3.3 2.6-3.3-2.6Z" fill="#ffffff" />
      <circle cx="16" cy="8.5" r="1.3" fill="#ffffff" />
    </svg>
  );
}

export function SecurCaseWordmark({ className }: { className?: string }) {
  return (
    <span className={cn("font-bold text-[#1b2a4a]", className)}>
      Secur<span className="text-[#1d4ed8]">Case</span>
      <sup className="ml-0.5 text-[0.6em] font-semibold text-[#5b6577]">®</sup>
    </span>
  );
}

export function SecurCaseLogo({
  href = "/",
  className,
  markClassName,
}: {
  href?: string;
  className?: string;
  markClassName?: string;
}) {
  return (
    <Link href={href} className={cn("inline-flex items-center gap-2 hover:no-underline", className)}>
      <SecurCaseMark className={markClassName} />
      <SecurCaseWordmark className="text-[20px] leading-none" />
    </Link>
  );
}
