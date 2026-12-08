import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Database, Project } from '@openupstream/sdk';
import type { Kube, KubeError, KubeObject } from '../kube.js';
import { LABELS, MANAGED_BY } from '../kubernetes.js';
import { type Result, err, ok } from '../result.js';
import { type DatabaseConfig, POST_INIT_SQL, databaseManifests } from './manifests.js';
import { type DatabaseRow, planDatabases, reconcileDatabases } from './reconcile.js';

const project: Project = {
    id: '0b8e6c9e-7a4f-4e39-9a7e-1f3f0d6f2a11',
    accountId: '9c4f1d2e-3b5a-4c6d-8e7f-0a1b2c3d4e5f',
    name: 'shop-prod',
    createdAt: '2026-10-17T00:00:00Z',
};

const database = (id: string, name: string, overrides: Partial<Database> = {}): Database => ({
    id,
    serverId: id,
    projectId: project.id,
    name,
    homeSite: 'hetzner-fsn1',
    memoryMb: 512,
    storageGb: 10,
    autoGrow: true,
    maxStorageGb: null,
    tier: 'production',
    postgresVersion: 17,
    createdAt: '2026-10-17T00:00:00Z',
    ...overrides,
});

const orders = database('5d1c2a33-90b4-4c8f-8f3e-6c2b9d0e7f44', 'orders');
const invoices = database('7a2e4b55-1c3d-4e6f-8a9b-0c1d2e3f4a5b', 'invoices');

const config: DatabaseConfig = {
    postgresImages: { '17': 'postgres:17@sha256:'.padEnd(80, '0'), '18': 'postgres:18@sha256:'.padEnd(80, '0'), '19': 'postgres:19@sha256:'.padEnd(80, '0') },
    storageClass: 'topolvm-provisioner',
    backup: { bucket: 'openupstream-backups', prefix: 'c1', credentialsSecret: 'backup-s3', retention: '30d', schedule: '0 0 3 * * *' },
};

const credentials = { ACCESS_KEY_ID: 'aWQ=', ACCESS_SECRET_KEY: 'c2VjcmV0' };
const namespace = `project-${project.id}`;

const kinds = (objects: readonly KubeObject[]) => objects.map((object) => object.kind);
const planned = (plan: { projects: readonly (readonly KubeObject[])[]; databases: readonly (readonly KubeObject[])[] }) =>
    [...plan.projects, ...plan.databases].flat();

test('a Project with two Databases gets one namespace, its two NetworkPolicies, one credentials Secret and five objects per Database', () => {
    const rows: DatabaseRow[] = [
        { project, database: orders },
        { project, database: invoices },
    ];
    const plan = planDatabases(rows, config, credentials);
    assert.deepEqual(plan.projects.map(kinds), [['Namespace', 'NetworkPolicy', 'NetworkPolicy', 'NetworkPolicy', 'Secret']]);
    assert.deepEqual(plan.databases.map(kinds), [
        ['ObjectStore', 'Cluster', 'Pooler', 'Pooler', 'ScheduledBackup'],
        ['ObjectStore', 'Cluster', 'Pooler', 'Pooler', 'ScheduledBackup'],
    ]);
    assert.deepEqual(plan.invalid, []);
});

test("the backup credentials are copied into the Project's namespace under the name the ObjectStore uses", () => {
    const plan = planDatabases([{ project, database: orders }], config, credentials);
    const secret = planned(plan).find((object) => object.kind === 'Secret');
    assert.deepEqual(secret?.metadata, {
        name: 'backup-s3',
        namespace,
        labels: { [LABELS.projectId]: project.id, [LABELS.managedBy]: MANAGED_BY },
    });
    assert.deepEqual(secret?.['data'], credentials);
    const namespaceObject = planned(plan).find((object) => object.kind === 'Namespace');
    assert.equal(namespaceObject?.metadata.name, namespace);
    assert.equal(namespaceObject?.metadata.labels?.[LABELS.projectName], 'shop-prod');
});

