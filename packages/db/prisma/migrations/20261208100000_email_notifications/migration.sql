-- Opt-out for "support replied" emails. Existing users keep getting them (default on).
ALTER TABLE "users" ADD COLUMN "emailNotifications" BOOLEAN NOT NULL DEFAULT true;
