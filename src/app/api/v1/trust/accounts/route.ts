// GET /api/v1/trust/accounts — Bearer key, scope trust:read.
// Read-only; cents serialized as strings. No API write path for
// disbursements/authorization (spec section 7).
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listFinancialAccounts } from "@/lib/services/trust-ledger";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "trust:read", async (db, auth) => {
    const accounts = await listFinancialAccounts(db, auth.actor);
    return NextResponse.json({
      accounts: accounts.map((a) => ({
        id: a.id, kind: a.kind, institutionName: a.institutionName,
        accountDesignation: a.accountDesignation, accountNumberMasked: a.accountNumberMasked,
        currency: a.currency, status: a.status, interestDirection: a.interestDirection,
        balanceCents: a.balanceCents.toString(),
        reservedCents: a.reservedCents.toString(),
        availableCents: a.availableCents.toString(),
      })),
    });
  });
}
