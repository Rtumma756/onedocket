// GET /app/trust/export?type=receipts|disbursements|client|cash|
// transfers|general-receipts|general-disbursements|fees|referral
// Session-authenticated CSV production for journals/client ledger
// (CSV + print stylesheet; PDF package is Slice 4).
// Firm-only: trust.export permission, never external clients.
import { requireSignedInOrNull } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { PermissionDeniedError } from "@/lib/permissions";
import { ValidationError } from "@/lib/access";
import {
  cashBookToCsv, clientLedgerToCsv, feesBookToCsv, generalJournalToCsv, journalToCsv,
  listCashBook, listClientLedger, listFeesBook, listGeneralJournal, listJournal,
  listReferralFees, listTransfers, referralFeesToCsv, requireTrustExport, transfersToCsv,
} from "@/lib/services/trust-ledger";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const ctx = await requireSignedInOrNull();
  if (!ctx || ctx.mfaPending) return new Response("Sign in required.", { status: 401 });
  if (!isDatabaseConfigured()) return new Response("Database not connected.", { status: 503 });
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const url = new URL(req.url);
  const type = url.searchParams.get("type") ?? "receipts";
  try {
    requireTrustExport(actor);
    const db = getDb();
    let csv: string;
    let filename: string;
    if (type === "client") {
      const clientId = url.searchParams.get("clientId");
      if (!clientId) return new Response("clientId is required.", { status: 400 });
      const ledger = await listClientLedger(db, actor, clientId);
      csv = clientLedgerToCsv(ledger);
      filename = "client-trust-ledger.csv";
    } else if (type === "receipts" || type === "disbursements") {
      const direction = type === "receipts" ? "receipt" : "disbursement";
      const rows = await listJournal(db, actor, { direction });
      csv = journalToCsv(rows, direction);
      filename = `trust-${type}-journal.csv`;
    } else if (type === "cash") {
      csv = cashBookToCsv(await listCashBook(db, actor));
      filename = "cash-book.csv";
    } else if (type === "transfers") {
      csv = transfersToCsv(await listTransfers(db, actor));
      filename = "trust-transfer-journal.csv";
    } else if (type === "general-receipts" || type === "general-disbursements") {
      const direction = type === "general-receipts" ? "receipt" : "disbursement";
      csv = generalJournalToCsv(await listGeneralJournal(db, actor, { direction }), direction);
      filename = `${type}-journal.csv`;
    } else if (type === "fees") {
      csv = feesBookToCsv(await listFeesBook(db, actor));
      filename = "fees-book.csv";
    } else if (type === "referral") {
      csv = referralFeesToCsv(await listReferralFees(db, actor));
      filename = "referral-fee-journal.csv";
    } else {
      return new Response("Unknown export type.", { status: 400 });
    }
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (e) {
    if (e instanceof PermissionDeniedError) return new Response(e.reason, { status: 403 });
    if (e instanceof ValidationError) return new Response(e.message, { status: 400 });
    throw e;
  }
}
