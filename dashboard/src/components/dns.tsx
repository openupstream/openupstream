'use client';

import { DNS_TTL, type DnsRecord, type DnsRecordInput, type DnsZone, type DnsZoneInput, dnsZoneState } from '@openupstream/sdk';
import { type FormEvent, Fragment, useCallback, useEffect, useState } from 'react';
import { NEW_RECORD, RECORD_TYPES, type RecordFields, dnsDomainProblem, dsText, fieldsOf, foreignDs, recordInput, recordProblem, zoneLabel } from '../lib/dns';
import { hostnameOf } from '../lib/routing';
import { api, refused } from '../lib/session';
import { OneFieldForm } from './routing';

/** What a change answers: undefined when it was done, what the API refused otherwise. */
type Change = Promise<string | undefined>;

function Nameservers({ names }: { readonly names: readonly string[] }) {
    return (
        <dl>
            {names.map((name) => (
                <Fragment key={name}>
                    <dt>Nameserver</dt>
                    <dd>
                        <code>{name}</code>
                    </dd>
                </Fragment>
            ))}
        </dl>
    );
}

/** What is left to do before the domain is in use, and what is wrong with one that is. */
function NextStep({ zone, busy, onVerify }: { readonly zone: DnsZone; readonly busy: boolean; readonly onVerify: () => void }) {
    const { domain, verification } = zone;
    const state = dnsZoneState(zone);
    const empty = zone.recordCount === 0 && (
        <p>
            <strong>Bring its records first.</strong> Export a zone file at the present DNS provider and import it under Records, or add them by hand. Without them the domain&apos;s website and e-mail
            stop when its nameservers change.
        </p>
    );
    if (verification.state === 'pending') {
        return (
            <div className="notice">
                {empty}
                To prove that the domain is yours, publish this record at its present DNS provider, then verify. Nothing changes for the domain by that.
                <dl>
                    <dt>TXT</dt>
                    <dd>
                        <code>{verification.txtRecord.name}</code> with the value <code>{verification.txtRecord.value}</code>
                    </dd>
                </dl>
                <button type="button" disabled={busy} onClick={onVerify}>
                    {busy ? 'Looking it up…' : 'Verify'}
                </button>
                <details>
                    <summary>The domain is new, or has no DNS provider</summary>
                    <p>
                        Then set these nameservers at its registrar instead, and verify. Not for a domain in use: until it is verified, nothing answers for it, neither its website nor its e-mail.
                    </p>
                    <Nameservers names={verification.nameservers} />
                </details>
            </div>
        );
    }
    return (
        <>
            {foreignDs(zone) && (
                <p role="alert">
                    {state === 'active' || state === 'partly'
                        ? `${domain} does not resolve for everyone: its registrar has a DS record (DNSSEC) of another DNS provider. Delete it there.`
                        : `The registrar of ${domain} has a DS record (DNSSEC) of another DNS provider. Delete it there and wait a day before you change the nameservers: with it, resolvers refuse our answers.`}
                </p>
            )}
            {state === 'refused' && <p role="alert">The nameservers refuse this domain: {zone.publication?.reason ?? 'no reason given'}</p>}
            {state === 'publishing' && <div className="notice">Our nameservers get this domain within a minute.{verification.by === 'txt' && ' Change nothing at its registrar before.'}</div>}
            {state === 'nameservers' && (
                <div className="notice">
                    {empty}
                    Now set these nameservers for {domain} at its registrar, in place of all others. For a subdomain, set them as its NS records at its domain&apos;s DNS provider.
                    <Nameservers names={zone.nameservers} />
                    <small>This is noticed within a few minutes. Some registrars take hours to pass the change on.</small>
                </div>
            )}
            {state === 'partly' && (
                <div className="notice">
                    {domain} also has nameservers that are not ours, whose answers may differ. Leave only these at its registrar:
                    <Nameservers names={zone.nameservers} />
                </div>
            )}
        </>
    );
}

