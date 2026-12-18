// GET /api/v1/trust/client-ledger?clientId= — Bearer key, trust:read.
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { ApiError } from "@/lib/services/api-platform";
import { listClientLedger } from "@/lib/services/trust-ledger";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "trust:read", async (db, auth) => {
    const clientId = new URL(req.url).searchParams.get("clientId");
    if (!clientId) throw new ApiError(400, "missing_client", "clientId is required.");
    const ledger = await listClientLedger(db, auth.actor, clientId);
    return NextResponse.json({
      clientId: ledger.clientId,
      balanceCents: ledger.balanceCents.toString(),
      reservedCents: ledger.reservedCents.toString(),
      availableCents: ledger.availableCents.toString(),
      entries: ledger.rows.map((r) => ({
        id: r.id, valueDate: r.valueDate.toISOString().slice(0, 10),
        matterId: r.matterId, direction: r.direction, method: r.method,
        counterpartyName: r.counterpartyName, purposeCode: r.purposeCode,
        amountCents: r.amountCents.toString(),
        runningBalanceCents: r.runningBalanceCents.toString(),
        legacyIncomplete: r.legacyIncomplete,
      })),
    });
  });
}
