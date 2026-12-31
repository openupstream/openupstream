/**
 * What kind of bounce an answer is (ARCHITECTURE.md, "Mail"; decision
 * 250): by its enhanced status code (RFC 3463) and, without a telling one,
 * by its text. Pure.
 *
 * Only `address` puts an address on the Suppression list, so anything
 * doubtful is another kind: a good recipient who gets no mail any more is
 * worse than one more bounce.
 */
import type { MailBounceKind } from '@openupstream/sdk';

export interface BounceAnswer {
    readonly code?: number | null | undefined;
    readonly status?: string | null | undefined;
    readonly response: string;
}

/** The mailbox or its domain does not exist, moved, or is disabled. Not 5.1.0 (anything) nor 5.1.7 and 5.1.8 (the sender's address). */
const NO_ADDRESS = new Set(['5.1.1', '5.1.2', '5.1.3', '5.1.6', '5.1.10', '5.2.1']);
const UNDELIVERABLE = new Set(['5.2.2', '5.2.3', '5.3.4']);
const SENDER_ADDRESS = new Set(['5.1.7', '5.1.8']);

const REPUTATION_TEXT = /spamhaus|spamcop|barracuda|sorbs|\b(block|black|deny) ?list|\b(rbl|dnsbl)\b|reputation|\bspam\b|blocked/i;
const NO_ADDRESS_TEXT =
    /\b(no such|unknown|invalid|non-?existent) (user|recipient|mailbox|address|account)|\b(user|recipient|mailbox|address|account)( \S+)? (is )?(unknown|not found|does ?n[o']t exist|disabled|inactive|no longer (exists|available|valid))|\bno mailbox here\b/i;
const UNDELIVERABLE_TEXT = /\b(over ?quota|quota exceeded|mailbox (is )?full|too large|size limit)/i;

export function bounceKind({ code, status, response }: BounceAnswer): MailBounceKind {
    // A temporary problem that lasted until somebody gave up.
    if (status?.startsWith('4.') === true || (status == null && code != null && code >= 400 && code < 500)) {
        return 'expired';
    }
    // First: some servers answer 5.1.1 to everything from an address they block.
    if (REPUTATION_TEXT.test(response) || status?.startsWith('5.7.') === true || (status != null && SENDER_ADDRESS.has(status))) {
        return 'refused';
    }
    if (status != null && NO_ADDRESS.has(status)) {
        return 'address';
    }
    if ((status != null && UNDELIVERABLE.has(status)) || UNDELIVERABLE_TEXT.test(response)) {
        return 'undeliverable';
    }
    return NO_ADDRESS_TEXT.test(response) ? 'address' : 'undeliverable';
}
