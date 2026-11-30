/**
 * The swap agent's guard (ARCHITECTURE.md, decision 204): it stops the pod
 * that holds the most swap before its node runs out of memory and swap
 * together. The kubelet does not count swap when it decides to evict, and on
 * the Incus dev cluster a node that ran out of both froze within a minute:
 * the kernel's OOM killer stopped one pod, then reclaim stalled every
 * process for minutes, the node's etcd member with them (2026-11-30).
 *
 * The rule follows systemd-oomd's `ManagedOOMSwap` (kill the cgroup with the
 * most swap once swap is 90% used) and `ManagedOOMMemoryPressure` (kill once
 * memory pressure stays high), limited to customers' gVisor pods (those in
 * Project namespaces; main.ts), the only customer pods that swap (`swapBehavior: NoSwap`): Databases and the platform's own
 * pods are never chosen. Swap that is full while memory has room is the
 * design working (idle memory of Services above their request), so swap
 * alone is not enough: memory must be nearly gone too.
 */

/** Share of swap used from which the guard acts, with memory nearly gone too. */
export const SWAP_USED_LIMIT = 0.9;
/** Share of memory still available below which full swap means the node is out of both. */
export const MEMORY_AVAILABLE_LIMIT = 0.1;
/** Share of the last 10 s in which every task waited on memory (PSI `full avg10`, in %) from which the guard acts alone. */
export const PRESSURE_FULL_LIMIT = 20;

export interface MemoryState {
    readonly memTotal: number;
    readonly memAvailable: number;
    readonly swapTotal: number;
    readonly swapFree: number;
}

/** /proc/meminfo's figures in bytes; undefined when one is missing. */
export const memoryStateOf = (meminfo: string): MemoryState | undefined => {
    const field = (name: string): number | undefined => {
        const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(meminfo);
        return match === null ? undefined : Number(match[1]) * 1024;
    };
    const [memTotal, memAvailable, swapTotal, swapFree] = ['MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'].map(field);
    return memTotal === undefined || memAvailable === undefined || swapTotal === undefined || swapFree === undefined
        ? undefined
        : { memTotal, memAvailable, swapTotal, swapFree };
};

/** `full avg10` of /proc/pressure/memory; undefined when the kernel has no PSI. */
export const fullPressureOf = (pressure: string | undefined): number | undefined => {
    const match = pressure === undefined ? null : /^full avg10=(\d+(?:\.\d+)?)/m.exec(pressure);
    return match === null ? undefined : Number(match[1]);
};

/** Why the node needs a pod stopped now; undefined while it does not. */
export const reasonToStop = (memory: MemoryState, fullPressure: number | undefined): string | undefined => {
    const swapUsed = memory.swapTotal === 0 ? 0 : 1 - memory.swapFree / memory.swapTotal;
    const available = memory.memAvailable / memory.memTotal;
    if (memory.swapTotal > 0 && swapUsed >= SWAP_USED_LIMIT && available <= MEMORY_AVAILABLE_LIMIT) {
        return `swap ${Math.round(swapUsed * 100)}% used, memory ${Math.round(available * 100)}% available`;
    }
    if (fullPressure !== undefined && fullPressure >= PRESSURE_FULL_LIMIT) {
        return `memory pressure: all tasks waited ${fullPressure}% of the last 10 s`;
    }
    return undefined;
};

export interface Candidate {
    readonly uid: string;
    /** The pod's cgroup directory. */
    readonly slice: string;
    /** Its `memory.swap.current`. */
    readonly swapBytes: number;
}

/** The pod to stop: the one holding the most swap; undefined when none holds any. */
export const victimOf = (candidates: readonly Candidate[]): Candidate | undefined =>
    candidates.reduce<Candidate | undefined>((most, candidate) => (candidate.swapBytes > (most?.swapBytes ?? 0) ? candidate : most), undefined);
