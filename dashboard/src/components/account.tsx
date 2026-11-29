'use client';

import { type Account, type AccountToken, type ApiResult, MEMBER_ROLES, type Member, type MemberRole, type OpenUpstreamClient } from '@openupstream/sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isExpired, isLastOwner, reachLabel, roleLabel } from '../lib/accounts';
import { api, refused } from '../lib/session';
import { useAccounts } from './accounts';

type Loaded = { readonly accountId: string; readonly members: readonly Member[]; readonly tokens: readonly AccountToken[] };

/** A Member without a role sees themselves and no tokens (decisions 139 and 144): those are not asked for. */
const load = async (client: OpenUpstreamClient, accountId: string, role: Account['role']): Promise<ApiResult<Loaded>> => {
    const [members, tokens] = await Promise.all([
        client.listMembers(accountId),
        role === null ? Promise.resolve({ ok: true as const, value: [] }) : client.listAccountTokens(accountId),
    ]);
    return !members.ok ? members : !tokens.ok ? tokens : { ok: true, value: { accountId, members: members.value, tokens: tokens.value } };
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

    /** Runs a change, then loads again; a refusal is shown instead. */
    const change = async (run: (client: OpenUpstreamClient) => Promise<ApiResult<unknown>>) => {
        const result = await run(await api());
        if (!result.ok) {
            setProblem(refused(result.error));
            return;
        }
        // The Accounts too: the caller's own role may be what changed.
        await Promise.all([refresh(), accounts.refresh()]);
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
    readonly onRole: (member: Member, role: MemberRole | null) => Promise<void>;
    readonly onRemove: (member: Member) => Promise<void>;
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

function Tokens(props: { readonly tokens: readonly AccountToken[]; readonly owner: boolean; readonly onDelete: (token: AccountToken) => Promise<void> }) {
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
                        <td>{isExpired(token, now) ? <strong>expired {new Date(token.expiresAt).toLocaleDateString()}</strong> : new Date(token.expiresAt).toLocaleDateString()}</td>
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
