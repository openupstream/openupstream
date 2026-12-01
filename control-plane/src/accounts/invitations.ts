/**
 * Invitations into an Account (ARCHITECTURE.md, decision 142;
 * docs/adr/0006-invitations-roles-account-tokens.md, section 5). An owner
 * invites an address with a role or with grants; the e-mail carries a
 * token of 32 random bytes, of which only the SHA-256 is kept. Someone
 * signed in with the invited address accepts it and becomes a Member.
 *
 * Every change runs under a lock on the Account's row, so two owners
 * inviting at once cannot pass the limits together, and an acceptance
 * cannot race a revocation.
 */
import { createHash, randomBytes } from 'node:crypto';
import { type DatabaseAccess, type Id, INVITATION_DAYS, INVITATION_LIMITS, type Invitation, type InvitationGrant, type InvitationView, type MemberRole } from '@openupstream/sdk';
import type pg from 'pg';
import { inTransaction } from '../db/transaction.js';
import { type Result, err, ok } from '../result.js';

/** A new invitation token for the link's fragment: 32 random bytes, base64url. */
export const generateInvitationToken = (): string => randomBytes(32).toString('base64url');

/** What is kept of a token. */
export const invitationTokenHash = (token: string): Buffer => createHash('sha256').update(token).digest();

/** The form of a token the API accepts: 43 base64url characters. Anything else is not looked up. */
export const INVITATION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The hex SHA-256 of a lowercased, trimmed address: how the sidecar names an address (internalInvitedPath). */
export const emailSha256Hex = (email: string): string => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

interface InvitationRow {
    id: string;
    account_id: string;
    email: string;
    role: MemberRole | null;
    invited_by: string;
    created_at: Date;
    expires_at: Date;
    grants: InvitationGrant[];
}

/** The grants of the invitation `i` on Databases that still live, as InvitationGrant JSON. */
const GRANTS = `coalesce((
    select jsonb_agg(jsonb_build_object('databaseId', d.id, 'databaseName', d.name, 'projectId', p.id, 'projectName', p.name, 'access', g.access)
                     order by p.name, d.name)
    from invitation_grants g join databases d on d.id = g.database_id and d.deleted_at is null
    join projects p on p.id = d.project_id and p.deleted_at is null
    where g.invitation_id = i.id
), '[]')`;
const SELECT = `select i.id, i.account_id, i.email, i.role, i.invited_by, i.created_at, i.expires_at, ${GRANTS} as grants from invitations i`;

const toInvitation = (row: InvitationRow): Invitation => ({
    id: row.id,
    accountId: row.account_id,
    email: row.email,
    role: row.role,
    grants: row.grants,
    invitedBy: row.invited_by,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
});

/** The Account's pending invitations, newest first; expired ones too, until the cleanup deletes them, so an owner can resend. */
export async function listInvitations(pool: pg.Pool, accountId: Id): Promise<Invitation[]> {
    const { rows } = await pool.query<InvitationRow>(`${SELECT} where i.account_id = $1 and i.state = 'pending' order by i.created_at desc, i.id`, [
        accountId,
    ]);
    return rows.map(toInvitation);
}

export type SendLimit = 'account-limit' | 'address-limit';

/** Locks the Account's row and says which sending limit an e-mail to `email` would pass, if any. */
async function sendLimit(client: pg.PoolClient, accountId: Id, email: string): Promise<SendLimit | 'no-account' | undefined> {
    const locked = await client.query('select 1 from accounts where id = $1 for update', [accountId]);
    if (locked.rowCount !== 1) {
        return 'no-account';
    }
    const { rows } = await client.query<{ account_mails: string; address_mails: string }>(
        `select (select count(*) from invitation_mails where account_id = $1 and sent_at > now() - interval '1 day') as account_mails,
                (select count(*) from invitation_mails where lower(email) = lower($2) and sent_at > now() - interval '1 hour') as address_mails`,
        [accountId, email],
    );
    const counts = rows[0];
    return Number(counts?.account_mails ?? 0) >= INVITATION_LIMITS.mailsPerAccountPerDay
        ? 'account-limit'
        : Number(counts?.address_mails ?? 0) >= INVITATION_LIMITS.mailsPerAddressPerHour
          ? 'address-limit'
          : undefined;
}

