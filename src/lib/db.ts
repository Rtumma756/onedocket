// OneDocket database client — lazy, so the Next.js build succeeds with
// NO database attached (Vercel Hobby deploy has no DATABASE_URL).
// Pages that need the database call getDb() inside the request handler
// (with `export const dynamic = "force-dynamic"`) and render a plain
// "database not connected" state when it throws — they never fake data
// and never crash the build.
import { PrismaClient } from "@prisma/client";

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super("DATABASE_URL is not set — no database is connected.");
    this.name = "DatabaseNotConfiguredError";
  }
}

let client: PrismaClient | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function getDb(): PrismaClient {
  if (!process.env.DATABASE_URL) throw new DatabaseNotConfiguredError();
  if (!client) {
    client = new PrismaClient({
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });
  }
  return client;
}