test('a restoring row gets the recovery bootstrap; once finished, the Cluster no longer names the source', () => {
    const restored = database('3e9f1a22-6b7c-4d8e-9f0a-1b2c3d4e5f60', 'orders-restored', {
        restoredFrom: { databaseId: orders.id, targetTime: '2026-10-17T10:30:00.000Z' },
    });
    const clusterSpec = (chain: readonly KubeObject[]) =>
        chain.find((object) => object.kind === 'Cluster')?.['spec'] as { bootstrap?: unknown; externalClusters?: unknown } | undefined;
    const restoring = planDatabases([{ project, database: orders }, { project, database: restored, restoring: true }], config, credentials);
    assert.deepEqual(
        restoring.databases.map((chain) => clusterSpec(chain)?.bootstrap),
        [
            { initdb: { postInitApplicationSQL: [...POST_INIT_SQL] } },
            { recovery: { source: 'origin', recoveryTarget: { targetTime: '2026-10-17T10:30:00.000Z' } } },
        ],
    );
    assert.deepEqual(restoring.invalid, []);
    const finished = planDatabases([{ project, database: restored }], config, credentials);
    const [chain] = finished.databases;
    assert.deepEqual(clusterSpec(chain ?? [])?.bootstrap, { initdb: { postInitApplicationSQL: [...POST_INIT_SQL] } });
    assert.equal(clusterSpec(chain ?? [])?.externalClusters, undefined);
});

test("a server whose row names another cluster's archive is created again from that cluster's folder, until its row names this one (decision 235)", () => {
    const LOST = '20261127-7d3198';
    const SERVER = 'd0d0d0d0-0000-4000-8000-000000000001';
    const server = { id: SERVER, name: 'main', layout: 'databases' as const, initdbName: 'main', retiredPostgresNames: [], archiveVersion: 17 };
    const main = database(SERVER, 'main', { postgresName: 'main', serverId: SERVER, postgresVersion: 18 });
    const auth = database('d1d1d1d1-0000-4000-8000-000000000001', 'auth', { postgresName: 'auth', serverId: SERVER, postgresVersion: 18 });
    const rows = (archiveClusterId: string | undefined, extra: Record<string, unknown> = {}) =>
        [main, auth].map((db) => ({ project, database: db, server: { ...server, ...(archiveClusterId === undefined ? {} : { archiveClusterId }), ...extra } }));
    const specOf = (plan: ReturnType<typeof planDatabases>) =>
        (plan.databases.flat().find((object) => object.kind === 'Cluster') as unknown as { spec: { bootstrap: { recovery?: unknown; initdb?: unknown }; externalClusters?: { plugin: { parameters: unknown } }[] } }).spec;
    const stores = (plan: ReturnType<typeof planDatabases>) =>
        plan.databases.flat().filter((object) => object.kind === 'ObjectStore') as unknown as { metadata: { name: string }; spec: { configuration: { destinationPath: string }; retentionPolicy?: string } }[];

    const lost = planDatabases(rows(LOST), config, credentials);
    assert.deepEqual(lost.invalid, []);
    // To the end of the archive, under the name its current major archived as (decision 220), read through a store of its own.
    assert.deepEqual(specOf(lost).bootstrap, { recovery: { source: 'origin', database: 'main', owner: 'oup_owner_main' } });
    assert.deepEqual(specOf(lost).externalClusters?.[0]?.plugin.parameters, { barmanObjectName: `db-${SERVER}-origin`, serverName: `db-${SERVER}-pg18` });
    const [own, origin] = stores(lost);
    assert.equal(own?.spec.configuration.destinationPath, `s3://${config.backup.bucket}/${config.backup.prefix}/${namespace}`, 'it archives into this cluster\'s folder');
    assert.equal(origin?.metadata.name, `db-${SERVER}-origin`);
    assert.equal(origin?.spec.configuration.destinationPath, `s3://${config.backup.bucket}/${LOST}/${namespace}`);
    assert.equal(origin?.spec.retentionPolicy, undefined, 'nothing is ever deleted from the lost cluster\'s folder');
    const kinds = lost.databases.flat().map((object) => object.kind);
    assert.ok(kinds.lastIndexOf('ObjectStore') < kinds.indexOf('Cluster'), 'both stores before the Cluster');

    // Its own cluster, no cluster known, or a development server, which has no archive: as any other server.
    for (const plan of [planDatabases(rows(config.backup.prefix), config, credentials), planDatabases(rows(undefined), config, credentials), planDatabases(rows(LOST, { tier: 'development' }), config, credentials)]) {
        assert.deepEqual(plan.invalid, []);
        assert.equal(specOf(plan).bootstrap.recovery, undefined);
        assert.equal(specOf(plan).externalClusters, undefined);
        assert.equal(stores(plan).length, 1);
    }

    // The lost cluster wins over what the server was restored from once, and a bad id applies nothing.
    const restoring = planDatabases(rows(LOST, { restoringFrom: { serverId: '9e9e9e9e-0000-4000-8000-000000000001' } }), config, credentials);
    assert.deepEqual(specOf(restoring).externalClusters?.[0]?.plugin.parameters, { barmanObjectName: `db-${SERVER}-origin`, serverName: `db-${SERVER}-pg18` });
    const bad = planDatabases(rows('../other'), config, credentials);
    assert.deepEqual(bad.invalid, [{ databaseId: SERVER, errors: [{ kind: 'invalid-cluster-id', value: '../other' }] }]);
    assert.deepEqual(bad.databases, []);
});