/** The domain's signing: on and off, and what to enter at the registrar and when. */
function Signing({ zone, busy, onSwitch }: { readonly zone: DnsZone; readonly busy: boolean; readonly onSwitch: (on: boolean) => void }) {
    const { dnssec } = zone;
    // Signing starts once the domain is in use; before that there is nothing to do here.
    if (dnssec === null || (dnssec.signing === 'off' && dnsZoneState(zone) !== 'active')) {
        return null;
    }
    const ds = dnssec.dsRecord;
    const atRegistrar = dnssec.parent?.state === 'ours';
    const label = { off: 'off', starting: 'being switched on', stopping: 'being switched off', on: atRegistrar ? 'on' : 'waiting for the DS record' }[dnssec.signing];
    return (
        <details>
            <summary>DNSSEC: {label}</summary>
            <p>Signs the domain&apos;s answers, so that nobody can forge them on the way.</p>
            {dnssec.signing === 'on' && atRegistrar && (
                <p>The registrar has the DS record. Before you move the domain to another DNS provider, delete that record there and wait a day.</p>
            )}
            {dnssec.cachedUntil !== null && (
                <p>
                    The DS record is gone from the registrar. Resolvers may keep it until {new Date(dnssec.cachedUntil).toLocaleString()}: DNSSEC can be switched off after that.
                </p>
            )}
            {dnssec.signing === 'on' && !atRegistrar && ds !== null && (
                <div className="notice">
                    {ds.enterFrom === null
                        ? 'Do not enter the DS record while the domain has other nameservers than ours.'
                        : new Date(ds.enterFrom) > new Date()
                          ? `Enter this DS record at the registrar from ${new Date(ds.enterFrom).toLocaleString()} on, not before: until then resolvers may still ask the nameservers the domain had before.`
                          : 'Enter this DS record at the registrar. Some ask for the key instead.'}
                    {ds.enterFrom !== null && (
                        <dl className="long">
                            <dt>DS</dt>
                            <dd>
                                <code>{dsText(ds)}</code>
                            </dd>
                            <dt>Key tag</dt>
                            <dd>{ds.keyTag}</dd>
                            <dt>Algorithm</dt>
                            <dd>{ds.algorithm} (ECDSA P-256 with SHA-256)</dd>
                            <dt>Digest type</dt>
                            <dd>{ds.digestType} (SHA-256)</dd>
                            <dt>Digest</dt>
                            <dd>
                                <code>{ds.digest}</code>
                            </dd>
                            <dt>Key</dt>
                            <dd>
                                flags {ds.flags}, protocol 3, <code>{ds.publicKey}</code>
                            </dd>
                        </dl>
                    )}
                </div>
            )}
            {(dnssec.signing === 'on' || dnssec.signing === 'off') && (
                <button type="button" className={dnssec.signing === 'on' ? 'link danger' : undefined} disabled={busy} onClick={() => onSwitch(dnssec.signing === 'off')}>
                    {busy ? 'Working…' : dnssec.signing === 'on' ? 'Switch DNSSEC off' : 'Switch DNSSEC on'}
                </button>
            )}
        </details>
    );
}

