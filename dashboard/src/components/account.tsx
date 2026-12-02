'use client';

import { type Account, type AccountToken, type ApiResult, type Invitation, MEMBER_ROLES, type Member, type MemberRole, type OpenUpstreamClient } from '@openupstream/sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invitationProblem, invitationReach, isExpired, isLastOwner, reachLabel, roleLabel, sourceRangesLabel, trustLabel } from '../lib/accounts';
import { api, refused } from '../lib/session';
import { useAccounts } from './accounts';

type Loaded = { readonly accountId: string; readonly members: readonly Member[]; readonly tokens: readonly AccountToken[]; readonly invitations: readonly Invitation[] };

/**
 * A Member without a role sees themselves and no tokens (decisions 139 and
 * 144), and only owners see invitations (decision 142): what a role does
 * not show is not asked for.
 */
const load = async (client: OpenUpstreamClient, accountId: string, role: Account['role']): Promise<ApiResult<Loaded>> => {
    const none = Promise.resolve({ ok: true as const, value: [] });
    const [members, tokens, invitations] = await Promise.all([
        client.listMembers(accountId),
        role === null ? none : client.listAccountTokens(accountId),
        role === 'owner' ? client.listInvitations(accountId) : none,
    ]);
    return !members.ok
        ? members
        : !tokens.ok
          ? tokens
          : !invitations.ok
            ? invitations
            : { ok: true, value: { accountId, members: members.value, tokens: tokens.value, invitations: invitations.value } };
};

/** The value of the role choice that leaves a Member only their grants. */
const NO_ROLE = 'none';

/**
 * The Account shown (the header names it and, for a Member of several,
 * chooses it): what it is, who its Members are and which Account tokens it
 * has. An owner changes roles, removes Members and revokes tokens here;
 * what needs a secret shown, or a Database named, is `oup`'s.
 */
export function AccountPage({ userId }: { readonly userId: string }) {
    const accounts = useAccounts();
    const account = accounts.shown;
    const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);

    // Answers can arrive out of order (another Account chosen meanwhile): only the newest request's counts.
    const asked = useRef(0);
    // By id and role, not the object: the Accounts are asked again after every change.
    const accountId = account?.id;
    const role = account?.role;
    const refresh = useCallback(async () => {
        if (accountId === undefined) {
            return;
        }
        const request = ++asked.current;
        const result = await load(await api(), accountId, role);
        if (request !== asked.current) {
            return;
        }
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setLoaded(result.value);
        }
    }, [accountId, role]);
    useEffect(() => void refresh(), [refresh]);

    /** Runs a change, then loads again; a refusal is shown instead. Resolves to whether it was done. */
    const change = async (run: (client: OpenUpstreamClient) => Promise<ApiResult<unknown>>): Promise<boolean> => {
        const result = await run(await api());
        if (!result.ok) {
            setProblem(refused(result.error));
            return false;
        }
        // The Accounts too: the caller's own role may be what changed.
        await Promise.all([refresh(), accounts.refresh()]);
        return true;
    };

    if (accounts.accounts === undefined) {
        return accounts.problem === undefined ? <p aria-busy="true">Loading…</p> : <p role="alert">{accounts.problem}</p>;
    }
    if (account === undefined) {
        return (
            <p>
                You have no Account yet. <a href="/">Create one</a>
            </p>
        );
    }
    const owner = account.role === 'owner';
    const shown = loaded?.accountId === account.id ? loaded : undefined;
    return (
        <>
            <h1>{account.name}</h1>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <dl>
                <dt>Your role</dt>
                <dd>{roleLabel(account.role)}</dd>
                <dt>Created</dt>
                <dd>{new Date(account.createdAt).toLocaleDateString()}</dd>
                <dt>Account ID</dt>
                <dd>
                    <code>{account.id}</code>
                </dd>
            </dl>
            {account.holds.length > 0 && (
                <p className="notice">
                    This Account cannot create Resources yet ({account.holds.join(', ')}). Projects are free and can be created now; existing Resources keep running.
                </p>
            )}
            {shown === undefined ? (
                problem === undefined && <p aria-busy="true">Loading…</p>
            ) : (
                <>
                    <section>
                        <h2>Members</h2>
                        {account.role === null && <p className="notice">You have no role in this Account: you see yourself and what you were given access to.</p>}
                        <Members
                            members={shown.members}
                            userId={userId}
                            owner={owner}
                            onRole={(member, role) => change((client) => client.updateMember(account.id, member.id, { role }))}
                            onRemove={(member) => change((client) => client.removeMember(account.id, member.id))}
                        />
                        <p>
                            <small>
                                Owners manage the Account and its Members; developers reach every Project. A Member without a role reaches only the Databases they were
                                given, with <code>oup member grant</code>.
                            </small>
                        </p>
                    </section>
                    {owner && (
                        <section>
                            <h2>Invitations</h2>
                            <Invitations
                                invitations={shown.invitations}
                                members={shown.members}
                                onInvite={(email, role) => change((client) => client.createInvitation(account.id, { email, role }))}
                                onResend={(invitation) => change((client) => client.resendInvitation(account.id, invitation.id))}
                                onRevoke={(invitation) => change((client) => client.revokeInvitation(account.id, invitation.id))}
                            />
                            <p>
                                <small>
                                    The invited person gets an e-mail with a link that works for 7 days, and becomes a Member once they accept it signed in with that
                                    address; they can sign up then, also while sign-up is closed. Invitations with access to single Databases only are made with the API.
                                </small>
                            </p>
                        </section>
                    )}
                    {account.role !== null && (
                        <section>
                            <h2>Account tokens</h2>
                            <Tokens tokens={shown.tokens} owner={owner} onDelete={(token) => change((client) => client.deleteAccountToken(account.id, token.id))} />
                            <p>
                                <small>
                                    A token belongs to the Account, not to a person: for CI, tools and scripts. An owner creates one with{' '}
                                    <code>oup token create</code>, which prints its secret once; it is never shown on this page. <a href="/cli">How to use oup</a>
                                </small>
                            </p>
                        </section>
                    )}
                </>
            )}
        </>
    );
}

