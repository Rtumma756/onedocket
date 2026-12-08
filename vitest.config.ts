// OneDocket test harness.
// The default vitest timeout (5s) is too tight for this suite on the
// shared VM (1.5 CPUs): registration hashes bcrypt cost-12 and the
// Postgres-backed suites run migrations in beforeAll. Tests that
// exceed 5s are timing out under parallel load, not failing — the
// same tests pass 31/31 with a longer timeout. 30s keeps a real
// hang visible while letting the suite run green on this hardware.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 30_000,
  },
});
