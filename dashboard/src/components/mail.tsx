'use client';

import type { MailDomain, MailDomainInput, MailHostReport } from '@openupstream/sdk';
import { useEffect, useState } from 'react';
import { lostFrom, mailDomainLabel, mailDomainProblem, purposeLabel, recordStateLabel } from '../lib/mail';
import { hostnameOf } from '../lib/routing';
import { api, refused } from '../lib/session';
import { OneFieldForm } from './routing';

/** What a change answers: undefined when it was done, what the API refused otherwise. */
type Change = Promise<string | undefined>;

/** A Mail domain: whether it is verified, and its DNS records with what was found. */
export function MailDomainCard(props: { readonly mail: MailDomain; readonly onVerify: () => Change; readonly onDelete: () => Change }) {
    const { mail } = props;
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const act = async (run: () => Change) => {
        setBusy(true);
        setProblem(await run());
        setBusy(false);
    };
    const pending = mail.verification.state === 'pending';
    const lost = lostFrom(mail);
    return (
        <li>
            <div className="resource-head">
                <span>
                    <strong>{mail.domain}</strong> <span className={`state ${pending || lost !== undefined ? 'pending' : 'ready'}`}>{mailDomainLabel(mail)}</span>
                </span>
                <span className="actions">
                    <button type="button" className="link" disabled={busy} onClick={() => void act(props.onVerify)}>
                        {busy ? 'Working…' : 'Check now'}
                    </button>
                    <button
                        type="button"
                        className="link danger"
                        disabled={busy}
                        onClick={() => {
                            if (window.confirm(`Delete the Mail domain ${mail.domain}? Nothing can be sent from it any more.`)) {
                                void act(props.onDelete);
                            }
                        }}
                    >
                        Delete
                    </button>
                </span>
            </div>
            {pending && <p className="notice">Publish the two DKIM records at your DNS provider. They prove that the domain is yours; it is verified by itself once they are found.</p>}
            {lost !== undefined && <p role="alert">Its DKIM records are not found any more. Publish them again by {lost.toLocaleString()}, or the domain is no longer verified.</p>}
            {problem !== undefined && <p role="alert">{problem}</p>}
            <table>
                <thead>
                    <tr>
                        <th>For</th>
                        <th>Record</th>
                        <th>Value</th>
                        <th>Last check</th>
                    </tr>
                </thead>
                <tbody>
                    {mail.records.map((record) => (
                        <tr key={record.name}>
                            <td>{purposeLabel(record)}</td>
                            <td>
                                {record.type} <code>{record.name}</code>
                            </td>
                            <td>
                                <code>{record.value}</code>
                            </td>
                            <td>{recordStateLabel[record.state]}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <p>
                {(mail.grants ?? []).length === 0 ? (
                    <>
                        No Service or Job may send from it yet: <code>oup mail grant {mail.domain} --service &lt;name&gt;</code>
                    </>
                ) : (
                    <>May send from it: {(mail.grants ?? []).map((grant) => `${grant.holder === 'service' ? 'Service' : 'Job'} ${grant.name}`).join(', ')}</>
                )}
            </p>
            {mail.checkedAt !== null && <small>Checked {new Date(mail.checkedAt).toLocaleString()}. A DMARC policy you have already is fine.</small>}
        </li>
    );
}

export function MailDomainForm(props: { readonly existing: readonly MailDomain[]; readonly onCreate: (input: MailDomainInput) => Change }) {
    return (
        <>
            <h3>New Mail domain</h3>
            <OneFieldForm
                label="Domain"
                placeholder="example.com"
                submit="Add Mail domain"
                note="Any address at it can send. A subdomain, such as mail.example.com, keeps its reputation apart from your main domain's."
                onSubmit={async (typed) => {
                    const domain = hostnameOf(typed);
                    return mailDomainProblem(domain, props.existing) ?? (await props.onCreate({ domain }));
                }}
            />
        </>
    );
}

/** The installation's own DNS records for Mail (decision 253), on the Platform page; nothing without Mail. */
export function MailHostRecords() {
    const [report, setReport] = useState<MailHostReport | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    useEffect(() => {
        const read = async () => {
            const result = await (await api()).getMailHost();
            // A 503 is an installation without Mail, a 404 a control plane from before it.
            setProblem(result.ok || result.error.status === 503 || result.error.status === 404 ? undefined : refused(result.error));
            setReport(result.ok ? result.value : undefined);
        };
        // The import of madAuth failing is the page's own problem, shown by the shell.
        read().catch(() => undefined);
    }, []);
    if (report === undefined) {
        return problem === undefined ? null : <p role="alert">The records for Mail could not be read: {problem}</p>;
    }
    return (
        <>
            <h2>Mail</h2>
            <p>
                <small>
                    The DKIM records of every Mail domain, set once in the zone <code>{report.hostDomain}</code>. Without them no signature verifies.
                </small>
            </p>
            <table>
                <thead>
                    <tr>
                        <th>Record</th>
                        <th>Value</th>
                        <th>Now</th>
                    </tr>
                </thead>
                <tbody>
                    {report.records.map((record) => (
                        <tr key={record.name}>
                            <td>
                                {record.type} <code>{record.name}</code>
                            </td>
                            <td>
                                <code style={{ wordBreak: 'break-all' }}>{record.value}</code>
                            </td>
                            <td>{recordStateLabel[record.state]}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </>
    );
}
