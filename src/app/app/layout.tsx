// OneDocket app shell — collapsible left nav on desktop, bottom nav on
// mobile (DESIGN-SYSTEM.md §11). Navigation follows permission: items the
// signed-in user lacks permission for are hidden, never shown disabled.
// In Phase 4d, Home, Matters, Clients, Calendar, Docket, Documents,
// Tasks, Time & Billing, Trust & Retainers, Reports, Retainer and AI
// Assistant are real pages; in Phase 4e, My Cases, My Documents,
// Appointments, Billing and Retainer Balance are real portal pages for
// client-role users, and the proxy (src/proxy.ts) keeps those users off
// the firm pages; Administration still says plainly
// "Not built yet". Nothing is presented as working before it is.
import Link from "next/link";
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/session";
import { hasPermission } from "@/lib/permissions";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

interface NavItem {
  href: string;
  label: string;
  icon: string;
  resource: string;
  action: string;
}

const FIRM_NAV: NavItem[] = [
  { href: "/app", label: "Home", icon: "⌂", resource: "matters", action: "read" },
  { href: "/app/matters", label: "Matters", icon: "▦", resource: "matters", action: "read" },
  { href: "/app/clients", label: "Clients", icon: "👥", resource: "clients", action: "read" },
  { href: "/app/calendar", label: "Calendar", icon: "▤", resource: "docket", action: "read" },
  { href: "/app/docket", label: "Docket", icon: "◷", resource: "docket", action: "read" },
  { href: "/app/documents", label: "Documents", icon: "▤", resource: "documents", action: "read" },
  { href: "/app/tasks", label: "Tasks", icon: "☑", resource: "docket", action: "read" },
  { href: "/app/time-billing", label: "Time & Billing", icon: "$", resource: "time", action: "read" },
  { href: "/app/trust", label: "Trust & Retainers", icon: "⚖", resource: "trust", action: "read" },
  { href: "/app/reports", label: "Reports", icon: "↗", resource: "reports", action: "read" },
  { href: "/app/ai-assistant", label: "AI Assistant", icon: "✦", resource: "matters", action: "read" },
  { href: "/app/admin", label: "Administration", icon: "⚙", resource: "admin", action: "read" },
];

const CLIENT_NAV: NavItem[] = [
  { href: "/app", label: "My Dashboard", icon: "⌂", resource: "portal", action: "read" },
  { href: "/app/my-cases", label: "My Cases", icon: "▦", resource: "matters", action: "read" },
  { href: "/app/my-documents", label: "My Documents", icon: "▤", resource: "documents", action: "read" },
  { href: "/app/messages", label: "Messages", icon: "✉", resource: "portal", action: "read" },
  { href: "/app/my-tasks", label: "Tasks & Requests", icon: "☑", resource: "portal", action: "read" },
  { href: "/app/appointments", label: "Appointments", icon: "▦", resource: "portal", action: "read" },
  { href: "/app/billing", label: "Billing & Payments", icon: "$", resource: "invoices", action: "read" },
  { href: "/app/retainer", label: "Retainer Balance", icon: "⚖", resource: "trust", action: "read" },
  { href: "/app/profile", label: "Profile", icon: "👤", resource: "portal", action: "read" },
];

export default async function AppShell({ children }: { children: React.ReactNode }) {
  // requireSession() signals the MFA gates by throwing Next.js redirect()
  // (to /auth/mfa/setup or /auth/mfa). Do NOT catch it here: catching
  // swallows the redirect and the layout substitutes /auth/signin, so a
  // first sign-in loops back to sign-in and MFA enrolment is unreachable
  // by navigation (QA Bug 2, Phase 4a fix round). requireSession() itself
  // redirects to /auth/signin when there is truly no session.
  const ctx = await requireSession();
  const { user } = ctx;
  const isClient = user.roles.includes("External Client") || user.roles.includes("External Participant");
  const nav = (isClient ? CLIENT_NAV : FIRM_NAV).filter((item) => hasPermission(user.roles, item.resource, item.action));

  return (
    <div className="flex min-h-screen bg-[#f6f7f9]">
      {/* Left nav — desktop (≥840px). Collapsible via the menu button in the top bar. */}
      <nav
        aria-label={isClient ? "Client navigation" : "Firm navigation"}
        className="hidden w-[232px] shrink-0 flex-col gap-0.5 border-r border-[#d9dee6] bg-white px-3 py-4 min-[840px]:flex"
      >
        <div className="px-2 pb-3.5 text-[17px] font-bold text-[#1b2a4a]">
          One<span className="text-[#1d4ed8]">Docket</span>
        </div>
        {nav.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="flex items-center gap-2.5 rounded-[6px] px-2.5 py-2 text-sm text-[#1a2233] hover:bg-[#f2f4f7] hover:no-underline"
          >
            <span className="w-[18px] text-center">{item.icon}</span>
            {item.label}
          </Link>
        ))}
        <div className="mt-auto border-t border-[#d9dee6] px-2 pt-3 text-[12px] text-[#8a94a6]">
          {user.name} · {user.roles.join(", ")}
          <br />
          {user.email}
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar */}
        <header className="flex items-center gap-3 border-b border-[#d9dee6] bg-white px-4 py-3 sm:px-6">
          <Link href="/app" className="text-[17px] font-bold text-[#1b2a4a] hover:no-underline min-[840px]:hidden">
            One<span className="text-[#1d4ed8]">Docket</span>
          </Link>
          <span className="flex-1" />
          <span className="hidden text-[13px] text-[#5b6577] sm:block">
            {user.name} · {user.roles.join(", ")}
          </span>
          <form
            action={async () => {
              "use server";
              const { cookies } = await import("next/headers");
              const { SESSION_COOKIE, destroySession } = await import("@/lib/auth");
              const { getDb } = await import("@/lib/db");
              const jar = await cookies();
              const token = jar.get(SESSION_COOKIE)?.value;
              if (token) {
                try {
                  await destroySession(getDb(), token);
                } catch {
                  // No database — just clear the cookie.
                }
              }
              jar.set(SESSION_COOKIE, "", { expires: new Date(0), path: "/" });
              redirect("/auth/signin");
            }}
          >
            <button
              type="submit"
              className="rounded-[6px] border border-[#d9dee6] bg-white px-3 py-1.5 text-[13px] font-medium text-[#1a2233] hover:bg-[#f2f4f7]"
            >
              Sign out
            </button>
          </form>
        </header>

        <main className="fade-in min-w-0 flex-1 px-4 py-6 pb-24 sm:px-6 min-[840px]:pb-6">{children}</main>
      </div>

      {/* Bottom nav — mobile (<840px): frequent areas only. */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-40 flex justify-around border-t border-[#d9dee6] bg-white px-1 py-1.5 pb-[calc(6px+env(safe-area-inset-bottom))] min-[840px]:hidden"
      >
        {nav.slice(0, 5).map((item) => (
          <Link
            key={item.href}
            href={item.href}
            className="flex flex-col items-center gap-0.5 px-2 py-1 text-[11px] text-[#5b6577] hover:no-underline"
          >
            <span className="text-[16px] leading-none">{item.icon}</span>
            {item.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}
