import path from "node:path";
import { defineConfig } from "prisma/config";
import dotenv from "dotenv";

// Load the monorepo-root .env (Prisma CLI no longer does this automatically in v7).
dotenv.config({ path: path.resolve(import.meta.dirname, "../../.env"), quiet: true });

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: process.env.DATABASE_URL ?? "" },
});
