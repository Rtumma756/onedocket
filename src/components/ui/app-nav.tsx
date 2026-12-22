// SecurCase app-shell navigation (client) — active item gets the blue
// pill from the dashboard mockup; permission filtering stays server-side
// in app/layout.tsx, which passes the already-filtered list in.
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export interface AppNavItem {
  href: string;
  label: string;
  icon: string;
  // Short label for the mobile bottom nav (see app/layout.tsx). Falls back
  // to `label` when absent.
  shortLabel?: string;
}

export function AppNav({ items, orientation }: { items: AppNavItem[]; orientation: "side" | "bottom" }) {
  const pathname = usePathname();
  // Premium Batch 1: keep the active item visible — on phone/tablet the
  // nav can be scrolled away from the current section. Presentation
  // only; hrefs, labels and permission filtering are unchanged.
  const activeRef = useRef<HTMLAnchorElement | null>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest", inline: "center", behavior: "auto" });
  }, [pathname]);
  if (orientation === "bottom") {
    return (
      <>
        {items.slice(0, 5).map((item) => {
          const active = pathname === item.href || (item.href !== "/app" && pathname.startsWith(item.href));
          return (
            <Link
              key={item.href}
              ref={active ? activeRef : undefined}
              href={item.href}
              aria-current={active ? "page" : undefined}
              // flex-1 + min-w-0: the five items share the row exactly, so
              // the row can never run wider than the screen (Dec 10
              // phone-overflow fix: the old "My …" labels wrapped to two
              // lines and, on iOS, the overflowing fixed nav widened the
              // whole page — Sign out and body text ran off the right edge).
              // whitespace-nowrap keeps each short label on one line.
              className={cn(
                "flex min-h-[44px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 whitespace-nowrap px-2 py-1 text-[11px] hover:no-underline",
                active ? "font-semibold text-[#1d4ed8]" : "text-[#5b6577]",
              )}
            >
              <span className="text-[16px] leading-none">{item.icon}</span>
              {item.shortLabel ?? item.label}
            </Link>
          );
        })}
      </>
    );
  }
  return (
    <>
      {items.map((item) => {
        const active = pathname === item.href || (item.href !== "/app" && pathname.startsWith(item.href));
        return (
          <Link
            key={item.href}
            ref={active ? activeRef : undefined}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex min-h-[44px] items-center gap-2.5 rounded-full px-3 py-2 text-sm transition-colors duration-200 hover:no-underline",
              active ? "bg-[#1d4ed8] font-semibold text-white shadow-[0_8px_20px_-8px_rgba(29,78,216,0.65)]" : "text-[#1a2233] hover:bg-white/80",
            )}
          >
            <span className="w-[18px] text-center">{item.icon}</span>
            {item.label}
          </Link>
        );
      })}
    </>
  );
}
