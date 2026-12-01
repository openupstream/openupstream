/**
 * A Function's card on the Project page (Front Functions to customers;
 * ARCHITECTURE.md, decisions 212 and 216): what it runs, its limits, what it
 * reaches and its last hour. Deploying one is `oup function deploy`'s, which
 * uploads the component: the page shows and deletes.
 */
import type { FunctionResource, ResourceUsage } from '@openupstream/sdk';
import { formatBytes } from './usage';

/** Milliseconds as people read them: `800 ms`, `30 s`, `1.5 s`. */
export const formatMs = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${Number.isInteger(ms / 1000) ? ms / 1000 : (ms / 1000).toFixed(1)} s`);

/** How many requests run at once (decision 227): per compute Site, one replica of the runner each; one more is answered 429. */
export const concurrencySummary = (fn: Pick<FunctionResource, 'concurrency'>): string =>
    `At most ${fn.concurrency} ${fn.concurrency === 1 ? 'request' : 'requests'} at once per Site; one more gets 429 Too Many Requests, not billed`;

/** What one request may use: memory, CPU budget and wall time. */
export const limitsSummary = (fn: Pick<FunctionResource, 'memoryMb' | 'cpuMs' | 'timeoutMs'>): string =>
    `Each request: ${fn.memoryMb} MB memory, ${formatMs(fn.cpuMs)} CPU, ${formatMs(fn.timeoutMs)} at most`;

/** The component it runs: its digest's start and its size. */
export const componentSummary = (fn: Pick<FunctionResource, 'component' | 'sizeBytes'>): string => `${fn.component.slice(0, 'sha256:'.length + 12)} (${formatBytes(fn.sizeBytes)})`;

const kinds = (names: readonly string[], one: string, many: string): string | undefined =>
    names.length === 0 ? undefined : `the ${names.length === 1 ? one : many} ${names.join(', ')}`;

/** The Buckets and Services it reaches by name; undefined when it names none. */
export const originsSummary = (fn: Pick<FunctionResource, 'origins'>): string | undefined => {
    const parts = [
        kinds(
            fn.origins.filter((origin) => origin.kind === 'bucket').map((origin) => origin.name),
            'Bucket',
            'Buckets',
        ),
        kinds(
            fn.origins.filter((origin) => origin.kind === 'service').map((origin) => origin.name),
            'Service',
            'Services',
        ),
    ].filter((part) => part !== undefined);
    return parts.length === 0 ? undefined : `Reaches ${parts.join(' and ')} at http://<name>/`;
};

/**
 * Its requests and CPU time over the last hour, what it is billed by
 * (decision 218); undefined when the usage could not be read at all.
 */
export const lastHourSummary = (usage: ResourceUsage | undefined): string | undefined => {
    if (usage === undefined) {
        return undefined;
    }
    const hour = usage.lastHour ?? null;
    return hour === null
        ? 'Last hour: not measured'
        : `Last hour: ${hour.requests.toLocaleString('en')} ${hour.requests === 1 ? 'request' : 'requests'}, ${hour.cpuMs.toLocaleString('en')} ms CPU`;
};

/** The command that deploys a new component to it; the page uploads none. */
export const deployCommand = (fn: Pick<FunctionResource, 'name'>): string => `oup function deploy ${fn.name} <file.wasm>`;
