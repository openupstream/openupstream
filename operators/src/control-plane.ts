/**
 * The operators' side of the control plane's internal API: the Database
 * rows and the routing table, fetched with the operator's ServiceAccount
 * token.
 */
import {
    type DatabaseRow,
    type DnsZoneReport,
    type DnsZoneRow,
    type DomainRouting,
    type FunctionRow,
    INTERNAL_DATABASES_PATH,
    INTERNAL_DNS_ZONES_PATH,
    INTERNAL_FUNCTIONS_PATH,
    INTERNAL_JOBS_PATH,
    INTERNAL_ROUTES_PATH,
    INTERNAL_SERVICES_PATH,
    type JobRow,
    SITE_ID,
    type ServiceRow,
    isFunctionRows,
} from '@openupstream/sdk';
import { type Result, err, ok } from './result.js';

export type FetchRowsError =
    | { readonly kind: 'unreachable'; readonly message: string }
    | { readonly kind: 'status'; readonly status: number; readonly body: string }
    | { readonly kind: 'malformed'; readonly message: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
/** A Site id; which Sites exist is the nodes' (ADR-0007). */
const isSite = (value: unknown): boolean => typeof value === 'string' && SITE_ID.test(value);

/** fetch reports only "fetch failed"; the reason (ECONNREFUSED, ENOTFOUND, …) is its cause. */
const describe = (error: unknown): string =>
    error instanceof Error
        ? error.cause instanceof Error
            ? `${error.message}: ${error.cause.message}`
            : error.message
        : String(error);

/** A role in a Database's row: a caller's own (decision 126), or a Service's or Job's (decision 173). */
const isRole = (role: unknown): boolean =>
    isObject(role) &&
    typeof role['id'] === 'string' &&
    (typeof role['access'] === 'string' || (typeof role['name'] === 'string' && typeof role['login'] === 'boolean'));

/**
 * Only the shape: each entry has a project and a database object with ids,
 * and its roles, if any, are a caller's (an id and a level as strings) or a
 * Service's or Job's (an id and a name as strings, and whether it logs in).
 * Whether a row can run is databaseManifests' to decide, per row.
 */
const isRow = (value: unknown): value is DatabaseRow =>
    isObject(value) &&
    isObject(value['project']) &&
    isObject(value['database']) &&
    typeof value['project']['id'] === 'string' &&
    typeof value['database']['id'] === 'string' &&
    (value['roles'] === undefined ||
        (Array.isArray(value['roles']) &&
            value['roles'].every(isRole))) &&
    (value['tunnelHostname'] === undefined || typeof value['tunnelHostname'] === 'string');

export const parseRows = (body: unknown): Result<DatabaseRow[], FetchRowsError> =>
    Array.isArray(body) && body.every(isRow)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { project, database }' });

export type FetchRows = () => Promise<Result<DatabaseRow[], FetchRowsError>>;

/** Only the shape the Routes operator relies on; the control plane checked the values when it stored them. */
const isRouting = (value: unknown): value is DomainRouting =>
    isObject(value) &&
    typeof value['projectId'] === 'string' &&
    typeof value['projectName'] === 'string' &&
    typeof value['domainId'] === 'string' &&
    typeof value['hostname'] === 'string' &&
    (value['kind'] === 'default' || value['kind'] === 'custom' || value['kind'] === 'service') &&
    Array.isArray(value['routes']) &&
    value['routes'].every(
        (route: unknown) =>
            isObject(route) &&
            typeof route['id'] === 'string' &&
            typeof route['pathPrefix'] === 'string' &&
            ((route['kind'] === 'bucket' && typeof route['bucketName'] === 'string' && typeof route['spaFallback'] === 'boolean') ||
                (route['kind'] === 'service' && typeof route['serviceId'] === 'string' && typeof route['port'] === 'number')),
    ) &&
    // Absent from a control plane before decision 216.
    (value['functionRoutes'] === undefined ||
        (Array.isArray(value['functionRoutes']) &&
            value['functionRoutes'].every(
                (route: unknown) =>
                    isObject(route) &&
                    typeof route['id'] === 'string' &&
                    typeof route['pathPrefix'] === 'string' &&
                    route['kind'] === 'function' &&
                    typeof route['functionId'] === 'string',
            )));

export const parseRoutings = (body: unknown): Result<DomainRouting[], FetchRowsError> =>
    Array.isArray(body) && body.every(isRouting)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { projectId, projectName, domainId, hostname, kind, routes }' });

export type FetchRoutings = () => Promise<Result<DomainRouting[], FetchRowsError>>;

/** What a definition names for its containers (decision 170): names, and Variables with text values. */
const isEnvironment = (value: Record<string, unknown>): boolean =>
    Array.isArray(value['secrets']) &&
    value['secrets'].every((name: unknown) => typeof name === 'string') &&
    isObject(value['variables']) &&
    Object.values(value['variables']).every((text) => typeof text === 'string');

const isArgList = (value: unknown): boolean => value === null || (Array.isArray(value) && value.every((arg) => typeof arg === 'string'));

/** Only the shape the Services operator relies on; the control plane checked the values when it stored them. */
const isServiceRow = (value: unknown): value is ServiceRow =>
    isObject(value) &&
    isObject(value['project']) &&
    typeof value['project']['id'] === 'string' &&
    typeof value['project']['name'] === 'string' &&
    isObject(value['service']) &&
    typeof value['service']['id'] === 'string' &&
    typeof value['service']['name'] === 'string' &&
    typeof value['service']['replicas'] === 'number' &&
    typeof value['service']['memoryMb'] === 'number' &&
    typeof value['service']['cpuMillicores'] === 'number' &&
    (value['service']['port'] === null || typeof value['service']['port'] === 'number') &&
    isArgList(value['service']['command'] ?? null) &&
    isArgList(value['service']['args'] ?? null) &&
    typeof value['pinnedImage'] === 'string' &&
    /@sha256:[0-9a-f]{64}$/.test(value['pinnedImage']) &&
    isSite(value['site']) &&
    isEnvironment(value) &&
    typeof value['envVersion'] === 'string';

export const parseServiceRows = (body: unknown): Result<ServiceRow[], FetchRowsError> =>
    Array.isArray(body) && body.every(isServiceRow)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { project, service, pinnedImage, site, secrets, variables, envVersion }' });

export type FetchServices = () => Promise<Result<ServiceRow[], FetchRowsError>>;

/** Only the shape the Jobs operator relies on; the control plane checked the values when it stored them. */
const isJobRow = (value: unknown): value is JobRow =>
    isObject(value) &&
    isObject(value['project']) &&
    typeof value['project']['id'] === 'string' &&
    typeof value['project']['name'] === 'string' &&
    isObject(value['job']) &&
    typeof value['job']['id'] === 'string' &&
    typeof value['job']['name'] === 'string' &&
    isArgList(value['job']['command']) &&
    isArgList(value['job']['args']) &&
    typeof value['job']['memoryMb'] === 'number' &&
    typeof value['job']['cpuMillicores'] === 'number' &&
    typeof value['job']['timeoutSeconds'] === 'number' &&
    (value['job']['schedule'] === null || typeof value['job']['schedule'] === 'string') &&
    (value['job']['timeZone'] === null || typeof value['job']['timeZone'] === 'string') &&
    typeof value['pinnedImage'] === 'string' &&
    /@sha256:[0-9a-f]{64}$/.test(value['pinnedImage']) &&
    isSite(value['site']) &&
    isEnvironment(value);

export const parseJobRows = (body: unknown): Result<JobRow[], FetchRowsError> =>
    Array.isArray(body) && body.every(isJobRow)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { project, job, pinnedImage, site, secrets, variables }' });

export type FetchJobs = () => Promise<Result<JobRow[], FetchRowsError>>;

/** Only the shape the Functions operator relies on (isFunctionRows); the control plane checked the values when it stored them. */
export const parseFunctionRows = (body: unknown): Result<FunctionRow[], FetchRowsError> =>
    isFunctionRows(body)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { id, projectId, componentDigest, limits, secrets, variables, envVersion, origins }' });

export type FetchFunctions = () => Promise<Result<FunctionRow[], FetchRowsError>>;

/** Only the shape the DNS operator relies on; the control plane checked the values when it stored them. */
const isDnsZoneRow = (value: unknown): value is DnsZoneRow =>
    isObject(value) &&
    typeof value['id'] === 'string' &&
    typeof value['domain'] === 'string' &&
    value['domain'] !== '' &&
    (value['kind'] === 'remove' ||
        (value['kind'] === 'publish' &&
            typeof value['state'] === 'string' &&
            Array.isArray(value['nameservers']) &&
            value['nameservers'].length === 2 &&
            value['nameservers'].every((name: unknown) => typeof name === 'string') &&
            Array.isArray(value['records']) &&
            value['records'].every(
                (record: unknown) =>
                    isObject(record) &&
                    ['id', 'name', 'type', 'value', 'state'].every((field) => typeof record[field] === 'string') &&
                    typeof record['ttl'] === 'number' &&
                    typeof record['version'] === 'number',
            )));

export const parseDnsZoneRows = (body: unknown): Result<DnsZoneRow[], FetchRowsError> =>
    Array.isArray(body) && body.every(isDnsZoneRow)
        ? ok(body)
        : err({ kind: 'malformed', message: 'expected an array of { kind, id, domain, nameservers, state, records }' });

export type FetchDnsZones = () => Promise<Result<DnsZoneRow[], FetchRowsError>>;

/** What the DNS operator tells the control plane; an error is the report's, which the next pass makes again. */
export interface DnsReports {
    readonly zone: (id: string, report: DnsZoneReport) => Promise<Result<void, string>>;
    readonly removed: (id: string) => Promise<Result<void, string>>;
}

export function controlPlaneDnsReports(baseUrl: string, token: () => Promise<string>): DnsReports {
    const send = (method: string, path: string, body?: unknown): Promise<Result<void, string>> =>
        token()
            .then((bearer) =>
                fetch(new URL(`${INTERNAL_DNS_ZONES_PATH}/${path}`, baseUrl), {
                    method,
                    headers: { authorization: `Bearer ${bearer.trim()}`, 'content-type': 'application/json' },
                    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                    signal: AbortSignal.timeout(10_000),
                }),
            )
            .then(
                (response) => (response.ok ? ok(undefined) : err(`the control plane answered ${response.status}`)),
                (error: unknown) => err(describe(error)),
            );
    return { zone: (id, report) => send('PUT', `${id}/state`, report), removed: (id) => send('DELETE', `removals/${id}`) };
}

/**
 * `token` is read on every call: projected ServiceAccount tokens are
 * rotated by the kubelet.
 */
export function controlPlaneRows(baseUrl: string, token: () => Promise<string>): FetchRows {
    return fetchInternal(baseUrl, INTERNAL_DATABASES_PATH, token, parseRows);
}

export function controlPlaneRoutings(baseUrl: string, token: () => Promise<string>): FetchRoutings {
    return fetchInternal(baseUrl, INTERNAL_ROUTES_PATH, token, parseRoutings);
}

export function controlPlaneServices(baseUrl: string, token: () => Promise<string>): FetchServices {
    return fetchInternal(baseUrl, INTERNAL_SERVICES_PATH, token, parseServiceRows);
}

export function controlPlaneJobs(baseUrl: string, token: () => Promise<string>): FetchJobs {
    return fetchInternal(baseUrl, INTERNAL_JOBS_PATH, token, parseJobRows);
}

export function controlPlaneDnsZones(baseUrl: string, token: () => Promise<string>): FetchDnsZones {
    return fetchInternal(baseUrl, INTERNAL_DNS_ZONES_PATH, token, parseDnsZoneRows);
}

export function controlPlaneFunctions(baseUrl: string, token: () => Promise<string>): FetchFunctions {
    return fetchInternal(baseUrl, INTERNAL_FUNCTIONS_PATH, token, parseFunctionRows);
}

function fetchInternal<T>(
    baseUrl: string,
    path: string,
    token: () => Promise<string>,
    parse: (body: unknown) => Result<T, FetchRowsError>,
): () => Promise<Result<T, FetchRowsError>> {
    return async () => {
        const response = await token()
            .then((bearer) =>
                fetch(new URL(path, baseUrl), {
                    headers: { authorization: `Bearer ${bearer.trim()}` },
                    signal: AbortSignal.timeout(10_000),
                }),
            )
            .then(
                (value) => ok(value),
                (error: unknown) => err({ kind: 'unreachable', message: describe(error) } as const),
            );
        if (!response.ok) {
            return response;
        }
        if (response.value.status !== 200) {
            const body = await response.value.text().then(
                (text) => text.slice(0, 500),
                () => '',
            );
            return err({ kind: 'status', status: response.value.status, body });
        }
        const body: unknown = await response.value.json().then(
            (value: unknown) => value,
            () => undefined,
        );
        return parse(body);
    };
}

/** A long-poll's answer: the rows' tag (undefined from a control plane without long-polls), and whether they differ from the tag sent. */
export interface RowsTag {
    readonly tag: string | undefined;
    readonly changed: boolean;
}

/**
 * Asks whether the rows behind `path` differ from `tag` (decision 178):
 * the control plane answers once they do, or after 25 s with 304. Without
 * a tag it answers at once with the current one.
 */
export type WatchRows = (tag: string | undefined, signal: AbortSignal) => Promise<Result<RowsTag, FetchRowsError>>;

/** Longer than the control plane's 25 s before it answers 304. */
const WATCH_TIMEOUT_MS = 35_000;

export function controlPlaneWatch(baseUrl: string, path: string, token: () => Promise<string>): WatchRows {
    return async (tag, signal) => {
        const url = new URL(path, baseUrl);
        if (tag !== undefined) {
            url.searchParams.set('wait', tag);
        }
        const response = await token()
            .then((bearer) =>
                fetch(url, {
                    headers: { authorization: `Bearer ${bearer.trim()}` },
                    signal: AbortSignal.any([signal, AbortSignal.timeout(WATCH_TIMEOUT_MS)]),
                }),
            )
            .then(
                (value) => ok(value),
                (error: unknown) => err({ kind: 'unreachable', message: describe(error) } as const),
            );
        if (!response.ok) {
            return response;
        }
        // The rows themselves are the pass's to read; only their tag matters here.
        const body = await response.value.text().catch(() => '');
        const status = response.value.status;
        if (status !== 200 && status !== 304) {
            return err({ kind: 'status', status, body: body.slice(0, 500) });
        }
        const etag = response.value.headers.get('etag')?.replaceAll('"', '');
        return ok({ tag: etag, changed: status === 200 && tag !== undefined && etag !== tag });
    };
}
