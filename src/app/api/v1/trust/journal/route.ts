// GET /api/v1/trust/journal?direction=receipt|disbursement
// Bearer key, scope trust:read. Cents as strings; scoped to the key
// creator's visible matters.
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listJournal } from "@/lib/services/trust-ledger";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "trust:read", async (db, auth) => {
    const url = new URL(req.url);
    const direction = url.searchParams.get("direction") === "disbursement" ? "disbursement" : "receipt";
    const rows = await listJournal(db, auth.actor, { direction });
    return NextResponse.json({
      direction,
      entries: rows.map((r) => ({
        id: r.id, valueDate: r.valueDate.toISOString().slice(0, 10),
        financialAccountId: r.financialAccountId, clientId: r.clientId, matterId: r.matterId,
        method: r.method, documentNumber: r.documentNumber,
        counterpartyName: r.counterpartyName, purposeCode: r.purposeCode,
        amountCents: r.amountCents.toString(),
        runningBalanceCents: r.runningBalanceCents.toString(),
        legacyIncomplete: r.legacyIncomplete,
      })),
    });
  });
}
