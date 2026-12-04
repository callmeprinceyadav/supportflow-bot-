import type { RoleName } from "@supportflow/shared";

/** The verified caller: user, active organisation and role, always taken from the session (see middleware/auth.ts). */
export interface Scope { userId: string; organisationId: string; role: RoleName }
