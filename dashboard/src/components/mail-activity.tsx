'use client';

import { MAIL_LIMITS, type MailEvent, type MailSuppression, type MailWebhook } from '@openupstream/sdk';
import { useCallback, useEffect, useState } from 'react';
import { mailEventLabel, webhookLabel, webhookProblem } from '../lib/mail';
import { api, refused } from '../lib/session';
import { OneFieldForm } from './routing';

/** How many of each are shown; `oup mail log` and `oup mail suppression` have the rest. */
const SHOWN = 50;
const REFRESH_MS = 10_000;

interface Activity {
    readonly events: readonly MailEvent[];
    readonly suppressions: readonly MailSuppression[];
    readonly webhook: MailWebhook | undefined;
}

/** What became of the Project's Messages, whom nothing is sent to any more, and the webhook; read while the Mail section is open. */
export function MailActivity({ projectId }: { readonly projectId: string }) {
    const [activity, setActivity] = useState<Activity | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    /** Answered once, so it stays here until the page is left. */
    const [secret, setSecret] = useState<string | undefined>(undefined);
    const load = useCallback(async () => {
        const client = await api();
        const [events, suppressions, webhook] = await Promise.all([
            client.listMailEvents(projectId, { limit: SHOWN }),
            client.listMailSuppressions(projectId, { limit: SHOWN }),
            client.getMailWebhook(projectId),
        ]);
        if (!events.ok || !suppressions.ok) {
            const failed = !events.ok ? events : suppressions;
            // A 404 is a control plane from before Delivery events (or its old replica during an update).
            return setProblem(failed.ok || failed.error.status === 404 ? undefined : refused(failed.error));
        }
        if (!webhook.ok && webhook.error.status !== 404) {
            return setProblem(refused(webhook.error));
        }
        setProblem(undefined);
        setActivity({ events: events.value, suppressions: suppressions.value, webhook: webhook.ok ? webhook.value : undefined });
    }, [projectId]);
    useEffect(() => {
        const read = () => void load().catch(() => undefined);
        read();
        const timer = setInterval(() => document.visibilityState === 'visible' && read(), REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);

    /** Runs a change, reads everything again and answers what was refused. */
    const change = async (run: (client: Awaited<ReturnType<typeof api>>) => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: Parameters<typeof refused>[0] }>) => {
        const done = await run(await api());
        await load();
        return done.ok ? undefined : refused(done.error);
    };
    const act = async (run: Parameters<typeof change>[0]) => setProblem(await change(run));
    const setWebhook = (url: string) =>
        change(async (client) => {
            const put = await client.putMailWebhook(projectId, { url });
            if (put.ok && put.value.secret !== undefined) {
                setSecret(put.value.secret);
            }
            return put;
        });

    if (activity === undefined) {
        return problem === undefined ? null : <p role="alert">What became of the Messages could not be read: {problem}</p>;
    }
    const { events, suppressions, webhook } = activity;
    return (
        <>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <h3>What became of your Messages</h3>
            {events.length === 0 ? (
                <p>
                    <small>Nothing was sent in the last {MAIL_LIMITS.eventDays} days.</small>
                </p>
            ) : (
                <>
                    <table className="events">
                        <tbody>
                            {events.map((event) => (
                                <tr key={event.id}>
                                    <td>
                                        <small>{new Date(event.at).toLocaleString()}</small>
                                    </td>
                                    <td>{event.recipient ?? 'recipient not named'}</td>
                                    <td>
                                        {mailEventLabel(event)}
                                        {event.response !== null && (
                                            <>
                                                <br />
                                                <small>{event.response}</small>
                                            </>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    {events.length === SHOWN && (
                        <p>
                            <small>
                                The newest {SHOWN}; <code>oup mail log</code> shows more, by Message, recipient or type.
                            </small>
                        </p>
                    )}
                </>
            )}
            <h3>Suppression list</h3>
            <p>
                <small>Addresses this Project no longer sends to, because they do not exist or their owner reported a Message as spam.</small>
            </p>
            {suppressions.length === 0 ? (
                <p>
                    <small>None.</small>
                </p>
            ) : (
                <table className="events">
                    <tbody>
                        {suppressions.map((entry) => (
                            <tr key={entry.id}>
                                <td>
                                    <small>{new Date(entry.createdAt).toLocaleString()}</small>
                                </td>
                                <td>{entry.address}</td>
                                <td>{entry.reason === 'bounced' ? 'no such address' : 'reported as spam'}</td>
                                <td>
                                    <button
                                        type="button"
                                        className="link"
                                        onClick={() => {
                                            if (window.confirm(`Send to ${entry.address} again? Sending to people who do not want it harms your domain's reputation.`)) {
                                                void act((client) => client.deleteMailSuppression(projectId, entry.address));
                                            }
                                        }}
                                    >
                                        Remove
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {suppressions.length === SHOWN && (
                <p>
                    <small>
                        The newest {SHOWN}; <code>oup mail suppression list</code> shows all.
                    </small>
                </p>
            )}
            <h3>Webhook</h3>
            {webhook !== undefined && (
                <>
                    <p>
                        <code>{webhook.url}</code> <span className={`state ${webhook.failingSince === null ? 'ready' : 'pending'}`}>{webhookLabel(webhook)}</span>{' '}
                        <button
                            type="button"
                            className="link"
                            onClick={() => {
                                if (window.confirm(`Replace the webhook's secret? The old one keeps signing beside the new one for ${MAIL_LIMITS.webhookSecretOverlapHours} hours.`)) {
                                    void act(async (client) => {
                                        const rotated = await client.rotateMailWebhookSecret(projectId);
                                        if (rotated.ok) {
                                            setSecret(rotated.value.secret);
                                        }
                                        return rotated;
                                    });
                                }
                            }}
                        >
                            Replace secret
                        </button>{' '}
                        <button
                            type="button"
                            className="link danger"
                            onClick={() => {
                                if (window.confirm('Delete the webhook? Nothing is sent to it any more.')) {
                                    setSecret(undefined);
                                    void act((client) => client.deleteMailWebhook(projectId));
                                }
                            }}
                        >
                            Delete
                        </button>
                    </p>
                    {webhook.failingSince !== null && (
                        <p role="alert">
                            Calls fail since {new Date(webhook.failingSince).toLocaleString()}: {webhook.lastError}. {webhook.waiting} events wait, each {MAIL_LIMITS.webhookHoldHours} hours at most, and are sent once it answers
                            again.
                        </p>
                    )}
                </>
            )}
            {secret !== undefined && (
                <p className="notice">
                    The secret its calls are signed with, shown only now: <code>{secret}</code>
                </p>
            )}
            <OneFieldForm
                key={webhook?.url ?? 'none'}
                label={webhook === undefined ? 'URL' : 'Another URL'}
                placeholder="https://example.com/hooks/mail"
                submit={webhook === undefined ? 'Set webhook' : 'Change URL'}
                note="An address of your app that each of these events is sent to as it happens, signed as Standard Webhooks (standardwebhooks.com)."
                onSubmit={async (typed) => webhookProblem(typed.trim()) ?? (await setWebhook(typed.trim()))}
            />
        </>
    );
}
