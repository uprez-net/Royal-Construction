import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";

// One small pool against Royal's production database (Neon), with the app's
// safety settings (lib/prisma.ts). Kept small, with no idle minimum: a held
// connection keeps Neon's compute awake and billed, and this service is quiet
// nearly all day. The app owns the schema and every migration; this service
// reads and writes only the owner-call tables it shares
// (prisma/schema.prisma is generated from the app's).

export function createPool(databaseUrl: string): Pool {
  return new Pool({
    application_name: "royal-owner-calls",
    connectionString: databaseUrl,
    connectionTimeoutMillis: 10_000,
    idle_in_transaction_session_timeout: 15_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    lock_timeout: 10_000,
    max: 5,
    maxLifetimeSeconds: 60 * 30,
    min: 0,
    query_timeout: 15_000,
    ssl: { rejectUnauthorized: true },
    statement_timeout: 15_000,
  });
}

export function createPrisma(pool: Pool): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg(pool), log: ["error"] });
}
