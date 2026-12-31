/**
 * The internal API for the operators, the billing service and madAuth's
 * sidecar (ARCHITECTURE.md, "Operators", "Billing" and "Control plane"): its own port, reachable only
 * inside the cluster, never routed by ingress. Every request carries a
 * ServiceAccount token; each route answers only the ServiceAccounts listed
 * for it.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
    type AccountRecord,
    type AccountUsage,
    DNS_LABEL,
    type DatabaseRow,
    type DnsZoneReport,
    type DnsZoneRow,
    type DomainRouting,
    type FunctionRow,
    type JobRow,
    INTERNAL_ACCOUNTS_PATH,
    INTERNAL_DATABASES_PATH,
    INTERNAL_DNS_ZONES_PATH,
    INTERNAL_FUNCTIONS_PATH,
    INTERNAL_JOBS_PATH,
    INTERNAL_MAIL_LEASES_PATH,
    INTERNAL_MAIL_MESSAGES_PATH,
    INTERNAL_MAIL_OUTCOMES_PATH,
    INTERNAL_MAIL_RETURNS_PATH,
    INTERNAL_ROUTES_PATH,
    INTERNAL_SERVICES_PATH,
    INTERNAL_USERS_PATH,
    INTERNAL_INVITED_PATH,
    MADAUTH_ID,
    MAIL_BATCH,
    MAIL_POOLS,
    type MailLease,
    type MailLeaseRequest,
    type MailOutcome,
    type MailReturn,
    type ServiceRow,
    UUID,
} from '@openupstream/sdk';
import { z } from 'zod';
import type { Authenticate } from './auth.js';
import { DNSKEY } from '../dns/dnssec.js';
import type { Changes } from '../db/changes.js';
import { type Result, ok } from '../result.js';

/** Mail's queue (../mail/queue.ts), as the sender reaches it. */
export interface InternalMail {
    readonly lease: (asking: MailLeaseRequest) => Promise<readonly MailLease[]>;
    /** The signed bytes of a leased Message; undefined when none is leased, an error when they cannot be opened. */
    readonly content: (messageId: string) => Promise<Result<Buffer | undefined, unknown>>;
    readonly record: (outcomes: readonly MailOutcome[]) => Promise<void>;
    /** A bounce notice or complaint report; whether it named a delivery of ours. */
    readonly returned: (returned: MailReturn) => Promise<boolean>;
}

export interface InternalApi {
    readonly authenticate: Authenticate;
    /** Usernames allowed to list Databases, e.g. `system:serviceaccount:openupstream-system:databases-operator`. */
    readonly allowedCallers: ReadonlySet<string>;
    /** Usernames allowed to read Accounts and place or lift their Holds: the billing service. */
    readonly billingCallers: ReadonlySet<string>;
    /** Usernames allowed to list the routing table: the Routes operator. */
    readonly routesCallers: ReadonlySet<string>;
    /** Usernames allowed to list Services: the Services operator. */
    readonly servicesCallers: ReadonlySet<string>;
    /** Usernames allowed to list Jobs: the Jobs operator. */
    readonly jobsCallers: ReadonlySet<string>;
    /** Usernames allowed to list Functions: the Functions operator. */
    readonly functionsCallers: ReadonlySet<string>;
    /** Usernames allowed to lease Mail's deliveries and report on them: the sender. */
    readonly mailCallers: ReadonlySet<string>;
    /** Undefined on an installation without Mail: its routes answer 503. */
    readonly mail?: InternalMail;
    /** Usernames allowed to list DNS zones and report what became of them: the DNS operator. */
    readonly dnsCallers: ReadonlySet<string>;
    /** Usernames allowed to pass on madAuth's deleted users and revoked API keys: madAuth's sidecar. */
    readonly madauthCallers: ReadonlySet<string>;
    readonly listDatabaseRows: () => Promise<readonly DatabaseRow[]>;
    readonly listDomainRoutings: () => Promise<readonly DomainRouting[]>;
    /** An error when the default Site, where a Service or Job without a Home site goes, cannot be read. */
    readonly listServiceRows: () => Promise<Result<readonly ServiceRow[], string>>;
    readonly listJobRows: () => Promise<Result<readonly JobRow[], string>>;
    readonly listFunctionRows: () => Promise<readonly FunctionRow[]>;
    readonly listDnsZoneRows: () => Promise<readonly DnsZoneRow[]>;
    readonly reportDnsZone: (zoneId: string, report: DnsZoneReport) => Promise<void>;
    /** The zone of a removed domain is gone at the DNS provider. */
    readonly dnsZoneRemoved: (removalId: string) => Promise<void>;
    readonly getAccount: (id: string) => Promise<AccountRecord | undefined>;
    /** The Account's usage of a month (`YYYY-MM`); undefined for a malformed month. */
    readonly accountUsage: (accountId: string, month: string) => Promise<AccountUsage | undefined>;
    /** False if there is no such Account. */
    readonly placeHold: (accountId: string, reason: string) => Promise<boolean>;
    /** False if there is no such Account. */
    readonly liftHold: (accountId: string, reason: string) => Promise<boolean>;
    /** Removes a deleted madAuth user from every Account; nothing to do is no error. */
    readonly removeUser: (subject: string) => Promise<void>;
    /** Drops a revoked API key's Postgres roles; nothing to do is no error. */
    readonly revokeApiKey: (subject: string, apiKeyId: string) => Promise<void>;
    /** Whether the address, as the hex SHA-256 of its lowercased form, has a pending invitation (decision 142). */
    readonly isInvited: (emailSha256Hex: string) => Promise<boolean>;
    /** Changes to the Databases', Services', Jobs' and Functions' rows, which a long-poll waits for (decision 178). */
    readonly changes: Changes;
    /** How long a long-poll waits at most before it answers 304; default 25 s. */
    readonly waitTimeoutMs?: number;
    /** Ends the long-polls waiting now (on shutdown): they answer 304. */
    readonly stop?: AbortSignal;
    readonly log?: (entry: Record<string, unknown>) => void;
}

