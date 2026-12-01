'use client';

import { type Account, type ApiResult, type OpenUpstreamClient } from '@openupstream/sdk';
import type { MadauthUser } from '@madauth/web';
import { useEffect, useState } from 'react';
import { deletionBlockers, deletionRefusal } from '../lib/login-deletion';
import { useLegalPages } from './legal';
import { api, deleteLogin, refused, signIn } from '../lib/session';

/** The Accounts that hold the deletion back (`deletionBlockers`), from the Accounts the person owns and every Project they reach. */
const loadBlockers = async (client: OpenUpstreamClient, subject: string): Promise<ApiResult<Pick<Account, 'id' | 'name'>[]>> => {
    const accounts = await client.listAccounts();
    if (!accounts.ok) {
        return accounts;
    }
    const ownedAccounts = accounts.value.filter((account) => account.role === 'owner');
    const [projects, ...members] = await Promise.all([client.listProjects(), ...ownedAccounts.map((account) => client.listMembers(account.id))]);
    if (!projects.ok) {
        return projects;
    }
    const failed = members.find((result) => !result.ok);
    if (failed !== undefined && !failed.ok) {
        return failed;
    }
    const owned = ownedAccounts.map((account, i) => {
        const result = members[i];
        return { account, members: result !== undefined && result.ok ? result.value : [] };
    });
    return { ok: true, value: deletionBlockers(subject, owned, projects.value) };
};

/**
 * `/delete-login` (decision 226): deletes the person's login at madAuth,
 * after they gave every Account they alone own another owner or emptied
 * it. madAuth asks for a sign-in within two minutes and, with the
 * authenticator app, for its code; the control plane removes them from
 * every Account when madAuth tells it.
 */
export function LoginDeletion({ user }: { readonly user: MadauthUser }) {
    const [blockers, setBlockers] = useState<Pick<Account, 'id' | 'name'>[] | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [understood, setUnderstood] = useState(false);
    const [code, setCode] = useState('');
    const [deleting, setDeleting] = useState(false);
    const [needsSignIn, setNeedsSignIn] = useState(false);
    const legal = useLegalPages();

    useEffect(() => {
        let current = true;
        void (async () => {
            const result = await loadBlockers(await api(), user.id);
            if (current) {
                result.ok ? setBlockers(result.value) : setProblem(refused(result.error));
            }
        })();
        return () => {
            current = false;
        };
    }, [user.id]);

    const submit = async () => {
        setDeleting(true);
        setProblem(undefined);
        const refusal = await deleteLogin(code);
        setDeleting(false);
        // On success madAuth signs the page out, and the welcome page replaces this one.
        if (refusal !== undefined) {
            setProblem(deletionRefusal(refusal.code, refusal.message));
            setNeedsSignIn(refusal.code === 'reauth_required');
        }
    };

    return (
        <section>
            <h1>Delete my login</h1>
            <p>
                This deletes your login, {user.email ?? user.id}: your e-mail address and name, your password, passkeys, authenticator app and recovery codes,
                linked Google or GitHub account, your API keys and your sessions. You leave every Account you are a Member of, and your Postgres roles are dropped.
                It cannot be undone; you can sign up again later with the same address, as someone new.
            </p>
            <p>
                What stays: the Accounts themselves and their Projects, which belong to their owners; your address as the sender of invitations, until 30 days after
                they ended; and copies in logs and backups until they expire, as the{' '}
                {legal === undefined ? 'privacy notice' : <a href={legal.privacyUrl}>privacy notice</a>} says.
            </p>
            {blockers === undefined && problem === undefined && <p aria-busy="true">Loading…</p>}
            {blockers !== undefined && blockers.length > 0 && (
                <div className="notice">
                    <p>First give these Accounts another owner, or delete their Projects and remove their other Members:</p>
                    <ul>
                        {blockers.map((account) => (
                            <li key={account.id}>{account.name}</li>
                        ))}
                    </ul>
                    <p>
                        You change roles and remove Members on the <a href="/account">Account page</a>.
                    </p>
                </div>
            )}
            {blockers !== undefined && blockers.length === 0 && (
                <form
                    className="stacked"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void submit();
                    }}
                >
                    <label>
                        Code from your authenticator app, or a recovery code (only if you set up the app)
                        <input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" disabled={deleting} />
                    </label>
                    <label className="check">
                        <input type="checkbox" checked={understood} onChange={(event) => setUnderstood(event.target.checked)} disabled={deleting} /> I understand that my
                        login is deleted for good
                    </label>
                    <button type="submit" className="danger" disabled={!understood || deleting} aria-busy={deleting}>
                        Delete my login
                    </button>
                </form>
            )}
            {problem !== undefined && <p role="alert">{problem}</p>}
            {needsSignIn && (
                <button type="button" onClick={() => void signIn(user.email ?? undefined).then(() => setNeedsSignIn(false))}>
                    Sign in again
                </button>
            )}
        </section>
    );
}
