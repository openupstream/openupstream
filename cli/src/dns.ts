/**
 * `oup dns`: the domains whose DNS records a Project keeps here
 * (ARCHITECTURE.md, decisions 246 and 262). Pure, so it is tested without
 * an API. A record is named as `dig` names it, in full: `www.example.com A`.
 */
import { DNS_RECORD_TYPES, type DnsRecord, type DnsRecordType, type DnsZone, type DnsZoneImport, type DnsZoneState, type TxtRecord, dnsZoneState, txtText } from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

const when = (timestamp: string): string => `${timestamp.slice(0, 16).replace('T', ' ')} UTC`;

const STATE: Record<DnsZoneState, string> = {
    pending: 'not verified',
    publishing: 'verified, the nameservers get it within a minute',
    refused: 'refused by the nameservers',
    nameservers: 'verified, waiting for its nameservers',
    partly: 'in use, but other nameservers answer beside ours',
    active: 'in use',
};

export const formatZones = (zones: readonly DnsZone[]): string[] =>
    zones.map((zone) => `${zone.domain.padEnd(48)} ${STATE[dnsZoneState(zone)]}, ${zone.recordCount} ${zone.recordCount === 1 ? 'record' : 'records'}`);

/** The hosted domain `domain` of the Project. */
export const zoneNamed = (zones: readonly DnsZone[], domain: string, project: string): Result<DnsZone, string> => {
    const found = zones.find((zone) => zone.domain === domain);
    return found === undefined ? err(`${project} has no DNS for ${domain === '' ? 'that' : domain}; oup dns list shows the domains it has, oup dns add <domain> adds one`) : ok(found);
};

/** A record's name as typed, the way it is compared: lowercase, without a final dot. */
const nameOf = (typed: string): string => typed.trim().toLowerCase().replace(/\.$/, '');

const within = (name: string, domain: string): boolean => name === domain || name.endsWith(`.${domain}`);

/** The domain a record's full name is in, the closest one unless `domain` says which, and its name there (`@` for the domain itself). */
export const recordPlace = (zones: readonly DnsZone[], typed: string, domain: string | undefined, project: string): Result<{ readonly zone: DnsZone; readonly name: string }, string> => {
    const name = nameOf(typed);
    const chosen = domain === undefined ? undefined : zoneNamed(zones, nameOf(domain), project);
    if (chosen !== undefined && !chosen.ok) {
        return chosen;
    }
    const zone = (chosen === undefined ? zones : [chosen.value]).filter((candidate) => within(name, candidate.domain)).sort((a, b) => b.domain.length - a.domain.length)[0];
    return zone !== undefined
        ? ok({ zone, name: name === zone.domain ? '@' : name.slice(0, -zone.domain.length - 1) })
        : err(
              zones.length === 0
                  ? `${project} has no domain with DNS here; add one with oup dns add <domain>`
                  : `${typed} is not in ${(chosen === undefined ? zones : [chosen.value]).map((candidate) => candidate.domain).join(' or ')}; give the full name, as in www.${(chosen?.value ?? zones[0])?.domain}`,
          );
};

export const recordType = (typed: string | undefined): Result<DnsRecordType, string> => {
    const found = DNS_RECORD_TYPES.find((type) => type === typed?.toUpperCase());
    return found === undefined
        ? err(`${typed === undefined ? 'the type is missing' : `${typed} is not a record type`}: the order is <name> <type> <value>, the type one of ${DNS_RECORD_TYPES.join(', ')}`)
        : ok(found);
};

/**
 * The value from the words after the type; none for a platform record, which
 * has none. A text is one word: the shell takes the quotes off, so of several
 * nobody can tell whether a space belongs between them.
 */
export const recordValue = (type: DnsRecordType, words: readonly string[]): Result<string | undefined, string> => {
    if (type === 'TXT' && words.length > 1) {
        return err(`put the whole text of a TXT record in quotes, as in "v=spf1 -all"; text that dig prints as several quoted strings goes in single quotes as it is: '"part one" "part two"'`);
    }
    const value = type === 'TXT' ? txtText(words[0] ?? '') : words.join(' ');
    return type === 'PLATFORM' ? (value === '' ? ok(undefined) : err('a PLATFORM record has no value: it points its name at the platform')) : value === '' ? err(`a ${type} record needs a value`) : ok(value);
};

