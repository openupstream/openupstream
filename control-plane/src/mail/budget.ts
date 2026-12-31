/**
 * How much of Messages the control plane holds in memory at once. A Message
 * of 10 MB takes several times its size while it is read, built, signed and
 * sealed, and customers' containers send as many at a time as they like, so
 * a call first reserves its body's size here and is told to come back when
 * there is no room. Counted per replica.
 */
import { MAIL_LIMITS } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';

export interface MailBudget {
    /** Reserves `bytes` for `who`; call what it returns when done. Undefined: no room now. */
    readonly reserve: (who: string, bytes: number) => (() => void) | undefined;
}

/** What a request without large attachments has at most. */
const SMALL_BYTES = 256 * 1024;

/**
 * Two of the largest requests at once, and of one Project one of them. Small
 * ones have room of their own, 4 MiB and 1 MiB of one Project, so that large
 * or slow ones of others do not keep a sign-in code from being sent.
 */
export const mailBudget = (): MailBudget => {
    const large = room(2 * MAIL_LIMITS.maxRequestBytes, MAIL_LIMITS.maxRequestBytes);
    const small = room(16 * SMALL_BYTES, 4 * SMALL_BYTES);
    return { reserve: (who, bytes) => (bytes <= SMALL_BYTES ? small : large).reserve(who, bytes) };
};

/** Room for `total` bytes at once, `each` of them for one Project. */
export const room = (total: number, each: number): MailBudget => {
    const held = new Map<string, number>();
    let used = 0;
    return {
        reserve: (who, bytes) => {
            const own = held.get(who) ?? 0;
            if (used + bytes > total || own + bytes > each) {
                return undefined;
            }
            used += bytes;
            held.set(who, own + bytes);
            let released = false;
            return () => {
                if (released) {
                    return;
                }
                released = true;
                used -= bytes;
                const left = (held.get(who) ?? 0) - bytes;
                if (left > 0) {
                    held.set(who, left);
                } else {
                    held.delete(who);
                }
            };
        },
    };
};

/** What a request says its body has; the most it may have when it does not say. */
export const declaredBytes = (contentLength: string | undefined): number =>
    contentLength !== undefined && /^\d{1,15}$/.test(contentLength) ? Number(contentLength) : MAIL_LIMITS.maxRequestBytes;

/** How long a body may take to arrive: its room is taken meanwhile. */
export const BODY_TIMEOUT_MS = 30_000;

/** A body as JSON (undefined when it is none), unless it has more than `maxBytes` or takes too long. */
export async function readWithin(body: ReadableStream<Uint8Array> | null, maxBytes: number, timeoutMs: number = BODY_TIMEOUT_MS): Promise<Result<unknown, 'too-large' | 'too-slow'>> {
    if (body === null) {
        return ok(undefined);
    }
    const reader = body.getReader();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), timeoutMs);
    });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        for (;;) {
            const next = await Promise.race([reader.read(), late]);
            if (next === 'late') {
                return err('too-slow');
            }
            if (next.done) {
                break;
            }
            bytes += next.value.length;
            if (bytes > maxBytes) {
                return err('too-large');
            }
            chunks.push(next.value);
        }
    } finally {
        clearTimeout(timer);
        // After the whole body this does nothing; otherwise the rest is not wanted.
        void reader.cancel().catch(() => undefined);
    }
    return ok(await new Response(Buffer.concat(chunks)).json().catch(() => undefined));
}