function RecordForm(props: { readonly domain: string; readonly start: RecordFields; readonly submit: string; readonly onSubmit: (input: DnsRecordInput) => Change; readonly onCancel?: () => void }) {
    const [fields, setFields] = useState(props.start);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const set = (changed: Partial<RecordFields>) => {
        setFields({ ...fields, ...changed });
        setProblem(undefined);
    };
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const input = recordInput(fields, props.domain);
        if (typeof input === 'string') {
            setProblem(input);
            return;
        }
        setBusy(true);
        const refusal = await props.onSubmit(input);
        setBusy(false);
        setProblem(refusal);
        if (refusal === undefined) {
            setFields(props.start);
        }
    };
    const platform = fields.type === 'PLATFORM';
    return (
        <form onSubmit={(event) => void submit(event)}>
            <label>
                Name
                <input value={fields.name} placeholder={`www, or nothing for ${props.domain}`} maxLength={254} onChange={(event) => set({ name: event.target.value })} />
            </label>
            <label>
                Type
                <select value={fields.type} onChange={(event) => set({ type: event.target.value as RecordFields['type'] })}>
                    {RECORD_TYPES.map(({ type, label }) => (
                        <option key={type} value={type}>
                            {label}
                        </option>
                    ))}
                </select>
            </label>
            {!platform && (
                <>
                    <label>
                        Value
                        <input value={fields.value} placeholder={RECORD_TYPES.find(({ type }) => type === fields.type)?.placeholder} onChange={(event) => set({ value: event.target.value })} />
                    </label>
                    <label>
                        TTL in seconds
                        <input value={fields.ttl} inputMode="numeric" placeholder={String(DNS_TTL.default)} maxLength={6} onChange={(event) => set({ ttl: event.target.value })} />
                    </label>
                </>
            )}
            <button type="submit" disabled={busy}>
                {busy ? 'Working…' : props.submit}
            </button>
            {props.onCancel !== undefined && (
                <button type="button" className="link" onClick={props.onCancel}>
                    Cancel
                </button>
            )}
            {platform && <small>Its visitors come to this platform, to what a Domain of the same name serves.</small>}
            {problem !== undefined && <small role="alert">{problem}</small>}
        </form>
    );
}

/** A zone file, chosen or pasted. */
function ImportForm({ onImport }: { readonly onImport: (zoneFile: string) => Change }) {
    const [zoneFile, setZoneFile] = useState('');
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    return (
        <form
            className="stacked"
            onSubmit={(event) => {
                event.preventDefault();
                setBusy(true);
                void onImport(zoneFile).then((refusal) => {
                    setBusy(false);
                    setProblem(refusal);
                    if (refusal === undefined) {
                        setZoneFile('');
                    }
                });
            }}
        >
            <label>
                Zone file (BIND format), as most DNS providers export it
                <input
                    type="file"
                    accept=".txt,.zone,.db,text/plain"
                    onChange={(event) => {
                        const file = event.target.files?.[0];
                        setProblem(undefined);
                        void file?.text().then(setZoneFile);
                    }}
                />
            </label>
            <label>
                or paste it
                <textarea rows={6} value={zoneFile} onChange={(event) => setZoneFile(event.target.value)} />
            </label>
            <button type="submit" disabled={busy || zoneFile.trim() === ''}>
                {busy ? 'Importing…' : 'Import records'}
            </button>
            {problem !== undefined && <small role="alert">{problem}</small>}
        </form>
    );
}

/** Saves a text as a file of the browser's. */
const download = (name: string, text: string): void => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: name });
    link.click();
    URL.revokeObjectURL(url);
};

/** How often the open list asks again while the nameservers do not have every record yet. */
const RECORDS_REFRESH_MS = 5_000;

