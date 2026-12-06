// Homepage proof guard — the public homepage shows STATIC DEMO figures
// (DEMO_HOMEPAGE_PROOF), never live firm data (QA Bug 4, Phase 4a fix
// round). These tests pin the constants to the canonical seed's
// reconciliation figures so the demo strip can never silently drift
// from the seed it claims to illustrate, and prove loadHomepageProof
// returns them without touching the database.
import { describe, it, expect } from "vitest";
import { EXPECTED_SEED } from "../prisma/seed-data";
import { DEMO_HOMEPAGE_PROOF, loadHomepageProof } from "../src/lib/firm";

describe("public homepage proof — static DEMO constants, no live data", () => {
  it("DEMO constants match the canonical seed reconciliation figures", () => {
    expect(DEMO_HOMEPAGE_PROOF.billed).toBe(EXPECTED_SEED.billed);
    expect(DEMO_HOMEPAGE_PROOF.unbilled).toBe(EXPECTED_SEED.unbilled);
    expect(DEMO_HOMEPAGE_PROOF.totalWorkValue).toBe(EXPECTED_SEED.totalWorkValue);
    expect(DEMO_HOMEPAGE_PROOF.collected).toBe(EXPECTED_SEED.collected);
    expect(DEMO_HOMEPAGE_PROOF.outstanding).toBe(EXPECTED_SEED.outstanding);
    expect(DEMO_HOMEPAGE_PROOF.invoiced).toBe(EXPECTED_SEED.invoiced);
    expect(DEMO_HOMEPAGE_PROOF.trust.received).toBe(EXPECTED_SEED.trustReceived);
    expect(DEMO_HOMEPAGE_PROOF.trust.used).toBe(EXPECTED_SEED.trustUsed);
    expect(DEMO_HOMEPAGE_PROOF.trust.balance).toBe(EXPECTED_SEED.trustBalance);
    expect(DEMO_HOMEPAGE_PROOF.recordedHours).toBe(EXPECTED_SEED.recordedHours);
    expect(DEMO_HOMEPAGE_PROOF.nonBillHours).toBe(EXPECTED_SEED.nonBillHours);
    expect(DEMO_HOMEPAGE_PROOF.totalHours).toBe(EXPECTED_SEED.totalHours);
    expect(DEMO_HOMEPAGE_PROOF.utilization).toBe(EXPECTED_SEED.utilization);
    expect(DEMO_HOMEPAGE_PROOF.matterCount).toBe(EXPECTED_SEED.matters);
    expect(DEMO_HOMEPAGE_PROOF.billed + DEMO_HOMEPAGE_PROOF.unbilled).toBe(DEMO_HOMEPAGE_PROOF.totalWorkValue);
    expect(DEMO_HOMEPAGE_PROOF.collected + DEMO_HOMEPAGE_PROOF.outstanding).toBe(DEMO_HOMEPAGE_PROOF.invoiced);
    expect(DEMO_HOMEPAGE_PROOF.trust.received - DEMO_HOMEPAGE_PROOF.trust.used).toBe(DEMO_HOMEPAGE_PROOF.trust.balance);
  });

  it("loadHomepageProof returns the DEMO constants with no database configured", async () => {
    // DATABASE_URL is unset in the unit-test process (the db tests are
    // the only ones that set TEST_DATABASE_URL); the proof must not
    // need a database at all.
    const proof = await loadHomepageProof();
    expect(proof).toEqual(DEMO_HOMEPAGE_PROOF);
  });
});
