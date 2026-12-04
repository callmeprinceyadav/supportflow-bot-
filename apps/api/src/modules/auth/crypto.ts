import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

/** 256 bits from the OS CSPRNG, URL-safe. Used for session cookies, invitation and reset tokens. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Only the SHA-256 of a token is stored. If the database or Redis leaks, the
 * stored values cannot be replayed as cookies. (A fast hash is fine here because
 * the input is 256 random bits, not a guessable human password.)
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// argon2id with the library defaults (m=19 MiB, t=2, p=1 = OWASP minimum recommendation).
export const hashPassword = (password: string): Promise<string> => hash(password);

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false; // malformed hash => treat as mismatch
  }
}

// Verified when the email doesn't exist, so "unknown email" and "wrong password"
// take the same time and can't be told apart by timing.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword("not-a-real-password");
  await verifyPassword(await dummyHash, password);
}
