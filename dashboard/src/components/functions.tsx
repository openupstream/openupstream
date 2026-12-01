'use client';

import type { FunctionResource, ResourceUsage } from '@openupstream/sdk';
import { useState } from 'react';
import { environmentSummary } from '../lib/environment';
import { componentSummary, concurrencySummary, deployCommand, lastHourSummary, limitsSummary, originsSummary } from '../lib/functions';
import { Logs } from './logs';

/**
 * A Function (a Front Function to customers): the component it runs, its
 * limits, origins, Secrets and Variables, its last hour, where it is served,
 * its log, and delete. A new component is deployed with `oup function
 * deploy`, which uploads it; the page does not.
 */
export function FunctionCard(props: {
    readonly fn: FunctionResource;
    readonly usage: ResourceUsage | undefined;
    readonly servedAt: readonly string[];
    readonly onDelete: () => Promise<string | undefined>;
}) {
    const { fn, usage, servedAt } = props;
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const lines = [originsSummary(fn), environmentSummary(fn), lastHourSummary(usage)].filter((line) => line !== undefined);
    return (
        <li>
            <div className="resource-head">
                <span>
                    <strong>{fn.name}</strong>
                </span>
                <span className="actions">
                    <button
                        type="button"
                        className="link danger"
                        disabled={busy}
                        onClick={() => {
                            if (window.confirm(`Delete the Function ${fn.name}? The runner stops serving it.`)) {
                                setBusy(true);
                                void props.onDelete().then((refusal) => {
                                    setProblem(refusal);
                                    setBusy(false);
                                });
                            }
                        }}
                    >
                        Delete
                    </button>
                </span>
            </div>
            <small>
                <code>{componentSummary(fn)}</code>, deployed {new Date(fn.updatedAt).toLocaleString()}
                <br />
                {limitsSummary(fn)}
                <br />
                {concurrencySummary(fn)}
                {lines.map((line) => (
                    <span key={line}>
                        <br />
                        {line}
                    </span>
                ))}
                <br />
                {servedAt.length === 0 ? (
                    'Not served: no Route goes to it.'
                ) : (
                    <>
                        Served at{' '}
                        {servedAt.map((url, index) => (
                            <span key={url}>
                                {index > 0 && ', '}
                                <a href={url} target="_blank" rel="noreferrer">
                                    {url}
                                </a>
                            </span>
                        ))}
                    </>
                )}
                <br />
                Deployed with oup, which uploads the component: <code>{deployCommand(fn)}</code>, with flags for its limits, origins, Secrets and Variables (<a href="/cli">CLI</a>).
            </small>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <Logs source={(client, query, signal) => client.functionLogs(fn.projectId, fn.id, query, signal)} />
        </li>
    );
}
