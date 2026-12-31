/**
 * Zone files in BIND's format (RFC 1035, section 5): what other DNS
 * providers export and what a customer takes away. Only what a DNS zone
 * holds is read (ARCHITECTURE.md, decision 246); other types are left out
 * and named, and anything that cannot be read is an error with its line.
 */
import { DNS_RECORD_TYPES, type DnsRecordType, DNS_TTL } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';
import { type CheckedRecord, checkRecord, fullName } from './records.js';

interface Token {
    readonly text: string;
    readonly quoted: boolean;
}

interface Entry {
    readonly line: number;
    /** Whether the entry's first line starts with a blank: the owner is the last one's. */
    readonly sameOwner: boolean;
    readonly tokens: readonly Token[];
}

export interface LineProblem {
    readonly line: number;
    readonly reason: string;
}

export interface ParsedZoneFile {
    readonly records: readonly (CheckedRecord & { readonly line: number })[];
    readonly skipped: readonly LineProblem[];
}

/** Splits the file into entries: comments out, parentheses joined, quotes and escapes resolved. */
function entriesOf(text: string): Result<Entry[], LineProblem> {
    const entries: Entry[] = [];
    let tokens: Token[] = [];
    let line = 1;
    let start = 1;
    let sameOwner = false;
    let depth = 0;
    let index = 0;
    let lineStart = true;
    /** The character an escape at `index` stands for, moving past it. */
    const escaped = (): string => {
        const digits = /^\d{3}/.exec(text.slice(index + 1, index + 4))?.[0];
        if (digits !== undefined) {
            index += 4;
            return String.fromCharCode(Number(digits));
        }
        const character = text[index + 1] ?? '';
        index += 2;
        return character;
    };
    while (index < text.length) {
        const character = text[index] as string;
        if (lineStart) {
            lineStart = false;
            if (depth === 0) {
                start = line;
                sameOwner = character === ' ' || character === '\t';
            }
        }
        if (character === '\n') {
            index += 1;
            line += 1;
            lineStart = true;
            if (depth === 0 && tokens.length > 0) {
                entries.push({ line: start, sameOwner, tokens });
                tokens = [];
            }
        } else if (character === ';') {
            const end = text.indexOf('\n', index);
            index = end === -1 ? text.length : end;
        } else if (character === '(' || character === ')') {
            depth += character === '(' ? 1 : -1;
            if (depth < 0) {
                return err({ line, reason: 'a ) without its (' });
            }
            index += 1;
        } else if (/\s/.test(character)) {
            index += 1;
        } else if (character === '"') {
            const opened = line;
            const parts: string[] = [];
            index += 1;
            while (index < text.length && text[index] !== '"' && text[index] !== '\n') {
                if (text[index] === '\\') {
                    parts.push(escaped());
                } else {
                    parts.push(text[index] as string);
                    index += 1;
                }
            }
            if (text[index] !== '"') {
                return err({ line: opened, reason: 'a quote that is not closed' });
            }
            index += 1;
            tokens.push({ text: parts.join(''), quoted: true });
        } else {
            const parts: string[] = [];
            while (index < text.length && !/[\s;()"]/.test(text[index] as string)) {
                if (text[index] === '\\') {
                    parts.push(escaped());
                } else {
                    parts.push(text[index] as string);
                    index += 1;
                }
            }
            tokens.push({ text: parts.join(''), quoted: false });
        }
    }
    if (depth > 0) {
        return err({ line: start, reason: 'a ( that is not closed' });
    }
    return ok(tokens.length > 0 ? [...entries, { line: start, sameOwner, tokens }] : entries);
}

const UNITS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };

/** A TTL as BIND takes it, `3600` or `1h30m`; undefined when it is none. */
export function ttlOf(text: string): number | undefined {
    if (/^\d{1,10}$/.test(text)) {
        return Number(text);
    }
    return /^(\d{1,7}[smhdw])+$/i.test(text)
        ? [...text.toLowerCase().matchAll(/(\d+)([smhdw])/g)].reduce((sum, [, count, unit]) => sum + Number(count) * (UNITS[unit ?? ''] ?? 0), 0)
        : undefined;
}

/** The nearest TTL a record may have: a file is not refused for one, since Cloudflare writes 1 for its automatic TTL. */
const allowedTtl = (ttl: number): number => Math.min(Math.max(ttl, DNS_TTL.min), DNS_TTL.max);

/** A name in full with its trailing dot, taken relative to `origin` (which has one). */
const absolute = (name: string, origin: string): string => (name === '@' ? origin : name.endsWith('.') ? name : origin === '.' ? `${name}.` : `${name}.${origin}`);

/** Platform records are ours alone: in a file they are CNAMEs to the ingress name (`writtenValue`), which checkRecord turns back. */
const isType = (type: string): type is DnsRecordType => type !== 'PLATFORM' && (DNS_RECORD_TYPES as readonly string[]).includes(type);

