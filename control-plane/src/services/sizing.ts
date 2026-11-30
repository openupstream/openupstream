/**
 * The memory sizing pass (ARCHITECTURE.md, decision 193, ADR-0016): a
 * Service's memory request follows what its pods use, while its limit, what
 * it pays for, stays its configured memory. Requests are what the scheduler
 * counts, so a node holds as many Services as they use, not as they
 * configured; swap takes short peaks (infra/swap), and an alert fires at 80%
 * of a node's memory used.
 *
 * Every 5 minutes, for each live Service: the peak of its pods' memory (the
 * pod cgroup's working set, gVisor's sandbox included) over the last 7 days,
 * times a margin that narrows as its history grows, as Kubernetes' Vertical
 * Pod Autoscaler narrows its own: no change for its first hour, then × 2,
 * after a day × 1.5, after a week × 1.25; at least 64 MiB, and at the limit
 * (null) when that is not less. A change of less than 10% is not made,
 * unless use went above the request. The result is written to
 * `memory_request_mb`, and every running pod of the Service is resized in
 * place to it (`pods/resize`: a request is bookkeeping, no restart). The pod
 * template takes it over only at the Service's next deploy
 * (store.ts), so a sizing change does not roll a Service, with one
 * exception (decision 204): a raise the kubelet cannot apply in place, as
 * its node has no room by requests (`PodResizePending`, `Deferred` or
 * `Infeasible`), is written to the template at the next pass, which rolls
 * the Service onto nodes that have the room, as Kubernetes' Vertical Pod
 * Autoscaler falls back from an in-place update to recreating the pod
 * (`InPlaceOrRecreate`). Otherwise the pod would keep running far above a
 * request its node never granted, and a replacement after an eviction or a
 * kill would come back with the old request to the same node.
 *
 * The peak covers all its pods of the last 7 days, also those from before a
 * change of its configured memory: the history's age starts again then, so
 * its margins start wide, and a peak it had before is not forgotten.
 */
import { projectNamespace, SERVICE_CONTAINER, UUID } from '@openupstream/sdk';
import type pg from 'pg';
import type { PodResizeKube } from '../kube.js';
import type { PrometheusQuery } from '../prometheus.js';

export const SIZING_INTERVAL_MS = 5 * 60_000;
export const MIN_REQUEST_MB = 64;
/** A change smaller than this share of the request is not made. */
export const HYSTERESIS = 0.1;
const MiB = 2 ** 20;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** The margin over the peak for a history this old; undefined: too young to lower. */
export const marginFor = (historyMs: number): number | undefined =>
    historyMs < HOUR_MS ? undefined : historyMs < DAY_MS ? 2 : historyMs < WEEK_MS ? 1.5 : 1.25;

export interface SizingInput {
    readonly limitMb: number;
    /** The peak of its pods' memory over the last 7 days; undefined when Prometheus has none. */
    readonly peakBytes: number | undefined;
    readonly historyMs: number;
    /** The request it has now; null: the limit. */
    readonly currentMb: number | null;
}

/** The memory request a Service should have; null: its limit. */
export function requestFor({ limitMb, peakBytes, historyMs, currentMb }: SizingInput): number | null {
    const margin = marginFor(historyMs);
    if (margin === undefined) {
        return null;
    }
    if (peakBytes === undefined) {
        // Nothing measured (Prometheus lost it, or the pods never ran): what it has stays.
        return currentMb !== null && currentMb < limitMb ? currentMb : null;
    }
    const wanted = Math.max(MIN_REQUEST_MB, Math.ceil((peakBytes * margin) / MiB));
    if (wanted >= limitMb) {
        return null;
    }
    // At the limit, the limit is what a change is measured from.
    const current = currentMb === null || currentMb >= limitMb ? limitMb : currentMb;
    const small = Math.abs(wanted - current) < current * HYSTERESIS;
    if (current === limitMb) {
        return small ? null : wanted;
    }
    const usedAbove = peakBytes > current * MiB;
    return small && !usedAbove ? current : wanted;
}

const UUID_PATTERN = UUID.source.replace(/^\^|\$$/g, '');
const SERVICE_POD = new RegExp(`^svc-(${UUID_PATTERN})-`);

/**
 * Each pod's peak working set over 7 days, from cAdvisor's pod-level series:
 * the peak of every 5 minutes, so a pass reads 2,016 points per pod rather
 * than every 30-second sample.
 */
export const PEAK_QUERY =
    'max by (pod) (max_over_time(max_over_time(container_memory_working_set_bytes{namespace=~"project-.*", pod=~"svc-.*", container="", image=""}[5m])[7d:5m]))';