function Members(props: {
    readonly members: readonly Member[];
    readonly userId: string;
    readonly owner: boolean;
    readonly onRole: (member: Member, role: MemberRole | null) => Promise<unknown>;
    readonly onRemove: (member: Member) => Promise<unknown>;
}) {
    const { members, owner } = props;
    return (
        <table>
            <thead>
                <tr>
                    <th>E-mail</th>
                    <th>Role</th>
                    <th>Reaches</th>
                    <th>Since</th>
                    {owner && <th />}
                </tr>
            </thead>
            <tbody>
                {members.map((member) => {
                    const self = member.authSubject === props.userId;
                    // The API refuses both for the last owner (409): not offered.
                    const fixed = isLastOwner(member, members);
                    return (
                        <tr key={member.id}>
                            <td>
                                {member.email}
                                {self && <small> (you)</small>}
                            </td>
                            <td>
                                {owner && !fixed ? (
                                    <select
                                        aria-label={`Role of ${member.email}`}
                                        value={member.role ?? NO_ROLE}
                                        onChange={(event) => {
                                            const role = MEMBER_ROLES.find((candidate) => candidate === event.target.value) ?? null;
                                            const asked =
                                                self && role !== 'owner'
                                                    ? `Give up being an owner of this Account? You can no longer manage its Members and tokens.`
                                                    : role === null
                                                      ? `Take the role of ${member.email} away? They keep only the Databases they were given.`
                                                      : undefined;
                                            if (asked === undefined || window.confirm(asked)) {
                                                void props.onRole(member, role);
                                            }
                                        }}
                                    >
                                        {MEMBER_ROLES.map((role) => (
                                            <option key={role} value={role}>
                                                {role}
                                            </option>
                                        ))}
                                        <option value={NO_ROLE}>no role</option>
                                    </select>
                                ) : (
                                    roleLabel(member.role)
                                )}
                            </td>
                            <td>{reachLabel(member)}</td>
                            <td>{new Date(member.createdAt).toLocaleDateString()}</td>
                            {owner && (
                                <td>
                                    {!fixed && !self && (
                                        <button
                                            type="button"
                                            className="link danger"
                                            onClick={() => {
                                                if (window.confirm(`Remove ${member.email} from this Account? They lose access to all its Projects.`)) {
                                                    void props.onRemove(member);
                                                }
                                            }}
                                        >
                                            Remove
                                        </button>
                                    )}
                                </td>
                            )}
                        </tr>
                    );
                })}
            </tbody>
        </table>
    );
}