/** Which of the value's fields is a hostname, taken relative to the origin like every name in a zone file. */
const HOST_FIELD: Partial<Record<DnsRecordType, number>> = { CNAME: 0, PLATFORM: 0, NS: 0, MX: 1, SRV: 3 };

const valueOf = (type: DnsRecordType, data: readonly Token[], origin: string): string => {
    if (type === 'TXT') {
        return data.map((token) => token.text).join('');
    }
    if (type === 'CAA') {
        return data.map((token, field) => (field === 2 ? `"${token.text}"` : token.text)).join(' ');
    }
    return data.map((token, field) => (field === HOST_FIELD[type] ? absolute(token.text, origin) : token.text)).join(' ');
};

/** Reads a zone file for `domain`; every problem in it, not only the first, unless it cannot be split at all. A CNAME to `ingress` is a platform record. */
export function parseZoneFile(text: string, domain: string, ingress: string): Result<ParsedZoneFile, LineProblem[]> {
    const entries = entriesOf(text.replaceAll('\r\n', '\n').replace(/^\uFEFF/, ''));
    if (!entries.ok) {
        return err([entries.error]);
    }
    const records: (CheckedRecord & { line: number })[] = [];
    const skipped: LineProblem[] = [];
    const problems: LineProblem[] = [];
    let origin = `${domain}.`;
    let defaultTtl: number | undefined;
    let owner: string | undefined;
    for (const { line, sameOwner, tokens } of entries.value) {
        const first = tokens[0]?.text ?? '';
        if (first.startsWith('$') && !tokens[0]?.quoted) {
            const argument = tokens[1]?.text ?? '';
            const directive = first.toUpperCase();
            const ttl = ttlOf(argument);
            if (directive === '$ORIGIN' && argument !== '') {
                origin = absolute(argument, origin).toLowerCase();
            } else if (directive === '$TTL' && ttl !== undefined) {
                defaultTtl = ttl;
            } else {
                problems.push({ line, reason: `cannot read ${first}` });
            }
            continue;
        }
        if (!sameOwner) {
            owner = absolute(first, origin).toLowerCase();
        }
        let position = sameOwner ? 0 : 1;
        let ttl = defaultTtl;
        // The TTL and the class, in either order, each optional.
        for (let field = 0; field < 2; field += 1) {
            const candidate = tokens[position]?.text ?? '';
            const candidateTtl = ttlOf(candidate);
            if (candidateTtl !== undefined) {
                ttl = candidateTtl;
                position += 1;
            } else if (candidate.toUpperCase() === 'IN') {
                position += 1;
            }
        }
        const type = (tokens[position]?.text ?? '').toUpperCase();
        const data = tokens.slice(position + 1);
        if (owner === undefined || !/^[A-Z][A-Z0-9]*$/.test(type)) {
            problems.push({ line, reason: 'not a record: name, TTL, class, type and value' });
            continue;
        }
        if (type === 'SOA' || (type === 'NS' && owner === `${domain}.`)) {
            skipped.push({ line, reason: `${type} of ${domain}: the platform sets it` });
            continue;
        }
        if (!isType(type)) {
            skipped.push({ line, reason: `${type} records are not supported` });
            continue;
        }
        const checked = checkRecord({ name: owner, type, ttl: allowedTtl(ttl ?? DNS_TTL.default), value: valueOf(type, data, origin) }, domain, ingress);
        if (checked.ok) {
            records.push({ ...checked.value, line });
        } else {
            problems.push({ line, reason: checked.error });
        }
    }
    return problems.length > 0 ? err(problems) : ok({ records, skipped });
}

/** A TXT value as strings of at most 255 characters, the most one string holds. */
const quotedText = (value: string): string =>
    (value.match(/.{1,255}/g) ?? ['']).map((part) => `"${part.replace(/[\\"]/g, '\\$&')}"`).join(' ');

/** The value as a zone file has it: names in it end with a dot. */
const writtenValue = ({ type, value }: CheckedRecord): string =>
    type === 'TXT' ? quotedText(value) : type === 'CAA' ? value.replace(/\\/g, '\\\\') : HOST_FIELD[type] === undefined || value.endsWith(' .') ? value : `${value}.`;

export function writeZoneFile(domain: string, records: readonly CheckedRecord[]): string {
    const lines = records.map((record) => `${fullName(record.name, domain)}.\t${record.ttl}\tIN\t${record.type === 'PLATFORM' ? 'CNAME' : record.type}\t${writtenValue(record)}`);
    return [`; ${domain}, exported from openupstream. Without SOA and NS records, which are the platform's.`, `$ORIGIN ${domain}.`, ...lines, ''].join('\n');
}