/** Below the operators' 35 s for an answer and the usual idle timeouts of proxies. */
const WAIT_TIMEOUT_MS = 25_000;

/** What the rows are, as an operator sends it back in `?wait=`: a hash of their JSON. */
export const rowsTag = (rows: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 32);

/** 503 when the rows cannot be made now; the operator tries again on its next pass. */
const rowsReply = (rows: Result<readonly unknown[], string>, log: InternalApi['log']): Reply => {
    if (!rows.ok) {
        log?.({ msg: 'cannot list the rows', error: rows.error });
        return { status: 503, body: { error: rows.error } };
    }
    return { status: 200, body: rows.value };
};

interface Reply {
    readonly status: number;
    /** Sent as JSON, a Buffer as it is. */
    readonly body?: unknown;
    readonly headers?: Readonly<Record<string, string>>;
}

/**
 * The Databases', Services' or Jobs' rows, with their tag in `ETag`. With `wait`, the
 * tag the operator has, it answers only once the rows differ from that,
 * looking again after each change heard, or 304 once `waitTimeoutMs` has
 * passed (decision 178): the operator then makes its pass at once instead
 * of at the end of its interval. Without `wait` it answers at once.
 */
const rowsWhenChanged = async (api: InternalApi, list: () => Promise<Result<readonly unknown[], string>>, wait: string | null): Promise<Reply> => {
    const deadline = Date.now() + (api.waitTimeoutMs ?? WAIT_TIMEOUT_MS);
    // Read before the rows, so a change between the two is not missed.
    let seen = api.changes.version();
    for (;;) {
        const rows = await list();
        if (!rows.ok) {
            return rowsReply(rows, api.log);
        }
        const tag = rowsTag(rows.value);
        if (wait === null || tag !== wait) {
            return { status: 200, body: rows.value, headers: { etag: `"${tag}"` } };
        }
        const outcome = await api.changes.after(seen, Math.max(0, deadline - Date.now()), api.stop);
        if (outcome === 'timeout') {
            return { status: 304, headers: { etag: `"${tag}"` } };
        }
        seen = api.changes.version();
    }
};

interface Route {
    readonly methods: readonly string[];
    readonly callers: ReadonlySet<string>;
    /** `body` is the request's parsed JSON, undefined without `takesBody` or when it is none. */
    readonly handle: (method: string, body: unknown) => Promise<Reply>;
    readonly takesBody?: true;
    /** Asked again and again: its requests are not logged. */
    readonly quiet?: true;
}

