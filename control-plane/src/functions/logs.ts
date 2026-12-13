/**
 * A Function's log (decision 219): the lines of the shared runner's log
 * that name it, rewritten for a reader. The runner (function-runner/src/main.rs)
 * writes one JSON object per line on stderr; those of a Function carry its id
 * in `"function"`:
 *
 * - `{"msg":"request","function":id,"ms":…,"cpuMs":…,"outcome":"done" | "failed: …" | "timed out","status":…}`
 *   once a request's instance is done, with the HTTP status the client got
 *   (decision 236; a runner from before it writes none);
 * - `{"function":id,"stream":"stdout" | "stderr","line":…}`, each line the
 *   request wrote, after its request line;
 * - `{"function":id,"stream":…,"droppedBytes":…}` when it wrote more than
 *   the runner keeps;
 * - `{"msg":"cannot load the function","function":id,"error":…}` when its
 *   component does not compile or instantiate;
 * - `{"msg":"refused","function":id,"reason":"concurrency","running":…,"concurrency":…}`
 *   or `{"msg":"refused","function":id,"reason":"runner-full","memoryMb":…,…}`
 *   for a request answered 429 or 503 without running (decision 227).
 *
 * Every other line, another Function's or the runner's own, is dropped.
 */
import type { LogEntry } from '@openupstream/sdk';
import type { LogFilter } from '../logs/stream.js';

/** The runner's pods: one Deployment in its own namespace serves every Project's Functions (decision 217). */
export const FUNCTION_RUNNER_NAMESPACE = 'function-runner';
export const FUNCTION_RUNNER_SELECTOR = 'app.kubernetes.io/name=function-runner';

/**
 * How many of each runner replica's last lines are read to find a
 * Function's last `tail`: the runner's log holds every Function's requests,
 * so a busy runner's older lines of a quiet Function are not found.
 */
export const FUNCTION_LOG_SCAN_LINES = 20_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const parse = (line: string): Record<string, unknown> | undefined => {
    if (!line.startsWith('{')) {
        return undefined;
    }
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
};

/** The JSON object of a line, or undefined for a line that is none (JSON.parse is the only check there is). */
const objectOf = (line: string): Record<string, unknown> | undefined => {
    try {
        return parse(line);
    } catch {
        return undefined;
    }
};

const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** A request answered without running (decision 227): past the Function's concurrency (429), or the runner full (503). */
const refusalLine = (record: Record<string, unknown>): string => {
    if (record['reason'] === 'concurrency') {
        const running = count(record['running']);
        const concurrency = count(record['concurrency']);
        return `refused: ${running ?? '?'} requests already running, answered 429 (concurrency ${concurrency ?? '?'})`;
    }
    if (record['reason'] === 'runner-full') {
        return 'refused: the runner is full, answered 503 (our capacity, not your limit)';
    }
    return `refused: ${typeof record['reason'] === 'string' ? record['reason'] : 'unknown reason'}`;
};

/**
 * The readable line for one of the runner's lines, or undefined when it is
 * not the Function `functionId`'s (or of a shape this does not know).
 */
export const functionLogLine = (functionId: string, line: string): string | undefined => {
    const record = objectOf(line);
    if (record === undefined || record['function'] !== functionId) {
        return undefined;
    }
    const { msg, stream } = record;
    if (msg === 'request') {
        const ms = count(record['ms']);
        const cpuMs = count(record['cpuMs']);
        const outcome = typeof record['outcome'] === 'string' ? record['outcome'] : 'unknown';
        const status = count(record['status']);
        // A failure's outcome can go on for lines (a trap's backtrace): the
        // times stay on the first, with the status and what happened.
        const [first = '', ...rest] = outcome.split('\n');
        return [`request ${status === undefined ? '' : `${status} `}${first} (${ms ?? '?'} ms, ${cpuMs ?? '?'} ms CPU)`, ...rest].join('\n');
    }
    if (msg === 'refused') {
        return refusalLine(record);
    }
    if (msg === 'cannot load the function') {
        return `cannot load the component: ${typeof record['error'] === 'string' ? record['error'] : 'unknown error'}`;
    }
    if (stream === 'stdout' || stream === 'stderr') {
        if (typeof record['line'] === 'string') {
            return record['line'];
        }
        const dropped = count(record['droppedBytes']);
        return dropped === undefined ? undefined : `(${dropped} more bytes of ${stream} dropped: a request keeps its first 64 KiB)`;
    }
    return undefined;
};

/** The log stream's filter for the Function `functionId`. */
export const functionLogFilter = (functionId: string): LogFilter => ({
    keep: (entry: LogEntry) => {
        const line = functionLogLine(functionId, entry.line);
        return line === undefined ? undefined : { ...entry, line };
    },
    scanLines: FUNCTION_LOG_SCAN_LINES,
});
