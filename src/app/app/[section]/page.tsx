// Placeholder for sections not built in Phase 4a. It says plainly what
// is not built and which phase builds it — never a mock presented as
// working.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { Button, Card } from "@/components/ui/primitives";

export const dynamic = "force-dynamic";

const SECTIONS: Record<string, { title: string; phase: string; blurb: string }> = {
  // Trust, Reports and Retainer are real pages in Phase 4c
  // (/app/trust, /app/reports, /app/retainer) — they no longer route here.
  "ai-assistant": { title: "AI Assistant", phase: "Phase 4d", blurb: "Document reading, drafting and date suggestions — lawyer confirms everything." },
  admin: { title: "Administration", phase: "a later phase", blurb: "Staff, roles and permissions, financial controls and compliance." },
  "my-cases": { title: "My Cases", phase: "Phase 4e", blurb: "The client portal — your cases in plain language." },
  "my-documents": { title: "My Documents", phase: "Phase 4e", blurb: "Documents your lawyer has shared with you." },
  messages: { title: "Messages", phase: "Phase 4e", blurb: "Messages with your lawyer." },
  "my-tasks": { title: "Tasks & Requests", phase: "Phase 4e", blurb: "Things your lawyer needs from you." },
  appointments: { title: "Appointments", phase: "Phase 4e", blurb: "Your court dates and meetings." },
  billing: { title: "Billing & Payments", phase: "Phase 4e", blurb: "Your invoices and payments." },
  profile: { title: "Profile", phase: "Phase 4e", blurb: "Your contact details and notification preferences." },
};

export default async function NotBuiltPage({ params }: { params: Promise<{ section: string }> }) {
  await requireSession();
  const { section } = await params;
  const info = SECTIONS[section];
  if (!info) notFound();
  return (
    <div>
      <h1>{info.title}</h1>
      <Card>
        <p className="text-[15px]">
          <strong>Not built yet — {info.phase}.</strong>
        </p>
        <p className="mt-2 text-[#5b6577]">{info.blurb}</p>
        <p className="mt-2 text-[#5b6577]">
          This page exists so the navigation shows where the section will live. Nothing here is a mock of the real
          feature.
        </p>
        <div className="mt-4">
          <Link href="/app">
            <Button variant="secondary">← Back to Home</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
