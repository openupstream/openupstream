/**
 * Makes the DNS provider match the control plane's zones (ARCHITECTURE.md,
 * decisions 246 and 256; ADR-0026), and says what became of each.
 *
 * The provider's account also holds zones that are none of ours to touch,
 * `openupstream.com` first of all. A zone is the installation's when its
 * nameserver names are: the two configured ones, or a zone's own below
 * them, which nobody else sets; a new one has a marker until it gets them. Such a zone is deleted only when the
 * control plane lists it for removal. One it does not know at all is
 * reported and keeps answering: a database restored to an earlier state
 * must not take a customer's domain down.
 */
import type { DnsPublicationState, DnsRecordReport, DnsRecordRow, DnsZoneRow } from '@openupstream/sdk';
import type { DnsReports } from '../control-plane.js';
import type { Result } from '../result.js';
import type { DnsProvider, DnsRecordContent, ProviderError, ProviderRecord, ProviderZone } from './provider.js';

export type PublishRow = Extract<DnsZoneRow, { kind: 'publish' }>;

const same = (a: DnsRecordContent, b: DnsRecordContent): boolean => a.name === b.name && a.type === b.type && a.value === b.value && a.ttl === b.ttl;

/**
 * In a new zone until it has its nameserver names, which take a second
 * request: by this record a zone whose creation was cut short is known as
 * the installation's, whatever its records were meant to be.
 */
export const creationMarker = (nameservers: readonly string[]): DnsRecordContent => ({ name: '_openupstream-new', type: 'TXT', ttl: 300, value: nameservers.join(',') });

/** Whether the zone's nameserver names are the installation's or below them, or it is about to get them. */
export const isOurs = (zone: ProviderZone, nameservers: readonly string[]): boolean =>
    zone.nameservers === undefined
        ? zone.records.some(({ content }) => content !== undefined && content.name === creationMarker(nameservers).name && content.type === 'TXT' && content.value === creationMarker(nameservers).value)
        : zone.nameservers.every((name) => nameservers.some((ours) => name === ours || name.endsWith(`.${ours}`)));

/** A record of the control plane as the provider is to have it. */
export type WantedRecord = Omit<DnsRecordRow, 'type'> & DnsRecordContent;

const wantedOf = (provider: DnsProvider, { type, ...record }: DnsRecordRow): WantedRecord =>
    type === 'PLATFORM' ? { ...record, ...provider.platformRecord(record.name, record.ttl, record.value) } : { ...record, type };

export interface RecordChanges {
    readonly unchanged: readonly WantedRecord[];
    readonly update: readonly { readonly id: string; readonly record: WantedRecord }[];
    readonly create: readonly WantedRecord[];
    readonly remove: readonly string[];
}

/** The changes from what the provider has to what is wanted: as many updates in place as there can be, so no name is without an answer meanwhile. */
export function recordChanges(wanted: readonly WantedRecord[], present: readonly ProviderRecord[]): RecordChanges {
    const key = ({ name, type }: DnsRecordContent) => `${type} ${name}`;
    const left = new Map<string, { id: string; content: DnsRecordContent }[]>();
    const remove: string[] = [];
    for (const { id, content } of present) {
        if (content === undefined) {
            remove.push(id);
        } else {
            left.set(key(content), [...(left.get(key(content)) ?? []), { id, content }]);
        }
    }
    /** Takes a present record of the same name and type that `fits`. */
    const take = (record: WantedRecord, fits: (content: DnsRecordContent) => boolean): string | undefined => {
        const candidates = left.get(key(record)) ?? [];
        const found = candidates.find(({ content }) => fits(content));
        left.set(key(record), candidates.filter((candidate) => candidate !== found));
        return found?.id;
    };
    const unchanged = wanted.filter((record) => take(record, (content) => same(content, record)) !== undefined);
    const changed = wanted.filter((record) => !unchanged.includes(record));
    // The same value with another TTL before any other value.
    const update: { id: string; record: WantedRecord }[] = [];
    for (const fits of [(record: WantedRecord) => (content: DnsRecordContent) => content.value === record.value, () => () => true]) {
        for (const record of changed.filter((candidate) => !update.some((made) => made.record === candidate))) {
            const id = take(record, fits(record));
            if (id !== undefined) {
                update.push({ id, record });
            }
        }
    }
    return {
        unchanged,
        update,
        create: changed.filter((record) => !update.some((made) => made.record === record)),
        remove: [...remove, ...[...left.values()].flat().map(({ id }) => id)],
    };
}

