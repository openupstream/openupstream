/**
 * The invitation e-mail (decision 142): plain text, naming the Account, the
 * inviting owner and what the invited person may do, with a link to the
 * dashboard whose token is in the fragment, so no server logs it.
 */
import type { Invitation } from '@openupstream/sdk';
import type { Message } from '../mail.js';

/** The link the e-mail carries: the dashboard's invitation page on the platform's host. */
export const invitationLink = (platformDomain: string, token: string): string => `https://${platformDomain}/invitations#${token}`;

/** What the invited person may do, in words. */
export const invitedTo = (invitation: Pick<Invitation, 'role' | 'grants'>): string =>
    invitation.role === 'owner'
        ? 'as an owner: everything in the Account, its Members included'
        : invitation.role === 'developer'
          ? 'as a developer: every Project and everything in it'
          : invitation.grants.length === 0
            ? 'with no access yet: an owner gives it later'
            : `with access to ${invitation.grants.map((grant) => `the Database ${grant.databaseName} (${grant.projectName}, ${grant.access})`).join(', ')}`;

export const invitationMessage = (invitation: Pick<Invitation, 'role' | 'grants' | 'invitedBy' | 'expiresAt'>, accountName: string, link: string): Message => ({
    // The installation's own host, not a brand: a self-hosted one has its own name.
    subject: `${invitation.invitedBy} invited you to ${accountName}`,
    text: [
        `${invitation.invitedBy} invited you to the Account ${accountName} on ${new URL(link).host}, ${invitedTo(invitation)}.`,
        '',
        `To accept, open this link and sign in, or sign up, with this e-mail address:`,
        link,
        '',
        `The link works until ${new Date(invitation.expiresAt).toUTCString()}. If you did not expect this invitation, ignore this e-mail; nothing happens without you.`,
    ].join('\n'),
});
