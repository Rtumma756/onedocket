// Administration sub-navigation — W5 settings pattern (tabbed
// categories, one section per tab). Firm Owner only; the pages
// themselves enforce the gate, this is navigation only.
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/app/admin", label: "Staff & roles" },
  { href: "/app/admin/firm", label: "Firm profile" },
  { href: "/app/admin/audit", label: "Audit log" },
  { href: "/app/admin/invite", label: "Add a user" },
  { href: "/app/admin/api", label: "API & webhooks" },
  { href: "/app/admin/holds", label: "Legal holds & quarantine" },
  { href: "/app/admin/export", label: "Export & backup" },
];

export function AdminTabs() {
  const pathname = usePathname();
  return (
    <nav aria-label="Administration sections" className="mb-6 flex flex-wrap gap-2">
      {TABS.map((t) => {
        const active = pathname === t.href;
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded-full bg-[#1a2233] px-3.5 py-1.5 text-[13px] font-semibold text-white"
                : "rounded-full border border-[#d9dee6] bg-white px-3.5 py-1.5 text-[13px] font-medium text-[#1a2233] hover:bg-[#f2f4f7]"
            }
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
