/**
 * Team Validation Schemas
 */

import { z } from 'zod';

export const createTeamSchema = z.object({
    name: z.string().min(1).max(100).optional(),
});

export const updateTeamSchema = z.object({
    name: z.string().min(1).max(100).optional(),
    billingPlan: z.string().optional(),
    retentionTier: z.number().int().min(1).max(6).optional(),
    /**
     * Sliding inactivity window (days) for the pseudonymous visitor ledger. The
     * effective window is never shorter than the session retention; 0 disables the
     * extra window so visitor rows expire together with the last session scrub.
     */
    visitorIdentityRetentionDays: z.number().int().min(0).max(365).optional(),
    workspaceConfirmed: z.boolean().optional(),
});

export const addTeamMemberSchema = z.object({
    email: z.string().trim().email('Invalid email address'),
    role: z.enum(['admin', 'member', 'billing_admin']).default('member'),
});

export const updateTeamMemberSchema = z.object({
    userId: z.string().uuid('Invalid user ID'),
    // Ownership is never granted through member role updates.
    role: z.enum(['admin', 'member', 'billing_admin']),
});

export const removeTeamMemberSchema = z.object({
    userId: z.string().uuid('Invalid user ID'),
});

export const requestDeleteTeamOtpSchema = z.object({
    confirmText: z.string().min(1, 'Confirmation text is required'),
    acknowledgeBillingDowngrade: z.boolean().optional(),
});

export const deleteTeamSchema = z.object({
    confirmText: z.string().min(1, 'Confirmation text is required'),
    acknowledgeBillingDowngrade: z.boolean().optional(),
    otpCode: z
        .string()
        .length(10, 'OTP must be 10 characters')
        .regex(/^[A-Z0-9]+$/, 'OTP must be alphanumeric'),
});

export const teamIdParamSchema = z.object({
    teamId: z.string().uuid('Invalid team ID'),
});

export const invitationIdParamSchema = z.object({
    teamId: z.string().uuid('Invalid team ID'),
    invitationId: z.string().uuid('Invalid invitation ID'),
});

export const acceptInvitationSchema = z.object({
    token: z.string().min(32, 'Invalid invitation token'),
});

export type CreateTeamInput = z.infer<typeof createTeamSchema>;
export type UpdateTeamInput = z.infer<typeof updateTeamSchema>;
export type AddTeamMemberInput = z.infer<typeof addTeamMemberSchema>;
export type UpdateTeamMemberInput = z.infer<typeof updateTeamMemberSchema>;
export type RemoveTeamMemberInput = z.infer<typeof removeTeamMemberSchema>;
export type RequestDeleteTeamOtpInput = z.infer<typeof requestDeleteTeamOtpSchema>;
export type DeleteTeamInput = z.infer<typeof deleteTeamSchema>;
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;
