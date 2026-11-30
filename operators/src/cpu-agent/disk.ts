/**
 * Each pod's disk use as the kubelet counts it for eviction (its
 * `ephemeral-storage`: the root filesystem's writes, logs and emptyDirs;
 * decision 121), for the customer alert `ServiceDiskNearLimit` (decision
 * 199). cAdvisor reports none of it for gVisor pods, so the CPU agent reads
 * its own node's kubelet stats summary (`/stats/summary`, which needs `get`
 * on `nodes/stats` and nothing that reaches into a pod) and serves it.
 * Pure, so it is tested without a kubelet.
 */

export const DISK_METRIC = 'openupstream_pod_ephemeral_storage_used_bytes';

export interface PodDisk {
    readonly namespace: string;
    readonly pod: string;
    readonly usedBytes: number;
}

interface Summary {
    readonly pods?: readonly {
        readonly podRef?: { readonly name?: string; readonly namespace?: string };
        readonly 'ephemeral-storage'?: { readonly usedBytes?: number };
    }[];
}

/**
 * The kubelet's answer as JSON, or undefined for a body that is not (cut
 * short while the kubelet restarts): never a throw, which in a response's
 * event handler would end the whole agent, its CPU counting included.
 */
export const parseSummary = (body: string): unknown => {
    try {
        return JSON.parse(body) as unknown;
    } catch {
        return undefined;
    }
};

/** The pods in a stats summary that report their disk use. */
export const disksOf = (summary: unknown): PodDisk[] =>
    ((summary as Summary | null)?.pods ?? []).flatMap((pod): PodDisk[] => {
        const namespace = pod.podRef?.namespace;
        const name = pod.podRef?.name;
        const usedBytes = pod['ephemeral-storage']?.usedBytes;
        return namespace === undefined || name === undefined || typeof usedBytes !== 'number' ? [] : [{ namespace, pod: name, usedBytes }];
    });

const escape = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

/** The last reading as Prometheus text; no series when the kubelet has not answered yet. */
export const diskMetricsText = (disks: readonly PodDisk[]): string =>
    [
        `# HELP ${DISK_METRIC} Bytes a pod uses of its ephemeral storage, as its node's kubelet counts them for eviction.`,
        `# TYPE ${DISK_METRIC} gauge`,
        ...disks.map((disk) => `${DISK_METRIC}{namespace="${escape(disk.namespace)}",pod="${escape(disk.pod)}"} ${disk.usedBytes}`),
        '',
    ].join('\n');
