/**
 * `oup member`: an Account's Members, their roles and grants (ARCHITECTURE.md,
 * decisions 138, 139 and 143) and the invitations into it (decision 142).
 * Pure, so it is tested without an API.
 */
import { DATABASE_ACCESS_LEVELS, type DatabaseAccess, type Invitation, MEMBER_ROLES, type Member, type MemberRole } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

/** One line per Member: address, role, since when, and their grants as `project/database:level`. */
export const formatMembers = (members: readonly Member[]): string[] =>
    members.map((member) => {
        const line = `${member.email.padEnd(32)} ${(member.role ?? '-').padEnd(10)} since ${member.createdAt.slice(0, 10)}`;
        const grants = member.grants.map((grant) => `${grant.projectName}/${grant.databaseName}:${grant.access}`);
        return grants.length === 0 ? line : `${line}  ${grants.join(', ')}`;
    });

/** The Member with this address, ignoring case, as madAuth compares addresses. */
export const memberByEmail = (members: readonly Member[], email: string): Result<Member, string> => {
    const found = members.find((member) => member.email.toLowerCase() === email.toLowerCase());
    return found === undefined ? err(`no Member ${email} in this Account`) : ok(found);
};

/** A role, or `none`: only what the Member's grants give (null). */
export const parseRole = (value: string | undefined): Result<MemberRole | null, string> =>
    value === 'none'
        ? ok(null)
        : (MEMBER_ROLES as readonly string[]).includes(value ?? '')
          ? ok(value as MemberRole)
          : err(`the role must be one of ${[...MEMBER_ROLES, 'none'].join(', ')}`);

/** A grant's level, given as a word after the address. */
export const parseGrantAccess = (value: string | undefined): Result<DatabaseAccess, string> =>
    (DATABASE_ACCESS_LEVELS as readonly string[]).includes(value ?? '')
        ? ok(value as DatabaseAccess)
        : err(`the level must be one of ${DATABASE_ACCESS_LEVELS.join(', ')}`);

/** Added to the API's 409 (the Account keeps an owner): the command that resolves it. */
export const LAST_OWNER_HINT = 'oup member role <email> owner gives another Member the role';

/** The pending invitations (decision 142), one a line: address, role or grants, who invited, until when. */
export const formatInvitations = (invitations: readonly Invitation[], now: Date): string[] =>
    invitations.map((invitation) => {
        const reach = invitation.role ?? invitation.grants.map((grant) => `${grant.projectName}/${grant.databaseName}:${grant.access}`).join(', ');
        const until = new Date(invitation.expiresAt).getTime() <= now.getTime() ? `expired ${invitation.expiresAt.slice(0, 10)}` : `until ${invitation.expiresAt.slice(0, 10)}`;
        return `${invitation.email.padEnd(32)} ${reach.padEnd(10)} by ${invitation.invitedBy}, ${until}`;
    });

/** The pending invitation of this address, ignoring case. */
export const invitationByEmail = (invitations: readonly Invitation[], email: string): Result<Invitation, string> => {
    const found = invitations.find((invitation) => invitation.email.toLowerCase() === email.toLowerCase());
    return found === undefined ? err(`no pending invitation for ${email} in this Account (oup member invitations lists them)`) : ok(found);
};

/** An invitation's role: `owner` or `developer`; grants alone are given through the API. */
export const parseInvitationRole = (value: string | undefined): Result<MemberRole, string> => {
    const role = MEMBER_ROLES.find((each) => each === value);
    return role === undefined ? err(`an invitation's role is ${MEMBER_ROLES.join(' or ')}, not ${value ?? 'nothing'}`) : ok(role);
};