test("a server of the layout before, lost with its cluster, comes back from its own folder there", () => {
    const row = { project, database: orders, server: { id: orders.id, name: orders.name, layout: 'app' as const, retiredPostgresNames: [], archiveClusterId: 'lost-cluster' } };
    const plan = planDatabases([row], config, credentials);
    assert.deepEqual(plan.invalid, []);
    const chain = plan.databases[0] ?? [];
    assert.deepEqual(chain.map((object) => `${object.kind} ${object.metadata.name}`).slice(0, 3), [`ObjectStore db-${orders.id}`, `ObjectStore db-${orders.id}-origin`, `Cluster db-${orders.id}`]);
    const spec = chain.find((object) => object.kind === 'Cluster')?.['spec'] as { bootstrap: unknown; externalClusters: { plugin: { parameters: unknown } }[] };
    assert.deepEqual(spec.bootstrap, { recovery: { source: 'origin' } });
    assert.deepEqual(spec.externalClusters[0]?.plugin.parameters, { barmanObjectName: `db-${orders.id}-origin`, serverName: `db-${orders.id}` });
});

test('an invalid row is reported and applies nothing, the others still apply', () => {
    const broken = database('1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b', 'broken', { memoryMb: 64 });
    const plan = planDatabases(
        [
            { project, database: broken },
            { project, database: orders },
        ],
        config,
        credentials,
    );
    assert.deepEqual(
        plan.invalid.map(({ databaseId, errors }) => ({ databaseId, kinds: errors.map((error) => error.kind) })),
        [{ databaseId: broken.id, kinds: ['memory-below-floor'] }],
    );
    const clusters = planned(plan).filter((object) => object.kind === 'Cluster');
    assert.deepEqual(
        clusters.map((object) => object.metadata.name),
        [`db-${orders.id}`],
    );
});

test('no rows: nothing to apply', () => {
    assert.deepEqual(planDatabases([], config, credentials), { projects: [], databases: [], invalid: [], unwanted: [] });
});

