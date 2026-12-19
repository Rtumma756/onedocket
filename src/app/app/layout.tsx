// SecurCase app shell — collapsible left nav on desktop, bottom nav on
// mobile (DESIGN-SYSTEM.md §11). Navigation follows permission: items the
// signed-in user lacks permission for are hidden, never shown disabled.
// In Phase 4d, Home, Matters, Clients, Calendar, Docket, Documents,
// Tasks, Time & Billing, Trust & Retainers, Reports, Retainer and AI
// Assistant are real pages; in Phase 4e, My Cases, My Documents,
// Appointments, Billing and Retainer Balance are real portal pages for
// client-role users, and the proxy (src/proxy.ts) keeps those users off
// the firm pages; Administration is a real page (Dec 10) —
// Staff & roles, Firm profile, Audit log and Add a user, Firm Owner
// only. Nothing is presented as working before it is.
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/session";
import { hasPermission } from "@/lib/permissions";
import { SecurCaseLogo } from "@/components/ui/logo";
import { AppNav } from "@/components/ui/app-nav";
import { Pill } from "@/components/ui/primitives";

export const dynamic = "force-dynamic";

interface NavItem {
  href: string;
  label: string;
  icon: string;
  resource: string;
  action: string;
  // Short label for the mobile bottom nav only: five items share 390px,
  // so the full "My …" labels do not fit on one line and wrap/clip
  // (Dec 10 phone-overflow fix round). The desktop side nav keeps `label`.
  shortLabel?: string;
}

const FIRM_NAV: NavItem[] = [
  { href: "/app", label: "Home", icon: "⌂", resource: "matters", action: "read" },
  { href: "/app/matters", label: "Matters", icon: "▦", resource: "matters", action: "read" },
  { href: "/app/clients", label: "Clients", icon: "👥", resource: "clients", action: "read" },
  { href: "/app/calendar", label: "Calendar", icon: "▤", resource: "docket", action: "read" },
  { href: "/app/docket", label: "Docket", icon: "◷", resource: "docket", action: "read" },
  { href: "/app/documents", label: "Documents", icon: "▤", resource: "documents", action: "read" },
  { href: "/app/search", label: "Search", icon: "⌕", resource: "matters", action: "read" },
  { href: "/app/tasks", label: "Tasks", icon: "☑", resource: "docket", action: "read" },
  { href: "/app/time-billing", label: "Time & Billing", icon: "$", resource: "time", action: "read" },
  { href: "/app/trust", label: "Trust & Retainers", icon: "⚖", resource: "trust", action: "read" },
  { href: "/app/reports", label: "Reports", icon: "↗", resource: "reports", action: "read" },
  { href: "/app/ai-assistant", label: "AI Assistant", icon: "✦", resource: "matters", action: "read" },
  { href: "/app/conflicts", label: "Conflicts", icon: "⚖", resource: "intake", action: "read" },
  { href: "/app/admin", label: "Administration", icon: "⚙", resource: "admin", action: "read" },
];

const CLIENT_NAV: NavItem[] = [
  { href: "/app", label: "My Dashboard", shortLabel: "Dashboard", icon: "⌂", resource: "portal", action: "read" },
  { href: "/app/my-cases", label: "My Cases", shortLabel: "Cases", icon: "▦", resource: "matters", action: "read" },
  { href: "/app/my-documents", label: "My Documents", shortLabel: "Documents", icon: "▤", resource: "documents", action: "read" },
  { href: "/app/search", label: "Search", icon: "⌕", resource: "matters", action: "read" },
  { href: "/app/messages", label: "Messages", shortLabel: "Messages", icon: "✉", resource: "portal", action: "read" },
  { href: "/app/my-tasks", label: "Tasks & Requests", shortLabel: "Tasks", icon: "☑", resource: "portal", action: "read" },
  { href: "/app/appointments", label: "Appointments", shortLabel: "Appointments", icon: "▦", resource: "portal", action: "read" },
  { href: "/app/billing", label: "Billing & Payments", shortLabel: "Billing", icon: "$", resource: "invoices", action: "read" },
  { href: "/app/retainer", label: "Retainer Balance", shortLabel: "Retainer", icon: "⚖", resource: "trust", action: "read" },
  { href: "/app/profile", label: "Profile", shortLabel: "Profile", icon: "👤", resource: "portal", action: "read" },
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
    <div className="sc-ambient flex min-h-screen">
      {/* Left nav — desktop (≥840px). Collapsible via the menu button in the top bar. */}
      <nav
        aria-label={isClient ? "Client navigation" : "Firm navigation"}
        className="sc-glass sticky top-0 hidden h-screen w-[240px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-[#d9dee6]/70 px-3 py-4 min-[840px]:flex"
      >
        <div className="flex items-center gap-2 px-2 pb-3.5">
          <SecurCaseLogo href="/app" />
          <Pill tone="amber">Beta</Pill>
        </div>
        <AppNav items={nav} orientation="side" />
        <div className="mt-auto border-t border-[#d9dee6] px-2 pt-3 text-[12px] text-[#8a94a6]">
          {user.name} · {user.roles.join(", ")}
          <br />
          {user.email}
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar */}
        <header className="sc-glass sticky top-0 z-40 flex items-center gap-3 border-b border-[#d9dee6]/70 px-4 py-3 shadow-[0_8px_30px_-20px_rgba(27,42,74,0.35)] sm:px-6">
          <span className="min-[840px]:hidden">
            <SecurCaseLogo href="/app" />
          </span>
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

        <main className="fade-in min-w-0 flex-1 px-4 py-6 pb-24 sm:px-6 min-[840px]:pb-6">
          <div className="mx-auto w-full max-w-[1280px]">{children}</div>
        </main>
      </div>

      {/* Bottom nav — mobile (<840px): frequent areas only. */}
      <nav
        aria-label="Mobile navigation"
        className="sc-glass fixed inset-x-0 bottom-0 z-40 flex justify-around border-t border-[#d9dee6]/70 px-1 py-1.5 pb-[calc(6px+env(safe-area-inset-bottom))] shadow-[0_-10px_30px_-18px_rgba(27,42,74,0.35)] min-[840px]:hidden"
      >
        <AppNav items={nav} orientation="bottom" />
      </nav>
    </div>
  );
}