const mailLeaseRequest = z.object({ pool: z.enum(MAIL_POOLS), limit: z.int().min(1).max(MAIL_BATCH) });
const mailDelivery = { deliveryId: z.string().regex(UUID), leaseId: z.string().regex(UUID) };
const mailOutcomes = z.object({
    outcomes: z
        .array(
            z.union([
                z.object({
                    ...mailDelivery,
                    result: z.enum(['delivered', 'bounced', 'deferred']),
                    response: z.string(),
                    code: z.int().min(0).max(999).optional(),
                    status: z.string().max(20).optional(),
                    host: z.string().max(255).optional(),
                    encrypted: z.boolean().optional(),
                }),
                z.object({ ...mailDelivery, result: z.literal('postponed'), seconds: z.number().min(0).max(3600), refused: z.boolean() }),
            ]),
        )
        .max(MAIL_BATCH),
});
const mailReturn = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('bounce'),
        address: z.string().max(64),
        status: z.string().max(20).optional(),
        response: z.string().max(4000),
        host: z.string().max(255).optional(),
    }),
    z.object({
        kind: z.literal('complaint'),
        address: z.string().max(64).optional(),
        message: z.string().max(100).optional(),
        recipients: z.array(z.string().max(320)).max(50),
    }),
]);
const noMail: Reply = { status: 503, body: { error: 'this installation has no Mail' } };
const badRequest = (error: string): Reply => ({ status: 400, body: { error } });

const notFound: Reply = { status: 404, body: { error: 'not found' } };

const send = (res: ServerResponse, reply: Reply): void => {
    if (reply.body === undefined) {
        res.writeHead(reply.status, { ...reply.headers });
        res.end();
        return;
    }
    if (Buffer.isBuffer(reply.body)) {
        res.writeHead(reply.status, { ...reply.headers, 'content-type': 'message/rfc822', 'content-length': reply.body.length });
        res.end(reply.body);
        return;
    }
    res.writeHead(reply.status, { ...reply.headers, 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
};

const bearerToken = (req: IncomingMessage): string | undefined =>
    /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];

const accountPath = new RegExp(`^${INTERNAL_ACCOUNTS_PATH}/([^/]+)$`);
const holdPath = new RegExp(`^${INTERNAL_ACCOUNTS_PATH}/([^/]+)/holds/([^/]+)$`);
const usagePath = new RegExp(`^${INTERNAL_ACCOUNTS_PATH}/([^/]+)/usage$`);
const userPath = new RegExp(`^${INTERNAL_USERS_PATH}/([^/]+)$`);
const apiKeyPath = new RegExp(`^${INTERNAL_USERS_PATH}/([^/]+)/api-keys/([^/]+)$`);
const dnsZonePath = new RegExp(`^${INTERNAL_DNS_ZONES_PATH}/([^/]+)/state$`);
const dnsRemovalPath = new RegExp(`^${INTERNAL_DNS_ZONES_PATH}/removals/([^/]+)$`);
const reason = z.string().max(1000).nullable();
const dnsZoneReport = z.object({
    state: z.enum(['waiting', 'published', 'refused']),
    reason,
    records: z.array(z.object({ id: z.string().regex(UUID), version: z.int(), state: z.enum(['waiting', 'applied', 'refused']), reason })),
    dnskey: z.string().max(1000).regex(DNSKEY).nullable().optional(),
});
/** Above a report on 5000 refused records with a reason each. */
const MAX_BODY_BYTES = 8_000_000;

/** The request's JSON, undefined when it is none or too long. */
async function jsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length > MAX_BODY_BYTES) {
            return undefined;
        }
        chunks.push(chunk);
    }
    return Promise.resolve(Buffer.concat(chunks).toString('utf8')).then(JSON.parse).then(
        (value: unknown) => value,
        () => undefined,
    );
}

const invitedPath = new RegExp(`^${INTERNAL_INVITED_PATH}/([0-9a-f]{64})$`);

const mailContentPath = new RegExp(`^${INTERNAL_MAIL_MESSAGES_PATH}/([^/]+)/content$`);

