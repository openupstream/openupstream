/**
 * The log stream (ARCHITECTURE.md, "Observability and customer logs";
 * decision 21): the output of a Service's replicas or of a run, read from
 * the Kubernetes logs API while the client waits. Nothing is retained.
 *
 * Without `follow` it answers the last `tail` lines of every container,
 * sorted by time, then ends. With `follow` it sends those as they arrive,
 * then new lines, and every `pollMs` lists the pods again: a replica that
 * starts during a rollout is added, a container that restarted is read
 * again from the last line sent. It ends at `maxMs`, when the client goes,
 * or once no pod is left that can write anything more.
 *
 * With `filter` the pods are shared (the Function runner's, which serves
 * every Project's Functions): each line is kept or dropped and rewritten
 * by `filter.keep`, and `tail` counts kept lines, looked for among the last
 * `filter.scanLines` lines of each container.
 */
import type { LogEntry, Site } from '@openupstream/sdk';
import type { ControlPlaneKube, PodContainer, PodInfo } from '../kube.js';
import { type Result, ok } from '../result.js';

export type LogKube = Pick<ControlPlaneKube, 'listPods' | 'nodeSite' | 'podLog'>;

export interface LogStreamOptions {
    readonly namespace: string;
    /** The label selector of the pods, e.g. `openupstream.io/service-id=…`. */
    readonly selector: string;
    readonly tail: number;
    readonly follow: boolean;
    readonly pollMs: number;
    readonly maxMs: number;
    readonly log?: ((entry: Record<string, unknown>) => void) | undefined;
    readonly filter?: LogFilter | undefined;
}

