/**
 * Storage that grows by itself (ARCHITECTURE.md, decision 111): once a
 * Database's fullest volume is 90% used, its storage grows by half, never
 * past its maximum nor past the room its nodes have, through the same row
 * change as a resize (decision 110), so the operator applies it and billing
 * follows. Not while the Account has a Hold, as a resize may not grow then.
 *
 * Usage comes from the platform's Prometheus (decision 106), which scrapes
 * every volume's kubelet stats. Without PROMETHEUS_URL the pass does not run.
 *
 * A volume that filled up anyway (faster than a pass) stops Postgres, and
 * CloudNativePG then waits for its PVCs to grow without growing them when
 * the Cluster's size rises; the pass grows them for every such Database
 * whose Cluster already has its row's size, whether grown by itself or by
 * a resize.
 *
 * `planGrowth` is pure; `growthPass` reads, decides and writes.
 */
import { clusterName, projectNamespace } from '@openupstream/sdk';
import type pg from 'pg';
import { type ControlPlaneKube, DISK_FULL_PHASE } from '../kube.js';
import type { PrometheusQuery, PrometheusSample } from '../prometheus.js';
import { type Result, err, ok } from '../result.js';
import { GiB, roomForGrowth } from './capacity.js';
import { updateServer } from './store.js';

/** A Database grows once its fullest volume is this full. */
export const GROW_AT = 0.9;
/** By this share of its size, at least 1 GB. */
export const GROW_BY = 0.5;

/** One Database's volumes as Prometheus last saw them. */
export interface VolumeUsage {
    /** Used share of the fullest volume. */
    readonly used: number;
    /** Size of the smallest volume, in bytes: the filesystem, a little under the requested size. */
    readonly capacityBytes: number;
}

export interface GrowthRow {
    readonly id: string;
    readonly projectId: string;
    readonly name: string;
    readonly storageGb: number;
    readonly maxStorageGb: number | null;
    readonly held: boolean;
}

export type GrowthStep =
    | { readonly kind: 'grow'; readonly row: GrowthRow; readonly toGb: number }
    | { readonly kind: 'at-maximum'; readonly row: GrowthRow; readonly used: number }
    | { readonly kind: 'held'; readonly row: GrowthRow; readonly used: number };

/**
 * A volume smaller than this share of the row's size has not been grown yet
 * (a resize or an earlier growth still on its way), so its usage says
 * nothing about the new size: no second growth on top of the first.
 */
const APPLIED = 0.9;

export function planGrowth(rows: readonly GrowthRow[], usage: ReadonlyMap<string, VolumeUsage>): GrowthStep[] {
    return rows.flatMap((row): GrowthStep[] => {
        const volume = usage.get(row.id);
        if (volume === undefined || volume.used < GROW_AT || volume.capacityBytes < row.storageGb * GiB * APPLIED) {
            return [];
        }
        const wanted = Math.max(row.storageGb + 1, Math.ceil(row.storageGb * (1 + GROW_BY)));
        const toGb = row.maxStorageGb === null ? wanted : Math.min(wanted, row.maxStorageGb);
        if (toGb <= row.storageGb) {
            return [{ kind: 'at-maximum', row, used: volume.used }];
        }
        return [row.held ? { kind: 'held', row, used: volume.used } : { kind: 'grow', row, toGb }];
    });
}

/** `db-<id>-<n>`, the PVC of instance n of a Database's Cluster. */
const INSTANCE_PVC = /^db-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+$/;


/**
 * Per Database: the fullest volume's used share and the smallest volume's
 * size, from kubelet_volume_stats per PVC. PVCs not named like a
 * Database's instance are left out.
 */
export function usageOf(used: readonly PrometheusSample[], capacity: readonly PrometheusSample[]): Map<string, VolumeUsage> {
    const byDatabase = (samples: readonly PrometheusSample[], pick: (a: number, b: number) => number) =>
        samples.reduce((map, sample) => {
            const id = INSTANCE_PVC.exec(sample.labels['persistentvolumeclaim'] ?? '')?.[1];
            if (id === undefined || !Number.isFinite(sample.value)) {
                return map;
            }
            const seen = map.get(id);
            return new Map(map).set(id, seen === undefined ? sample.value : pick(seen, sample.value));
        }, new Map<string, number>());
    const usedById = byDatabase(used, Math.max);
    const capacityById = byDatabase(capacity, Math.min);
    return new Map(
        [...usedById].flatMap(([id, share]): [string, VolumeUsage][] => {
            const capacityBytes = capacityById.get(id);
            return capacityBytes === undefined ? [] : [[id, { used: share, capacityBytes }]];
        }),
    );
}

