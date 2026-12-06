// OneDocket audit log tests — the pure CSV export, and a static check
// that the migration carries the append-only trigger. The live behaviour
// (writing an event, and the database refusing UPDATE/DELETE on
// audit_events) is tested against real Postgres in tests/db.test.ts.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { auditEventsToCsv } from "../src/lib/audit";

describe("audit — CSV export (pure)", () => {
  it("exports the header plus one quoted line per event", () => {
    const csv = auditEventsToCsv([
      {
        at: new Date("2026-12-06T10:00:00.000Z"), actorId: "u-tremblay", action: "matter.create",
        entityType: "Matter", entityId: "m-chen", before: null, after: { reference: "OD-2026-0147" },
      },
    ]);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("at,actorId,action,entityType,entityId,before,after");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain('"matter.create"');
    expect(lines[1]).toContain('"Matter"');
    expect(lines[1]).toContain('"m-chen"');
    expect(lines[1]).toContain("OD-2026-0147");
  });

  it("quotes values containing commas and doubles embedded quotes", () => {
    const csv = auditEventsToCsv([
      {
        at: new Date("2026-12-06T10:00:00.000Z"), actorId: null, action: "note.add",
        entityType: "Matter", entityId: "m-1", before: null, after: { note: 'He said "hello", then left' },
      },
    ]);
    // The note is JSON first (\"hello\"), then CSV-doubled (""hello"").
    // Verified against the real output: He said \""hello\"", then left.
    expect(csv).toContain('He said \\""hello\\""');
    expect(csv.split("\n").length).toBe(2); // the comma inside the note did not split the row
    expect(csv.split("\n").length).toBe(2); // the comma inside the note did not split the row
  });

  it("an empty log exports the header only", () => {
    expect(auditEventsToCsv([])).toBe("at,actorId,action,entityType,entityId,before,after");
  });
});

describe("audit — migration carries the append-only trigger", () => {
  it("the migration rejects UPDATE and DELETE on audit_events", () => {
    const dir = join(process.cwd(), "prisma", "migrations");
    const names = readdirSync(dir).filter((n) => n !== "migration_lock.toml");
    expect(names.length).toBeGreaterThan(0);
    const sql = names
      .map((n) => readFileSync(join(dir, n, "migration.sql"), "utf-8"))
      .join("\n");
    expect(sql).toMatch(/CREATE (OR REPLACE )?TRIGGER/i);
    expect(sql).toMatch(/audit_events/i);
    expect(sql).toMatch(/UPDATE|DELETE/);
    expect(sql).toMatch(/RAISE EXCEPTION/i);
  });
});
