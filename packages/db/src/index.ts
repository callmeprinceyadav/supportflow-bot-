import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/client/client.ts";

export * from "./generated/client/client.ts";

/**
 * Prisma 7 talks to Postgres through a driver adapter (node-postgres here).
 * One client per process: it owns a connection pool.
 */
export function createPrismaClient(connectionString: string): PrismaClient {
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}