const VOLUMES = 'namespace=~"project-.*", persistentvolumeclaim=~"db-.*"';
export const USED_QUERY = `kubelet_volume_stats_used_bytes{${VOLUMES}} / kubelet_volume_stats_capacity_bytes{${VOLUMES}}`;
export const CAPACITY_QUERY = `kubelet_volume_stats_capacity_bytes{${VOLUMES}}`;

export interface GrowthDeps {
    readonly pool: pg.Pool;
    readonly kube: ControlPlaneKube;
    readonly prometheus: PrometheusQuery;
    readonly log: (entry: Record<string, unknown>) => void;
}

/** Grows what planGrowth says, each by as much as its nodes have room for. */
export async function growthPass(deps: GrowthDeps): Promise<void> {
    const [used, capacity] = await Promise.all([deps.prometheus(USED_QUERY), deps.prometheus(CAPACITY_QUERY)]);
    if (!used.ok || !capacity.ok) {
        deps.log({ msg: 'growth: cannot ask Prometheus', error: used.ok ? (capacity.ok ? '' : capacity.error) : used.error });
        return;
    }
    const { rows } = await deps.pool.query<{
        id: string;
        project_id: string;
        name: string;
        storage_gb: number;
        max_storage_gb: number | null;
        held: boolean;
    }>(
        // Per Postgres server (decision 189): its volumes are named after its id.
        `select s.id, s.project_id, s.name, s.storage_gb, s.max_storage_gb,
                exists (select 1 from account_holds h where h.account_id = p.account_id) as held
         from postgres_servers s join projects p on p.id = s.project_id
         where s.deleted_at is null and s.auto_grow`,
    );
    const usage = usageOf(used.value, capacity.value);
    await unblockFull(deps, usage);
    const steps = planGrowth(
        rows.map((row) => ({ id: row.id, projectId: row.project_id, name: row.name, storageGb: row.storage_gb, maxStorageGb: row.max_storage_gb, held: row.held })),
        usage,
    );
    for (const step of steps) {
        if (step.kind !== 'grow') {
            deps.log({ msg: step.kind === 'held' ? 'growth: held, not grown' : 'growth: at its maximum', database: step.row.id, used: step.used });
            continue;
        }
        const toGb = await fitting(deps.kube, step.row, step.toGb);
        if (!toGb.ok) {
            deps.log({ msg: 'growth: no room on its nodes', database: step.row.id, wantedGb: step.toGb, error: toGb.error });
            continue;
        }
        await updateServer(deps.pool, step.row.projectId, step.row.id, { storageGb: toGb.value });
        deps.log({ msg: 'growth: grown', database: step.row.id, fromGb: step.row.storageGb, toGb: toGb.value });
    }
}

/** Grows the PVCs of every nearly full Database whose Cluster CloudNativePG stopped for a full disk. */
async function unblockFull(deps: GrowthDeps, usage: ReadonlyMap<string, VolumeUsage>): Promise<void> {
    const full = [...usage].filter(([, volume]) => volume.used >= GROW_AT).map(([id]) => id);
    if (full.length === 0) {
        return;
    }
    const { rows } = await deps.pool.query<{ id: string; project_id: string; storage_gb: number }>(
        'select id, project_id, storage_gb from postgres_servers where id = any($1) and deleted_at is null',
        [full],
    );
    for (const row of rows) {
        const namespace = projectNamespace(row.project_id);
        const cluster = await deps.kube.readCluster(namespace, clusterName(row));
        if (!cluster.ok || cluster.value?.phase !== DISK_FULL_PHASE || cluster.value.storageGb !== row.storage_gb) {
            continue;
        }
        const grown = await deps.kube.growVolumes(namespace, clusterName(row), row.storage_gb);
        // Until the instance restarts, the pass sees it full every time; only what it changed is news.
        if (!grown.ok || grown.value.length > 0) {
            deps.log(
                grown.ok
                    ? { msg: 'growth: full volumes grown for CloudNativePG', database: row.id, toGb: row.storage_gb, volumes: grown.value }
                    : { msg: 'growth: cannot grow full volumes', database: row.id, error: grown.error },
            );
        }
    }
}