/** The sender's routes (decision 258). */
function mailRouteFor(api: InternalApi, path: string): Route | undefined {
    const { mail, mailCallers: callers } = api;
    if (path === INTERNAL_MAIL_LEASES_PATH) {
        return {
            methods: ['POST'],
            callers,
            quiet: true,
            takesBody: true,
            handle: async (_, body) => {
                const asking = mailLeaseRequest.safeParse(body);
                return mail === undefined ? noMail : asking.success ? { status: 200, body: await mail.lease(asking.data) } : badRequest('expected { pool, limit }');
            },
        };
    }
    if (path === INTERNAL_MAIL_OUTCOMES_PATH) {
        return {
            methods: ['POST'],
            callers,
            quiet: true,
            takesBody: true,
            handle: async (_, body) => {
                const report = mailOutcomes.safeParse(body);
                if (mail === undefined) {
                    return noMail;
                }
                if (!report.success) {
                    return badRequest(z.prettifyError(report.error));
                }
                await mail.record(report.data.outcomes as readonly MailOutcome[]);
                return { status: 204 };
            },
        };
    }
    if (path === INTERNAL_MAIL_RETURNS_PATH) {
        return {
            methods: ['POST'],
            callers,
            takesBody: true,
            handle: async (_, body) => {
                const returned = mailReturn.safeParse(body);
                if (mail === undefined) {
                    return noMail;
                }
                return returned.success ? { status: 200, body: { recorded: await mail.returned(returned.data as MailReturn) } } : badRequest(z.prettifyError(returned.error));
            },
        };
    }
    const messageId = mailContentPath.exec(path)?.[1];
    if (messageId !== undefined && UUID.test(messageId)) {
        return {
            methods: ['GET'],
            callers,
            handle: async () => {
                if (mail === undefined) {
                    return noMail;
                }
                const content = await mail.content(messageId);
                if (!content.ok) {
                    api.log?.({ level: 'error', msg: 'cannot open a queued Message', messageId, error: content.error });
                    return { status: 500, body: { error: 'cannot open the Message' } };
                }
                return content.value === undefined ? notFound : { status: 200, body: content.value };
            },
        };
    }
    return undefined;
}