/** Requests at a time within one zone. */
const CONCURRENT_CHANGES = 5;

async function inParallel<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    await Promise.all(
        Array.from({ length: Math.min(CONCURRENT_CHANGES, queue.length) }, async () => {
            for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
                await work(item);
            }
        }),
    );
}

interface ZoneOutcome {
    readonly state: DnsPublicationState;
    readonly reason: string | null;
    /** Absent when the records were not reached: they stay as they were. */
    readonly records?: readonly DnsRecordReport[];
    /** The zone's key, null when it is not signed; absent when it was not looked at. */
    readonly dnskey?: string | null;
    /** Requests made at the provider. */
    readonly changes: number;
    /** What kept it from being done; the next pass tries again. */
    readonly problem?: string;
}

/**
 * Signs the zone or stops it (decision 260). Nothing asked for leaves it as
 * it is and tells its key: a zone taken over from another Project, or one
 * whose row is older than its signing, may have a DS record at the parent.
 */
async function sign(provider: DnsProvider, row: PublishRow, zone: ProviderZone): Promise<Pick<ZoneOutcome, 'dnskey' | 'changes' | 'problem'>> {
    if (row.signing === 'off') {
        const stopped = zone.signed ? await provider.unsignZone(zone.id) : undefined;
        return stopped === undefined ? { dnskey: null, changes: 0 } : stopped.ok ? { dnskey: null, changes: 1 } : { changes: 1, problem: `DNSSEC: ${stopped.error.reason}` };
    }
    if (row.signing === 'on' ? zone.signed && row.dnskey !== null : !zone.signed) {
        return { changes: 0 };
    }
    const key = await provider.signZone(zone.id);
    return key.ok ? { dnskey: key.value, changes: 1 } : { changes: 1, problem: `DNSSEC: ${key.error.reason}` };
}

/** Makes one zone and its records so. */
async function publish(provider: DnsProvider, row: PublishRow, present: ProviderZone | undefined, nameservers: readonly string[]): Promise<ZoneOutcome> {
    const failed = (error: ProviderError, changes: number): ZoneOutcome =>
        error.kind === 'refused'
            ? { state: 'refused', reason: error.reason, changes }
            : // What is served already stays so while the provider's API is down.
              { state: row.state, reason: row.reason, changes, problem: error.reason };
    if (present !== undefined && !isOurs(present, nameservers)) {
        return { state: 'refused', reason: `the DNS provider has a zone ${row.domain} already that is not this installation's`, changes: 0 };
    }
    const wanted = row.records.map((record) => wantedOf(provider, record));
    let changes = 0;
    let zone = present;
    if (zone === undefined) {
        const created = await provider.createZone(row.domain, [...wanted, creationMarker(nameservers)]);
        changes += 1;
        if (!created.ok) {
            return failed(created.error, changes);
        }
        zone = created.value;
    }
    const { id } = zone;
    if (zone.nameservers === undefined || row.nameservers.some((name, index) => zone.nameservers?.[index] !== name)) {
        const set = await provider.setNameservers(id, row.nameservers);
        changes += 1;
        if (!set.ok) {
            return failed(set.error, changes);
        }
    }
    // The creation's marker is no wanted record, so it goes here.
    const { unchanged, update, create, remove } = recordChanges(wanted, zone.records);
    const reports: DnsRecordReport[] = unchanged.map((record) => ({ id: record.id, version: record.version, state: 'applied', reason: null }));
    const problems: string[] = [];
    const reported = (record: WantedRecord, result: Result<void, ProviderError>): void => {
        if (!result.ok && result.error.kind === 'unavailable') {
            problems.push(result.error.reason);
        }
        reports.push({
            id: record.id,
            version: record.version,
            ...(result.ok
                ? { state: 'applied', reason: null }
                : result.error.kind === 'refused'
                  ? { state: 'refused', reason: result.error.reason }
                  : { state: 'waiting', reason: null }),
        });
    };
    // Deletions first: a CNAME cannot come to a name that still has another record.
    await inParallel(remove, async (recordId) => {
        const gone = await provider.deleteRecord(id, recordId);
        if (!gone.ok) {
            problems.push(gone.error.reason);
        }
    });
    await inParallel(update, async ({ id: recordId, record }) => reported(record, await provider.updateRecord(id, recordId, record)));
    await inParallel(create, async (record) => reported(record, await provider.createRecord(id, record)));
    const signed = await sign(provider, row, zone);
    const problem = problems[0] ?? signed.problem;
    return {
        state: 'published',
        reason: null,
        records: reports,
        ...(signed.dnskey === undefined ? {} : { dnskey: signed.dnskey }),
        changes: changes + remove.length + update.length + create.length + signed.changes,
        ...(problem === undefined ? {} : { problem }),
    };
}