/**
 * `wantedGb`, or as much as the nodes holding the volumes have room for if
 * that is less, but at least 1 GB more; an error when not even that fits.
 * Without TopoLVM's figures, `wantedGb` unchecked, as a resize would be.
 */
async function fitting(kube: ControlPlaneKube, row: GrowthRow, wantedGb: number): Promise<Result<number, string>> {
    const [capacity, nodes] = await Promise.all([kube.storageCapacity(), kube.volumeNodes(projectNamespace(row.projectId), clusterName(row))]);
    if (!capacity.ok || !nodes.ok || capacity.value === undefined || nodes.value.length === 0) {
        return ok(wantedGb);
    }
    const room = roomForGrowth(capacity.value, nodes.value, (wantedGb - row.storageGb) * GiB);
    if (room.ok) {
        return ok(wantedGb);
    }
    const extraGb = Math.floor(room.error.largest / GiB);
    return extraGb >= 1 ? ok(row.storageGb + extraGb) : err(`${Math.floor(room.error.largest / GiB)} GB free`);
}

/**
 * Why a Postgres server's storage will not grow by itself, when the reason
 * is the customer's (decision 199): auto-grow turned off, at its maximum, or
 * the Account held. A server that would grow has none.
 */
export type GrowthBlocked = 'auto-grow-off' | 'maximum' | 'hold';

export interface GrowthSettings {
    readonly id: string;
    readonly projectId: string;
    readonly storageGb: number;
    readonly autoGrow: boolean;
    readonly maxStorageGb: number | null;
    readonly held: boolean;
}

/** The first reason that applies, in the order the customer would undo them; undefined: it would grow. */
export const growthBlocked = (server: GrowthSettings): GrowthBlocked | undefined =>
    !server.autoGrow ? 'auto-grow-off' : server.maxStorageGb !== null && server.maxStorageGb <= server.storageGb ? 'maximum' : server.held ? 'hold' : undefined;

/**
 * `openupstream_postgres_server_storage_growth_blocked{namespace, cluster,
 * reason} 1` for every live server whose storage will not grow for a reason
 * of the customer's, read from the rows on every scrape, so each replica
 * answers the same. `PostgresServerStorageAtMaximum` (customer-rules.yaml)
 * joins it to the volumes' use, and `DatabaseVolumeFull` leaves those out.
 */
export function growthBlockedMetrics(servers: readonly GrowthSettings[]): string {
    const lines = servers.flatMap((server) => {
        const reason = growthBlocked(server);
        return reason === undefined
            ? []
            : [`openupstream_postgres_server_storage_growth_blocked{namespace="${projectNamespace(server.projectId)}",cluster="${clusterName(server)}",reason="${reason}"} 1`];
    });
    return [
        '# HELP openupstream_postgres_server_storage_growth_blocked A Postgres server whose storage will not grow by itself, for a reason of the customer\'s.',
        '# TYPE openupstream_postgres_server_storage_growth_blocked gauge',
        ...lines,
        '',
    ].join('\n');
}

/** Every live server's growth settings, for `growthBlockedMetrics`. */
export async function readGrowthSettings(pool: pg.Pool): Promise<GrowthSettings[]> {
    const { rows } = await pool.query<{ id: string; project_id: string; storage_gb: number; auto_grow: boolean; max_storage_gb: number | null; held: boolean }>(
        `select s.id, s.project_id, s.storage_gb, s.auto_grow, s.max_storage_gb,
                exists (select 1 from account_holds h where h.account_id = p.account_id) as held
         from postgres_servers s join projects p on p.id = s.project_id
         where s.deleted_at is null`,
    );
    return rows.map((row) => ({ id: row.id, projectId: row.project_id, storageGb: row.storage_gb, autoGrow: row.auto_grow, maxStorageGb: row.max_storage_gb, held: row.held }));
}
