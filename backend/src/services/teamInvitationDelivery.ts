import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { db, teamInvitations } from '../db/client.js';
import { ApiError } from '../middleware/errorHandler.js';
import { logger } from '../logger.js';
import { sendTeamInviteEmail } from './email.js';

type Invitation = typeof teamInvitations.$inferSelect;

function pendingVersion(invite: Invitation) {
    return and(eq(teamInvitations.id, invite.id), eq(teamInvitations.teamId, invite.teamId),
        eq(teamInvitations.token, invite.token), isNull(teamInvitations.acceptedAt));
}

export async function deliverTeamInvitation(input: {
    teamId: string;
    email: string;
    role: string;
    invitedBy: string;
    teamName: string;
    inviterName: string;
    resend?: Invitation;
}) {
    const { teamId, email, role, invitedBy, resend } = input;
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 86400000);
    // Serialize competing adds for this recipient, without holding a connection during SMTP.
    const { invitation, previous } = await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${teamId + ':' + email}, 0))`);
        const previous = resend ?? (await tx.select().from(teamInvitations).where(and(
            eq(teamInvitations.teamId, teamId), eq(teamInvitations.email, email),
            isNull(teamInvitations.acceptedAt),
        )).orderBy(desc(teamInvitations.expiresAt)).limit(1))[0];
        if (!resend && previous && previous.expiresAt > new Date()) {
            throw ApiError.conflict('Invitation already pending. Use Resend under Pending invitations.');
        }
        const [invitation] = previous
            ? await tx.update(teamInvitations).set({ token, expiresAt, role, invitedBy })
                .where(pendingVersion(previous)).returning()
            : await tx.insert(teamInvitations).values({ teamId, email, role, token, invitedBy, expiresAt }).returning();
        if (!invitation) throw ApiError.conflict('Invitation changed. Refresh the team and try again.');
        return { invitation, previous };
    });

    try {
        await sendTeamInviteEmail(email, input.teamName, input.inviterName, role, token);
    } catch (error) {
        // Only undo our own attempt. Never overwrite a subsequent resend or acceptance.
        logger.warn({ teamId, invitationId: invitation.id, code: (error as NodeJS.ErrnoException)?.code },
            'Team invitation delivery failed');
        await db.update(teamInvitations).set(previous ? {
            token: previous.token, expiresAt: previous.expiresAt, role: previous.role, invitedBy: previous.invitedBy,
        } : { expiresAt: new Date(Date.now() - 1000) }).where(pendingVersion(invitation));
        throw ApiError.serviceUnavailable('Could not send the invitation email. Please try again.');
    }
    return invitation;
}
