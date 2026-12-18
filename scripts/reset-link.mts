// Break-glass for a server WITHOUT email: prints a one-time password-reset link for an existing account.
//   npx tsx --env-file=.env scripts/reset-link.mts person@example.com
// The link lets whoever holds it set a new password for that account, so give it ONLY to the verified owner (not over a public chat),
// and only when email is not available. It expires in 1 hour, works once, replaces any older link, and is recorded in the audit log
// (without the token). Needs shell access to the server's .env: the same trust level as the database itself.
import { createPrismaClient } from "@supportflow/db";
import { writeAudit } from "../apps/api/src/lib/audit.ts";
import { generateToken, hashToken } from "../apps/api/src/modules/auth/crypto.ts";

const email = process.argv[2]?.trim().toLowerCase();
const url = process.env.DATABASE_URL;
if (!email || !email.includes("@")) { console.error("usage: npx tsx --env-file=.env scripts/reset-link.mts person@example.com"); process.exit(2); }
if (!url) { console.error("DATABASE_URL is not set (run with --env-file=.env from the project folder)"); process.exit(2); }

const base = (process.env.PUBLIC_URL || (process.env.WEB_ORIGINS ?? "").split(",").map((s) => s.trim()).find((o) => o && !o.includes("127.0.0.1") && !o.includes("localhost")) || "http://127.0.0.1:3100").replace(/\/+$/, "");
const prisma = createPrismaClient(url);
try {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) { console.error("No account with that email."); process.exit(1); }
  if (/@guest\.invalid$/.test(email)) { console.error("That is a website-widget guest, not an account."); process.exit(1); }
  const token = generateToken();
  await prisma.$transaction(async (tx) => {
    await tx.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } });
    await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3600_000) } });
    await writeAudit(tx, { action: "user.password_reset_issued_by_operator", targetType: "user", targetId: user.id });
  });
  console.log(`\nOne-time reset link (valid 1 hour, works once):\n\n  ${base}/reset-password?token=${encodeURIComponent(token)}\n`);
} finally { await prisma.$disconnect(); }
