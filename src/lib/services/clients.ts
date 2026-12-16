// SecurCase Phase 4b — Clients service.
// Workflow: enquiry → conflict check → acceptance → onboarding →
// engagement → retainer → matter creation → team assignment.
// The conflict check is a GATE: no matter opens until the client's
// conflict check passes (enforced in services/matters.ts AND here by
// refusing to report a client as matter-ready until passed).
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import { requireOrgPermission, ValidationError, type Actor, type Db } from "../access";
import { escapeLikePattern } from "../utils";

export const CONFLICT_STATUSES = ["not_run", "passed", "conflict", "pending"] as const;

export interface CreateClientInput {
  type: "individual" | "business";
  name: string;
  email?: string;
  phone?: string;
}

export async function createClient(db: Db, actor: Actor, input: CreateClientInput) {
  requireOrgPermission(actor, "clients", "write");
  const name = input.name.trim();
  if (!name) throw new ValidationError("Enter the client's name.", { name: "Enter the client's name." });
  if (!["individual", "business"].includes(input.type)) {
    throw new ValidationError("Choose individual or business.", { type: "Choose individual or business." });
  }
  const client = await db.client.create({
    data: {
      organizationId: actor.organizationId,
      type: input.type,
      name,
      email: input.email?.trim() || null,
      phone: input.phone?.trim() || null,
      conflictCheckStatus: "not_run",
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "client.create", entityType: "Client", entityId: client.id,
    after: { name, type: input.type },
  });
  return client;
}

export async function updateClient(db: Db, actor: Actor, clientId: string, input: Partial<CreateClientInput>) {
  requireOrgPermission(actor, "clients", "write");
  const client = await db.client.findFirst({ where: { id: clientId, organizationId: actor.organizationId } });
  if (!client) throw new ValidationError("That client does not exist in your firm.");
  const name = (input.name ?? client.name).trim();
  if (!name) throw new ValidationError("Enter the client's name.", { name: "Enter the client's name." });
  const updated = await db.client.update({
    where: { id: client.id },
    data: {
      type: input.type ?? client.type,
      name,
      email: input.email !== undefined ? input.email.trim() || null : client.email,
      phone: input.phone !== undefined ? input.phone.trim() || null : client.phone,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "client.update", entityType: "Client", entityId: client.id,
    before: { name: client.name, type: client.type }, after: { name: updated.name, type: updated.type },
  });
  return updated;
}

export interface ConflictMatch {
  kind: "client" | "contact" | "matter";
  label: string;
  detail: string;
}

/**
 * Run the conflict check for a client: name search across the firm's
 * other clients, contacts and matters (the EasyLaw shape — a name
 * search, not a legal opinion). A match does NOT decide the conflict;
 * it flags it for a lawyer to review. Status:
 *   passed   — no matches found
 *   conflict — one or more matches found (matter creation stays blocked)
 *   pending  — reserved for a manual review state set by a lawyer
 */
export async function runConflictCheck(db: Db, actor: Actor, clientId: string): Promise<{ status: string; matches: ConflictMatch[] }> {
  requireOrgPermission(actor, "clients", "write");
  const client = await db.client.findFirst({
    where: { id: clientId, organizationId: actor.organizationId },
    include: { contacts: true },
  });
  if (!client) throw new ValidationError("That client does not exist in your firm.");
  const tokens = client.name.split(/\s+/).filter((t) => t.length >= 3);
  const matches: ConflictMatch[] = [];
  if (tokens.length) {
    const otherClients = await db.client.findMany({
      where: {
        organizationId: actor.organizationId, id: { not: client.id },
        OR: tokens.map((t) => ({ name: { contains: escapeLikePattern(t), mode: "insensitive" as Prisma.QueryMode } })),
      },
      take: 10,
    });
    for (const c of otherClients) {
      matches.push({ kind: "client", label: c.name, detail: `Existing ${c.type} client in the firm` });
    }
    const contacts = await db.contact.findMany({
      where: {
        client: { organizationId: actor.organizationId, id: { not: client.id } },
        OR: tokens.map((t) => ({ name: { contains: escapeLikePattern(t), mode: "insensitive" as Prisma.QueryMode } })),
      },
      take: 10,
    });
    for (const ct of contacts) {
      matches.push({ kind: "contact", label: ct.name, detail: `Contact (${ct.role ?? "related contact"}) on another client` });
    }
    // Matter titles need the FULL name to match (all tokens): a single
    // shared surname in a title ("Mehta v. Sharma" flagging every
    // Sharma) is noise, not a conflict signal. Client and contact
    // matches stay any-token — a shared surname there is worth a look.
    const matters = await db.matter.findMany({
      where: {
        organizationId: actor.organizationId, clientId: { not: client.id },
        AND: tokens.map((t) => ({ title: { contains: escapeLikePattern(t), mode: "insensitive" as Prisma.QueryMode } })),
      },
      take: 10,
    });
    for (const m of matters) {
      matches.push({ kind: "matter", label: `${m.reference} — ${m.title}`, detail: "Matter title mentions this name" });
    }
  }
  const status = matches.length ? "conflict" : "passed";
  await db.client.update({ where: { id: client.id }, data: { conflictCheckStatus: status, conflictCheckedAt: new Date() } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "client.conflict_check", entityType: "Client", entityId: client.id,
    // The matches are stored on the audit event so the client page can
    // show what the check found without a separate table.
    after: { status, matches: JSON.parse(JSON.stringify(matches)) },
  });
  return { status, matches };
}

/** A lawyer clears a flagged conflict after review (records the review). */
export async function clearConflictFlag(db: Db, actor: Actor, clientId: string): Promise<void> {
  // The lawyer check comes first: it is the meaningful denial for a
  // non-lawyer, even one who also lacks clients.write.
  if (!actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r))) {
    throw new ValidationError("Only a lawyer can clear a conflict flag after review.");
  }
  requireOrgPermission(actor, "clients", "write");
  const client = await db.client.findFirst({ where: { id: clientId, organizationId: actor.organizationId } });
  if (!client) throw new ValidationError("That client does not exist in your firm.");
  await db.client.update({ where: { id: client.id }, data: { conflictCheckStatus: "passed", conflictCheckedAt: new Date() } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "client.conflict_cleared", entityType: "Client", entityId: client.id,
    before: { status: client.conflictCheckStatus }, after: { status: "passed", note: "Cleared by a lawyer after review" },
  });
}

