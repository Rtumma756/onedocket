import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // No build-time database access: pages that need the DB are dynamic and
  // render a plain "database not connected" state when DATABASE_URL is
  // absent (see src/lib/db.ts). Nothing in the build calls getDb().
  reactStrictMode: true,
};

export default nextConfig;
