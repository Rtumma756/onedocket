// OneDocket — plain-words 403 page (BUG-3, Phase 4c fix round).
// Next.js renders this when a server component calls `forbidden()`
// (see guardPage in src/lib/access.ts): a permission denial used to
// surface as a generic HTTP 500, which looked like the app was broken.
// This page says plainly that the user's role does not allow the page,
// and points them back — no stack trace, no leaked figures, no
// suggestion that anything is wrong with the app.
import Link from "next/link";
import { Button, Card } from "@/components/ui/primitives";

export default function Forbidden() {
  return (
    <div>
      <Card className="mx-auto mt-10 max-w-xl">
        <h1>You don&apos;t have access to this page</h1>
        <p className="mt-2 text-[15px] text-[#5b6577]">
          Your role in the firm does not allow this page. Nothing is broken — this part of OneDocket is
          only open to roles that need it for their work.
        </p>
        <p className="mt-2 text-[15px] text-[#5b6577]">
          If you think you should be able to open it, ask your firm administrator to check your role.
        </p>
        <div className="mt-4">
          <Link href="/app">
            <Button>← Back to Home</Button>
          </Link>
        </div>
      </Card>
    </div>
  );
}