/** The route for a path, or undefined; malformed ids and reasons match nothing. */
function routeFor(api: InternalApi, path: string, query: URLSearchParams): Route | undefined {
    if (path === INTERNAL_DATABASES_PATH) {
        return {
            methods: ['GET'],
            callers: api.allowedCallers,
            handle: () => rowsWhenChanged(api, async () => ok(await api.listDatabaseRows()), query.get('wait')),
        };
    }
    if (path === INTERNAL_ROUTES_PATH) {
        return {
            methods: ['GET'],
            callers: api.routesCallers,
            handle: async () => ({ status: 200, body: await api.listDomainRoutings() }),
        };
    }
    if (path === INTERNAL_SERVICES_PATH) {
        return {
            methods: ['GET'],
            callers: api.servicesCallers,
            handle: () => rowsWhenChanged(api, api.listServiceRows, query.get('wait')),
        };
    }
    if (path === INTERNAL_JOBS_PATH) {
        return {
            methods: ['GET'],
            callers: api.jobsCallers,
            handle: () => rowsWhenChanged(api, api.listJobRows, query.get('wait')),
        };
    }
    if (path === INTERNAL_FUNCTIONS_PATH) {
        return {
            methods: ['GET'],
            callers: api.functionsCallers,
            handle: () => rowsWhenChanged(api, async () => ok(await api.listFunctionRows()), query.get('wait')),
        };
    }
    if (path === INTERNAL_DNS_ZONES_PATH) {
        return {
            methods: ['GET'],
            callers: api.dnsCallers,
            handle: () => rowsWhenChanged(api, async () => ok(await api.listDnsZoneRows()), query.get('wait')),
        };
    }
    const dnsZone = dnsZonePath.exec(path);
    if (dnsZone?.[1] !== undefined && UUID.test(dnsZone[1])) {
        const id = dnsZone[1];
        return {
            methods: ['PUT'],
            callers: api.dnsCallers,
            takesBody: true,
            handle: async (_method, body) => {
                const report = dnsZoneReport.safeParse(body);
                if (!report.success) {
                    return { status: 400, body: { error: 'expected { state, reason, records }' } };
                }
                const { dnskey, ...rest } = report.data;
                await api.reportDnsZone(id, { ...rest, ...(dnskey === undefined ? {} : { dnskey }) });
                return { status: 204 };
            },
        };
    }
    const dnsRemoval = dnsRemovalPath.exec(path);
    if (dnsRemoval?.[1] !== undefined && UUID.test(dnsRemoval[1])) {
        const id = dnsRemoval[1];
        return {
            methods: ['DELETE'],
            callers: api.dnsCallers,
            handle: async () => {
                await api.dnsZoneRemoved(id);
                return { status: 204 };
            },
        };
    }
    const account = accountPath.exec(path);
    if (account?.[1] !== undefined && UUID.test(account[1])) {
        const id = account[1];
        return {
            methods: ['GET'],
            callers: api.billingCallers,
            handle: async () => {
                const record = await api.getAccount(id);
                return record === undefined ? notFound : { status: 200, body: record };
            },
        };
    }
    const usage = usagePath.exec(path);
    if (usage?.[1] !== undefined && UUID.test(usage[1])) {
        const id = usage[1];
        return {
            methods: ['GET'],
            callers: api.billingCallers,
            handle: async () => {
                const month = query.get('month') ?? '';
                if ((await api.getAccount(id)) === undefined) {
                    return notFound;
                }
                const found = await api.accountUsage(id, month);
                return found === undefined ? { status: 400, body: { error: 'month must be YYYY-MM' } } : { status: 200, body: found };
            },
        };
    }
    const hold = holdPath.exec(path);
    if (hold?.[1] !== undefined && hold[2] !== undefined && UUID.test(hold[1]) && DNS_LABEL.test(hold[2])) {
        const [, id, reason] = hold;
        return {
            methods: ['PUT', 'DELETE'],
            callers: api.billingCallers,
            handle: async (method) => {
                const found = method === 'PUT' ? await api.placeHold(id, reason) : await api.liftHold(id, reason);
                return found ? { status: 204 } : notFound;
            },
        };
    }
    const user = userPath.exec(path);
    if (user?.[1] !== undefined && MADAUTH_ID.test(user[1])) {
        const subject = user[1];
        return {
            methods: ['DELETE'],
            callers: api.madauthCallers,
            handle: async () => {
                await api.removeUser(subject);
                return { status: 204 };
            },
        };
    }
    const apiKey = apiKeyPath.exec(path);
    if (apiKey?.[1] !== undefined && apiKey[2] !== undefined && MADAUTH_ID.test(apiKey[1]) && MADAUTH_ID.test(apiKey[2])) {
        const [, subject, keyId] = apiKey;
        return {
            methods: ['DELETE'],
            callers: api.madauthCallers,
            handle: async () => {
                await api.revokeApiKey(subject, keyId);
                return { status: 204 };
            },
        };
    }
    const invited = invitedPath.exec(path);
    if (invited?.[1] !== undefined) {
        const hash = invited[1];
        return {
            methods: ['GET'],
            callers: api.madauthCallers,
            handle: async () => ({ status: 200, body: { invited: await api.isInvited(hash) } }),
        };
    }
    return mailRouteFor(api, path);
}

async function handle(api: InternalApi, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://internal');
    const route = routeFor(api, url.pathname, url.searchParams);
    if (route === undefined) {
        return send(res, notFound);
    }
    const method = req.method ?? 'GET';
    if (!route.methods.includes(method)) {
        res.setHeader('allow', route.methods.join(', '));
        return send(res, { status: 405, body: { error: 'method not allowed' } });
    }
    const token = bearerToken(req);
    if (token === undefined) {
        return send(res, { status: 401, body: { error: 'bearer token required' } });
    }
    const caller = await api.authenticate(token);
    if (!caller.ok) {
        api.log?.({ msg: 'internal api: authentication failed', error: caller.error });
        return caller.error.kind === 'review-failed'
            ? send(res, { status: 503, body: { error: 'cannot check the token now' } })
            : send(res, { status: 401, body: { error: 'invalid token' } });
    }
    if (!route.callers.has(caller.value.username)) {
        api.log?.({ msg: 'internal api: caller not allowed', username: caller.value.username });
        return send(res, { status: 403, body: { error: 'caller not allowed' } });
    }
    const reply = await route.handle(method, route.takesBody ? await jsonBody(req) : undefined);
    if (method !== 'GET' && route.quiet !== true) {
        api.log?.({ msg: 'internal api: changed', method, path: req.url, caller: caller.value.username, status: reply.status });
    }
    return send(res, reply);
}

export function createInternalServer(api: InternalApi): Server {
    return createServer((req, res) => {
        handle(api, req, res).catch((error: unknown) => {
            api.log?.({ msg: 'internal api: request failed', error: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) {
                send(res, { status: 500, body: { error: 'internal error' } });
            }
        });
    });
}
