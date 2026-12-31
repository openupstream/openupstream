/**
 * Sending e-mail from inside a Service or Job (`@openupstream/sdk/mail`;
 * ARCHITECTURE.md, "Mail"). An entry point of its own, since it reads a
 * file and so runs in Node only.
 *
 * A container whose Service or Job has a grant on a Mail domain (`oup mail
 * grant`) gets `OUP_MAIL_URL` and `OUP_MAIL_TOKEN_FILE`.
 */
import { randomUUID } from 'node:crypto';
import { MAIL_TOKEN_FILE_ENV, MAIL_URL_ENV } from './internal.js';
import type { MailAttachment, MailMessage, MailMessageInput } from './model.js';
import { type PodCallError, type PodCallOptions, type PodCallResult, podCaller } from './pod.js';

/** `status`: 400 for a Message that is not valid, 403 without a verified Mail domain or a grant on it, or while the Account's sending is paused, 409 for an idempotency key used for another Message, 413 above 10 MB, 429 above the Account's send limit or the rate limit, … */
export type MailError = PodCallError;
export type MailResult<T> = PodCallResult<T>;
export type MailOptions = PodCallOptions;

/** A Message whose attachments may be given as bytes; a string is base64. */
export type MailInput = Omit<MailMessageInput, 'attachments'> & {
    readonly attachments?: readonly (Omit<MailAttachment, 'content'> & { readonly content: Uint8Array | string })[];
};

/** The client for the mail API of the container it runs in. */
export function mail(options: MailOptions = {}) {
    const call = podCaller(
        {
            urlEnv: MAIL_URL_ENV,
            tokenFileEnv: MAIL_TOKEN_FILE_ENV,
            missing: 'this Service or Job has no grant on a Mail domain (oup mail grant)',
            timeoutMs: 60_000,
            // Nothing was queued: the platform is busy with other large Messages.
            retryStatuses: [503],
        },
        options,
    );
    return {
        /**
         * Queues the Message for its recipients and answers its id. Without
         * an idempotency key it gets one of its own, so that an attempt
         * whose answer was lost is not sent twice.
         */
        send(input: MailInput): Promise<MailResult<MailMessage>> {
            const { attachments, idempotencyKey, ...rest } = input;
            return call<MailMessage>('/v1/messages', {
                ...rest,
                idempotencyKey: idempotencyKey ?? randomUUID(),
                ...(attachments === undefined
                    ? {}
                    : { attachments: attachments.map((file) => ({ ...file, content: typeof file.content === 'string' ? file.content : Buffer.from(file.content).toString('base64') })) }),
            });
        },
    };
}
