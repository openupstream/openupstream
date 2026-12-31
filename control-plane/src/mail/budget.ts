/**
 * How much of Messages the control plane holds in memory at once. A Message
 * of 10 MB takes several times its size while it is read, built, signed and
 * sealed, and customers' containers send as many at a time as they like, so
 * a call first reserves its body's size here and is told to come back when
 * there is no room. Counted per replica.
 */
import { MAIL_LIMITS } from '@openupstream/sdk';

export interface MailBudget {
    /** Reserves `bytes` for `who`; call what it returns when done. Undefined: no room now. */
    readonly reserve: (who: string, bytes: number) => (() => void) | undefined;
}

/** Two of the largest requests at once, and of one Project one of them. */
export const mailBudget = (total: number = 2 * MAIL_LIMITS.maxRequestBytes, each: number = MAIL_LIMITS.maxRequestBytes): MailBudget => {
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