/** Picks one reader's lines out of a pod's output that others share (see the module comment). */
export interface LogFilter {
    /** The entry to send for a line, or undefined to drop it. */
    readonly keep: (entry: LogEntry) => LogEntry | undefined;
    /** How many of a container's last lines are read to find `tail` kept ones. */
    readonly scanLines: number;
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A line as Kubernetes sends it with `timestamps=true`: the time, a space,
 * the line. undefined for one without a time: the kubelet answers 200 with
 * a sentence of its own when it cannot read a log (`unable to retrieve
 * container logs for …`), which is not the container's output.
 */
export const parseLogLine = (raw: string): { time: string; line: string } | undefined => {
    const space = raw.indexOf(' ');
    const time = space === -1 ? raw : raw.slice(0, space);
    return RFC3339.test(time) ? { time, line: space === -1 ? '' : raw.slice(space + 1) } : undefined;
};

/**
 * A key that sorts like the time it stands for. RFC 3339 as the kubelet
 * writes it drops trailing zeros of the fraction, so the strings
 * themselves do not sort.
 */
export const timeKey = (time: string): string => {
    const match = /^(.*?T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$/.exec(time);
    return match === null ? time : `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}${match[3]}`;
};

/**
 * Where the first read of a container starts: its last `tail` lines, or
 * with `tail` 0 only what is written from `now` on. Kubernetes cannot be
 * asked for 0 lines: the client drops `tailLines=0`, which then means all.
 */
export const firstRead = (tail: number, now: string): { readonly tailLines: number } | { readonly sinceTime: string; readonly after: string } =>
    tail > 0 ? { tailLines: tail } : { sinceTime: now.replace(/\.\d+/, ''), after: now };

export const siteOf = (zone: string | undefined): Site | null => (zone === undefined || zone === '' ? null : zone);

/**
 * Which logs of a container hold output, as the kubelet serves them:
 * - `running`: the current one, and after a restart the previous one,
 *   what the container wrote before it crashed;
 * - `waiting` after a restart (CrashLoopBackOff): the previous one, the
 *   run that crashed;
 * - `terminated`: the current one, the container that ended; its previous
 *   one may already be removed.
 */
export const logsOf = (container: PodContainer): { readonly previous: boolean; readonly current: boolean } => ({
    previous: container.restartCount > 0 && container.state !== 'terminated',
    current: container.state !== 'waiting',
});

const readable = (container: PodContainer) => {
    const logs = logsOf(container);
    return logs.previous || logs.current;
};

/** Entries queued for a slow client before the readers wait: the Kubernetes connections then hold the rest. */
const QUEUE_HIGH_WATER = 1000;

/** A snapshot keeps at most this many bytes of lines per container, the newest. */
const SNAPSHOT_BYTES_PER_CONTAINER = 4 * 1024 * 1024;

/** A queue the readers push into and the response reads from; a full one makes the readers wait. */
const channel = <T>() => {
    const queued: T[] = [];
    const drained: (() => void)[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    const notify = () => {
        wake?.();
        wake = undefined;
    };
    const release = () => {
        for (const waiting of drained.splice(0)) {
            waiting();
        }
    };
    return {
        /** Resolves once there is room again. */
        push: (value: T): Promise<void> => {
            queued.push(value);
            notify();
            return queued.length < QUEUE_HIGH_WATER || closed ? Promise.resolve() : new Promise<void>((resolve) => drained.push(resolve));
        },
        close: () => {
            closed = true;
            notify();
            release();
        },
        /** Wakes the reader without queueing anything. */
        poke: notify,
        /** Resolves once something is queued, the channel is closed, or `ms` have passed. */
        waitFor: (ms: number) =>
            queued.length > 0 || closed
                ? Promise.resolve()
                : new Promise<void>((resolve) => {
                      const timer = setTimeout(resolve, ms);
                      wake = () => {
                          clearTimeout(timer);
                          resolve();
                      };
                  }),
        take: () => {
            const all = queued.splice(0);
            release();
            return all;
        },
        get closed() {
            return closed;
        },
    };
};

/**
 * Lists the pods once, so an unreachable Kubernetes answers before the
 * stream starts; then the entries, as the module comment says.
 */
export async function openLogStream(kube: LogKube, options: LogStreamOptions, signal: AbortSignal): Promise<Result<AsyncIterable<LogEntry>, string>> {
    const pods = await kube.listPods(options.namespace, options.selector);
    if (!pods.ok) {
        return pods;
    }
    const sites = new Map<string, Promise<Site | null>>();
    const site = (pod: PodInfo): Promise<Site | null> => {
        if (pod.nodeName === undefined) {
            return Promise.resolve(null);
        }
        const known = sites.get(pod.nodeName);
        if (known !== undefined) {
            return known;
        }
        const looked = kube.nodeSite(pod.nodeName).then((result) => (result.ok ? siteOf(result.value) : null));
        sites.set(pod.nodeName, looked);
        return looked;
    };
    return ok(options.follow ? follow(kube, options, pods.value, site, signal) : snapshot(kube, options, pods.value, site, signal));
}

type SiteOf = (pod: PodInfo) => Promise<Site | null>;

/** Reads one container's log into entries; a log that cannot be opened is logged and skipped. */
async function readInto(
    kube: LogKube,
    options: LogStreamOptions,
    pod: PodInfo,
    container: PodContainer,
    read: { readonly follow: boolean; readonly previous: boolean; readonly tailLines?: number; readonly sinceTime?: string; readonly after?: string },
    site: Site | null,
    emit: (entry: LogEntry) => void | Promise<void>,
    signal: AbortSignal,
): Promise<void> {
    const { after, ...logOptions } = read;
    const lines = await kube.podLog(options.namespace, pod.name, container.name, logOptions, signal);
    if (!lines.ok) {
        options.log?.({ msg: 'cannot read a log', pod: pod.name, container: container.name, error: lines.error });
        return;
    }
    const afterKey = after === undefined ? undefined : timeKey(after);
    for await (const raw of lines.value) {
        const parsed = parseLogLine(raw);
        if (parsed === undefined) {
            options.log?.({ msg: 'a log line without a time', pod: pod.name, container: container.name, line: raw.slice(0, 200) });
        } else if (afterKey === undefined || timeKey(parsed.time) > afterKey) {
            // sinceTime counts whole seconds: lines of that second sent already come again, and are dropped here.
            const entry: LogEntry = { pod: pod.name, site, time: parsed.time, line: parsed.line, previous: read.previous };
            const kept = options.filter === undefined ? entry : options.filter.keep(entry);
            if (kept !== undefined) {
                await emit(kept);
            }
        }
    }
}

/** Collects entries, keeping only the newest `maxBytes` of lines, and at most `maxEntries` of them. */
const newest = (maxBytes: number, maxEntries = Number.POSITIVE_INFINITY) => {
    const kept: LogEntry[] = [];
    let first = 0;
    let bytes = 0;
    return {
        emit: (entry: LogEntry) => {
            kept.push(entry);
            bytes += entry.line.length;
            while ((bytes > maxBytes || kept.length - first > maxEntries) && first < kept.length - 1) {
                bytes -= (kept[first] as LogEntry).line.length;
                first++;
            }
        },
        entries: () => kept.slice(first),
    };
};

async function* snapshot(kube: LogKube, options: LogStreamOptions, pods: readonly PodInfo[], siteOf: SiteOf, signal: AbortSignal): AsyncIterable<LogEntry> {
    if (options.tail === 0) {
        return;
    }
    const read = { follow: false, tailLines: options.filter?.scanLines ?? options.tail };
    const perContainer = await Promise.all(
        pods.flatMap((pod) =>
            pod.containers.filter(readable).map(async (container) => {
                const site = await siteOf(pod);
                const logs = logsOf(container);
                const collected = newest(SNAPSHOT_BYTES_PER_CONTAINER, options.tail);
                if (logs.previous) {
                    await readInto(kube, options, pod, container, { ...read, previous: true }, site, collected.emit, signal);
                }
                if (logs.current) {
                    await readInto(kube, options, pod, container, { ...read, previous: false }, site, collected.emit, signal);
                }
                return collected.entries();
            }),
        ),
    );
    const keyed = perContainer.flat().map((entry) => ({ key: timeKey(entry.time), entry }));
    const sorted = keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ entry }) => entry);
    // Shared pods: `tail` is the reader's lines in all, not per replica.
    yield* options.filter === undefined ? sorted : sorted.slice(-options.tail);
}

