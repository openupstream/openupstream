/**
 * A Message as a caller gives it, checked, and as it is sent: MIME, signed
 * with the platform's DKIM key (ARCHITECTURE.md, "Mail"; decisions 242, 253
 * and 260). No I/O.
 */
import { domainToASCII } from 'node:url';
import { buffer } from 'node:stream/consumers';
import { HOSTNAME, MAIL_LIMITS } from '@openupstream/sdk';
import DKIM from 'nodemailer/lib/dkim';
import MailComposer from 'nodemailer/lib/mail-composer';
import { detectMimeType } from 'nodemailer/lib/mime-funcs';
import { z } from 'zod';
import { type Result, err, ok } from '../result.js';
import type { DkimSigningKey } from './keys.js';

export interface Address {
    /** Empty without one. */
    readonly name: string;
    /** Its domain in lowercase ASCII. */
    readonly address: string;
}

/** Control characters: a line break in a header would start another header. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** No half of a surrogate pair, which UTF-8 cannot carry. */
const isUnicode = (text: string): boolean => !/\p{Surrogate}/u.test(text);
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;

export const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1);

/** `ada@example.com` or `Ada Lovelace <ada@example.com>`; a local part in quotes or beyond ASCII is not taken. */
export function parseAddress(text: string): Address | undefined {
    if (text.length > 600 || CONTROL.test(text) || !isUnicode(text)) {
        return undefined;
    }
    const trimmed = text.trim();
    const open = trimmed.endsWith('>') ? trimmed.lastIndexOf('<') : -1;
    const bare = open === -1 ? trimmed : trimmed.slice(open + 1, -1);
    const label = open === -1 ? '' : trimmed.slice(0, open).trim();
    const name = label.length >= 2 && label.startsWith('"') && label.endsWith('"') ? label.slice(1, -1).replace(/\\(.)/g, '$1') : label;
    const at = bare.lastIndexOf('@');
    const local = bare.slice(0, Math.max(at, 0));
    const domain = domainToASCII(bare.slice(at + 1)).toLowerCase();
    return at > 0 && local.length <= 64 && LOCAL_PART.test(local) && HOSTNAME.test(domain) && local.length + 1 + domain.length <= 254
        ? { name, address: `${local}@${domain}` }
        : undefined;
}

const address = z.string().transform((text, context): Address => {
    const parsed = parseAddress(text);
    if (parsed === undefined) {
        context.addIssue({ code: 'custom', message: 'an address such as ada@example.com or Ada Lovelace <ada@example.com>' });
        return z.NEVER;
    }
    return parsed;
});
const addresses = z.union([z.array(address).max(MAIL_LIMITS.maxRecipients), address.transform((one) => [one])], {
    error: 'an address such as ada@example.com or Ada Lovelace <ada@example.com>, or a list of at most 50',
});
const oneLine = (max: number) =>
    z
        .string()
        .max(max)
        .refine((text) => !CONTROL.test(text) && isUnicode(text), 'one line without control characters');
const text = z.string().refine((value) => isUnicode(value), 'valid Unicode');

/** What Mail sets itself, or what would name another sender or a path the Message did not take. */
const RESERVED_HEADERS = new Set([
    'from', 'to', 'cc', 'bcc', 'reply-to', 'subject', 'date', 'message-id', 'sender', 'return-path', 'received', 'delivered-to', 'errors-to',
    'mime-version', 'dkim-signature', 'domainkey-signature', 'authentication-results', 'received-spf', 'feedback-id', 'bimi-selector',
]);
const RESERVED_PREFIXES = ['content-', 'resent-', 'arc-', 'x-oup-'];
const mayBeSet = (name: string): boolean => !RESERVED_HEADERS.has(name.toLowerCase()) && !RESERVED_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix));

const headers = z
    .record(z.string().regex(/^[A-Za-z0-9-]{1,76}$/, 'a header name: letters, digits and hyphens'), oneLine(MAIL_LIMITS.maxHeaderValueLength))
    .superRefine((given, context) => {
        const names = Object.keys(given);
        for (const name of names.filter((candidate) => !mayBeSet(candidate))) {
            context.addIssue({ code: 'custom', message: 'Mail sets this header itself', path: [name] });
        }
        if (names.length > MAIL_LIMITS.maxHeaders) {
            context.addIssue({ code: 'custom', message: `at most ${MAIL_LIMITS.maxHeaders} headers` });
        }
        if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) {
            context.addIssue({ code: 'custom', message: 'a header twice' });
        }
    });

const isBase64 = (value: string): boolean => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);

