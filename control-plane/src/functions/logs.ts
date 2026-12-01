/**
 * A Function's log (decision 219): the lines of the shared runner's log
 * that name it, rewritten for a reader. The runner (function-runner/src/main.rs)
 * writes one JSON object per line on stderr; those of a Function carry its id
 * in `"function"`:
 *
 * - `{"msg":"request","function":id,"ms":…,"cpuMs":…,"outcome":"done" | "failed: …" | "timed out"}`
 *   once a request's instance is done;
 * - `{"function":id,"stream":"stdout" | "stderr","line":…}`, each line the
 *   request wrote, after its request line;
 * - `{"function":id,"stream":…,"droppedBytes":…}` when it wrote more than
 *   the runner keeps;
 * - `{"msg":"cannot load the function","function":id,"error":…}` when its
 *   component does not compile or instantiate.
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
        return `request ${outcome} (${ms ?? '?'} ms, ${cpuMs ?? '?'} ms CPU)`;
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
