// SecurCase app-shell navigation (client) — active item gets the blue
// pill from the dashboard mockup; permission filtering stays server-side
// in app/layout.tsx, which passes the already-filtered list in.
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

export interface AppNavItem {
  href: string;
  label: string;
  icon: string;
}

export function AppNav({ items, orientation }: { items: AppNavItem[]; orientation: "side" | "bottom" }) {
  const pathname = usePathname();
  if (orientation === "bottom") {
    return (
      <>
        {items.slice(0, 5).map((item) => {
          const active = pathname === item.href || (item.href !== "/app" && pathname.startsWith(item.href));
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex flex-col items-center gap-0.5 px-2 py-1 text-[11px] hover:no-underline",
                active ? "font-semibold text-[#1d4ed8]" : "text-[#5b6577]",
              )}
            >
              <span className="text-[16px] leading-none">{item.icon}</span>
              {item.label}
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
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-full px-3 py-2 text-sm hover:no-underline",
              active ? "bg-[#1d4ed8] font-semibold text-white" : "text-[#1a2233] hover:bg-[#f2f4f7]",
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