const attachment = z.strictObject({
    filename: oneLine(255).min(1),
    content: z.string().refine(isBase64, 'standard base64'),
    contentType: z
        .string()
        .max(200)
        .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(; ?[A-Za-z0-9-]+=[A-Za-z0-9_.:+-]+)*$/, 'a media type such as application/pdf')
        .refine((type) => !/^(multipart|message)\//i.test(type), 'neither multipart nor message')
        .optional(),
    contentId: z.string().max(200).regex(/^[A-Za-z0-9_.@+-]+$/, 'letters, digits, and _ . @ + -').optional(),
});

const messageInput = z
    .strictObject({
        from: address,
        to: addresses.refine((list) => list.length > 0, 'at least one address'),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        replyTo: addresses.optional(),
        subject: oneLine(MAIL_LIMITS.maxSubjectLength),
        text: text.optional(),
        html: text.optional(),
        attachments: z.array(attachment).max(MAIL_LIMITS.maxAttachments).optional(),
        headers: headers.optional(),
        idempotencyKey: oneLine(MAIL_LIMITS.maxIdempotencyKeyLength).min(1).optional(),
    })
    .refine((input) => (input.text ?? '') !== '' || (input.html ?? '') !== '', { message: 'text, html or both', path: ['text'] })
    .refine((input) => input.to.length + (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) <= MAIL_LIMITS.maxRecipients, {
        message: `at most ${MAIL_LIMITS.maxRecipients} addresses in to, cc and bcc together`,
        path: ['to'],
    });

export type Message = z.output<typeof messageInput>;

export const parseMessage = (body: unknown): Result<Message, readonly z.core.$ZodIssue[]> => {
    const parsed = messageInput.safeParse(body);
    return parsed.success ? ok(parsed.data) : err(parsed.error.issues);
};

/** Everyone who gets it, each once. */
export const recipientsOf = (message: Message): string[] => [
    ...new Set([...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].map((recipient) => recipient.address)),
];

/**
 * What the signature covers. Named twice, a field cannot be added to the
 * Message later without breaking the signature (RFC 6376, section 8.15).
 */
const SIGNED_HEADERS = [
    ...['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type'].flatMap((name) => [name, name]),
    'Content-Transfer-Encoding', 'In-Reply-To', 'References', 'List-Id', 'List-Unsubscribe', 'List-Unsubscribe-Post', 'X-Oup-Message',
].join(':');

/**
 * An attachment's type: the one given, or by its name. The composer puts
 * what is a message by its name (`.eml`, `.mht`) in as it is, whose lines may
 * be longer than SMTP takes, so such a file goes as bytes.
 */
const typeOf = (file: { readonly filename: string; readonly contentType?: string | undefined }): { readonly contentType?: string } => {
    if (file.contentType !== undefined) {
        return { contentType: file.contentType };
    }
    return /^(message|multipart)\//i.test(detectMimeType(file.filename)) ? { contentType: 'application/octet-stream' } : {};
};

/** The Message as its recipients get it. Those in `bcc` are not named in it. */
export async function buildMessage(
    message: Message,
    as: { readonly id: string; /** The value of `X-Oup-Message`, by which a complaint names it. */ readonly tag: string; readonly date: Date; readonly key: DkimSigningKey },
): Promise<Buffer> {
    const domain = domainOf(message.from.address);
    const composer = new MailComposer({
        from: message.from,
        to: message.to,
        ...(message.cc === undefined ? {} : { cc: message.cc }),
        ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
        subject: message.subject,
        messageId: `<${as.id}@${domain}>`,
        date: as.date,
        // A string or bytes only, never an object: the composer would read files and URLs those name.
        ...(message.text === undefined || message.text === '' ? {} : { text: message.text }),
        ...(message.html === undefined || message.html === '' ? {} : { html: message.html }),
        attachments: (message.attachments ?? []).map((file) => ({
            filename: file.filename,
            content: Buffer.from(file.content, 'base64'),
            ...typeOf(file),
            ...(file.contentId === undefined ? {} : { cid: file.contentId }),
        })),
        headers: { ...message.headers, 'X-Oup-Message': as.tag },
        disableFileAccess: true,
        disableUrlAccess: true,
        newline: 'windows',
    });
    const built = await composer.compile().build();
    const signed = await buffer(new DKIM({ domainName: domain, keySelector: as.key.selector, privateKey: as.key.privateKey, headerFieldNames: SIGNED_HEADERS }).sign(built));
    if (!signed.subarray(0, 15).equals(Buffer.from('DKIM-Signature:'))) {
        // The signer passes a message on unsigned when the key does not sign.
        throw new Error('the Message was not signed');
    }
    return signed;
}