/** What the control plane does not have yet; nothing when it has it all. */
function reportOf(row: PublishRow, outcome: ZoneOutcome) {
    const records = (outcome.records ?? []).filter((report) => {
        const known = row.records.find((record) => record.id === report.id);
        return known?.state !== report.state || known.reason !== report.reason;
    });
    // That signing has stopped is always told: the row asks for it until then.
    const dnskey = outcome.dnskey === undefined || (outcome.dnskey === row.dnskey && row.signing === 'on') ? {} : { dnskey: outcome.dnskey };
    return records.length === 0 && row.state === outcome.state && row.reason === outcome.reason && !('dnskey' in dnskey)
        ? undefined
        : { state: outcome.state, reason: outcome.reason, records, ...dnskey };
}

export interface DnsPassResult {
    /** Zones where something was changed at the provider, with the number of requests. */
    readonly changed: readonly string[];
    readonly removed: readonly string[];
    readonly refused: readonly string[];
    readonly failed: readonly string[];
    /** Zones of the installation at the provider that the control plane does not know. */
    readonly unknown: readonly string[];
}

/** Zones at a time. */
const CONCURRENT_ZONES = 3;

/** One pass over all zones; an error when the provider cannot be read, and then nothing is changed. */
export async function reconcileDns(rows: readonly DnsZoneRow[], provider: DnsProvider, reports: DnsReports, nameservers: readonly string[]): Promise<Result<DnsPassResult, ProviderError>> {
    const listed = await provider.listZones();
    if (!listed.ok) {
        return listed;
    }
    const present = new Map(listed.value.map((zone) => [zone.domain, zone]));
    const [changed, removed, refused, failed]: [string[], string[], string[], string[]] = [[], [], [], []];
    /** Domains whose zone is not complete at the provider now. */
    const incomplete: string[] = [];

    const publishing = rows.filter((row) => row.kind === 'publish');
    const publishNext = async (): Promise<void> => {
        for (let row = publishing.shift(); row !== undefined; row = publishing.shift()) {
            const outcome = await publish(provider, row, present.get(row.domain), nameservers);
            if (outcome.changes > 0) {
                changed.push(`${row.domain} (${outcome.changes})`);
            }
            if (outcome.state === 'refused') {
                refused.push(`${row.domain}: ${outcome.reason}`);
            }
            const refusedRecords = (outcome.records ?? []).filter((record) => record.state === 'refused').length;
            if (refusedRecords > 0) {
                refused.push(`${row.domain}: ${refusedRecords} records`);
            }
            if (outcome.problem !== undefined) {
                failed.push(`${row.domain}: ${outcome.problem}`);
            }
            if (outcome.state !== 'published' || outcome.problem !== undefined) {
                incomplete.push(row.domain);
            }
            const report = reportOf(row, outcome);
            const sent = report === undefined ? undefined : await reports.zone(row.id, report);
            if (sent !== undefined && !sent.ok) {
                failed.push(`${row.domain}: not reported: ${sent.error}`);
            }
        }
    };
    await Promise.all(Array.from({ length: CONCURRENT_ZONES }, publishNext));

    for (const row of rows.filter((candidate) => candidate.kind === 'remove')) {
        // Its records moved into the zone above (decision 254): it answers until that one does.
        if (incomplete.some((domain) => row.domain.endsWith(`.${domain}`))) {
            continue;
        }
        const zone = present.get(row.domain);
        const deleted = zone !== undefined && isOurs(zone, nameservers) ? await provider.deleteZone(zone.id) : undefined;
        if (deleted !== undefined && !deleted.ok) {
            failed.push(`${row.domain}: not deleted: ${deleted.error.reason}`);
            continue;
        }
        if (deleted !== undefined) {
            removed.push(row.domain);
        }
        const sent = await reports.removed(row.id);
        if (!sent.ok) {
            failed.push(`${row.domain}: not reported: ${sent.error}`);
        }
    }
    const known = new Set(rows.map((row) => row.domain));
    return {
        ok: true,
        value: { changed, removed, refused, failed, unknown: listed.value.filter((zone) => isOurs(zone, nameservers) && !known.has(zone.domain)).map((zone) => zone.domain) },
    };
}
