// SecurCase Phase 1 Slice B — permission-safe global search.
//
// Every group is scoped exactly like its list page:
//   - matters: visibleMattersWhere(actor) (org + assignment), matched
//     on title / reference / fileNumber / client name;
//   - clients: firm users with clients.read only, org-scoped — an
//     external role never searches the client list;
//   - documents: visible matters + actorCanSeeDocument (canSeeDocument
//     + G4 hard rule) per document, matched on name / classification /
//     exhibit reference, plus extracted text for text/* uploads
//     decoded at query time (capped; no search-index schema, no
//     external service — free tier).
// Cross-tenant results are impossible: every query carries the
// actor's organizationId (directly or through visibleMattersWhere).
//
// Snippets: only from non-internal documents the actor may see.
// Internal classifications (Internal note / Draft / Privileged
// strategy) are title-only for firm users and omitted entirely for
// external roles — content never leaks through a snippet.
import { visibleMattersWhere, type Actor, type Db } from "../access";
import { escapeLikePattern } from "../utils";
import { hasPermission } from "../permissions";
import {
  actorCanSeeDocument, isExternalActor, isInternalClassification, matterAccessMap,
} from "./documents";

export interface SearchMatterHit {
  id: string;
  title: string;
  reference: string;
  fileNumber: string | null;
  clientName: string;
  status: string;
}

export interface SearchClientHit {
  id: string;
  name: string;
  email: string | null;
  type: string;
}

export interface SearchDocumentHit {
  id: string;
  name: string;
  classification: string | null;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  exhibitRefs: string[];
  /** Text excerpt around the match; null for internal
   *  classifications and metadata-only matches. */
  snippet: string | null;
}

export interface GlobalSearchResults {
  query: string;
  matters: SearchMatterHit[];
  clients: SearchClientHit[];
  documents: SearchDocumentHit[];
}

const TEXT_SCAN_DOC_LIMIT = 200;
const TEXT_DECODE_CAP = 200_000;

export { escapeLikePattern } from "../utils";

function isTextLike(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false;
  return mimeType.startsWith("text/") || mimeType === "application/json";
}

function snippetAround(text: string, q: string): string | null {
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return null;
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + q.length + 80);
  const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${excerpt}${end < text.length ? "…" : ""}`;
}

export async function globalSearch(
  db: Db,
  actor: Actor,
  rawQuery: string,
  opts: { limit?: number } = {},
): Promise<GlobalSearchResults> {
  const q = rawQuery.trim().slice(0, 120);
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const empty: GlobalSearchResults = { query: q, matters: [], clients: [], documents: [] };
  if (q.length < 2) return empty;
  const contains = { contains: escapeLikePattern(q), mode: "insensitive" as const };

  const matters = await db.matter.findMany({
    where: {
      ...visibleMattersWhere(actor),
      OR: [
        { title: contains },
        { reference: contains },
        { fileNumber: contains },
        { client: { name: contains } },
      ],
    },
    select: {
      id: true, title: true, reference: true, fileNumber: true, status: true,
      client: { select: { name: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });

  const clients: SearchClientHit[] =
    !isExternalActor(actor) && hasPermission(actor.roles, "clients", "read")
      ? await db.client.findMany({
          where: {
            organizationId: actor.organizationId,
            OR: [{ name: contains }, { email: contains }],
          },
          select: { id: true, name: true, email: true, type: true },
          orderBy: { name: "asc" },
          take: limit,
        })
      : [];

  // Documents — metadata candidates.
  const docInclude = {
    matter: { select: { id: true, reference: true, title: true, responsibleLawyerId: true } },
    evidenceRecords: { select: { exhibitRef: true, indexedTerms: true } },
  } as const;
  const metadataDocs = await db.document.findMany({
    where: {
      matter: visibleMattersWhere(actor),
      OR: [
        { name: contains },
        { classification: contains },
        { evidenceRecords: { some: { exhibitRef: contains } } },
      ],
    },
    include: docInclude,
    orderBy: { updatedAt: "desc" },
    take: TEXT_SCAN_DOC_LIMIT,
  });

  // Documents — extracted-text candidates: latest text-like versions
  // in visible matters, decoded at query time (capped). Permission
  // filtering happens below, before any snippet is produced.
  const textVersions = await db.documentVersion.findMany({
    where: {
      mimeType: { startsWith: "text/" },
      // Quarantined content is never snippeted (Slice C screening).
      scanStatus: { in: ["clean", "legacy_unscanned"] },
      document: { matter: visibleMattersWhere(actor) },
    },
    select: { documentId: true, content: true, mimeType: true, version: true },
    orderBy: { uploadedAt: "desc" },
    take: TEXT_SCAN_DOC_LIMIT,
  });
  const textByDoc = new Map<string, string>();
  for (const v of textVersions) {
    if (!isTextLike(v.mimeType) || v.content == null || textByDoc.has(v.documentId)) continue;
    const text = Buffer.from(v.content).toString("utf8").slice(0, TEXT_DECODE_CAP);
    if (text.toLowerCase().includes(q.toLowerCase())) textByDoc.set(v.documentId, text);
  }
  const textDocIds = [...textByDoc.keys()].filter((id) => !metadataDocs.some((d) => d.id === id));
  const textDocs = textDocIds.length
    ? await db.document.findMany({
        where: { id: { in: textDocIds }, matter: visibleMattersWhere(actor) },
        include: docInclude,
      })
    : [];

  const candidates = [...metadataDocs, ...textDocs];
  const access = await matterAccessMap(db, actor, candidates.map((d) => d.matter));
  const documents: SearchDocumentHit[] = [];
  for (const doc of candidates) {
    const a = access.get(doc.matterId);
    if (!a || !actorCanSeeDocument(actor, doc, a)) continue;
    const internal = isInternalClassification(doc.classification);
    // Indexed-terms match counts as a metadata hit for firm users;
    // for external roles only on documents they may already see
    // (actorCanSeeDocument above), and never with a snippet.
    const exhibitRefs = doc.evidenceRecords
      .map((e) => e.exhibitRef)
      .filter((x): x is string => Boolean(x));
    const text = textByDoc.get(doc.id);
    documents.push({
      id: doc.id,
      name: doc.name,
      classification: doc.classification,
      matterId: doc.matterId,
      matterReference: doc.matter.reference,
      matterTitle: doc.matter.title,
      exhibitRefs,
      // Snippet suppression: internal classifications are title-only.
      snippet: internal || !text ? null : snippetAround(text, q),
    });
    if (documents.length >= limit) break;
  }

  return {
    query: q,
    matters: matters.map((m) => ({
      id: m.id, title: m.title, reference: m.reference,
      fileNumber: m.fileNumber, clientName: m.client.name, status: m.status,
    })),
    clients,
    documents,
  };
}