/** Records what the reconcile pass sends; fails applies for the given kinds. */
const fakeKube = (secret: Record<string, string> | undefined, failKinds: readonly string[] = [], clusters: Result<KubeObject[], KubeError> = ok([])) => {
    const applied: { object: KubeObject; dryRun: boolean }[] = [];
    const kube: Kube = {
        apply: async (object, { dryRun }): Promise<Result<void, KubeError>> => {
            applied.push({ object, dryRun });
            return failKinds.includes(object.kind) ? err({ status: 422, message: 'invalid' }) : ok(undefined);
        },
        readSecret: async () => ok(secret),
        list: async () => ok([]),
        listObjects: async () => clusters,
        read: async () => ok(undefined),
        remove: async () => ok(undefined),
    };
    return { kube, applied };
};

const options = { backupCredentials: { namespace: 'openupstream-system', name: 'backup-s3' } };

test('reconcile applies the plan in order and reports each object', async () => {
    const { kube, applied } = fakeKube(credentials);
    const result = await reconcileDatabases(
        kube,
        [
            { project, database: orders },
            { project, database: invoices },
        ],
        config,
        options,
    );
    assert.ok(result.ok);
    const order = applied.map(({ object }) => `${object.kind}/${object.metadata.name}`);
    const position = (kind: string, id = '') => order.findIndex((entry) => entry.startsWith(kind) && entry.includes(id));
    // The Project's objects before any Database's; each Database in order.
    assert.deepEqual(order.slice(0, 5), [
        `Namespace/${namespace}`,
        'NetworkPolicy/project-isolation',
        'NetworkPolicy/database-metrics',
        // Admits the control plane to the Databases' pods, to delete a deleted definition's role (decision 173).
        'NetworkPolicy/database-admin',
        'Secret/backup-s3',
    ]);
    for (const { id } of [orders, invoices]) {
        const steps = ['ObjectStore', 'Cluster', 'Pooler', 'ScheduledBackup'].map((kind) => position(kind, id));
        assert.deepEqual(
            steps,
            [...steps].sort((a, b) => a - b),
        );
    }
    assert.equal(result.value.applied.length, 15);
    assert.deepEqual(result.value.failed, []);
    assert.equal(
        applied.every(({ dryRun }) => !dryRun),
        true,
    );
});

test('reconcile passes the dry run on to every apply', async () => {
    const { kube, applied } = fakeKube(credentials);
    await reconcileDatabases(kube, [{ project, database: orders }], config, { ...options, dryRun: true });
    assert.equal(
        applied.every(({ dryRun }) => dryRun),
        true,
    );
});

