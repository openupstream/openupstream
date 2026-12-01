'use client';

import type { Secret } from '@openupstream/sdk';
import { useState } from 'react';

/**
 * The Project's Secrets by name. A value is set with `oup secret set`: the
 * page has no field for one (decision 129), and the API never returns one.
 */
export function Secrets(props: { readonly secrets: readonly Secret[]; readonly onDelete: (name: string) => Promise<string | undefined> }) {
    const { secrets } = props;
    const [busy, setBusy] = useState(false);
    // A refusal is about the Secrets there were then: gone once they differ.
    const [problem, setProblem] = useState<{ readonly text: string; readonly about: string } | undefined>(undefined);
    const about = secrets.map((secret) => `${secret.name} ${secret.updatedAt}`).join(' ');
    return (
        <>
            {secrets.length === 0 ? (
                <p>No Secrets yet. A Secret is a value such as an API key, stored encrypted, that the Services and Jobs naming it get as an environment variable.</p>
            ) : (
                <table>
                    <thead>
                        <tr>
                            <th>Name</th>
                            <th>Value set</th>
                            <th>Named by</th>
                            <th />
                        </tr>
                    </thead>
                    <tbody>
                        {secrets.map((secret) => (
                            <tr key={secret.id}>
                                <td>
                                    <code>{secret.name}</code>
                                </td>
                                <td>{new Date(secret.updatedAt).toLocaleString()}</td>
                                <td>{secret.usedBy.length === 0 ? <small>unused: no container gets it</small> : secret.usedBy.map((user) => `${user.kind === 'service' ? 'Service' : user.kind === 'job' ? 'Job' : 'Function'} ${user.name}`).join(', ')}</td>
                                <td>
                                    <button
                                        type="button"
                                        className="link danger"
                                        disabled={busy || secret.usedBy.length > 0}
                                        title={secret.usedBy.length > 0 ? 'Untick it on the Services and Jobs that name it first' : undefined}
                                        onClick={() => {
                                            if (window.confirm(`Delete the Secret ${secret.name}?`)) {
                                                setBusy(true);
                                                void props.onDelete(secret.name).then((refusal) => {
                                                    setProblem(refusal === undefined ? undefined : { text: refusal, about });
                                                    setBusy(false);
                                                });
                                            }
                                        }}
                                    >
                                        Delete
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {problem !== undefined && problem.about === about && <p role="alert">{problem.text}</p>}
            <p>
                <small>
                    A value is set, and replaced, with <a href="/cli">oup secret set NAME</a>, which reads it from its input; it is never typed into this page and never shown anywhere. A Service or Job gets a Secret once it is ticked in its form (Change), or named with <a href="/cli">oup service deploy --secret NAME</a>; changing a value restarts the Services that name it.
                </small>
            </p>
        </>
    );
}
