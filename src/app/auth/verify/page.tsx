// Email verification result page (+ "send a new link" when the token
// is used or expired). The token itself is never stored in plain text
// and never logged.
import Link from "next/link";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { verifyEmail } from "@/lib/services/registration";
import { Card, Button } from "@/components/ui/primitives";
import { SecurCaseLogo } from "@/components/ui/logo";
import { DbNotConnected } from "@/components/ui/db-not-connected";

export const dynamic = "force-dynamic";

export default async function VerifyPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const result = token ? await verifyEmail(getDb(), token) : { ok: false, error: "That link isn't valid. Ask for a new one." };
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#f6f7f9] px-4">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 text-center">
          <SecurCaseLogo className="justify-center" />
        </div>
        <Card>
          <h1 className="text-[24px]">{result.ok ? "Email verified" : "That link didn't work"}</h1>
          <p className="mt-2 text-[15px] text-[#5b6577]">
            {result.ok
              ? "Your email is verified. Sign in to continue."
              : `${result.error ?? "That link isn't valid."} Sign in and ask for a new link from your profile.`}
          </p>
          <div className="mt-4"><Link href="/auth/signin"><Button>Sign in</Button></Link></div>
        </Card>
      </div>
    </div>
  );
}
