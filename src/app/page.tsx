// OneDocket public homepage — W6 pattern from design-pack/01-homepage.html.
// Proof figures are COMPUTED from the seed ledger (loadHomepageProof),
// never hardcoded. When this deployment has no database attached, the
// proof strip says so plainly instead of showing fake figures.
import Link from "next/link";
import { loadHomepageProof } from "../lib/firm";
import { fmtMoneyWhole } from "../lib/utils";
import { Button, Card, Pill } from "../components/ui/primitives";

export const dynamic = "force-dynamic";

export default async function Homepage() {
  const proof = await loadHomepageProof();
  return (
    <div className="min-h-screen bg-[#f6f7f9]">
      <header className="sticky top-0 z-40 flex items-center gap-7 border-b border-[#d9dee6] bg-white/95 px-6 py-3.5">
        <Link href="/" className="text-[17px] font-bold text-[#1b2a4a] hover:no-underline">
          One<span className="text-[#1d4ed8]">Docket</span>
        </Link>
        <nav className="ml-2 hidden gap-[22px] text-sm text-[#5b6577] md:flex">
          <a href="#what">What it does</a>
          <a href="#lawyer">For lawyers</a>
          <a href="#client">For clients</a>
          <a href="#firm">For firms</a>
          <a href="#security">Security</a>
        </nav>
        <span className="flex-1" />
        <Link href="/auth/signin" className="text-[15px] font-medium">
          Sign in
        </Link>
        <Link href="/auth/signin">
          <Button>Book a Demo</Button>
        </Link>
      </header>

      <main>
        {/* Hero */}
        <section className="mx-auto max-w-[1080px] px-6 pb-14 pt-12">
          <div className="rounded-[12px] bg-[#1b2a4a] px-6 py-10 text-white sm:px-10">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#9db4e8]">
              Canadian legal practice management · Ontario first
            </p>
            <h1 className="mt-2 max-w-[640px] text-[32px] font-bold leading-[1.15]">One matter. Every side of the firm.</h1>
            <p className="mt-3 max-w-[640px] text-[17px] text-[#dbe4f3]">
              OneDocket runs the whole file — clients, docketing, documents, time, trust and firm intelligence — on one
              matter record. No re-typing. No switching systems.
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-4">
              <Link href="/auth/signin">
                <Button>Book a Demo</Button>
              </Link>
              <Link href="/auth/signin">
                <Button variant="secondary">Get Started</Button>
              </Link>
              <a href="#what" className="text-white">
                Explore the Platform →
              </a>
            </div>

            {/* Proof preview — computed from the ledger, or an honest not-connected state. */}
            <div className="mt-8 rounded-[8px] bg-white p-5 text-[#1a2233]">
              {proof ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-[12px] font-medium uppercase tracking-wide text-[#8a94a6]">
                        {proof.organizationName} · Demo firm
                      </div>
                      <h2 className="mt-1 text-[18px]">What the ledger says today</h2>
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
                        Trust balance · received {fmtMoneyWhole(proof.trust.received)} − used{" "}
                        {fmtMoneyWhole(proof.trust.used)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[28px] font-bold leading-none">{proof.utilization}%</div>
                      <div className="mt-1 text-[13px] text-[#5b6577]">
                        Billable utilisation · {proof.matterCount} matters · collected{" "}
                        {fmtMoneyWhole(proof.collected)} · outstanding {fmtMoneyWhole(proof.outstanding)}
                      </div>
                    </div>
                  </div>
                  <p className="mt-4 text-[13px] text-[#5b6577]">
                    Every figure above is calculated from the firm&apos;s time entries, invoices, payments and trust
                    ledger — never typed in.
                  </p>
                </>
              ) : (
                <>
                  <h2 className="text-[18px]">What the ledger says today</h2>
                  <p className="mt-2 text-[15px] text-[#5b6577]">
                    <strong>Database not connected.</strong> This deployment has no database attached, so no firm figures
                    can be shown. Connect a database and the proof figures here are calculated from its ledger — never
                    typed in, never faked.
                  </p>
                </>
              )}
            </div>
          </div>
        </section>

        {/* What it does */}
        <section id="what" className="mx-auto max-w-[1080px] px-6 py-14">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">What OneDocket does</p>
          <h2 className="mt-2 text-[26px]">Three experiences. One matter record.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            Clients follow their case. Lawyers run the file. The firm sees the money. Everyone works from the same
            record — nothing is entered twice.
          </p>
          <div className="mt-7 grid gap-4 md:grid-cols-3">
            <Card>
              <h3>For clients</h3>
              <p className="text-[#5b6577]">
                Case progress in plain language, documents, messages, appointments and billing — without ever seeing
                internal notes or strategy.
              </p>
            </Card>
            <Card>
              <h3>For lawyers</h3>
              <p className="text-[#5b6577]">
                Matters, docketing, documents, time and billing in one flow. Every deadline shows its rule, version and
                calculation.
              </p>
            </Card>
            <Card>
              <h3>For the firm</h3>
              <p className="text-[#5b6577]">
                Revenue, utilisation, WIP, trust and workload — calculated from real records, with drill-down to the
                entry.
              </p>
            </Card>
          </div>
        </section>

        {/* Lawyer experience — 3 steps */}
        <section id="lawyer" className="border-y border-[#d9dee6] bg-white py-14">
          <div className="mx-auto max-w-[1080px] px-6">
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
        <section id="client" className="mx-auto max-w-[1080px] px-6 py-14">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">The client experience</p>
          <h2 className="mt-2 text-[26px]">Your client always knows where their case stands.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            Progress, next steps, documents needing attention, messages and billing — in plain language.
          </p>
        </section>

        <section id="firm" className="border-y border-[#d9dee6] bg-white py-14">
          <div className="mx-auto max-w-[1080px] px-6">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">
              Firm management &amp; financial intelligence
            </p>
            <h2 className="mt-2 text-[26px]">Every dollar traced. Every figure calculated, never typed.</h2>
            <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
              Trust is a ledger, not a field. Revenue, WIP, retainers and workload all derive from the same records.
            </p>
          </div>
        </section>

        <section className="mx-auto max-w-[1080px] px-6 py-14">
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">AI-powered workflows</p>
          <h2 className="mt-2 text-[26px]">AI that suggests. Lawyers who decide.</h2>
          <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
            AI reads documents, drafts updates and suggests dates and tasks. It never files, advises, finalises a
            deadline or touches money on its own. Every AI action is recorded and attributable.
          </p>
        </section>

        <section id="security" className="border-y border-[#d9dee6] bg-white py-14">
          <div className="mx-auto max-w-[1080px] px-6">
            <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">Security &amp; confidentiality</p>
            <h2 className="mt-2 text-[26px]">Client data stays client data.</h2>
            <p className="mt-2 max-w-[640px] text-[17px] text-[#5b6577]">
              Permissions at organisation, matter, document and financial levels — enforced in the system, not just
              hidden in the interface. Internal notes, drafts and privileged strategy never reach the client portal.
            </p>
          </div>
        </section>

        {/* Pricing placeholder */}
        <section className="mx-auto max-w-[1080px] px-6 py-14 text-center">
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
            <Link href="/auth/signin">
              <Button>Book a Demo</Button>
            </Link>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#d9dee6] bg-white px-6 py-6 text-center text-[13px] text-[#5b6577]">
        OneDocket — One matter. Every side of the firm. · Demo figures are calculated from the demo ledger. Deadline
        rules are DEMO — not lawyer-verified. Not legal advice.
      </footer>
    </div>
  );
}
