'use client';

import { MAIL_LIMITS, type MailAccount, type MailAccountInput, type MailSending } from '@openupstream/sdk';
import { useCallback, useEffect, useState } from 'react';
import { mailRates, pauseLabel, typedLimit } from '../lib/mail';
import { api, refused } from '../lib/session';

const REFRESH_MS = 30_000;

/** What the Project's Account may send, in its Mail section (decision 266); nothing where the control plane does not say. */
export function MailSendingStatus({ projectId }: { readonly projectId: string }) {
    const [sending, setSending] = useState<MailSending | undefined>(undefined);
    useEffect(() => {
        const read = () =>
            void api()
                .then((client) => client.getMailSending(projectId))
                .then((result) => setSending(result.ok ? result.value : undefined))
                .catch(() => undefined);
        read();
        const timer = setInterval(() => document.visibilityState === 'visible' && read(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [projectId]);
    if (sending === undefined) {
        return null;
    }
    return (
        <>
            {sending.paused !== null && (
                <p role="alert">
                    This Account cannot send since {new Date(sending.paused.at).toLocaleString()}: {pauseLabel[sending.paused.reason]}. New Messages are refused and those
                    already accepted wait. Contact support with the cause and what you changed.
                </p>
            )}
            <p>
                <small>
                    Sent to {sending.acceptedLast24h.toLocaleString()} of {sending.sendLimit.toLocaleString()} recipients in the last 24 hours, all Projects of the Account together.
                    {sending.probation &&
                        ` A new Account is on probation: the limit rises to ${MAIL_LIMITS.sendLimit.toLocaleString()} after ${MAIL_LIMITS.probation.days} days and ${MAIL_LIMITS.probation.delivered.toLocaleString()} delivered Messages with few bounces and complaints.`}
                </small>
            </p>
        </>
    );
}

/** The Accounts that send, on the Platform page: their rates, their limit, and pausing them. */
export function MailAccounts() {
    const [accounts, setAccounts] = useState<readonly MailAccount[] | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const load = useCallback(async () => {
        const result = await (await api()).listMailAccounts();
        // A 503 is an installation without Mail, a 404 a control plane from before this.
        setProblem(result.ok || result.error.status === 503 || result.error.status === 404 ? undefined : refused(result.error));
        setAccounts(result.ok ? result.value : undefined);
    }, []);
    useEffect(() => {
        const read = () => void load().catch(() => undefined);
        read();
        const timer = setInterval(() => document.visibilityState === 'visible' && read(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);
    const change = async (account: MailAccount, input: MailAccountInput) => {
        const changed = await (await api()).changeMailAccount(account.accountId, input);
        await load();
        if (!changed.ok) {
            setProblem(refused(changed.error));
        }
    };
    const askLimit = (account: MailAccount) => {
        const typed = window.prompt(`Recipients ${account.accountName} may send to in 24 hours; empty for its pool's own limit`, account.ownLimit === null ? '' : String(account.ownLimit));
        if (typed === null) {
            return;
        }
        const sendLimit = typedLimit(typed);
        if (sendLimit === undefined) {
            setProblem('A limit is a whole number up to 10,000,000, or empty.');
            return;
        }
        void change(account, { sendLimit });
    };
    if (accounts === undefined) {
        return problem === undefined ? null : <p role="alert">What Accounts send could not be read: {problem}</p>;
    }
    return (
        <>
            <h3>Accounts that send</h3>
            <p>
                <small>
                    An Account is paused by itself when, in {MAIL_LIMITS.pause.days} days, at least {MAIL_LIMITS.pause.bounces} Messages and{' '}
                    {MAIL_LIMITS.pause.bounceRate * 100} % went to missing addresses, or at least {MAIL_LIMITS.pause.complaints} and {MAIL_LIMITS.pause.complaintRate * 100} % were
                    reported as spam. Its owners get an e-mail.
                </small>
            </p>
            {problem !== undefined && <p role="alert">{problem}</p>}
            {accounts.length === 0 ? (
                <p>
                    <small>None yet.</small>
                </p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>Account</th>
                            <th>State</th>
                            <th>Last 24 hours</th>
                            <th>Last {MAIL_LIMITS.pause.days} days</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody>
                        {accounts.map((account) => (
                            <tr key={account.accountId}>
                                <td>
                                    <strong>{account.accountName}</strong>
                                    <br />
                                    <small>
                                        <code>{account.accountId}</code>
                                    </small>
                                </td>
                                <td>
                                    <span className={`state ${account.paused === null ? 'ready' : 'degraded'}`}>{account.paused === null ? 'sending' : 'paused'}</span>
                                    <br />
                                    <small>{account.paused === null ? (account.pool === 'probation' ? 'on probation' : 'main pool') : pauseLabel[account.paused.reason]}</small>
                                </td>
                                <td>
                                    {account.acceptedLast24h.toLocaleString()} of {account.sendLimit.toLocaleString()}
                                </td>
                                <td>
                                    {account.week.delivered.toLocaleString()} delivered
                                    <br />
                                    <small>{mailRates(account)}</small>
                                </td>
                                <td>
                                    <button type="button" className="link" onClick={() => askLimit(account)}>
                                        Set limit
                                    </button>{' '}
                                    <button
                                        type="button"
                                        className={account.paused === null ? 'link danger' : 'link'}
                                        onClick={() => {
                                            const question =
                                                account.paused === null
                                                    ? `Pause ${account.accountName}? Its Messages are refused, those queued wait, and its owners get an e-mail.`
                                                    : `Let ${account.accountName} send again? Its rates start anew and what is queued goes out.`;
                                            if (window.confirm(question)) {
                                                void change(account, { paused: account.paused === null });
                                            }
                                        }}
                                    >
                                        {account.paused === null ? 'Pause' : 'Lift pause'}
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </>
    );
}
