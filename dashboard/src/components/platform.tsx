'use client';

import type { PlatformComponent, PlatformDatabase, PlatformReport, SiteInfo } from '@openupstream/sdk';
import { useCallback, useEffect, useState } from 'react';
import { componentStateLabel, databaseInstanceLine, instanceSite, needsAttention, replicasLabel } from '../lib/platform';
import { api, refused } from '../lib/session';
import { siteName } from '../lib/sites';
import { KekTask } from './kek-task';
import { MailHostRecords } from './mail';
import { MailAccounts } from './mail-accounts';

/** How often the page reads the platform again while it is in front, like a Project's page. */
const REFRESH_MS = 10_000;

function DatabaseRow({ database, sites }: { readonly database: PlatformDatabase; readonly sites: readonly SiteInfo[] }) {
    return (
        <tr>
            <td>
                <strong>{database.name}</strong>
                <br />
                <small>
                    <code>{database.id}</code>
                </small>
            </td>
            <td>
                <span className={`state ${database.state}`}>{database.state}</span>{' '}
                {database.failedOver && <span className="state degraded">failed over</span>}
            </td>
            <td>{siteName(database.homeSite, sites)}</td>
            <td>
                {database.instances.length === 0 ? (
                    '–'
                ) : (
                    <ul>
                        {database.instances.map((instance) => (
                            <li key={instance.name}>{databaseInstanceLine(instance, sites)}</li>
                        ))}
                    </ul>
                )}
            </td>
            <td>
                {database.memoryMb} MB, {database.storageGb} GB
            </td>
        </tr>
    );
}

function ComponentRow({ component, sites }: { readonly component: PlatformComponent; readonly sites: readonly SiteInfo[] }) {
    return (
        <tr>
            <td>
                <strong>{component.name}</strong>
            </td>
            <td>
                <span className={`state ${component.state}`}>{componentStateLabel(component)}</span>
            </td>
            <td>{replicasLabel(component)}</td>
            <td>
                {component.instances.length === 0 ? (
                    '–'
                ) : (
                    <ul>
                        {component.instances.map((instance) => (
                            <li key={instance.name}>
                                {instanceSite(instance, sites)}
                                {instance.running ? '' : ', not running'}
                            </li>
                        ))}
                    </ul>
                )}
            </td>
        </tr>
    );
}

/**
 * The platform's own Project, read-only, for madAuth's admins (decision
 * 164): its Databases and components, where each runs and how it is. No
 * buttons: admins are not Members of the platform Account.
 */
export function PlatformPage() {
    const [report, setReport] = useState<PlatformReport | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const refresh = useCallback(async () => {
        const result = await (await api()).getPlatform();
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setReport(result.value);
        }
    }, []);
    useEffect(() => {
        void refresh();
        const timer = window.setInterval(() => {
            if (document.visibilityState === 'visible') {
                void refresh();
            }
        }, REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [refresh]);

    if (report === undefined) {
        // The task does not wait for the report: it matters most when Kubernetes does not answer.
        return (
            <section>
                <h1>Platform</h1>
                <KekTask />
                {problem === undefined ? <p aria-busy="true">Loading…</p> : <p role="alert">{problem}</p>}
            </section>
        );
    }
    const attention = needsAttention(report);
    return (
        <section>
            <h1>Platform</h1>
            <KekTask />
            <p>
                <small>
                    What openupstream itself runs on: the Project <code>{report.project.name}</code> of the Account <code>{report.account.name}</code>.
                    Read-only here; changes go through the install and the runbooks (docs/runbooks).
                </small>
            </p>
            {problem !== undefined && <p role="alert">{problem}</p>}
            {attention.length === 0 ? (
                <p className="notice success">Every Database and component runs as it should.</p>
            ) : (
                <p role="alert">Needs a look: {attention.join(', ')}.</p>
            )}
            <h2>Databases</h2>
            <table>
                <thead>
                    <tr>
                        <th>Database</th>
                        <th>State</th>
                        <th>Home site</th>
                        <th>Instances</th>
                        <th>Size</th>
                    </tr>
                </thead>
                <tbody>
                    {report.databases.map((database) => (
                        <DatabaseRow key={database.id} database={database} sites={report.sites} />
                    ))}
                </tbody>
            </table>
            <p>
                <small>
                    A Database&apos;s primary runs in its Home site and its standby in another Site. After a failover the primary stays where it moved to
                    until a switchover moves it back (docs/runbooks/failover-test.md).
                </small>
            </p>
            <h2>Components</h2>
            <table>
                <thead>
                    <tr>
                        <th>Component</th>
                        <th>State</th>
                        <th>Replicas</th>
                        <th>Where</th>
                    </tr>
                </thead>
                <tbody>
                    {report.components.map((component) => (
                        <ComponentRow key={component.name} component={component} sites={report.sites} />
                    ))}
                </tbody>
            </table>
            <MailHostRecords />
            <MailAccounts />
        </section>
    );
}
