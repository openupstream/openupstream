/**
 * What a failed attempt means (ARCHITECTURE.md, "Mail"; decision 249).
 * Pure.
 */

/** What nodemailer's SMTP connection reports. */
export interface SmtpError {
    readonly message: string;
    /** nodemailer's kind of error, e.g. `ETLS`. */
    readonly code?: string | undefined;
    /** Where in the conversation, e.g. `RCPT TO`; `CONN` for the connection. */
    readonly command?: string | undefined;
    /** The server's answer, if it was one. */
    readonly response?: string | undefined;
    readonly responseCode?: number | undefined;
}

export interface Failure {
    readonly result: 'bounced' | 'deferred';
    /**
     * `destination`: it is the connection or us that was refused, so nobody
     * else's mail gets through either for now. `connection`: the server
     * wants no further message on this one; after an earlier message a new
     * connection may do.
     */
    readonly scope: 'message' | 'connection' | 'destination';
    readonly response: string;
    readonly code?: number;
    readonly status?: string;
}

const MESSAGE_COMMANDS = new Set(['MAIL FROM', 'RCPT TO', 'DATA']);

/** The enhanced status code (RFC 3463) after an answer's SMTP code, if it has one of the same class. */
export const enhancedStatus = (response: string): string | undefined => /^([245])\d\d[ -]+(\1\.\d{1,3}\.\d{1,3})\b/.exec(response)?.[2];

export function failureOf(error: SmtpError): Failure {
    const { response, responseCode: code } = error;
    if (error.code === 'EMESSAGE' && error.command === 'MAIL FROM') {
        // Not asked: the server announced a smaller limit.
        return { result: 'bounced', scope: 'message', response: error.message, code: 552, status: '5.3.4' };
    }
    if (error.code === 'EENVELOPE' && response === undefined) {
        // Not asked either: an address that cannot be written into the conversation.
        return { result: 'bounced', scope: 'message', response: error.message, code: 553, status: '5.1.3' };
    }
    if (response === undefined || code === undefined) {
        return { result: 'deferred', scope: 'destination', response: error.message };
    }
    const status = enhancedStatus(response);
    const answer = { response, code, ...(status === undefined ? {} : { status }) };
    // 421: the server closes the connection, whatever it was asked. A greeting that refuses us says nothing about the message.
    if (code === 421 && error.command === 'MAIL FROM') {
        return { result: 'deferred', scope: 'connection', ...answer };
    }
    if (code === 421 || code < 400 || !MESSAGE_COMMANDS.has(error.command ?? '')) {
        return { result: 'deferred', scope: 'destination', ...answer };
    }
    if (code >= 500) {
        return { result: 'bounced', scope: 'message', ...answer };
    }
    return { result: 'deferred', scope: error.command === 'MAIL FROM' ? 'destination' : 'message', ...answer };
}
