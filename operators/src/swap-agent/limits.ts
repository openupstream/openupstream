/**
 * What the swap agent sets (ARCHITECTURE.md, decision 193): the most each
 * gVisor pod may swap, written to its pod cgroup's `memory.swap.max`.
 * The kubelet gives no container swap (`swapBehavior: NoSwap`, infra/swap):
 * it would refuse to resize one with swap in place. A gVisor pod's memory is
 * counted in its sandbox's cgroup, which the kubelet's container limits do
 * not reach (measured on the dev cluster, 2026-11-15); the pod's own cgroup
 * bounds all of it, and this is the only swap a customer's pod gets.
 *
 * The limit is the pod's memory limit less its request: what it holds beyond
 * what it was measured to need may go to swap, never more than its configured
 * memory in all. A pod whose request equals its limit (every pod until the
 * sizing pass lowers requests) may swap nothing.
 */
import { join } from 'node:path';

/** The fields of a pod this module reads. */
export interface PodSpecLike {
    readonly metadata?: { readonly uid?: string };
    readonly spec?: {
        readonly runtimeClassName?: string;
        readonly containers: readonly { readonly resources?: { readonly requests?: Record<string, string>; readonly limits?: Record<string, string> } }[];
    };
    readonly status?: { readonly qosClass?: string };
}

const UNITS: Readonly<Record<string, number>> = {
    '': 1,
    k: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    Ki: 2 ** 10,
    Mi: 2 ** 20,
    Gi: 2 ** 30,
    Ti: 2 ** 40,
};

/** A Kubernetes memory quantity in bytes (`256Mi`, `1G`, `536870912`); undefined for any other form. */
export const bytesOf = (quantity: string | undefined): number | undefined => {
    const match = quantity === undefined ? null : /^(\d+)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(quantity);
    const factor = match === null ? undefined : UNITS[match[2] ?? ''];
    return match === null || factor === undefined ? undefined : Number(match[1]) * factor;
};

/**
 * The swap limit of a gVisor pod in bytes; undefined for any other pod, or
 * one with a container without a memory limit (nothing to bound it by).
 */
export const swapLimitOf = (pod: PodSpecLike): number | undefined => {
    if (pod.spec?.runtimeClassName !== 'gvisor') {
        return undefined;
    }
    const sizes = pod.spec.containers.map((container) => ({
        limit: bytesOf(container.resources?.limits?.['memory']),
        request: bytesOf(container.resources?.requests?.['memory'] ?? container.resources?.limits?.['memory']),
    }));
    if (sizes.length === 0 || sizes.some((size) => size.limit === undefined || size.request === undefined)) {
        return undefined;
    }
    return Math.max(0, sizes.reduce((sum, size) => sum + (size.limit ?? 0) - (size.request ?? 0), 0));
};

/**
 * A pod's cgroup directory under the systemd driver: `kubepods-pod<uid>.slice`
 * for Guaranteed pods directly under the root, the others one level down in
 * their QoS class's slice, the uid's dashes as underscores.
 */
export const podSliceOf = (root: string, uid: string, qosClass: string | undefined): string | undefined => {
    const id = uid.replace(/-/g, '_');
    switch (qosClass) {
        case 'Guaranteed':
            return join(root, `kubepods-pod${id}.slice`);
        case 'Burstable':
            return join(root, 'kubepods-burstable.slice', `kubepods-burstable-pod${id}.slice`);
        case 'BestEffort':
            return join(root, 'kubepods-besteffort.slice', `kubepods-besteffort-pod${id}.slice`);
        default:
            return undefined;
    }
};

/** Whether `memory.swap.max` as read must be written to hold `limit`: it reads `max` or a number of bytes. */
export const needsWrite = (current: string | undefined, limit: number): boolean => current !== undefined && current.trim() !== String(limit);

/** What to write for each pod: its slice's `memory.swap.max` and the limit; pods without one are left alone. */
export const writesFor = (root: string, pods: readonly PodSpecLike[]): { readonly file: string; readonly limit: number; readonly uid: string }[] =>
    pods.flatMap((pod) => {
        const limit = swapLimitOf(pod);
        const uid = pod.metadata?.uid;
        const slice = uid === undefined ? undefined : podSliceOf(root, uid, pod.status?.qosClass);
        return limit === undefined || uid === undefined || slice === undefined ? [] : [{ file: join(slice, 'memory.swap.max'), limit, uid }];
    });
