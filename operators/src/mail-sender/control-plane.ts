/** The sender's calls to the control plane's internal API (decision 258). */
import { INTERNAL_MAIL_LEASES_PATH, INTERNAL_MAIL_OUTCOMES_PATH, INTERNAL_MAIL_RETURNS_PATH, type MailLease, type MailLeaseRequest, type MailOutcome, type MailReturn, internalMailContentPath } from '@openupstream/sdk';
import type { FetchRowsError } from '../control-plane.js';
import { type Result, err, ok } from '../result.js';

export interface MailQueue {
    readonly lease: (asking: MailLeaseRequest) => Promise<Result<readonly MailLease[], FetchRowsError>>;
    readonly content: (messageId: string) => Promise<Result<Buffer, FetchRowsError>>;
    readonly report: (outcomes: readonly MailOutcome[]) => Promise<Result<void, FetchRowsError>>;
}

const TIMEOUT_MS = 10_000;

const isLease = (value: unknown): value is MailLease => {
    const lease = value as Partial<Record<keyof MailLease, unknown>> | null;
    return (
        typeof lease === 'object' &&
        lease !== null &&
        [lease.deliveryId, lease.leaseId, lease.messageId, lease.recipient, lease.envelopeFrom].every((field) => typeof field === 'string') &&
        typeof lease.sizeBytes === 'number'
    );
};

export function controlPlaneMail(baseUrl: string, token: () => Promise<string>): MailQueue & {
    /** Hands over a bounce notice or complaint report; whether it named a delivery of ours. */
    readonly returned: (returned: MailReturn) => Promise<Result<boolean, FetchRowsError>>;
} {
    const describe = (error: unknown): string =>
        error instanceof Error ? (error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message) : String(error);
    /** The answer's body, read within the timeout too. */
    const call = (path: string, body?: unknown): Promise<Result<Buffer, FetchRowsError>> =>
        token()
            .then((bearer) =>
                fetch(new URL(path, baseUrl), {
                    headers: { authorization: `Bearer ${bearer.trim()}`, 'content-type': 'application/json' },
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
                }),
            )
            .then(async (response) => ({ status: response.status, bytes: Buffer.from(await response.arrayBuffer()) }))
            .then(
                ({ status, bytes }): Result<Buffer, FetchRowsError> =>
                    status === 200 || status === 204 ? ok(bytes) : err({ kind: 'status', status, body: bytes.toString('utf8').slice(0, 500) }),
                (error: unknown): Result<Buffer, FetchRowsError> => err({ kind: 'unreachable', message: describe(error) }),
            );
    return {
        lease: async (asking) => {
            const answer = await call(INTERNAL_MAIL_LEASES_PATH, asking);
            if (!answer.ok) {
                return answer;
            }
            const leases: unknown = await Promise.resolve(answer.value.toString('utf8'))
                .then((text) => JSON.parse(text) as unknown)
                .catch(() => undefined);
            return Array.isArray(leases) && leases.every(isLease) ? ok(leases) : err({ kind: 'malformed', message: 'expected an array of leases' });
        },
        returned: async (returned) => {
            const answer = await call(INTERNAL_MAIL_RETURNS_PATH, returned);
            return answer.ok ? ok(answer.value.toString('utf8') === '{"recorded":true}') : answer;
        },
        content: (messageId) => call(internalMailContentPath(messageId)),
        report: async (outcomes) => {
            const answer = await call(INTERNAL_MAIL_OUTCOMES_PATH, { outcomes });
            return answer.ok ? ok(undefined) : answer;
        },
    };
}
