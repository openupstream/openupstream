'use client';

import type { Key, KeyCall } from '@openupstream/sdk';
import { useRef, useState } from 'react';
import { callNeedsLook, callerLabel, contextLabel, grantLabel, keyStateLabel, outcomeLabel } from '../lib/keys';

/** How many of a Key's newest calls the page lists; `oup key log` lists more. */
export const LISTED_CALLS = 50;

/** A Key's newest calls, read when its "Calls" is opened and again on "Refresh". */
function Calls(props: { readonly load: () => Promise<readonly KeyCall[] | string> }) {
    const [calls, setCalls] = useState<readonly KeyCall[] | string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    // The read whose result counts: closing, or reading again, makes an earlier one's result stale.
    const current = useRef(0);
    const read = () => {
        const mine = ++current.current;
        setBusy(true);
        void props.load().then((loaded) => {
            if (current.current === mine) {
                setCalls(loaded);
                setBusy(false);
            }
        });
    };
    const close = () => {
        current.current += 1;
        setBusy(false);
        setCalls(undefined);
    };
    if (calls === undefined) {
        return (
            <button type="button" className="link" disabled={busy} onClick={read}>
                {busy ? 'Reading…' : 'Calls'}
            </button>
        );
    }
    const buttons = (
        <>
            <button type="button" className="link" disabled={busy} onClick={read}>
                {busy ? 'Reading…' : 'Refresh'}
            </button>{' '}
            <button type="button" className="link" onClick={close}>
                Close
            </button>
        </>
    );
    if (typeof calls === 'string') {
        return (
            <>
                <p role="alert">{calls}</p>
                <p>{buttons}</p>
            </>
        );
    }
    return (
        <>
            {calls.length === 0 ? (
                <p>No calls in the last 30 days.</p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>When</th>
                            <th>Who</th>
                            <th>What</th>
                            <th>Outcome</th>
                            <th>Version</th>
                            <th>Context</th>
                        </tr>
                    </thead>
                    <tbody>
                        {calls.map((call) => (
                            <tr key={call.id}>
                                <td>{new Date(call.at).toLocaleString()}</td>
                                <td>{callerLabel(call)}</td>
                                <td>{call.operation}</td>
                                <td>{callNeedsLook(call) ? <strong>{outcomeLabel(call)}</strong> : outcomeLabel(call)}</td>
                                <td>{call.version ?? ''}</td>
                                <td>
                                    <code>{contextLabel(call.context)}</code>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            <p>
                {buttons}
                {calls.length === LISTED_CALLS && (
                    <small>
                        {' '}
                        The newest {LISTED_CALLS}; <a href="/cli">oup key log</a> lists up to 1000.
                    </small>
                )}
            </p>
        </>
    );
}

/**
 * The Project's Keys: which Services and Jobs may encrypt and decrypt with
 * each, and who did (decisions 167 to 169). Read only: a Key is created,
 * rotated, granted and deleted with `oup key`, as a Secret's value is set
 * with `oup secret set` (decision 129); values are never shown, since the
 * platform records none.
 */
export function Keys(props: { readonly keys: readonly Key[]; readonly loadCalls: (keyId: string) => Promise<readonly KeyCall[] | string> }) {
    const { keys } = props;
    return (
        <>
            {keys.length === 0 ? (
                <p>
                    No Keys yet. A Key encrypts small values, such as a password your app stores for a user, without ever leaving the platform: one Service may
                    encrypt with it and another decrypt.
                </p>
            ) : (
                <ul className="resources">
                    {keys.map((key) => (
                        <li key={key.id}>
                            <h3>
                                <code>{key.name}</code> <small>version {key.version}</small>
                            </h3>
                            <p>
                                {key.state === 'active' ? keyStateLabel(key) : <strong>{keyStateLabel(key)}</strong>}, last rotated {new Date(key.rotatedAt).toLocaleDateString()}
                            </p>
                            {key.grants.length === 0 ? (
                                <p>No Service or Job may use it yet.</p>
                            ) : (
                                <ul>
                                    {key.grants.map((grant) => (
                                        <li key={`${grant.holder} ${grant.id}`}>{grantLabel(grant)}</li>
                                    ))}
                                </ul>
                            )}
                            <Calls load={() => props.loadCalls(key.id)} />
                        </li>
                    ))}
                </ul>
            )}
            <p>
                <small>
                    Keys are managed with <a href="/cli">oup key</a>: create, rotate, grant a Service or Job, delete. People cannot encrypt or decrypt; a Key&apos;s calls
                    are kept 30 days, without the values.
                </small>
            </p>
        </>
    );
}
