/**
 * What happened to a Project's Services and Jobs (ARCHITECTURE.md, decision
 * 203, ADR-0019): every 30 s, on one replica, this pass reads the pods of
 * every Project's Resources and records each stop of a container it has not
 * recorded yet, and each eviction, as an event kept 30 days. Kubernetes keeps
 * a container's last stop only until its next one, its own Events an hour,
 * and nothing once the pod is gone; the events are what stays.
 *
 * - `out_of_memory`: stopped at its memory limit (`OOMKilled`; under gVisor
 *   the sentry's stop at the container's limit, decision 199)
 * - `crashed`: exited with a code other than 0 (a Service's restart, a
 *   failed run)
 * - `exited`: a Service's process exited with 0, which restarts it too; a
 *   run that ends with 0 is a run that succeeded, not an event
 * - `evicted`: the kubelet removed the pod, e.g. above its 2 GiB of disk
 *
 * A pod being deleted is left out: a deploy or a scale-down stops it, which
 * is not something that happened to it. So is a container the kubelet lost
 * with its node (reason `Unknown` or `ContainerStatusUnknown`): a node's
 * restart is the platform's, not a crash of the customer's process. Between
 * two passes a crash-looping container can stop more than once; Kubernetes
 * keeps only the last stop, so the events then count fewer stops than
 * happened (its restart count stays exact in the usage).
 *
 * `eventsOf` is pure; `eventsPass` reads, records and forgets.
 */
import { UUID, projectNamespace } from '@openupstream/sdk';
import type pg from 'pg';
import type { ContainerStop, ResourcePod } from '../kube.js';
import type { Result } from '../result.js';

/** How long an event is kept. */
export const EVENT_RETENTION_DAYS = 30;

export type EventKind = 'out_of_memory' | 'crashed' | 'exited' | 'evicted';

export interface EventRow {
    readonly projectId: string;
    readonly resourceKind: 'service' | 'job';
    readonly resourceId: string;
    readonly instance: string;
    readonly kind: EventKind;
    readonly exitCode: number | null;
    readonly reason: string | null;
    readonly message: string | null;
    readonly happenedAt: Date;
    readonly podUid: string;
    readonly container: string;
}

const UUID_PATTERN = UUID.source.replace(/^\^|\$$/g, '');
const POD = new RegExp(`^(svc|job)-(${UUID_PATTERN})-(.+)$`);

/**
 * The reasons the kubelet gives a container it lost rather than saw end: its
 * node or sandbox restarted (`Unknown`, exit 255) or the container was gone
 * when the kubelet looked (`ContainerStatusUnknown`, exit 137). The process did
 * not stop by itself; that is the platform's to handle (decision 199), not
 * something that happened to the customer's code.
 */
const LOST = new Set(['Unknown', 'ContainerStatusUnknown']);

const kindOf = (stop: ContainerStop, resourceKind: 'service' | 'job'): EventKind | undefined =>
    stop.reason !== undefined && LOST.has(stop.reason)
        ? undefined
        : stop.reason === 'OOMKilled'
          ? 'out_of_memory'
          : stop.exitCode !== undefined && stop.exitCode !== 0
            ? 'crashed'
            : resourceKind === 'service'
              ? 'exited'
              : undefined;

/** The events the pods show now; the same stop seen again gives the same row, which the table's key then drops. */
export function eventsOf(pods: readonly ResourcePod[]): EventRow[] {
    return pods.flatMap((pod): EventRow[] => {
        const match = POD.exec(pod.name);
        if (match === null || pod.terminating || pod.namespace !== projectNamespace(pod.projectId)) {
            return [];
        }
        const [, prefix, resourceId, instance] = match as unknown as [string, string, string, string];
        const resourceKind = prefix === 'svc' ? 'service' : 'job';
        const base = { projectId: pod.projectId, resourceKind, resourceId, instance, podUid: pod.uid } as const;
        const evicted: EventRow[] =
            pod.reason === 'Evicted' && pod.endedAt !== undefined
                ? [{ ...base, kind: 'evicted', exitCode: null, reason: 'Evicted', message: pod.message ?? null, happenedAt: pod.endedAt, container: '' }]
                : [];
        const stops = pod.containers.flatMap((container) =>
            [container.lastTerminated, container.terminated].flatMap((stop): EventRow[] => {
                const kind = stop === undefined ? undefined : kindOf(stop, resourceKind);
                return stop === undefined || kind === undefined
                    ? []
                    : [{ ...base, kind, exitCode: stop.exitCode ?? null, reason: stop.reason ?? null, message: stop.message ?? null, happenedAt: stop.finishedAt, container: container.name }];
            }),
        );
        // A stop can be both the last state and, briefly, the current one: once.
        const unique = new Map([...evicted, ...stops].map((row) => [`${row.container}/${row.happenedAt.toISOString()}`, row]));
        return [...unique.values()];
    });
}

export interface EventsDeps {
    readonly pool: pg.Pool;
    readonly listResourcePods: () => Promise<Result<ResourcePod[], string>>;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** Records what the pods show that is new, and forgets what is older than the retention. */
export async function eventsPass(deps: EventsDeps): Promise<void> {
    const pods = await deps.listResourcePods();
    if (!pods.ok) {
        deps.log({ msg: 'events: cannot list the pods', error: pods.error });
        return;
    }
    const rows = eventsOf(pods.value);
    const inserted =
        rows.length === 0
            ? 0
            : (
                  await deps.pool.query(
                      `insert into resource_events (project_id, resource_kind, resource_id, instance, kind, exit_code, reason, message, happened_at, pod_uid, container)
                       select r.project_id, r.resource_kind, r.resource_id, r.instance, r.kind, r.exit_code, r.reason, r.message, r.happened_at, r.pod_uid, r.container
                       from jsonb_to_recordset($1::jsonb) as r (project_id uuid, resource_kind text, resource_id uuid, instance text, kind text, exit_code integer,
                                                                reason text, message text, happened_at timestamptz, pod_uid uuid, container text)
                       where exists (select 1 from projects p where p.id = r.project_id)
                       on conflict (pod_uid, container, happened_at) do nothing`,
                      [
                          JSON.stringify(
                              rows.map((row) => ({
                                  project_id: row.projectId,
                                  resource_kind: row.resourceKind,
                                  resource_id: row.resourceId,
                                  instance: row.instance,
                                  kind: row.kind,
                                  exit_code: row.exitCode,
                                  reason: row.reason,
                                  message: row.message,
                                  happened_at: row.happenedAt.toISOString(),
                                  pod_uid: row.podUid,
                                  container: row.container,
                              })),
                          ),
                      ],
                  )
              ).rowCount;
    const forgotten = (await deps.pool.query(`delete from resource_events where happened_at < now() - make_interval(days => $1)`, [EVENT_RETENTION_DAYS])).rowCount;
    if ((inserted ?? 0) > 0 || (forgotten ?? 0) > 0) {
        deps.log({ msg: 'events: recorded', recorded: inserted, forgotten });
    }
}