/** What `follow` keeps per container: whether a read is open, and the last line's time. */
interface Followed {
    active: boolean;
    lastTime: string | undefined;
    stop: AbortController;
}

async function* follow(kube: LogKube, options: LogStreamOptions, initial: readonly PodInfo[], siteOf: SiteOf, signal: AbortSignal): AsyncIterable<LogEntry> {
    const queue = channel<LogEntry>();
    const followed = new Map<string, Followed>();
    const deadline = Date.now() + options.maxMs;
    /** Set when a read ends, so the pods are listed at once rather than at the next poll: a finished run ends the stream. */
    let readEnded = false;
    const anyActive = () => [...followed.values()].some((entry) => entry.active);
    const stopAll = () => {
        for (const entry of followed.values()) {
            entry.stop.abort();
        }
        queue.close();
    };
    const startedAt = new Date().toISOString();
    if (signal.aborted) {
        stopAll();
    }
    signal.addEventListener('abort', stopAll, { once: true });
    const timer = setTimeout(stopAll, options.maxMs);

    /** Opens a read of the container unless one is open; the first one with the previous container's tail. */
    const start = (pod: PodInfo, container: PodContainer) => {
        const key = `${pod.name}/${container.name}`;
        const known = followed.get(key);
        if (known?.active === true || queue.closed) {
            return;
        }
        const entry: Followed = { active: true, lastTime: known?.lastTime, stop: new AbortController() };
        followed.set(key, entry);
        const emit = (logEntry: LogEntry) => {
            entry.lastTime = logEntry.time;
            return queue.push(logEntry);
        };
        // Where this container's output was left: not where the previous log read below ends.
        const resume = known?.lastTime;
        const stopped = AbortSignal.any([entry.stop.signal, signal]);
        void (async () => {
            const site = await siteOf(pod);
            const logs = logsOf(container);
            const scan = options.filter?.scanLines ?? options.tail;
            // Later crashes need no previous log: the read of the running container had their lines.
            if (known === undefined && logs.previous && options.tail > 0) {
                const previous = newest(SNAPSHOT_BYTES_PER_CONTAINER, options.tail);
                await readInto(kube, options, pod, container, { follow: false, previous: true, tailLines: scan }, site, previous.emit, stopped);
                for (const logEntry of previous.entries()) {
                    await emit(logEntry);
                }
            }
            if (logs.current) {
                let from = resume === undefined ? firstRead(options.tail, startedAt) : { sinceTime: resume.replace(/\.\d+/, ''), after: resume };
                if (resume === undefined && options.filter !== undefined && options.tail > 0) {
                    // A shared pod's last `tail` lines may hold none of the reader's: its last kept ones come
                    // from a read of its last `scanLines`, the followed read from where that left off.
                    const history = newest(SNAPSHOT_BYTES_PER_CONTAINER, options.tail);
                    await readInto(kube, options, pod, container, { follow: false, previous: false, tailLines: scan }, site, history.emit, stopped);
                    const kept = history.entries();
                    for (const logEntry of kept) {
                        await emit(logEntry);
                    }
                    const last = kept.at(-1)?.time;
                    const after = last !== undefined && timeKey(last) > timeKey(startedAt) ? last : startedAt;
                    from = { sinceTime: after.replace(/\.\d+/, ''), after };
                }
                await readInto(kube, options, pod, container, { follow: true, previous: false, ...from }, site, emit, stopped);
            }
            entry.active = false;
            readEnded = true;
            queue.poke();
        })();
    };

    /** Starts what can be read; true while anything is open or may still write. */
    const step = (pods: readonly PodInfo[]): boolean => {
        const present = new Set(pods.flatMap((pod) => pod.containers.map((container) => `${pod.name}/${container.name}`)));
        // A read of a pod that is gone may hang on a connection that died: stop it.
        for (const [key, entry] of followed) {
            if (!present.has(key) && entry.active) {
                entry.stop.abort();
            }
        }
        for (const pod of pods) {
            for (const container of pod.containers) {
                const known = followed.get(`${pod.name}/${container.name}`);
                // A terminated container is read once; a running one again after its read ended (it restarted).
                if (known === undefined ? readable(container) : container.state === 'running') {
                    start(pod, container);
                }
            }
        }
        const mayWrite = pods.some((pod) => pod.containers.some((container) => container.state !== 'terminated'));
        return anyActive() || mayWrite;
    };

    try {
        let going = step(initial);
        let nextPoll = Date.now() + options.pollMs;
        while (going && !queue.closed && Date.now() < deadline) {
            await queue.waitFor(Math.max(0, nextPoll - Date.now()));
            yield* queue.take();
            const due = Date.now() >= nextPoll || (readEnded && !anyActive());
            readEnded = false;
            if (due && !queue.closed) {
                nextPoll = Date.now() + options.pollMs;
                const pods = await kube.listPods(options.namespace, options.selector);
                if (pods.ok) {
                    going = step(pods.value);
                } else {
                    options.log?.({ msg: 'cannot list pods for a log stream', selector: options.selector, error: pods.error });
                }
            }
        }
        yield* queue.take();
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stopAll);
        stopAll();
    }
}