const recordMail = (client: pg.PoolClient, accountId: Id, email: string) =>
    client.query('insert into invitation_mails (account_id, email) values ($1, $2)', [accountId, email]);

export interface NewInvitation {
    readonly accountId: Id;
    readonly email: string;
    readonly role: MemberRole | null;
    readonly grants: readonly { readonly databaseId: Id; readonly access: DatabaseAccess }[];
    readonly invitedBy: string;
    readonly tokenHash: Buffer;
}

export type CreateError = SendLimit | 'member' | 'unknown-database' | 'no-account';

/**
 * Stores an invitation and counts its e-mail, replacing the address's
 * pending one in the Account. Refused for an address that is a Member's,
 * for a Database that is not a live one of the Account, and past the
 * sending limits. The caller sends the e-mail afterwards, and deletes the
 * invitation (forgetInvitation) if that fails.
 */
export async function createInvitation(pool: pg.Pool, input: NewInvitation): Promise<Result<Invitation, CreateError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<Invitation, CreateError>> => {
            const limit = await sendLimit(client, input.accountId, input.email);
            if (limit !== undefined) {
                return err(limit);
            }
            const member = await client.query('select 1 from members where account_id = $1 and lower(email) = lower($2)', [input.accountId, input.email]);
            if ((member.rowCount ?? 0) > 0) {
                return err('member');
            }
            const ids = input.grants.map((grant) => grant.databaseId);
            const live = await client.query<{ id: string }>(
                `select d.id from databases d join projects p on p.id = d.project_id
                 where d.id = any($2::uuid[]) and p.account_id = $1 and d.deleted_at is null and p.deleted_at is null`,
                [input.accountId, ids],
            );
            if (live.rows.length !== new Set(ids).size) {
                return err('unknown-database');
            }
            await client.query(
                `update invitations set state = 'revoked', ended_at = now() where account_id = $1 and lower(email) = lower($2) and state = 'pending'`,
                [input.accountId, input.email],
            );
            const created = await client.query<{ id: string }>(
                `insert into invitations (account_id, email, role, invited_by, token_hash, expires_at)
                 values ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) returning id`,
                [input.accountId, input.email, input.role, input.invitedBy, input.tokenHash, INVITATION_DAYS],
            );
            const id = created.rows[0]?.id as string;
            for (const grant of input.grants) {
                await client.query('insert into invitation_grants (invitation_id, database_id, access) values ($1, $2, $3) on conflict (invitation_id, database_id) do update set access = excluded.access', [
                    id,
                    grant.databaseId,
                    grant.access,
                ]);
            }
            await recordMail(client, input.accountId, input.email);
            const { rows } = await client.query<InvitationRow>(`${SELECT} where i.id = $1`, [id]);
            return ok(toInvitation(rows[0] as InvitationRow));
        },
        (result) => result.ok,
    );
}

/** Deletes an invitation whose e-mail could not be sent, with the e-mail's count. */
export async function forgetInvitation(pool: pg.Pool, invitation: Pick<Invitation, 'id' | 'accountId' | 'email'>): Promise<void> {
    await pool.query(
        `with gone as (delete from invitations where id = $1)
         delete from invitation_mails where ctid = (
             select ctid from invitation_mails where account_id = $2 and email = $3 order by sent_at desc limit 1
         )`,
        [invitation.id, invitation.accountId, invitation.email],
    );
}

/**
 * Gives a pending invitation a new token and 7 new days and counts the new
 * e-mail; the old link stops working. The token it had is returned, so a
 * failed e-mail can put it back (restoreInvitation).
 */