export const parseTtl = (typed: string | undefined): Result<number | undefined, string> =>
    typed === undefined ? ok(undefined) : /^\d{1,6}$/.test(typed) ? ok(Number(typed)) : err('--ttl takes seconds, such as 300');

export const fullName = (name: string, domain: string): string => (name === '@' ? domain : `${name}.${domain}`);

/** A value for comparing: quotes, a final dot and capitals do not matter but in a TXT record. */
const comparable = (type: DnsRecordType, value: string): string => (type === 'TXT' ? value : value.trim().toLowerCase().replace(/"/g, '').replace(/\s+/g, ' ').replace(/\.$/, ''));

export const recordText = (record: Pick<DnsRecord, 'name' | 'type' | 'value'>, domain: string): string => `${fullName(record.name, domain)} ${record.type} ${record.value}`;

const listed = (records: readonly DnsRecord[], domain: string): string => records.map((record) => `\n  ${recordText(record, domain)}`).join('');

/** The one record a command means: by name and type, and by its value where there are several. */
export const recordMeant = (
    records: readonly DnsRecord[],
    meant: { readonly name: string; readonly type: DnsRecordType; readonly value?: string | undefined },
    domain: string,
): Result<DnsRecord, string> => {
    const here = records.filter((record) => record.name === meant.name && record.type === meant.type);
    const what = `${fullName(meant.name, domain)} ${meant.type}`;
    const { value } = meant;
    const matching = value === undefined ? here : here.filter((record) => comparable(record.type, record.value) === comparable(record.type, value));
    const [only] = matching;
    return here.length === 0
        ? err(`there is no record ${what}; oup dns record list ${domain} shows them`)
        : only === undefined
          ? err(`no record ${what} has that value; there is:${listed(here, domain)}`)
          : matching.length > 1
            ? err(`${what} has ${here.length} records; give the value too:${listed(here, domain)}`)
            : ok(only);
};

/** One line per record, as `dig` prints them, with what is not served yet; states mean nothing before the domain is verified. */
export const formatRecords = (records: readonly DnsRecord[], zone: DnsZone): string[] =>
    records.map((record) => {
        const state =
            zone.verification.state === 'pending' || record.state === 'applied' ? '' : record.state === 'waiting' ? '   (not at the nameservers yet)' : `   (refused by the nameservers: ${record.reason ?? 'no reason given'})`;
        return `${fullName(record.name, zone.domain).padEnd(40)} ${String(record.ttl).padStart(6)}  ${record.type.padEnd(8)}  ${record.value}${state}`;
    });

const txtLine = ({ name, value }: TxtRecord): string => `  TXT    ${name}   ${value}`;
const nameserverLines = (names: readonly string[]): string => names.map((name) => `\n  ${name}`).join('');

const NO_RECORDS = (domain: string): string =>
    `It has no records yet. Bring over those it has now, or its website and e-mail stop with the change of nameservers: oup dns import ${domain} <zone file>, or oup dns record add.`;

const FOREIGN_DS = (domain: string): string =>
    `The registrar of ${domain} still has a DS record of another DNS provider (DNSSEC). Delete it there and wait a day before you change the nameservers: with it, resolvers refuse our answers.`;

/** What is left to do for a domain, a paragraph each; none once it is in use. */
export const zoneAdvice = (zone: DnsZone): string[] => {
    const { domain, verification } = zone;
    const empty = zone.recordCount === 0 ? [NO_RECORDS(domain)] : [];
    const foreign = zone.dnssec?.parent?.state === 'other';
    if (verification.state === 'pending') {
        return [
            ...empty,
            `To prove that ${domain} is yours, publish this record at its present DNS provider, then run: oup dns verify ${domain}\n${txtLine(verification.txtRecord)}`,
            `Only for a domain that nothing uses yet: set these nameservers at its registrar instead, then run the same command. Until that has succeeded, nothing answers for the domain.${nameserverLines(verification.nameservers)}`,
        ];
    }
    switch (dnsZoneState(zone)) {
        case 'refused':
            return [`The nameservers refuse ${domain}: ${zone.publication?.reason ?? 'no reason given'}`];
        // Nameservers that do not have it yet would answer that the domain does not exist.
        case 'publishing':
            return [
                verification.by === 'delegation'
                    ? `Our nameservers get ${domain} within a minute, and it is in use then.`
                    : `Our nameservers get ${domain} within a minute. Change nothing at its registrar before; then see what to set there: oup dns show ${domain}`,
            ];
        case 'nameservers':
            return [
                ...empty,
                ...(foreign ? [FOREIGN_DS(domain)] : []),
                `Set these nameservers for ${domain} at its registrar, in place of all others (for a subdomain: as its NS records at its domain's DNS provider):${nameserverLines(zone.nameservers)}`,
            ];
        case 'partly':
            return [`${domain} also has nameservers that are not ours, whose answers may differ. Leave only these at its registrar:${nameserverLines(zone.nameservers)}`];
        default:
            return foreign ? [`${domain} does not resolve for everyone: its registrar has a DS record of another DNS provider (DNSSEC). Delete it there.`] : [];
    }
};

/** Where the domain's signing stands and what to enter at the registrar, a paragraph each. */
export const dnssecReport = (zone: DnsZone, now: Date): string[] => {
    const { domain, dnssec } = zone;
    if (dnssec === null) {
        return [`DNSSEC: off. ${domain} is not verified yet.`];
    }
    const cached = dnssec.cachedUntil === null ? [] : [`Its DS record is gone from the registrar. Resolvers may keep it until ${when(dnssec.cachedUntil)}; signing can be switched off after that.`];
    const ds = dnssec.dsRecord;
    switch (dnssec.signing) {
        case 'off':
            return [`DNSSEC: off.${dnsZoneState(zone) === 'active' ? ` To sign the domain: oup dns dnssec on ${domain}` : ''}`];
        case 'starting':
            return [`DNSSEC: being switched on. The DS record is there within a minute: oup dns dnssec show ${domain}`];
        case 'stopping':
            return ['DNSSEC: being switched off, within a minute.'];
        case 'on':
            return ds === null
                ? ['DNSSEC: on.']
                : dnssec.parent?.state === 'ours'
                  ? ['DNSSEC: on, and the registrar has the DS record. Before you move the domain to another DNS provider or delete it here, delete that DS record.']
                  : [
                        'DNSSEC: signed, but not in effect: the registrar does not have the DS record.',
                        ...cached,
                        ...(ds.enterFrom === null
                            ? [`Do not enter it while ${domain} has other nameservers than ours.`]
                            : [
                                  `${new Date(ds.enterFrom) > now ? `Enter it at the registrar from ${when(ds.enterFrom)} on, not before: until then resolvers may still ask the nameservers the domain had before.` : 'Enter it at the registrar:'}\n  ${domain}. DS ${ds.keyTag} ${ds.algorithm} ${ds.digestType} ${ds.digest}`,
                                  `If the registrar asks for the key instead: flags ${ds.flags}, protocol 3, algorithm ${ds.algorithm}, public key\n  ${ds.publicKey}`,
                              ]),
                    ];
    }
};

/** What deleting a verified domain here does, and the command that does it. */
export const deleteWarning = (zone: DnsZone): string =>
    `Deleting ${zone.domain} here stops every answer for it, e-mail included, while its nameservers are ours.${
        zone.dnssec?.parent?.state === 'ours' ? ' Its registrar has our DS record: delete that first and wait a day, or the domain stays unreachable at the next provider too.' : ''
    } To do it: oup dns delete ${zone.domain} --confirm ${zone.domain}`;

export const importReport = ({ added, unchanged, skipped }: DnsZoneImport, domain: string): string =>
    `Added ${added} ${added === 1 ? 'record' : 'records'} to ${domain}${unchanged === 0 ? '' : `; ${unchanged} it had already`}.${
        skipped.length === 0 ? '' : `\nLeft out:${skipped.map(({ line, reason }) => `\n  line ${line}: ${reason}`).join('')}`
    }`;
