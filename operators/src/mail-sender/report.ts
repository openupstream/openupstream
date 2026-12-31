/**
 * Reading what comes back (ARCHITECTURE.md, "Mail"; decision 250): bounce
 * notices (RFC 3464) and complaint reports (RFC 5965). Anything else, such
 * as an out-of-office answer or a notice in a form of its own, is nothing.
 * It is anyone's text: the control plane believes only what carries a MAC.
 */
import type { MailReturn } from '@openupstream/sdk';
import { simpleParser } from 'mailparser';

/** What the internal API takes. */
const MAX_RESPONSE = 1000;
const MAX_RECIPIENTS = 50;
const MAX_ADDRESS = 64;
/** Of a field with an address in it. */
const MAX_FIELD = 1000;

/** The local part a delivery's envelope sender has. */
export const BOUNCE_LOCAL = /^b-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[0-9a-f]{24}$/i;
export const COMPLAINT_LOCAL = 'fbl';

type Fields = ReadonlyMap<string, readonly string[]>;

const unfolded = (text: string): string => text.replace(/\r?\n[ \t]+/g, ' ');

/** The groups of `Name: value` lines a report part has, separated by empty lines; names in lowercase. */
const groupsOf = (text: string): readonly Fields[] =>
    unfolded(text)
        .split(/\r?\n[ \t]*\r?\n/)
        .map((group) => {
            const fields = new Map<string, string[]>();
            for (const line of group.split(/\r?\n/)) {
                const colon = line.indexOf(':');
                if (colon > 0) {
                    const name = line.slice(0, colon).trim().toLowerCase();
                    fields.set(name, [...(fields.get(name) ?? []), line.slice(colon + 1).trim()]);
                }
            }
            return fields;
        })
        .filter((fields) => fields.size > 0);

const first = (fields: Fields, name: string): string | undefined => fields.get(name)?.[0];
/** `rfc822; ada@a.example` or `<ada@a.example>` as the address alone. */
const addressIn = (value: string): string => {
    // Cut first, and no expression that looks for the end: anyone may send a megabyte of spaces.
    const bare = value.slice(0, MAX_FIELD).replace(/^[^;<>@]*;/, '').trim();
    return bare.slice(bare.startsWith('<') ? 1 : 0, bare.endsWith('>') ? -1 : undefined);
};
const localOf = (value: string): string => addressIn(value).split('@')[0] ?? '';

/** The first recipient's group that failed for good; `delayed` and `delivered` ones are no bounce. */
function bounceOf(text: string, address: string): MailReturn | undefined {
    const [about, ...recipients] = groupsOf(text);
    const failed = recipients.find((fields) => first(fields, 'action')?.toLowerCase().startsWith('failed') === true);
    if (about === undefined || failed === undefined) {
        return undefined;
    }
    const status = /\b[45]\.\d{1,3}\.\d{1,3}\b/.exec(first(failed, 'status') ?? '')?.[0];
    const diagnostic = first(failed, 'diagnostic-code')?.replace(/^[^;]*;\s*/, '');
    const host = (first(failed, 'remote-mta') ?? first(about, 'reporting-mta'))?.replace(/^[^;]*;\s*/, '').slice(0, 255);
    return {
        kind: 'bounce',
        address,
        response: (diagnostic ?? `the message could not be delivered${status === undefined ? '' : ` (${status})`}`).slice(0, MAX_RESPONSE),
        ...(status === undefined ? {} : { status }),
        ...(host === undefined || host === '' ? {} : { host }),
    };
}

/** Reports of other things: mail that failed DMARC, and "this is no spam". */
const NO_COMPLAINT = new Set(['auth-failure', 'not-spam', 'dmarc']);

function complaintOf(text: string, raw: string): MailReturn | undefined {
    const [about] = groupsOf(text);
    if (about === undefined || NO_COMPLAINT.has(first(about, 'feedback-type')?.toLowerCase() ?? '')) {
        return undefined;
    }
    const mailFrom = localOf(first(about, 'original-mail-from') ?? '');
    // In the Message it returns, whichever kind of part that is; its MAC says that it is ours.
    const headers = unfolded(raw);
    const returnPath = [...headers.matchAll(/^Return-Path:(.*)$/gim)].map(([, value = '']) => localOf(value)).find((local) => BOUNCE_LOCAL.test(local));
    const address = BOUNCE_LOCAL.test(mailFrom) ? mailFrom : returnPath;
    const message = /^X-Oup-Message:\s*([0-9a-f.-]{1,100})\s*$/im.exec(headers)?.[1];
    return {
        kind: 'complaint',
        recipients: [...(about.get('original-rcpt-to') ?? []), ...(about.get('removal-recipient') ?? [])].map(addressIn).filter((to) => to.length <= 320).slice(0, MAX_RECIPIENTS),
        ...(address === undefined ? {} : { address }),
        ...(message === undefined ? {} : { message }),
    };
}

/** What a message to one of our local parts reports; undefined: nothing. */
export async function readReport(to: string, raw: Buffer): Promise<MailReturn | undefined> {
    const parsed = await simpleParser(raw, { keepDeliveryStatus: true, skipHtmlToText: true, skipTextToHtml: true, skipTextLinks: true, skipImageLinks: true }).catch(() => undefined);
    const part = (type: string): string | undefined => parsed?.attachments.find((attachment) => attachment.contentType === type)?.content.toString('utf8');
    if (to.toLowerCase() === COMPLAINT_LOCAL) {
        const report = part('message/feedback-report');
        return report === undefined ? undefined : complaintOf(report, raw.toString('latin1'));
    }
    const status = part('message/delivery-status') ?? part('message/global-delivery-status');
    return status === undefined || to.length > MAX_ADDRESS ? undefined : bounceOf(status, to);
}
