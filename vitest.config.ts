// OneDocket test harness.
// The default vitest timeout (5s) is too tight for this suite on the
// shared VM (1.5 CPUs): registration hashes bcrypt cost-12 and the
// Postgres-backed suites run migrations in beforeAll. Tests that
// exceed 5s are timing out under parallel load, not failing — the
// same tests pass 31/31 with a longer timeout. 30s keeps a real
// hang visible while letting the suite run green on this hardware.
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  // The app resolves "@/*" to src/* (tsconfig paths); mirror it here
  // so component tests can import real UI files (Dec 10 UAT round).
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    testTimeout: 30_000,
  },
});