/** The peak per Service id over all its pods. */
export const peaksByService = (samples: readonly { readonly labels: Readonly<Record<string, string>>; readonly value: number }[]): Map<string, number> => {
    const peaks = new Map<string, number>();
    for (const sample of samples) {
        const id = SERVICE_POD.exec(sample.labels['pod'] ?? '')?.[1];
        if (id !== undefined && Number.isFinite(sample.value)) {
            peaks.set(id, Math.max(peaks.get(id) ?? 0, sample.value));
        }
    }
    return peaks;
};

export interface SizingDeps {
    readonly pool: pg.Pool;
    readonly prometheus: PrometheusQuery;
    readonly kube: PodResizeKube;
    readonly log: (entry: Record<string, unknown>) => void;
    readonly now?: () => Date;
}

export async function sizingPass(deps: SizingDeps): Promise<void> {
    const now = deps.now?.() ?? new Date();
    const peaks = await deps.prometheus(PEAK_QUERY);
    if (!peaks.ok) {
        // Without the peaks nothing is lowered or raised; the pods keep what they have.
        deps.log({ msg: 'memory sizing: Prometheus did not answer', error: peaks.error });
        return;
    }
    const byService = peaksByService(peaks.value);
    const { rows } = await deps.pool.query<{
        id: string;
        project_id: string;
        memory_mb: number;
        memory_request_mb: number | null;
        template_memory_request_mb: number | null;
        memory_sized_since: Date;
    }>(
        `select s.id, s.project_id, s.memory_mb, s.memory_request_mb, s.template_memory_request_mb, s.memory_sized_since
         from services s join projects p on p.id = s.project_id where p.deleted_at is null order by s.id`,
    );
    for (const row of rows) {
        const next = requestFor({
            limitMb: row.memory_mb,
            peakBytes: byService.get(row.id),
            historyMs: now.getTime() - row.memory_sized_since.getTime(),
            currentMb: row.memory_request_mb,
        });
        if (next !== row.memory_request_mb) {
            // Only while its memory is what was read: a deploy with another size starts its history again.
            const updated = await deps.pool.query('update services set memory_request_mb = $2 where id = $1 and memory_mb = $3', [row.id, next, row.memory_mb]);
            if (updated.rowCount === 0) {
                continue;
            }
            deps.log({ msg: 'memory sizing: request changed', service: row.id, fromMb: row.memory_request_mb ?? row.memory_mb, toMb: next ?? row.memory_mb, peakBytes: byService.get(row.id) });
        }
        const requestMb = next ?? row.memory_mb;
        const blocked = await resizePods(deps, row.project_id, row.id, requestMb);
        const templateMb = row.template_memory_request_mb ?? row.memory_mb;
        // Only a raise is ever blocked; the template may still be at the limit when the pods were lowered in place.
        if (blocked && row.template_memory_request_mb !== next) {
            // Only while the request is still what was read: a deploy in between already took it over.
            const rolled = await deps.pool.query(
                'update services set template_memory_request_mb = memory_request_mb where id = $1 and memory_mb = $2 and memory_request_mb is not distinct from $3',
                [row.id, row.memory_mb, next],
            );
            if ((rolled.rowCount ?? 0) > 0) {
                deps.log({ msg: 'memory sizing: raise does not fit in place, rolling', service: row.id, fromMb: templateMb, toMb: requestMb });
            }
        }
    }
}

/**
 * Every running pod of the Service whose request is not `requestMb`, resized
 * in place. True when a pod already asked for `requestMb` has not got it:
 * its kubelet deferred the resize or cannot make it.
 */
async function resizePods(deps: SizingDeps, projectId: string, serviceId: string, requestMb: number): Promise<boolean> {
    const namespace = projectNamespace(projectId);
    const pods = await deps.kube.servicePodMemory(namespace, serviceId);
    if (!pods.ok) {
        deps.log({ msg: 'memory sizing: cannot list pods', service: serviceId, error: pods.error });
        return false;
    }
    const blocked = pods.value.some((pod) => pod.resizeBlocked && pod.requestBytes === requestMb * MiB);
    for (const pod of pods.value.filter((p) => p.requestBytes !== requestMb * MiB)) {
        const resized = await deps.kube.resizePodMemory(namespace, pod.name, SERVICE_CONTAINER, requestMb);
        if (!resized.ok) {
            deps.log({ msg: 'memory sizing: cannot resize pod', service: serviceId, pod: pod.name, error: resized.error });
        }
    }
    return blocked;
}