function Tokens(props: { readonly tokens: readonly AccountToken[]; readonly owner: boolean; readonly onDelete: (token: AccountToken) => Promise<unknown> }) {
    const { tokens, owner } = props;
    if (tokens.length === 0) {
        return <p>No Account tokens yet.</p>;
    }
    const now = new Date();
    return (
        <table>
            <thead>
                <tr>
                    <th>Name</th>
                    <th>Reaches</th>
                    <th>From</th>
                    <th>Expires</th>
                    <th>Last used</th>
                    {owner && <th />}
                </tr>
            </thead>
            <tbody>
                {tokens.map((token) => (
                    <tr key={token.id}>
                        <td>
                            <code>{token.name}</code>
                        </td>
                        <td>{reachLabel(token)}</td>
                        <td>{sourceRangesLabel(token.sourceRanges)}</td>
                        <td>
                            {token.expiresAt === null ? (
                                <>never; for CI runs of {trustLabel(token.trustRules)}</>
                            ) : isExpired(token, now) ? (
                                <strong>expired {new Date(token.expiresAt).toLocaleDateString()}</strong>
                            ) : (
                                new Date(token.expiresAt).toLocaleDateString()
                            )}
                        </td>
                        <td>{token.lastUsedAt === null ? 'never' : new Date(token.lastUsedAt).toLocaleString()}</td>
                        {owner && (
                            <td>
                                <button
                                    type="button"
                                    className="link danger"
                                    onClick={() => {
                                        if (window.confirm(`Delete the Account token ${token.name}? Whatever uses it stops working at once.`)) {
                                            void props.onDelete(token);
                                        }
                                    }}
                                >
                                    Delete
                                </button>
                            </td>
                        )}
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

function Invitations(props: {
    readonly invitations: readonly Invitation[];
    readonly members: readonly Member[];
    /** Resolves to whether the invitation was sent. */
    readonly onInvite: (email: string, role: MemberRole) => Promise<boolean>;
    readonly onResend: (invitation: Invitation) => Promise<unknown>;
    readonly onRevoke: (invitation: Invitation) => Promise<unknown>;
}) {
    const [email, setEmail] = useState('');
    const [role, setRole] = useState<MemberRole>('developer');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    const now = new Date();
    return (
        <>
            {props.invitations.length === 0 ? (
                <p>No pending invitations.</p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>E-mail</th>
                            <th>Reaches</th>
                            <th>Invited by</th>
                            <th>Expires</th>
                            <th />
                        </tr>
                    </thead>
                    <tbody>
                        {props.invitations.map((invitation) => (
                            <tr key={invitation.id}>
                                <td>{invitation.email}</td>
                                <td>{invitationReach(invitation)}</td>
                                <td>{invitation.invitedBy}</td>
                                <td>
                                    {isExpired(invitation, now) ? (
                                        <strong>expired {new Date(invitation.expiresAt).toLocaleDateString()}</strong>
                                    ) : (
                                        new Date(invitation.expiresAt).toLocaleDateString()
                                    )}
                                </td>
                                <td>
                                    <button type="button" className="link" onClick={() => void props.onResend(invitation)}>
                                        Resend
                                    </button>{' '}
                                    <button
                                        type="button"
                                        className="link danger"
                                        onClick={() => {
                                            if (window.confirm(`Revoke the invitation of ${invitation.email}? Its link stops working.`)) {
                                                void props.onRevoke(invitation);
                                            }
                                        }}
                                    >
                                        Revoke
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    const wrong = invitationProblem(email, props.members);
                    setProblem(wrong);
                    if (wrong !== undefined) {
                        return;
                    }
                    setBusy(true);
                    void props.onInvite(email.trim(), role).then((sent) => {
                        setBusy(false);
                        // Kept when refused, so it can be sent again later.
                        if (sent) {
                            setEmail('');
                        }
                    });
                }}
            >
                <fieldset role="group">
                    <input type="email" aria-label="E-mail address to invite" placeholder="dora@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
                    <select aria-label="Role of the invited person" value={role} onChange={(event) => setRole(MEMBER_ROLES.find((each) => each === event.target.value) ?? 'developer')}>
                        {MEMBER_ROLES.map((each) => (
                            <option key={each} value={each}>
                                {each}
                            </option>
                        ))}
                    </select>
                    <button type="submit" aria-busy={busy} disabled={busy}>
                        Invite
                    </button>
                </fieldset>
                {problem !== undefined && <small role="alert">{problem}</small>}
            </form>
        </>
    );
}