test('a failed apply is reported and the pass goes on', async () => {
    const { kube, applied } = fakeKube(credentials, ['Cluster']);
    const result = await reconcileDatabases(kube, [{ project, database: orders }], config, options);
    assert.ok(result.ok);
    assert.equal(applied.length, 10);
    assert.deepEqual(result.value.failed, [
        {
            ref: { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Cluster', namespace, name: `db-${orders.id}` },
            error: { status: 422, message: 'invalid' },
        },
    ]);
});

test('without the backup credentials Secret nothing is applied', async () => {
    const { kube, applied } = fakeKube(undefined);
    const result = await reconcileDatabases(kube, [{ project, database: orders }], config, options);
    assert.deepEqual(result, {
        ok: false,
        error: { kind: 'missing-backup-credentials', namespace: 'openupstream-system', name: 'backup-s3' },
    });
    assert.equal(applied.length, 0);
});

test('backup credentials without the keys the ObjectStore reads are refused', async () => {
    const { kube, applied } = fakeKube({ ACCESS_KEY_ID: 'aWQ=' });
    const result = await reconcileDatabases(kube, [{ project, database: orders }], config, options);
    assert.deepEqual(result, {
        ok: false,
        error: {
            kind: 'incomplete-backup-credentials',
            namespace: 'openupstream-system',
            name: 'backup-s3',
            missingKeys: ['ACCESS_SECRET_KEY'],
        },
    });
    assert.equal(applied.length, 0);
});

test('a grown Database keeps the shared_buffers its Cluster has; the pass reads the Clusters first', async () => {
    const before = databaseManifests(project, orders, config);
    assert.ok(before.ok);
    const { kube, applied } = fakeKube(credentials, [], ok([before.value.cluster]));
    const result = await reconcileDatabases(kube, [{ project, database: { ...orders, memoryMb: 2048 } }, { project, database: invoices }], config, options);
    assert.ok(result.ok);
    const spec = (name: string) =>
        applied.find(({ object }) => object.kind === 'Cluster' && object.metadata.name === name)?.object['spec'] as
            | { resources: { limits: { memory: string } }; postgresql: { parameters: { shared_buffers: string } } }
            | undefined;
    assert.deepEqual(
        [spec(`db-${orders.id}`)?.resources.limits.memory, spec(`db-${orders.id}`)?.postgresql.parameters.shared_buffers],
        ['2048Mi', '128MB'],
        'grown from 512 MB: the buffers of 512 MB',
    );
    assert.equal(spec(`db-${invoices.id}`)?.postgresql.parameters.shared_buffers, '128MB', 'no Cluster yet: a quarter of its 512 MB');
});

test('when the Clusters cannot be listed no Cluster or ScheduledBackup is applied (a guess would restart grown Databases, or back up an upgrading one); the rest is', async () => {
    const { kube, applied } = fakeKube(credentials, [], err({ status: 0, message: 'no answer' }));
    const result = await reconcileDatabases(kube, [{ project, database: orders }], config, options);
    assert.ok(result.ok);
    assert.deepEqual(
        result.value.failed.map(({ ref, error }) => [ref.kind, error.message]),
        [
            ['Cluster', 'no answer'],
            ['ScheduledBackup', 'no answer'],
        ],
    );
    const kindsApplied = applied.map(({ object }) => object.kind);
    assert.equal(kindsApplied.includes('Cluster'), false);
    assert.deepEqual(kindsApplied.slice(-3), ['ObjectStore', 'Pooler', 'Pooler']);
});

test("a row with app credentials names the verifier Secret; one being restored gets it once the restore has finished", () => {
    const secretOf = (plan: ReturnType<typeof planDatabases>) =>
        (plan.databases[0]?.find((object) => object.kind === 'Cluster')?.['spec'] as { bootstrap?: { initdb?: { secret?: unknown }; recovery?: unknown } }).bootstrap;
    assert.deepEqual(secretOf(planDatabases([{ project, database: orders, appCredentials: true }], config, credentials))?.initdb?.secret, { name: `db-${orders.id}-app-scram` });
    assert.equal(secretOf(planDatabases([{ project, database: orders }], config, credentials))?.initdb?.secret, undefined);
    const restored = { ...invoices, restoredFrom: { databaseId: orders.id } };
    const restoring = secretOf(planDatabases([{ project, database: restored, restoring: true, appCredentials: true }], config, credentials));
    assert.ok(restoring?.recovery !== undefined && restoring.initdb === undefined);
    assert.deepEqual(secretOf(planDatabases([{ project, database: restored, appCredentials: true }], config, credentials))?.initdb?.secret, { name: `db-${invoices.id}-app-scram` });
});

test("a restoring server of the per-Database layout replays its source server's archive, all its Databases together (decision 189)", () => {
    const SOURCE = '9e9e9e9e-0000-4000-8000-000000000001';
    const COPY = 'c0c0c0c0-0000-4000-8000-000000000001';
    const server = { id: COPY, name: 'copy', layout: 'databases' as const, initdbName: 'main', retiredPostgresNames: [], restoringFrom: { serverId: SOURCE, targetTime: '2026-11-29T10:00:00Z' } };
    const main = database(COPY, 'main-copy', { postgresName: 'main', serverId: COPY, restoredFrom: { databaseId: 'aaaaaaaa-0000-4000-8000-000000000001' } });
    const auth = database('c1c1c1c1-0000-4000-8000-000000000001', 'auth-copy', { postgresName: 'auth', serverId: COPY, restoredFrom: { databaseId: 'bbbbbbbb-0000-4000-8000-000000000001' } });
    const plan = planDatabases(
        [
            { project, database: main, server, restoring: true },
            { project, database: auth, server, restoring: true },
        ],
        config,
        credentials,
    );
    assert.deepEqual(plan.invalid, []);
    const cluster = plan.databases.flat().find((object) => object.kind === 'Cluster') as unknown as {
        spec: { bootstrap: unknown; externalClusters: { plugin: { parameters: unknown } }[] };
    };
    assert.deepEqual(cluster.spec.bootstrap, { recovery: { source: 'origin', database: 'main', owner: 'oup_owner_main', recoveryTarget: { targetTime: '2026-11-29T10:00:00Z' } } });
    assert.deepEqual(cluster.spec.externalClusters[0]?.plugin.parameters, { barmanObjectName: `db-${SOURCE}`, serverName: `db-${SOURCE}` });
    assert.equal(plan.databases.flat().filter((object) => object.kind === 'Cluster').length, 1, 'one Cluster for both');
});

test("reconcile drops a retired name's roles once no Database resource names its database (decision 189)", async () => {
    const SERVER = 'd0d0d0d0-0000-4000-8000-000000000001';
    const server = { id: SERVER, name: 'main', layout: 'databases' as const, initdbName: 'main', retiredPostgresNames: ['auth'] };
    const main = database(SERVER, 'main', { postgresName: 'main', serverId: SERVER });
    const namespace = `project-${project.id}`;
    const clusterObject = { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Cluster', metadata: { name: `db-${SERVER}`, namespace } };
    const resource = (name: string) => ({ apiVersion: 'postgresql.cnpg.io/v1', kind: 'Database', metadata: { name: `db-${name}`, namespace }, spec: { cluster: { name: `db-${SERVER}` }, name } });
    const retiredRoles = async (databases: Result<KubeObject[], KubeError>) => {
        const { kube, applied } = fakeKube(credentials);
        const listing: Kube = { ...kube, listObjects: async (_apiVersion, kind) => (kind === 'Database' ? databases : ok([clusterObject])) };
        const result = await reconcileDatabases(listing, [{ project, database: main, server }], config, options);
        assert.ok(result.ok);
        const cluster = applied.find(({ object }) => object.kind === 'Cluster')?.object as unknown as { spec: { managed?: { roles: { name: string }[] } } };
        return (cluster.spec.managed?.roles ?? []).map((role) => role.name).filter((name) => name.endsWith('_auth'));
    };
    assert.deepEqual(await retiredRoles(ok([resource('main'), resource('auth')])), [], 'CloudNativePG has not dropped the database yet');
    assert.deepEqual(await retiredRoles(err({ status: 403, message: 'forbidden' })), [], 'not known');
    assert.deepEqual(await retiredRoles(ok([resource('main')])), ['oup_owner_auth', 'oup_connect_auth', 'oup_read_auth', 'oup_write_auth']);
});

test("a development server's ScheduledBackup and Poolers to a standby are deleted where they exist, nothing else (decision 201)", async () => {
    const development: DatabaseRow = { project, database: { ...orders, tier: 'development' }, server: { id: orders.id, name: 'orders', layout: 'app', retiredPostgresNames: [], tier: 'development' } };
    const plan = planDatabases([development, { project, database: invoices }], config, credentials);
    assert.deepEqual(plan.databases.map(kinds), [
        ['ObjectStore', 'Cluster', 'Pooler'],
        ['ObjectStore', 'Cluster', 'Pooler', 'Pooler', 'ScheduledBackup'],
    ]);
    assert.deepEqual(
        plan.unwanted.map((ref) => `${ref.kind}/${ref.name}`),
        [`ScheduledBackup/db-${orders.id}`, `Pooler/db-${orders.id}-pooler-ro`],
    );
    const { kube } = fakeKube(credentials);
    const removed: string[] = [];
    const existing = (kind: string, name: string) => ({ apiVersion: 'postgresql.cnpg.io/v1', kind, namespace, name });
    const result = await reconcileDatabases(
        {
            ...kube,
            list: async (_apiVersion, kind) =>
                ok(
                    kind === 'ScheduledBackup'
                        ? [existing(kind, `db-${orders.id}`), existing(kind, `db-${invoices.id}`)]
                        : [existing(kind, `db-${orders.id}-pooler`), existing(kind, `db-${invoices.id}-pooler-ro`)],
                ),
            remove: async (ref) => {
                removed.push(`${ref.kind}/${ref.name}`);
                return ok(undefined);
            },
        },
        [development, { project, database: invoices }],
        config,
        options,
    );
    assert.ok(result.ok);
    // Only the development server's ScheduledBackup existed of what it must not have; the production one's stay.
    assert.deepEqual(removed, [`ScheduledBackup/db-${orders.id}`]);
    assert.deepEqual(result.value.removed.map((ref) => ref.name), [`db-${orders.id}`]);
});

test('a production Cluster without its ScheduledBackup gets one only once its instance pods run the plugin', async () => {
    const before = planDatabases([{ project, database: orders }], config, credentials);
    const cluster = before.databases[0]?.find((object) => object.kind === 'Cluster');
    assert.ok(cluster !== undefined);
    const pod = (sidecar: boolean) => ({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name: `db-${orders.id}-1`, namespace },
        spec: { initContainers: sidecar ? [{ name: 'plugin-barman-cloud' }] : [], containers: [{ name: 'postgres' }] },
        status: { conditions: [{ type: 'Ready', status: 'True' }] },
    });
    const applies = async (sidecar: boolean) => {
        const { kube, applied } = fakeKube(credentials);
        const result = await reconcileDatabases(
            { ...kube, listObjects: async (_apiVersion, kind) => ok(kind === 'Cluster' ? [cluster] : kind === 'Pod' ? [pod(sidecar), { ...pod(sidecar), metadata: { name: `db-${orders.id}-2`, namespace } }] : []) },
            [{ project, database: orders }],
            config,
            options,
        );
        assert.ok(result.ok);
        return applied.some(({ object }) => object.kind === 'ScheduledBackup');
    };
    assert.equal(await applies(false), false, 'pods from before the plugin');
    assert.equal(await applies(true), true);
});

test('an upgrading server loses its ScheduledBackup until its Cluster runs the new major (decision 220)', () => {
    const row: DatabaseRow = {
        project,
        database: { ...orders, postgresVersion: 18 },
        server: { id: orders.id, name: 'orders', layout: 'app', retiredPostgresNames: [], tier: 'production', archiveVersion: 17 },
    };
    const key = `project-${project.id}/db-${orders.id}`;
    const during = planDatabases([row], config, credentials, undefined, new Map([[key, { runningVersion: 17 }]]));
    assert.deepEqual(during.databases.map(kinds), [['ObjectStore', 'Cluster', 'Pooler', 'Pooler']]);
    assert.deepEqual(during.unwanted.map((ref) => `${ref.kind}/${ref.name}`), [`ScheduledBackup/db-${orders.id}`]);
    const cluster = during.databases[0]?.find((object) => object.kind === 'Cluster') as unknown as { spec: { imageName: string; plugins: { parameters: Record<string, string> }[] } };
    assert.equal(cluster.spec.imageName, config.postgresImages['18']);
    assert.equal(cluster.spec.plugins[0]?.parameters['serverName'], `db-${orders.id}-pg18`);
    const after = planDatabases([row], config, credentials, undefined, new Map([[key, { runningVersion: 18, backupReady: true }]]));
    assert.deepEqual(after.databases.map(kinds), [['ObjectStore', 'Cluster', 'Pooler', 'Pooler', 'ScheduledBackup']]);
    assert.deepEqual(after.unwanted, []);
});
