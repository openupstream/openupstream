/**
 * Wakes an operator's pass as soon as its rows change (ARCHITECTURE.md,
 * decision 178), instead of at the end of its interval: a long-poll of the
 * control plane's internal API, one after the other. The pass reads the
 * rows itself, as on every interval; this only says when. The interval's
 * pass stays (decision 54), so a change this misses, while the control
 * plane restarts, say, waits for it as before.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { WatchRows } from './control-plane.js';

export async function followRows(
    watch: WatchRows,
    wake: () => void,
    log: (entry: Record<string, unknown>) => void,
    signal: AbortSignal,
    { retryMs = 5_000 } = {},
): Promise<void> {
    let tag: string | undefined;
    while (!signal.aborted) {
        const answer = await watch(tag, signal);
        if (signal.aborted) {
            return;
        }
        if (!answer.ok) {
            log({ msg: 'cannot follow the rows, passes every interval until it can', error: answer.error });
            await sleep(retryMs, undefined, { signal }).catch(() => undefined);
            continue;
        }
        if (answer.value.tag === undefined) {
            log({ msg: 'the control plane does not long-poll: passes every interval only' });
            return;
        }
        if (answer.value.changed) {
            wake();
        }
        tag = answer.value.tag;
    }
}