export async function addContact(db: Db, actor: Actor, clientId: string, input: { name: string; role?: string; email?: string; phone?: string }) {
  requireOrgPermission(actor, "clients", "write");
  const client = await db.client.findFirst({ where: { id: clientId, organizationId: actor.organizationId } });
  if (!client) throw new ValidationError("That client does not exist in your firm.");
  const name = input.name.trim();
  if (!name) throw new ValidationError("Enter the contact's name.", { name: "Enter the contact's name." });
  const contact = await db.contact.create({
    data: { clientId: client.id, name, role: input.role?.trim() || null, email: input.email?.trim() || null, phone: input.phone?.trim() || null },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "contact.create", entityType: "Contact", entityId: contact.id,
    after: { clientId: client.id, name, role: input.role ?? null },
  });
  return contact;
}

export async function deleteContact(db: Db, actor: Actor, contactId: string): Promise<void> {
  requireOrgPermission(actor, "clients", "write");
  const contact = await db.contact.findFirst({
    where: { id: contactId, client: { organizationId: actor.organizationId } },
  });
  if (!contact) throw new ValidationError("That contact does not exist in your firm.");
  await db.contact.delete({ where: { id: contact.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "contact.delete", entityType: "Contact", entityId: contact.id,
    before: { name: contact.name, clientId: contact.clientId },
  });
}