export async function resendInvitation(
    pool: pg.Pool,
    accountId: Id,
    invitationId: Id,
    tokenHash: Buffer,
): Promise<Result<{ readonly invitation: Invitation; readonly before: { readonly tokenHash: Buffer; readonly expiresAt: Date } }, SendLimit | 'not-found'>> {
    return inTransaction(
        pool,
        async (client) => {
            const found = await client.query<{ email: string; token_hash: Buffer; expires_at: Date }>(
                `select email, token_hash, expires_at from invitations where id = $1 and account_id = $2 and state = 'pending'`,
                [invitationId, accountId],
            );
            const before = found.rows[0];
            if (before === undefined) {
                return err('not-found' as const);
            }
            const limit = await sendLimit(client, accountId, before.email);
            if (limit === 'no-account') {
                return err('not-found' as const);
            }
            if (limit !== undefined) {
                return err(limit);
            }
            // Again under the lock: a revocation since the first read leaves nothing to resend.
            const updated = await client.query(
                `update invitations set token_hash = $2, expires_at = now() + make_interval(days => $3) where id = $1 and state = 'pending'`,
                [invitationId, tokenHash, INVITATION_DAYS],
            );
            if (updated.rowCount !== 1) {
                return err('not-found' as const);
            }
            await recordMail(client, accountId, before.email);
            const { rows } = await client.query<InvitationRow>(`${SELECT} where i.id = $1`, [invitationId]);
            return ok({ invitation: toInvitation(rows[0] as InvitationRow), before: { tokenHash: before.token_hash, expiresAt: before.expires_at } });
        },
        (result) => result.ok,
    );
}

/** Puts back the token and expiry a resend replaced, when its e-mail could not be sent. */
export async function restoreInvitation(pool: pg.Pool, invitationId: Id, before: { readonly tokenHash: Buffer; readonly expiresAt: Date }): Promise<void> {
    await pool.query(`update invitations set token_hash = $2, expires_at = $3 where id = $1 and state = 'pending'`, [invitationId, before.tokenHash, before.expiresAt]);
}

/** Revokes a pending invitation; false when the Account has none with that id. */
export async function revokeInvitation(pool: pg.Pool, accountId: Id, invitationId: Id): Promise<boolean> {
    const { rowCount } = await pool.query(
        `update invitations set state = 'revoked', ended_at = now() where id = $1 and account_id = $2 and state = 'pending'`,
        [invitationId, accountId],
    );
    return rowCount === 1;
}

export type LookupError = 'not-found' | 'expired';

/** What the invitation's page shows, by its token; only a pending one, and `expired` once its 7 days are over. */
export async function viewInvitation(pool: pg.Pool, tokenHash: Buffer): Promise<Result<InvitationView, LookupError>> {
    const { rows } = await pool.query<Pick<InvitationRow, 'email' | 'role' | 'invited_by' | 'expires_at' | 'grants'> & { account_name: string; expired: boolean }>(
        `select a.name as account_name, i.expires_at <= now() as expired, i.email, i.role, i.invited_by, i.expires_at, ${GRANTS} as grants
         from invitations i join accounts a on a.id = i.account_id
         where i.token_hash = $1 and i.state = 'pending'`,
        [tokenHash],
    );
    const row = rows[0];
    if (row === undefined) {
        return err('not-found');
    }
    if (row.expired) {
        return err('expired');
    }
    return ok({
        accountName: row.account_name,
        invitedBy: row.invited_by,
        email: row.email,
        role: row.role,
        grants: row.grants.map(({ databaseName, projectName, access }) => ({ databaseName, projectName, access })),
        expiresAt: row.expires_at.toISOString(),
    });
}

export type AnswerError = LookupError | 'wrong-address' | 'member';

