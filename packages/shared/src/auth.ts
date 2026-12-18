import { z } from "zod";
import { widgetSettingsSchema } from "./widget.ts";

export const roleSchema = z.enum(["ADMIN", "AGENT", "CUSTOMER"]);
export const staffRoleSchema = z.enum(["ADMIN", "AGENT"]);
/** Roles an administrator can assign. */
export type AssignableRole = z.infer<typeof roleSchema>;
/** Every role a session can hold. GUEST (anonymous website-widget visitor) is created only by the widget and can never be assigned or invited. */
export type RoleName = AssignableRole | "GUEST";

// Emails are normalised once, here, so "A@x.com" and "a@x.com" are the same account.
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
// Upper bound matters: hashing a 10 MB "password" would be a cheap denial-of-service.
export const passwordSchema = z.string().min(10, "Password must be at least 10 characters").max(128);
export const nameSchema = z.string().trim().min(1).max(100);
const tokenSchema = z.string().min(20).max(200);

export const registerOrganisationSchema = z.object({
  organisationName: z.string().trim().min(2).max(100),
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
});

export const registerCustomerSchema = z.object({
  organisationSlug: z.string().trim().toLowerCase().min(1).max(80),
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128), // no min-length rule on login: never reveal the policy to guessers
  organisationSlug: z.string().trim().toLowerCase().max(80).optional(),
});

export const switchOrganisationSchema = z.object({ organisationId: z.uuid() });

export const inviteMemberSchema = z.object({ email: emailSchema, role: staffRoleSchema });

export const acceptInvitationSchema = z.object({
  token: tokenSchema,
  // Only needed when the invited email has no account yet.
  name: nameSchema.optional(),
  password: passwordSchema.optional(),
});

export const updatePreferencesSchema = z.object({ emailNotifications: z.boolean() }).strict();
export const passwordResetRequestSchema = z.object({ email: emailSchema });
export const passwordResetConfirmSchema = z.object({ token: tokenSchema, password: passwordSchema });

export const updateMemberRoleSchema = z.object({ role: roleSchema });
/** Questions the admin suggests to customers on an empty chat (and after "hi"). Plain text; shown as clickable chips. */
export const starterQuestionsSchema = z.array(z.string().trim().min(5, "Each suggested question needs at least 5 characters").max(120, "Keep suggested questions under 120 characters")).max(6, "At most 6 suggested questions");
export const updateOrganisationSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  starterQuestions: starterQuestionsSchema.optional(),
  widget: widgetSettingsSchema.optional(),
}).refine((v) => v.name !== undefined || v.starterQuestions !== undefined || v.widget !== undefined, { message: "Nothing to update" });

export type RegisterOrganisationInput = z.infer<typeof registerOrganisationSchema>;
export type RegisterCustomerInput = z.infer<typeof registerCustomerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
