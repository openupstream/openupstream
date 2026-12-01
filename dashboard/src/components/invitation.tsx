'use client';

import type { InvitationView } from '@openupstream/sdk';
import { useEffect, useState } from 'react';
import { CHOSEN_ACCOUNT_KEY, INVITATION_TOKEN_KEY, invitationReach, invitationTokenFrom, sameAddress, storageOf } from '../lib/accounts';
import { api, publicApi, refused, signIn, signOut, useUser } from '../lib/session';

type Looked = { readonly kind: 'loading' } | { readonly kind: 'shown'; readonly view: InvitationView } | { readonly kind: 'problem'; readonly message: string };

/**
 * An invitation's page (decision 142): whom it is for, from whom, into
 * which Account and with what. The token stays in the fragment, which no
 * request carries in its address. Accepting and declining are buttons, so
 * a mail scanner that opens the link changes nothing; they need a sign-in
 * with the invited address, which someone new makes by signing up with it
 * filled in.
 */
export function InvitationPage() {
    const { user } = useUser();
    // Kept in the browser while someone signs up: madAuth's verification link opens this page with a fragment of its own.
    const [token] = useState(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const storage = storageOf(() => window.localStorage);
        const found = invitationTokenFrom(window.location.hash, storage?.getItem(INVITATION_TOKEN_KEY) ?? null);
        if (found !== undefined) {
            storage?.setItem(INVITATION_TOKEN_KEY, found);
        }
        return found;
    });
    const forget = () => storageOf(() => window.localStorage)?.removeItem(INVITATION_TOKEN_KEY);
    const [looked, setLooked] = useState<Looked>({ kind: 'loading' });
    const [answer, setAnswer] = useState<{ readonly busy: boolean; readonly problem?: string }>({ busy: false });

    useEffect(() => {
        if (token === undefined) {
            setLooked({ kind: 'problem', message: 'This link holds no invitation. Open the link from the e-mail as it is.' });
            return;
        }
        void publicApi()
            .lookupInvitation(token)
            .then((result) => {
                if (!result.ok) {
                    // Used, revoked or expired: nothing to come back to.
                    forget();
                }
                setLooked(result.ok ? { kind: 'shown', view: result.value } : { kind: 'problem', message: result.error.message });
            });
    }, [token]);

    if (looked.kind === 'loading' || user === undefined) {
        return <p aria-busy="true">Loading…</p>;
    }
    if (looked.kind === 'problem' || token === undefined) {
        return (
            <section>
                <h1>Invitation</h1>
                <p role="alert">{looked.kind === 'problem' ? looked.message : ''}</p>
            </section>
        );
    }
    const { view } = looked;
    const respond = async (accept: boolean) => {
        setAnswer({ busy: true });
        const client = await api();
        const result = accept ? await client.acceptInvitation(token) : await client.declineInvitation(token);
        if (!result.ok) {
            setAnswer({ busy: false, problem: refused(result.error) });
            return;
        }
        // Out of the address and the browser, so the used link is kept nowhere.
        forget();
        if (accept && result.value !== undefined) {
            // The Account pages show the one just joined, also to a Member of others.
            storageOf(() => window.localStorage)?.setItem(CHOSEN_ACCOUNT_KEY, result.value.accountId);
        }
        window.history.replaceState(null, '', '/invitations');
        window.location.assign(accept ? '/account' : '/');
    };
    return (
        <section>
            <h1>Join {view.accountName}</h1>
            <p>
                {view.invitedBy} invited <strong>{view.email}</strong> to the Account {view.accountName}: {invitationReach(view)}. The invitation can be accepted until{' '}
                {new Date(view.expiresAt).toLocaleString()}.
            </p>
            {answer.problem !== undefined && <p role="alert">{answer.problem}</p>}
            {user === null ? (
                <>
                    <p>Sign in with {view.email}, or sign up with it if you have no account yet.</p>
                    <button type="button" onClick={() => void signIn(view.email)}>
                        Sign in or sign up as {view.email}
                    </button>
                </>
            ) : user.email === undefined || !sameAddress(user.email, view.email) ? (
                <>
                    <p className="notice">
                        You are signed in as {user.email ?? user.id}, but this invitation is for {view.email}. Sign out and sign in with that address, or ask{' '}
                        {view.invitedBy} to invite the address you use.
                    </p>
                    <button type="button" className="secondary" onClick={() => void signOut()}>
                        Sign out
                    </button>
                </>
            ) : (
                <div role="group">
                    <button type="button" aria-busy={answer.busy} disabled={answer.busy} onClick={() => void respond(true)}>
                        Accept and join {view.accountName}
                    </button>
                    <button type="button" className="secondary" disabled={answer.busy} onClick={() => void respond(false)}>
                        Decline
                    </button>
                </div>
            )}
        </section>
    );
}