/** The pending invitation of the token, locked with its Account; the error to answer when it cannot be answered by `email`. */
async function answerable(client: pg.PoolClient, tokenHash: Buffer, email: string): Promise<Result<{ id: string; account_id: string; role: MemberRole | null }, AnswerError>> {
    const found = await client.query<{ id: string; account_id: string; role: MemberRole | null; email: string; expired: boolean }>(
        `select id, account_id, role, email, expires_at <= now() as expired from invitations where token_hash = $1 and state = 'pending'`,
        [tokenHash],
    );
    const row = found.rows[0];
    if (row === undefined) {
        return err('not-found');
    }
    // The Account first, then the invitation again: the order every change takes, and a revocation in between is seen.
    await client.query('select 1 from accounts where id = $1 for update', [row.account_id]);
    const still = await client.query('select 1 from invitations where id = $1 and state = $2 for update', [row.id, 'pending']);
    if (still.rowCount !== 1) {
        return err('not-found');
    }
    if (row.expired) {
        return err('expired');
    }
    if (row.email.trim().toLowerCase() !== email.trim().toLowerCase()) {
        return err('wrong-address');
    }
    return ok(row);
}

/**
 * Accepts the invitation as the madAuth user `subject` with the confirmed
 * address `email`, which must be the invited one (ignoring case). They
 * become a Member with its role, or with its grants on the Databases that
 * still live. Refused when they are a Member already.
 */
export async function acceptInvitation(pool: pg.Pool, tokenHash: Buffer, subject: string, email: string): Promise<Result<{ readonly accountId: Id }, AnswerError>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<{ readonly accountId: Id }, AnswerError>> => {
            const invitation = await answerable(client, tokenHash, email);
            if (!invitation.ok) {
                return invitation;
            }
            const { id, account_id: accountId, role } = invitation.value;
            const member = await client.query<{ id: string }>(
                `insert into members (account_id, auth_subject, email, role) values ($1, $2, $3, $4)
                 on conflict (account_id, auth_subject) do nothing returning id`,
                [accountId, subject, email, role],
            );
            const memberId = member.rows[0]?.id;
            if (memberId === undefined) {
                return err('member');
            }
            if (role === null) {
                await client.query(
                    `insert into grants (member_id, database_id, access)
                     select $2, g.database_id, g.access from invitation_grants g
                     join databases d on d.id = g.database_id and d.deleted_at is null
                     join projects p on p.id = d.project_id and p.deleted_at is null
                     where g.invitation_id = $1`,
                    [id, memberId],
                );
            }
            await client.query(`update invitations set state = 'accepted', ended_at = now() where id = $1`, [id]);
            return ok({ accountId });
        },
        (result) => result.ok,
    );
}

/** Declines the invitation as the user with the confirmed address `email`, which must be the invited one. */
export async function declineInvitation(pool: pg.Pool, tokenHash: Buffer, email: string): Promise<Result<void, Exclude<AnswerError, 'member'>>> {
    return inTransaction(
        pool,
        async (client): Promise<Result<void, Exclude<AnswerError, 'member'>>> => {
            const invitation = await answerable(client, tokenHash, email);
            if (!invitation.ok) {
                return invitation.error === 'member' ? err('not-found') : err(invitation.error);
            }
            await client.query(`update invitations set state = 'declined', ended_at = now() where id = $1`, [invitation.value.id]);
            return ok(undefined);
        },
        (result) => result.ok,
    );
}

/** Whether the address, named by the hex SHA-256 of its lowercased form, has a pending invitation that has not expired. */
export async function isInvited(pool: pg.Pool, sha256Hex: string): Promise<boolean> {
    const { rowCount } = await pool.query(
        `select 1 from invitations
         where state = 'pending' and expires_at > now() and encode(sha256(convert_to(lower(trim(email)), 'UTF8')), 'hex') = $1
         limit 1`,
        [sha256Hex],
    );
    return (rowCount ?? 0) > 0;
}

/**
 * The cleanup's part (decision 142): invitations 30 days after they were
 * accepted, declined, revoked or expired, and the e-mails' counts once
 * they are older than a day, when no limit looks at them any more.
 * Returns how many invitations went.
 */
export async function deleteOldInvitations(pool: pg.Pool): Promise<number> {
    const { rowCount } = await pool.query(
        `delete from invitations
         where (state <> 'pending' and ended_at < now() - interval '30 days')
            or (state = 'pending' and expires_at < now() - interval '30 days')`,
    );
    await pool.query(`delete from invitation_mails where sent_at < now() - interval '1 day'`);
    return rowCount ?? 0;
}
