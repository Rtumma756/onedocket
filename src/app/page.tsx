// SecurCase public homepage — rebuilt Dec 10, 2026 to the SecurCase
// hero reference (W6 pattern): sticky nav, badge + headline + dual CTA,
// floating feature cards around a laptop dashboard mockup, desk scene,
// trust bar. The laptop mockup renders the REAL dashboard pattern
// (sidebar + stat cards + My Matters list) with ILLUSTRATIVE demo
// figures, clearly labelled — never live firm data. The proof strip
// below shows STATIC DEMO figures (loadHomepageProof) — fixed
// illustrative numbers, clearly labelled. The public page never queries
// a firm's ledger. "Watch Demo" scrolls to the distinct live-demo
// section below the hero (#demo), which reuses the dashboard mockup
// and links to the live demo firm sign-in
// (tremblay@harbourlaw.example + demo password) — there is no video.
// "Get Started Free" carries the demo-firm registration link
// (/auth/register?firm=harbour-law) so a first-time visitor lands on
// a working form, never the bare invalid-link page.
import Link from "next/link";
import { loadHomepageProof } from "../lib/firm";
import { fmtMoneyWhole } from "../lib/utils";
import { Button, Card, Pill } from "../components/ui/primitives";
import { SecurCaseLogo, SecurCaseMark } from "../components/ui/logo";

export const dynamic = "force-dynamic";

const FEATURE_CARDS = [
  { label: "Clients", sub: "(CRM)", icon: "M16 11a3.5 3.5 0 1 0-3.5-3.5A3.5 3.5 0 0 0 16 11Zm-7 9v-1.5a4.5 4.5 0 0 1 9 0V20Zm14 0v-1.5a4.5 4.5 0 0 0-3-4.2" },
  { label: "Matters", sub: "& Cases", icon: "M4 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" },
  { label: "Documents", sub: "& Sharing", icon: "M7 3h7l4 4v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm7 0v4h4" },
  { label: "Tasks &", sub: "Deadlines", icon: "M5 5h14v16H5zM5 10h14M9 3v4M15 3v4" },
  { label: "Compliance", sub: "& Filings", icon: "M12 3v18M5 7h14M7 7l-2.5 6a2.5 2.5 0 0 0 5 0L7 7Zm10 0-2.5 6a2.5 2.5 0 0 0 5 0L17 7Z" },
  { label: "Reports", sub: "& Insights", icon: "M5 20V10M12 20V4M19 20v-7" },
];

function FeatureIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-7 w-7 text-[#1d4ed8]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

function NavDropdown({ label, links }: { label: string; links: { href: string; label: string }[] }) {
  return (
    <details className="group relative">
      <summary className="cursor-pointer list-none text-sm text-[#1a2233] hover:text-[#1d4ed8] [&::-webkit-details-marker]:hidden">
        {label} <span aria-hidden="true">▾</span>
      </summary>
      <div className="absolute left-0 top-full z-50 mt-2 w-56 rounded-[12px] border border-[#d9dee6] bg-white p-2 shadow-[0_8px_24px_rgba(16,24,40,0.16)]">
        {links.map((l) => (
          <Link key={l.href} href={l.href} className="block rounded-[8px] px-3 py-2 text-sm text-[#1a2233] hover:bg-[#f2f4f7] hover:no-underline">
            {l.label}
          </Link>
        ))}
      </div>
    </details>
  );
}

// Desk scene — CSS/SVG only (law books, scales of justice, plant, mug
// with the SecurCase mark). No stock photos, no paid assets.
function DeskScene() {
  return (
    <svg viewBox="0 0 560 96" aria-hidden="true" className="h-auto w-full max-w-[560px]">
      {/* Law books */}
      <rect x="8" y="62" width="150" height="14" rx="2" fill="#1b2a4a" />
      <rect x="14" y="76" width="138" height="12" rx="2" fill="#dbe4f3" />
      <text x="84" y="73" textAnchor="middle" fontSize="10" fontWeight="700" fill="#ffffff" letterSpacing="2">LAW</text>
      {/* Scales of justice */}
      <g stroke="#5b6577" strokeWidth="2" strokeLinecap="round" fill="none">
        <path d="M250 30v44" />
        <path d="M232 34h36" />
        <path d="M232 34l-7 16M232 34l7 16M268 34l-7 16M268 34l7 16" />
        <path d="M238 82h24" />
      </g>
      <path d="M218 50h14l-7 6-7-6Z" fill="#8a94a6" />
      <path d="M268 50h14l-7 6-7-6Z" fill="#8a94a6" />
      {/* Plant */}
      <path d="M392 88V52" stroke="#177245" strokeWidth="3" strokeLinecap="round" />
      <ellipse cx="378" cy="46" rx="16" ry="8" fill="#22a06b" transform="rotate(-30 378 46)" />
      <ellipse cx="406" cy="46" rx="16" ry="8" fill="#2bb673" transform="rotate(30 406 46)" />
      <ellipse cx="392" cy="34" rx="14" ry="7" fill="#177245" />
      <rect x="378" y="84" width="28" height="12" rx="3" fill="#f2f4f7" stroke="#d9dee6" />
      {/* Mug with the SecurCase mark */}
      <rect x="470" y="52" width="44" height="38" rx="6" fill="#ffffff" stroke="#d9dee6" />
      <path d="M514 60a8 8 0 0 1 0 20" fill="none" stroke="#d9dee6" strokeWidth="3" />
      <path d="M492 58l6 2.5v5.5c0 4.5-2.7 7.4-6 8.7-3.3-1.3-6-4.2-6-8.7V60.5l6-2.5Z" fill="#1d4ed8" />
      <path d="M478 88h60" stroke="#d9dee6" strokeWidth="3" strokeLinecap="round" />
      {/* Pen */}
      <path d="M180 90h90" stroke="#1d4ed8" strokeWidth="3" strokeLinecap="round" />
      <path d="M270 90h12" stroke="#8a94a6" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

const MOCK_MATTERS = [
  { title: "Property Purchase", status: "In Progress", tone: "green" as const, progress: 72 },
  { title: "Employment Agreement", status: "Review", tone: "info" as const, progress: 48 },
  { title: "Litigation – Case #4587", status: "Hearing", tone: "amber" as const, progress: 86 },
];

// Laptop mockup — the real dashboard pattern (sidebar + stat cards +
// My Matters list) with ILLUSTRATIVE demo figures, clearly labelled.
// Shared by the hero and the distinct live-demo section below it.
function DashboardMockup() {
  return (
    <>
      <div className="overflow-hidden rounded-t-[16px] border border-[#1b2a4a] bg-[#1b2a4a] p-2 pb-0 shadow-[0_30px_70px_-24px_rgba(27,42,74,0.45)]">
        <div className="flex overflow-hidden rounded-t-[10px] bg-[#f6f7f9] text-left">
          <div className="hidden w-[150px] shrink-0 flex-col gap-0.5 bg-white p-3 sm:flex">
            <div className="mb-2 flex items-center gap-1.5 px-1">
              <SecurCaseMark className="h-5 w-5" />
              <span className="text-[13px] font-bold text-[#1b2a4a]">
                Secur<span className="text-[#1d4ed8]">Case</span>
              </span>
            </div>
            {["Dashboard", "Clients", "Matters", "Documents", "Calendar", "Tasks", "Billing", "Reports"].map(
              (item) => (
                <span
                  key={item}
                  className={`rounded-[6px] px-2 py-1.5 text-[12px] ${
                    item === "Dashboard" ? "bg-[#1d4ed8] font-semibold text-white" : "text-[#5b6577]"
                  }`}
                >
                  {item}
                </span>
              ),
            )}
          </div>
          <div className="min-w-0 flex-1 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-[16px]">Welcome back</h2>
              <span className="text-[12px] text-[#8a94a6]">Illustrative demo figures</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { n: "24", l: "Active Matters" },
                { n: "12", l: "Clients" },
                { n: "5", l: "Due Today" },
                { n: "3", l: "Upcoming" },
              ].map((s) => (
                <div key={s.l} className="rounded-[10px] border border-[#d9dee6] bg-white p-2.5">
                  <div className="text-[20px] font-bold leading-none text-[#1a2233]">{s.n}</div>
                  <div className="mt-1 text-[11px] leading-tight text-[#5b6577]">{s.l}</div>
                </div>
              ))}
            </div>
            <div className="mt-3 rounded-[10px] border border-[#d9dee6] bg-white p-3">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold">My Matters</span>
                <span className="text-[12px] text-[#1d4ed8]">View All →</span>
              </div>
              {MOCK_MATTERS.map((m) => (
                <div key={m.title} className="mt-2 flex items-center gap-2 border-t border-[#f2f4f7] pt-2 first:border-0 first:pt-0">
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{m.title}</span>
                  <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-[#eef1f6] sm:block">
                    <span className="block h-full rounded-full bg-[#22a06b]" style={{ width: `${m.progress}%` }} />
                  </span>
                  <Pill tone={m.tone}>{m.status}</Pill>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
      <div className="mx-auto h-3 w-[92%] rounded-b-[12px] bg-[#d9dee6]" />
      <div className="mx-auto h-1.5 w-[70%] rounded-b-[8px] bg-[#c3cad6]" />
    </>
  );
}

export default async function Homepage() {
  const proof = await loadHomepageProof();
  return (
    <div className="min-h-screen bg-white">
      <header className="sc-glass sticky top-0 z-40 flex items-center gap-6 border-b border-[#d9dee6]/70 px-4 py-3 shadow-[0_8px_30px_-18px_rgba(27,42,74,0.35)] sm:px-6">
        <SecurCaseLogo />
        <nav className="ml-2 hidden items-center gap-[22px] lg:flex" aria-label="Product">
          <NavDropdown
            label="Features"
            links={[
              { href: "#features", label: "What it does" },
              { href: "#lawyer", label: "For lawyers — 3 steps" },
              { href: "#security", label: "Security & confidentiality" },
            ]}
          />
          <NavDropdown
            label="Solutions"
            links={[
              { href: "#lawyer", label: "For law firms" },
              { href: "#client", label: "For clients" },
              { href: "#firm", label: "For firms — financial intelligence" },
            ]}
          />
          <Link href="#lawyer" className="text-sm text-[#1a2233]">For Law Firms</Link>
          <Link href="#pricing" className="text-sm text-[#1a2233]">Pricing</Link>
          <NavDropdown
            label="Resources"
            links={[
              { href: "#security", label: "Trust & validation (Beta)" },
              { href: "#demo", label: "Live demo firm" },
              { href: "#pricing", label: "Pricing & contact" },
            ]}
          />
        </nav>
        <span className="flex-1" />
        <Link href="/auth/signin" className="hidden sm:block">
          <span className="inline-flex h-10 min-h-[44px] items-center justify-center rounded-full border border-[#d9dee6] bg-white px-5 text-[15px] font-semibold text-[#1a2233] hover:bg-[#f2f4f7]">
            Log In
          </span>
        </Link>
        <Link href="/auth/register?firm=harbour-law">
          <Button>Get Started →</Button>
        </Link>
      </header>

      <main>
        {/* Hero */}
        <section className="sc-hero-bg overflow-hidden px-4 pb-12 pt-12 sm:px-6 lg:pb-16 lg:pt-20">
          <div className="mx-auto max-w-[1320px]">
            <div className="grid items-start gap-10 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
              <div className="pt-2">
                <Pill tone="info">Legal Operations Platform</Pill>
                <h1 className="mt-4 text-[42px] font-bold leading-[1.05] tracking-tight text-[#1b2a4a] sm:text-[58px] lg:text-[64px]">
                  Legal Matters
                  <br />
                  Made{" "}
                  <span className="relative inline-block text-[#1d4ed8]">
                    Simple.
                    <svg viewBox="0 0 220 14" aria-hidden="true" className="absolute -bottom-1 left-0 w-full">
                      <path d="M4 10 C 60 2, 160 2, 216 8" fill="none" stroke="#93c5fd" strokeWidth="5" strokeLinecap="round" />
                    </svg>
                  </span>
                </h1>
                <p className="mt-5 max-w-[440px] text-[17px] leading-relaxed text-[#5b6577]">
                  Manage every client, every matter and every deadline. All in one place.
                </p>
                <div className="mt-7 flex flex-wrap items-center gap-4">
                  <Link href="/auth/register?firm=harbour-law">
                    <Button>Get Started Free →</Button>
                  </Link>
                  <Link href="#demo">
                    <span className="inline-flex h-10 min-h-[44px] items-center justify-center gap-2 rounded-full border border-[#d9dee6] bg-white px-5 text-[15px] font-semibold text-[#1a2233] hover:bg-[#f2f4f7]">
                      <span aria-hidden="true" className="flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#1d4ed8] text-[10px] text-[#1d4ed8]">▶</span>
                      Watch Demo
                    </span>
                  </Link>
                </div>
                <p className="mt-4 max-w-[440px] text-[13px] text-[#5b6577]">
                  Try the live demo firm — sign in as{" "}
                  <span className="font-mono">tremblay@harbourlaw.example</span> with the demo password. No video —
                  the real product, with demo data.
                </p>
                <p className="mt-2 max-w-[440px] text-[13px] text-[#5b6577]">
                  Already have an account? <Link href="/auth/signin">Log in →</Link>
                </p>
              </div>

              {/* Demo dashboard mockup + floating feature cards.
                  The cards sit in normal flow ABOVE the laptop (staggered
                  row on desktop, grid on phone) — never absolute over it —
                  so they cannot cover the dashboard: heading, title and
                  all four stat tiles stay fully visible at any width.
                  At lg the row wraps to 2x3 (six 104px cards cannot fit
                  one row in the ~500px column); at xl it is one row. */}
              <div className="relative">
                <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:mb-3 lg:items-start xl:flex xl:gap-2">
                  {FEATURE_CARDS.map((f, i) => (
                    <div
                      key={f.label}
                      className={`sc-float flex flex-col items-center gap-1 rounded-[18px] border border-[#d9dee6]/80 bg-white/90 px-3 py-3 text-center shadow-[0_14px_34px_-14px_rgba(27,42,74,0.30)] xl:min-w-0 xl:flex-1 ${["lg:mt-0", "lg:mt-5", "lg:mt-1.5", "lg:mt-6", "lg:mt-3", "lg:mt-7"][i]} ${i % 2 ? "sc-float-slow" : ""}`}
                    >
                      <FeatureIcon d={f.icon} />
                      <span className="text-[13px] font-semibold leading-tight text-[#1a2233]">
                        {f.label}
                        <br />
                        {f.sub}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Laptop mockup — the real dashboard pattern, illustrative figures */}
                <div className="relative mx-auto mt-2 max-w-[640px]">
                  <DashboardMockup />
                </div>

                <div className="mt-2 flex justify-center">
                  <DeskScene />
                </div>
                <p className="mt-1 text-center text-[13px] text-[#5b6577]">
                  The dashboard above is an illustrative demo — the figures are examples, not live firm data.{" "}
                  <Link href="/auth/signin">Open the live demo firm →</Link>
                </p>
              </div>
            </div>

            {/* Trust bar */}
            <div className="mt-10 grid gap-6 border-t border-[#d9dee6] pt-6 sm:grid-cols-3">
              {[
                { icon: "M13 2 4 14h6l-1 8 9-12h-6l1-8Z", title: "Easy to Use", sub: "Get started in minutes" },
                { icon: "M12 2 20 5v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V5l8-3Zm-1.5 13.5 5-5-1.4-1.4-3.6 3.6-1.6-1.6-1.4 1.4 3 3Z", title: "Secure & Compliant", sub: "Protects your data and matters" },
                { icon: "M7 18a4 4 0 1 1 .6-7.97A5.5 5.5 0 0 1 18.3 12 3.5 3.5 0 0 1 17.5 18H7Z", title: "Built for Law Firms", sub: "A complete, end-to-end solution" },
              ].map((t) => (
                <div key={t.title} className="flex items-start gap-3">
                  <svg viewBox="0 0 24 24" aria-hidden="true" className="h-7 w-7 shrink-0 text-[#1d4ed8]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d={t.icon} />
                  </svg>
                  <div>
                    <div className="text-[15px] font-semibold text-[#1a2233]">{t.title}</div>
                    <div className="text-[13px] text-[#5b6577]">{t.sub}</div>
                  </div>
                </div>
              ))}
            </div>
            {/* Trust strip — restates the honesty labels already on this
                page (footer / security section); no new claims. */}
            <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-[16px] border border-[#d9dee6]/80 bg-white/75 px-4 py-3 text-[13px] text-[#5b6577] shadow-[0_10px_30px_-16px_rgba(27,42,74,0.28)]">
              <span className="inline-flex items-center gap-2"><Pill tone="amber">Beta</Pill></span>
              <span>Trust handling: high-level validation by Ana, Ontario lawyer</span>
              <span>One more review round pending</span>
              <span>Demo figures are illustrative examples, not live firm data</span>
              <span>Deadline rules are DEMO — not lawyer-verified</span>
            </div>
          </div>
        </section>

        {/* Live demo — a DISTINCT section below the hero. "Watch Demo"
            scrolls here (the page visibly moves down to it); the hero
            mockup above stays as the hero visual. No video — the real
            product with demo data; the caption links to the live demo
            firm sign-in. */}
        <section id="demo" className="mx-auto max-w-[1200px] scroll-mt-24 px-4 py-14 sm:px-6">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">Live demo</p>
          <h2 className="mt-2 text-[26px]">The real product — with demo data. No video.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            This is the dashboard a firm sees on sign-in: matters, clients, deadlines and billing from one record.
            Try it yourself — sign in as <span className="whitespace-nowrap font-mono">tremblay@harbourlaw.example</span>{" "}
            with the demo password.
          </p>
          <div className="relative mx-auto mt-8 max-w-[720px]">
            <DashboardMockup />
          </div>
          <p className="mt-4 text-center text-[13px] text-[#5b6577]">
            The dashboard above is an illustrative demo — the figures are examples, not live firm data.{" "}
            <Link href="/auth/signin">Open the live demo firm →</Link>
          </p>
        </section>

        {/* Demo ledger proof — static DEMO figures, never live firm data */}
        <section className="mx-auto max-w-[1200px] px-4 py-10 sm:px-6">
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-[12px] font-medium uppercase tracking-wide text-[#8a94a6]">
                  {proof.organizationName} · Demo firm — illustrative figures
                </div>
                <h2 className="mt-1">What the ledger says today</h2>
              </div>
              <Pill tone="teal">Trust — separate</Pill>
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              <div>
                <div className="text-[28px] font-bold leading-none">{fmtMoneyWhole(proof.totalWorkValue)}</div>
                <div className="mt-1 text-[13px] text-[#5b6577]">
                  Total work value · billed {fmtMoneyWhole(proof.billed)} + unbilled {fmtMoneyWhole(proof.unbilled)}
                </div>
              </div>
              <div>
                <div className="text-[28px] font-bold leading-none">{fmtMoneyWhole(proof.trust.balance)}</div>
                <div className="mt-1 text-[13px] text-[#5b6577]">
                  Trust balance · received {fmtMoneyWhole(proof.trust.received)} − used {fmtMoneyWhole(proof.trust.used)}
                </div>
              </div>
              <div>
                <div className="text-[28px] font-bold leading-none">{proof.utilization}%</div>
                <div className="mt-1 text-[13px] text-[#5b6577]">
                  Billable utilisation · {proof.matterCount} matters · collected {fmtMoneyWhole(proof.collected)} ·
                  outstanding {fmtMoneyWhole(proof.outstanding)}
                </div>
              </div>
            </div>
            <p className="mt-4 text-[13px] text-[#5b6577]">
              These figures are fixed demo examples from the demo firm — illustrative, not live data from any real
              firm. Inside the app, the same figures are calculated from the signed-in firm&apos;s own time entries,
              invoices, payments and trust ledger — never typed in.
            </p>
          </Card>
        </section>

        {/* What it does */}
        <section id="features" className="mx-auto max-w-[1200px] scroll-mt-24 px-4 py-10 sm:px-6">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">What SecurCase does</p>
          <h2 className="mt-2 text-[26px]">Three experiences. One matter record.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            Clients follow their case. Lawyers run the file. The firm sees the money. Everyone works from the same
            record — nothing is entered twice.
          </p>
          <div className="mt-7 grid gap-4 md:grid-cols-3">
            <Card>
              <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-[14px] bg-[#eef4ff]"><FeatureIcon d="M16 11a3.5 3.5 0 1 0-3.5-3.5A3.5 3.5 0 0 0 16 11Zm-7 9v-1.5a4.5 4.5 0 0 1 9 0V20Z" /></span>
              <h3>For clients</h3>
              <p className="text-[#5b6577]">
                Case progress in plain language, documents, messages, appointments and billing — without ever seeing
                internal notes or strategy.
              </p>
            </Card>
            <Card>
              <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-[14px] bg-[#eef4ff]"><FeatureIcon d="M4 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" /></span>
              <h3>For lawyers</h3>
              <p className="text-[#5b6577]">
                Matters, docketing, documents, time and billing in one flow. Every deadline shows its rule, version and
                calculation.
              </p>
            </Card>
            <Card>
              <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-[14px] bg-[#eef4ff]"><FeatureIcon d="M5 20V10M12 20V4M19 20v-7" /></span>
              <h3>For the firm</h3>
              <p className="text-[#5b6577]">
                Revenue, utilisation, WIP, trust and workload — calculated from real records, with drill-down to the
                entry.
              </p>
            </Card>
          </div>
        </section>

        {/* Lawyer experience — 3 steps */}
        <section id="lawyer" className="scroll-mt-24 border-y border-[#d9dee6] bg-[#f6f7f9] py-14">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">The lawyer experience</p>
            <h2 className="mt-2 text-[26px]">Open a matter in three steps. Then the system remembers everything.</h2>
            <div className="mt-7 grid gap-4 md:grid-cols-3">
              <Card>
                <div className="text-[28px] font-bold text-[#1d4ed8]">1</div>
                <h3>Who is this case for?</h3>
                <p className="text-[#5b6577]">Choose a client or add one. The conflict check runs before anything opens.</p>
              </Card>
              <Card>
                <div className="text-[28px] font-bold text-[#1d4ed8]">2</div>
                <h3>What type of case?</h3>
                <p className="text-[#5b6577]">Simple choices. The right deadlines, tasks and templates follow the type.</p>
              </Card>
              <Card>
                <div className="text-[28px] font-bold text-[#1d4ed8]">3</div>
                <h3>Review &amp; open</h3>
                <p className="text-[#5b6577]">A concise summary, the team assigned, and the next recommended action.</p>
              </Card>
            </div>
          </div>
        </section>

        {/* Client + firm */}
        <section id="client" className="mx-auto max-w-[1200px] scroll-mt-24 px-4 py-14 sm:px-6">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">The client experience</p>
          <h2 className="mt-2 text-[26px]">Your client always knows where their case stands.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            Progress, next steps, documents needing attention, messages and billing — in plain language.
          </p>
        </section>

        <section id="firm" className="scroll-mt-24 border-y border-[#d9dee6] bg-[#f6f7f9] py-14">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">
              Firm management &amp; financial intelligence
            </p>
            <h2 className="mt-2 text-[26px]">Every dollar traced. Every figure calculated, never typed.</h2>
            <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
              Trust is a ledger, not a field. Revenue, WIP, retainers and workload all derive from the same records.
            </p>
          </div>
        </section>

        <section className="mx-auto max-w-[1200px] px-4 py-14 sm:px-6">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">AI-powered workflows</p>
          <h2 className="mt-2 text-[26px]">AI that suggests. Lawyers who decide.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            AI reads documents, drafts updates and suggests dates and tasks. It never files, advises, finalises a
            deadline or touches money on its own. Every AI action is recorded and attributable.
          </p>
        </section>

        <section id="security" className="scroll-mt-24 border-y border-[#d9dee6] bg-[#f6f7f9] py-14">
          <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">Security &amp; confidentiality</p>
            <h2 className="mt-2 text-[26px]">Client data stays client data.</h2>
            <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
              Permissions at organisation, matter, document and financial levels — enforced in the system, not just
              hidden in the interface. Internal notes, drafts and privileged strategy never reach the client portal.
            </p>
            <p className="mt-4 max-w-[640px] text-[15px] text-[#5b6577]">
              <Pill tone="amber">Beta</Pill>{" "}
              Trust handling: high-level validation by Ana, Ontario lawyer. One more review round pending.
            </p>
          </div>
        </section>

        {/* Pricing */}
        <section id="pricing" className="mx-auto max-w-[1200px] scroll-mt-24 px-4 py-14 text-center sm:px-6">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">Pricing &amp; contact</p>
          <h2 className="mt-2 text-[26px]">Simple pricing for firms of every size.</h2>
          <p className="mx-auto mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            Pricing is set at launch. The product is free to review — no paid tiers, keys or services are used anywhere
            in it.
          </p>
          <div className="mt-7 grid gap-4 text-left md:grid-cols-3">
            <Card>
              <h3 className="text-center">Solo</h3>
              <div className="my-2 text-center text-[32px] font-bold">—</div>
              <p className="text-center text-[#5b6577]">One lawyer, full matter + docketing + billing.</p>
            </Card>
            <Card>
              <h3 className="text-center">Firm</h3>
              <div className="my-2 text-center text-[32px] font-bold">—</div>
              <p className="text-center text-[#5b6577]">Multi-user, permissions, trust accounting, BI.</p>
            </Card>
            <Card>
              <h3 className="text-center">Enterprise</h3>
              <div className="my-2 text-center text-[32px] font-bold">—</div>
              <p className="text-center text-[#5b6577]">Multi-firm, integrations, dedicated support.</p>
            </Card>
          </div>
          <div className="mt-8">
            <Link href="/auth/register?firm=harbour-law">
              <Button>Get Started Free</Button>
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#d9dee6] bg-white px-6 py-6 text-center text-[13px] text-[#5b6577]">
        SecurCase® <Pill tone="amber">Beta</Pill> — Legal Matters Made Simple. · Demo figures are illustrative
        examples, not live firm data. Deadline rules are DEMO — not lawyer-verified. Trust handling: high-level
        validation by Ana, Ontario lawyer; one more review round pending. Not legal advice.
      </footer>
    </div>
  );
}
