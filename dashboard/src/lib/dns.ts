import { DNS_RECORD_TYPES, DNS_TTL, type DnsRecord, type DnsRecordInput, type DnsRecordType, type DnsZone, type DnsZoneState, HOSTNAME, dnsZoneState, txtText } from '@openupstream/sdk';

const LABEL: Record<DnsZoneState, string> = {
    pending: 'not verified yet',
    publishing: 'being published',
    refused: 'refused',
    nameservers: 'waiting for its nameservers',
    partly: 'other nameservers too',
    active: 'in use',
};

export const zoneLabel = (zone: DnsZone): string => LABEL[dnsZoneState(zone)];

/** Whether the zone above has a DS record of another DNS provider: resolvers then refuse our answers. */
export const foreignDs = (zone: DnsZone): boolean => zone.dnssec?.parent?.state === 'other';

/** What is wrong with a new domain; undefined when nothing is. */
export const dnsDomainProblem = (domain: string, existing: readonly Pick<DnsZone, 'domain'>[]): string | undefined =>
    domain === ''
        ? 'Enter a domain.'
        : !HOSTNAME.test(domain)
          ? 'A domain of letters, digits and hyphens with at least one dot, e.g. example.com.'
          : existing.some((zone) => zone.domain === domain)
            ? `This Project has the DNS records of ${domain} already.`
            : undefined;

/** What a record form holds, as typed. */
export interface RecordFields {
    readonly name: string;
    readonly type: DnsRecordType;
    readonly value: string;
    readonly ttl: string;
}

export const NEW_RECORD: RecordFields = { name: '', type: 'A', value: '', ttl: String(DNS_TTL.default) };

export const fieldsOf = (record: DnsRecord): RecordFields => ({ name: record.name === '@' ? '' : record.name, type: record.type, value: record.type === 'PLATFORM' ? '' : record.value, ttl: String(record.ttl) });

/** What each type is for and how its value looks, in the order of the form's choice. */
export const RECORD_TYPES: readonly { readonly type: DnsRecordType; readonly label: string; readonly placeholder: string }[] = DNS_RECORD_TYPES.map((type) => ({
    type,
    ...{
        A: { label: 'A, an IPv4 address', placeholder: '203.0.113.7' },
        AAAA: { label: 'AAAA, an IPv6 address', placeholder: '2001:db8::7' },
        CNAME: { label: 'CNAME, another name', placeholder: 'target.example.net' },
        MX: { label: 'MX, a mail server', placeholder: '10 mail.example.com' },
        TXT: { label: 'TXT, a text', placeholder: 'v=spf1 include:mail.example.net ~all' },
        CAA: { label: 'CAA, who may issue certificates', placeholder: '0 issue "letsencrypt.org"' },
        SRV: { label: 'SRV, a service', placeholder: '1 2 5060 sip.example.com' },
        NS: { label: 'NS, other nameservers for a subdomain', placeholder: 'ns1.example.net' },
        PLATFORM: { label: 'Point it at this platform', placeholder: '' },
    }[type],
}));

/** The form as a record for the API, which checks the value; what is wrong with it otherwise. */
export const recordInput = (fields: RecordFields, domain: string): DnsRecordInput | string => {
    const typed = fields.name.trim().toLowerCase().replace(/\.$/, '');
    // The full name is what most people know: www.example.com is www.
    const name = typed === '' || typed === '@' || typed === domain ? '@' : typed.endsWith(`.${domain}`) ? typed.slice(0, -domain.length - 1) : typed;
    if (fields.type === 'PLATFORM') {
        return { name, type: fields.type };
    }
    const ttl = Number(fields.ttl);
    return fields.value.trim() === ''
        ? 'Enter a value.'
        : !/^\d+$/.test(fields.ttl.trim()) || ttl < DNS_TTL.min || ttl > DNS_TTL.max
          ? `The TTL is ${DNS_TTL.min} to ${DNS_TTL.max} seconds.`
          : { name, type: fields.type, ttl, value: fields.type === 'TXT' ? txtText(fields.value) : fields.value.trim() };
};

/** Whether the nameservers have the record, in words; undefined when they do, and before the domain is verified. */
export const recordProblem = (record: Pick<DnsRecord, 'state' | 'reason'>, zone: Pick<DnsZone, 'verification'>): string | undefined =>
    zone.verification.state === 'pending' || record.state === 'applied' ? undefined : record.state === 'waiting' ? 'being published' : `refused: ${record.reason ?? 'no reason given'}`;

/** The DS record as registrars take it: key tag, algorithm, digest type, digest. */
export const dsText = ({ keyTag, algorithm, digestType, digest }: { readonly keyTag: number; readonly algorithm: number; readonly digestType: number; readonly digest: string }): string =>
    `${keyTag} ${algorithm} ${digestType} ${digest}`;