/** A domain's records, read while they are open: there may be a thousand. */
function Records({ zone, onChanged }: { readonly zone: DnsZone; readonly onChanged: () => void }) {
    const [records, setRecords] = useState<readonly DnsRecord[] | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [note, setNote] = useState<string | undefined>(undefined);
    const [editing, setEditing] = useState<string | undefined>(undefined);
    const [open, setOpen] = useState<'add' | 'import' | undefined>(undefined);
    const { id, projectId, domain } = zone;
    const read = useCallback(async () => {
        const result = await (await api()).listDnsRecords(projectId, id);
        setProblem(result.ok ? undefined : refused(result.error));
        if (result.ok) {
            setRecords(result.value);
        }
    }, [projectId, id]);
    // Also when their number changed elsewhere: a Domain added, a subdomain moved in, `oup`.
    useEffect(() => {
        void read();
    }, [read, zone.recordCount]);
    const waiting = zone.verification.state === 'verified' && (records ?? []).some((record) => record.state === 'waiting');
    useEffect(() => {
        if (!waiting) {
            return undefined;
        }
        const timer = window.setInterval(() => void read(), RECORDS_REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [read, waiting]);

    const change = async (run: (client: Awaited<ReturnType<typeof api>>) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: Parameters<typeof refused>[0] }>): Change => {
        setNote(undefined);
        const result = await run(await api());
        if (!result.ok) {
            return refused(result.error);
        }
        await read();
        onChanged();
        return undefined;
    };
    return (
        <>
            <div className="actions record-actions">
                <button type="button" className="link" aria-expanded={open === 'add'} onClick={() => setOpen(open === 'add' ? undefined : 'add')}>
                    Add record
                </button>
                <button type="button" className="link" aria-expanded={open === 'import'} onClick={() => setOpen(open === 'import' ? undefined : 'import')}>
                    Import zone file
                </button>
                <button
                    type="button"
                    className="link"
                    disabled={records === undefined || records.length === 0}
                    onClick={() =>
                        void api()
                            .then((client) => client.exportDnsZone(projectId, id))
                            .then((result) => (result.ok ? download(`${domain}.zone`, result.value.zoneFile) : setProblem(refused(result.error))))
                    }
                >
                    Export
                </button>
            </div>
            {open === 'add' && <RecordForm domain={domain} start={NEW_RECORD} submit="Add record" onSubmit={(input) => change((client) => client.createDnsRecord(projectId, id, input))} />}
            {open === 'import' && (
                <ImportForm
                    onImport={async (zoneFile) => {
                        const imported = await (await api()).importDnsZone(projectId, id, { zoneFile });
                        if (!imported.ok) {
                            return refused(imported.error);
                        }
                        const { added, unchanged, skipped } = imported.value;
                        setNote(
                            `Added ${added} ${added === 1 ? 'record' : 'records'}${unchanged === 0 ? '' : `, ${unchanged} there already`}.${
                                skipped.length === 0 ? '' : ` Left out: ${skipped.map(({ line, reason }) => `line ${line}, ${reason}`).join('; ')}.`
                            }`,
                        );
                        setOpen(undefined);
                        await read();
                        onChanged();
                        return undefined;
                    }}
                />
            )}
            {note !== undefined && <p>{note}</p>}
            {problem !== undefined && <p role="alert">{problem}</p>}
            {records !== undefined && records.length === 0 && <small>No records yet.</small>}
            {records !== undefined && records.length > 0 && (
                <div className="wide">
                    <table className="records">
                        <thead>
                            <tr>
                                <th>Name</th>
                                <th>Type</th>
                                <th>Value</th>
                                <th>TTL</th>
                                <th />
                            </tr>
                        </thead>
                        <tbody>
                            {records.map((record) =>
                                editing === record.id ? (
                                    <tr key={record.id}>
                                        <td colSpan={5}>
                                            <RecordForm
                                                domain={domain}
                                                start={fieldsOf(record)}
                                                submit="Save"
                                                onCancel={() => setEditing(undefined)}
                                                onSubmit={async (input) => {
                                                    const refusal = await change((client) => client.updateDnsRecord(projectId, id, record.id, input));
                                                    if (refusal === undefined) {
                                                        setEditing(undefined);
                                                    }
                                                    return refusal;
                                                }}
                                            />
                                        </td>
                                    </tr>
                                ) : (
                                    <tr key={record.id}>
                                        <td>
                                            <code>{record.name === '@' ? domain : record.name}</code>
                                        </td>
                                        <td>{record.type === 'PLATFORM' ? 'Platform' : record.type}</td>
                                        <td>
                                            {record.type === 'PLATFORM' ? 'points at this platform' : <code>{record.value}</code>}
                                            {recordProblem(record, zone) !== undefined && <small role={record.state === 'refused' ? 'alert' : undefined}>{recordProblem(record, zone)}</small>}
                                        </td>
                                        <td>{record.ttl}</td>
                                        <td>
                                            <span className="actions">
                                                {record.type !== 'PLATFORM' && (
                                                    <button type="button" className="link" onClick={() => setEditing(record.id)}>
                                                        Edit
                                                    </button>
                                                )}
                                                <button
                                                    type="button"
                                                    className="link danger"
                                                    onClick={() => {
                                                        if (window.confirm(`Delete the ${record.type} record of ${record.name === '@' ? domain : `${record.name}.${domain}`}?`)) {
                                                            void change((client) => client.deleteDnsRecord(projectId, id, record.id)).then(setProblem);
                                                        }
                                                    }}
                                                >
                                                    Delete
                                                </button>
                                            </span>
                                        </td>
                                    </tr>
                                ),
                            )}
                        </tbody>
                    </table>
                </div>
            )}
        </>
    );
}

/** A domain whose DNS records are kept here: how far it is, what to do next, its records and its signing. */
export function DnsDomainCard(props: {
    readonly zone: DnsZone;
    readonly onVerify: () => Change;
    readonly onDelete: (confirm: string | undefined) => Change;
    readonly onSwitchDnssec: (on: boolean) => Change;
    /** Its records changed: their number, and what its Domains say. */
    readonly onChanged: () => void;
}) {
    const { zone } = props;
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [shown, setShown] = useState(false);
    const act = async (run: () => Change) => {
        setBusy(true);
        setProblem(await run());
        setBusy(false);
    };
    const remove = () => {
        if (zone.verification.state === 'pending') {
            return window.confirm(`Delete ${zone.domain} and the records prepared for it here? Nothing changes for the domain itself.`) ? void act(() => props.onDelete(undefined)) : undefined;
        }
        const typed = window.prompt(
            `Every answer for ${zone.domain} stops while its nameservers are ours, e-mail included.${
                zone.dnssec?.parent?.state === 'ours' ? ' Its registrar has our DS record: delete that first and wait a day, or the domain stays unreachable at its next DNS provider too.' : ''
            } To delete it with its records, type ${zone.domain}.`,
        );
        return typed === null
            ? undefined
            : hostnameOf(typed) === zone.domain
              ? void act(() => props.onDelete(zone.domain))
              : setProblem(`Not deleted: that was not ${zone.domain}.`);
    };
    return (
        <li>
            <div className="resource-head">
                <span>
                    <strong>{zone.domain}</strong> <span className={`state ${dnsZoneState(zone) === 'active' && !foreignDs(zone) ? 'ready' : dnsZoneState(zone) === 'refused' ? 'failed' : 'pending'}`}>{zoneLabel(zone)}</span>
                </span>
                <span className="actions">
                    <button type="button" className="link" aria-expanded={shown} onClick={() => setShown(!shown)}>
                        {shown ? 'Hide records' : `Records (${zone.recordCount})`}
                    </button>
                    <button type="button" className="link danger" disabled={busy} onClick={remove}>
                        Delete
                    </button>
                </span>
            </div>
            <NextStep zone={zone} busy={busy} onVerify={() => void act(props.onVerify)} />
            {problem !== undefined && <p role="alert">{problem}</p>}
            {shown && <Records zone={zone} onChanged={props.onChanged} />}
            <Signing zone={zone} busy={busy} onSwitch={(on) => void act(() => props.onSwitchDnssec(on))} />
        </li>
    );
}

export function DnsDomainForm(props: { readonly existing: readonly DnsZone[]; readonly onCreate: (input: DnsZoneInput) => Change }) {
    return (
        <>
            <h3>Bring a domain</h3>
            <OneFieldForm
                label="Domain"
                placeholder="example.com"
                submit="Add domain"
                note="A domain you own, or one subdomain of it, such as app.example.com. Nothing changes for it until you change its nameservers; you can prepare its records here first."
                onSubmit={async (typed) => {
                    const domain = hostnameOf(typed);
                    return dnsDomainProblem(domain, props.existing) ?? (await props.onCreate({ domain }));
                }}
            />
        </>
    );
}
