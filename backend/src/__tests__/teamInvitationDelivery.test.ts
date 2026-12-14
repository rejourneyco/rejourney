import { expect, it, vi } from 'vitest';
import { createPgliteHarness, type PgliteHarness, PGLITE_START_TIMEOUT_MS } from './helpers/pgliteHarness.js';
import { addTeamMemberSchema } from '../validation/teams.js';

const state = vi.hoisted(() => ({ harness: null as PgliteHarness | null, send: vi.fn() }));
vi.mock('../db/client.js', async () => ({
    db: state.harness!.db, teamInvitations: (await import('../db/schema.js')).teamInvitations,
}));
vi.mock('../services/email.js', () => ({ sendTeamInviteEmail: state.send }));

it('normalizes pasted email before validating the selected role', () => {
    expect(addTeamMemberSchema.parse({ email: ' admin@example.com ', role: 'admin' }))
        .toEqual({ email: 'admin@example.com', role: 'admin' });
});

it('allows a retry after failed mail and preserves the last working link on resend failure', async () => {
    const pg = await createPgliteHarness({ tables: 'all' });
    state.harness = pg;
    try {
        const { deliverTeamInvitation } = await import('../services/teamInvitationDelivery.js');
        const input = {
            teamId: pg.seed.teamA.id, email: 'recipient@example.com', role: 'member',
            invitedBy: pg.seed.userA.id, teamName: 'A', inviterName: 'Owner',
        };
        state.send.mockRejectedValueOnce(new Error('SMTP offline'));
        await expect(deliverTeamInvitation(input)).rejects.toMatchObject({ statusCode: 503 });
        const invite = await deliverTeamInvitation({ ...input, role: 'admin' });
        expect(invite.role).toBe('admin');
        expect(state.send).toHaveBeenLastCalledWith(input.email, 'A', 'Owner', 'admin', invite.token);
        await expect(deliverTeamInvitation(input)).rejects.toMatchObject({ statusCode: 409 });
        expect(state.send).toHaveBeenCalledTimes(2);

        const resend = { ...input, role: invite.role, resend: invite };
        state.send.mockRejectedValueOnce(new Error('SMTP offline'));
        await expect(deliverTeamInvitation(resend)).rejects.toMatchObject({ statusCode: 503 });
        const rows = await pg.client.query('SELECT token, role FROM team_invitations');
        expect(rows.rows).toEqual([{ token: invite.token, role: 'admin' }]);
        const replacement = await deliverTeamInvitation(resend);
        expect(replacement.token).not.toBe(invite.token);
        await expect(deliverTeamInvitation(resend)).rejects.toMatchObject({ statusCode: 409 });
        expect(state.send).toHaveBeenCalledTimes(4);
    } finally {
        await pg.close();
    }
}, PGLITE_START_TIMEOUT_MS);
