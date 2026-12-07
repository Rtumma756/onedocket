import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // No build-time database access: pages that need the DB are dynamic and
  // render a plain "database not connected" state when DATABASE_URL is
  // absent (see src/lib/db.ts). Nothing in the build calls getDb().
  reactStrictMode: true,
  experimental: {
    // BUG-3 (Phase 4c fix round): `forbidden()` from next/navigation —
    // the plain-words 403 a denied user gets instead of a generic 500 —
    // is only available with this flag in Next.js 16. It also enables
    // `unauthorized()`, which this app does not use yet.
    authInterrupts: true,
  },
};

export default nextConfig;
