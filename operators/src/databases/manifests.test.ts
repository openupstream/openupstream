import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Database, Project, Site } from '@openupstream/sdk';
import { COMPUTE_SITE_LABEL, LABELS, QUORUM_ONLY_TAINT, ZONE_LABEL } from '../kubernetes.js';
import {
    walParametersFor,
    BACKUP_CREDENTIAL_KEYS,
    BACKUP_ENDPOINT,
    BARMAN_CLOUD_PLUGIN,
    type DatabaseConfig,
    type DatabaseManifests,
    type LiveCluster,
    databaseConfigProblem,
    databaseManifests,
    PLUGIN_SIDECAR,
    archivesWal,
    isUpgrading,
    liveClusterOf,
    podsRunPlugin,
    restoredDatabaseManifests,
    serverManifests,
    sharedBuffersMbFor,
} from './manifests.js';

const project: Project = {
    id: '0b8e6c9e-7a4f-4e39-9a7e-1f3f0d6f2a11',
    accountId: '9c4f1d2e-3b5a-4c6d-8e7f-0a1b2c3d4e5f',
    name: 'shop-prod',
    createdAt: '2026-10-17T00:00:00Z',
};

const database: Database = {
    id: '5d1c2a33-90b4-4c8f-8f3e-6c2b9d0e7f44',
    serverId: '5d1c2a33-90b4-4c8f-8f3e-6c2b9d0e7f44',
    projectId: project.id,
    name: 'orders',
    homeSite: 'hetzner-fsn1',
    tier: 'production',
    postgresVersion: 17,
    memoryMb: 512,
    storageGb: 10,
    autoGrow: true,
    maxStorageGb: null,
    createdAt: '2026-10-17T00:00:00Z',
};

const config: DatabaseConfig = {
    postgresImages: { '17': 'postgres:17@sha256:'.padEnd(80, '0'), '18': 'postgres:18@sha256:'.padEnd(80, '0'), '19': 'postgres:19@sha256:'.padEnd(80, '0') },
    storageClass: 'topolvm-provisioner',
    backup: { bucket: 'openupstream-backups', prefix: 'c1', credentialsSecret: 'backup-s3', retention: '30d', schedule: '0 0 3 * * *' },
};

const manifestsFor = (overrides: Partial<Database> = {}): DatabaseManifests => {
    const result = databaseManifests(project, { ...database, ...overrides }, config);
    assert.ok(result.ok, JSON.stringify(!result.ok && result.error));
    return result.value;
};

const errorsFor = (overrides: Partial<Database>, owner: Project = project) => {
    const result = databaseManifests(owner, { ...database, ...overrides }, config);
    assert.equal(result.ok, false);
    return result.ok ? [] : result.error;
};

interface Toleration {
    key?: string;
    operator?: string;
    value?: string;
    effect?: string;
}

/** Kubernetes' rule for whether a toleration tolerates a taint. */
const tolerates = (toleration: Toleration, taint: { key: string; value: string; effect: string }): boolean =>
    (toleration.effect === undefined || toleration.effect === '' || toleration.effect === taint.effect) &&
    (toleration.operator === 'Exists'
        ? toleration.key === undefined || toleration.key === '' || toleration.key === taint.key
        : toleration.key === taint.key && (toleration.value ?? '') === taint.value);

/** Nodes as the install labels them (ADR-0007): three compute Sites, whatever their names, and one that is not. */
const NODE_LABELS: Record<string, Record<string, string>> = {
    'home-a': { [ZONE_LABEL]: 'home-a', [COMPUTE_SITE_LABEL]: 'true' },
    'home-b': { [ZONE_LABEL]: 'home-b', [COMPUTE_SITE_LABEL]: 'true' },
    'home-c': { [ZONE_LABEL]: 'home-c', [COMPUTE_SITE_LABEL]: 'true' },
    witness: { [ZONE_LABEL]: 'witness' },
};

/** The Sites a required node affinity admits, given every node's labels. */
const admittedSites = (affinity: unknown): string[] => {
    const terms = (affinity as { nodeSelectorTerms: { matchExpressions: { key: string; operator: string; values: string[] }[] }[] })
        .nodeSelectorTerms;
    return Object.entries(NODE_LABELS)
        .filter(([, labels]) =>
            terms.some((term) => term.matchExpressions.every((e) => e.operator === 'In' && e.values.includes(labels[e.key] ?? ''))),
        )
        .map(([site]) => site);
};

test('a Database runs as a Cluster of two instances', () => {
    const { cluster } = manifestsFor();
    assert.equal(cluster.apiVersion, 'postgresql.cnpg.io/v1');
    assert.equal(cluster.kind, 'Cluster');
    assert.equal(cluster.spec.instances, 2);
    assert.equal(cluster.spec.imageName, config.postgresImages['17']);
});

test('the two instances never share a Site', () => {
    const affinity = manifestsFor().cluster.spec.affinity;
    assert.equal(affinity?.enablePodAntiAffinity, true);
    assert.equal(affinity?.podAntiAffinityType, 'required');
    assert.equal(affinity?.topologyKey, 'topology.kubernetes.io/zone');
});

for (const homeSite of ['hetzner-fsn1', 'ovh-lim', 'home-a'] as const satisfies readonly Site[]) {
    test(`the primary is placed in the Home site ${homeSite}`, () => {
        const preferred = manifestsFor({ homeSite }).cluster.spec.affinity?.nodeAffinity
            ?.preferredDuringSchedulingIgnoredDuringExecution;
        assert.deepEqual(preferred, [
            { weight: 100, preference: { matchExpressions: [{ key: ZONE_LABEL, operator: 'In', values: [homeSite] }] } },
        ]);
    });
}

test('instances and poolers may only run in the compute Sites', () => {
    const { cluster, pooler } = manifestsFor();
    const clusterRequired = cluster.spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
    const poolerRequired = pooler.spec.template?.spec?.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
    assert.deepEqual(admittedSites(clusterRequired), ['home-a', 'home-b', 'home-c']);
    assert.deepEqual(admittedSites(poolerRequired), ['home-a', 'home-b', 'home-c']);
});

test("nothing tolerates the quorum-only taint", () => {
    const { cluster, pooler } = manifestsFor();
    const tolerations: Toleration[] = [
        ...(cluster.spec.affinity?.tolerations ?? []),
        ...(pooler.spec.template?.spec?.tolerations ?? []),
    ];
    assert.equal(
        tolerations.some((t) => tolerates(t, QUORUM_ONLY_TAINT)),
        false,
    );
    // The check itself: a blanket toleration would have been caught.
    assert.equal(tolerates({ operator: 'Exists' }, QUORUM_ONLY_TAINT), true);
});

test('memory is reserved at the configured size and buffers scale with it', () => {
    const { cluster } = manifestsFor({ memoryMb: 1024 });
    assert.deepEqual(cluster.spec.resources, { requests: { memory: '1024Mi', cpu: '250m' }, limits: { memory: '1024Mi' } }, 'a CPU share, no CPU limit');
    assert.equal(cluster.spec.postgresql?.parameters?.['shared_buffers'], '256MB');
});

test('a production server keeps WAL scaled to its storage and caps a slot at a fifth of it; a development server keeps none (decision 210)', () => {
    const wal = (storageGb: number, tier?: 'development') => {
        const parameters = manifestsFor({ storageGb, ...(tier === undefined ? {} : { tier }) }).cluster.spec.postgresql?.parameters ?? {};
        return [parameters['wal_keep_size'], parameters['max_slot_wal_keep_size']];
    };
    assert.deepEqual(wal(1), ['64MB', '204MB'], 'at least 64 MB');
    assert.deepEqual(wal(10), ['307MB', '2048MB'], '3% of the storage');
    assert.deepEqual(wal(100), ['512MB', '20480MB'], "at most CloudNativePG's default");
    assert.deepEqual(wal(10, 'development'), ['0', undefined], 'no standby, no archive');
    assert.equal(walParametersFor({ storageGb: 2 })['wal_keep_size'], '64MB');
});

test('256 MB is the memory floor', () => {
    assert.deepEqual(manifestsFor({ memoryMb: 256 }).cluster.spec.resources?.limits, { memory: '256Mi' });
    assert.deepEqual(manifestsFor({ memoryMb: 256 }).cluster.spec.resources?.requests, { memory: '256Mi', cpu: '63m' }, 'a quarter core per GiB, rounded up');
    assert.deepEqual(errorsFor({ memoryMb: 255 }), [{ kind: 'memory-below-floor', memoryMb: 255, minimumMb: 256 }]);
    assert.deepEqual(errorsFor({ memoryMb: 1024.5 }), [{ kind: 'invalid-memory', memoryMb: 1024.5 }]);
    assert.deepEqual(errorsFor({ memoryMb: Number.NaN }), [{ kind: 'invalid-memory', memoryMb: Number.NaN }]);
});

test('storage is a resizable TopoLVM volume of the configured size', () => {
    assert.deepEqual(manifestsFor({ storageGb: 25 }).cluster.spec.storage, {
        storageClass: 'topolvm-provisioner',
        size: '25Gi',
        resizeInUseVolumes: true,
    });
    assert.deepEqual(errorsFor({ storageGb: 0 }), [{ kind: 'invalid-storage', storageGb: 0 }]);
});

test('pgvector is created in the application database, and the read and write roles may connect to it', () => {
    assert.deepEqual(manifestsFor().cluster.spec.bootstrap?.initdb?.postInitApplicationSQL, [
        'CREATE EXTENSION IF NOT EXISTS vector',
        // CloudNativePG 1.31 revokes CONNECT from PUBLIC; `read` and `write` roles are members of these.
        'GRANT CONNECT ON DATABASE app TO pg_read_all_data, pg_write_all_data',
        // The group roles (decision 173): one that may connect, two for all tables, which the owner may grant.
        'CREATE ROLE oup_connect NOLOGIN',
        'GRANT CONNECT ON DATABASE app TO oup_connect',
        'CREATE ROLE oup_read NOLOGIN IN ROLE pg_read_all_data',
        'CREATE ROLE oup_write NOLOGIN IN ROLE pg_read_all_data, pg_write_all_data',
        'GRANT oup_read, oup_write TO app WITH ADMIN TRUE, INHERIT FALSE, SET FALSE',
        // What deleting a deleted Service's or Job's role takes (decision 173): a role without a login that the
        // function runs as, the role that may call it, and the function in a schema the owner has no right on.
        'CREATE ROLE oup_cleaner NOLOGIN IN ROLE app',
        'CREATE ROLE oup_admin NOLOGIN IN ROLE oup_connect',
        'CREATE SCHEMA oup',
        'REVOKE ALL ON SCHEMA oup FROM PUBLIC',
        'GRANT USAGE ON SCHEMA oup TO oup_admin',
        "CREATE FUNCTION oup.drop_owned(role_name text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$ BEGIN IF role_name !~ '^(svc|job)_[a-z0-9_]{1,59}$' THEN RAISE EXCEPTION 'not the role of a Service or Job: %', role_name; END IF; EXECUTE format('DROP OWNED BY %I', role_name); END $fn$",
        'ALTER FUNCTION oup.drop_owned(text) OWNER TO oup_cleaner',
        'REVOKE ALL ON FUNCTION oup.drop_owned(text) FROM PUBLIC',
        'GRANT EXECUTE ON FUNCTION oup.drop_owned(text) TO oup_admin',
    ]);
});

test('PgBouncer follows the primary, one per Site', () => {
    const { cluster, pooler } = manifestsFor();
    assert.equal(pooler.kind, 'Pooler');
    assert.equal(pooler.spec.type, 'rw');
    assert.deepEqual(pooler.spec.cluster, { name: cluster.metadata.name });
    assert.equal(pooler.spec.instances, 2);
    assert.deepEqual(pooler.spec.pgbouncer.poolMode, 'transaction');
    // One PgBouncer per Site: replaced one at a time, since a new one started first would have no Site to go to.
    assert.deepEqual(pooler.spec.deploymentStrategy, { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } });
    // A small CPU request, so busy Services do not starve it (decision 194).
    assert.deepEqual(pooler.spec.template?.spec?.containers, [{ name: 'pgbouncer', resources: { requests: { cpu: '25m' } } }]);
    assert.deepEqual(pooler.spec.template?.spec?.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution, [
        { labelSelector: { matchLabels: { 'cnpg.io/poolerName': pooler.metadata.name } }, topologyKey: ZONE_LABEL },
    ]);
});

test('an explicit multi-node layout is the default one', () => {
    const multiNode = databaseManifests(project, database, { ...config, layout: 'multi-node' });
    assert.ok(multiNode.ok);
    assert.deepEqual(multiNode.value, manifestsFor());
});

test('on a single-node cluster a Database runs one instance and one PgBouncer, everything else unchanged', () => {
    const singleNode = databaseManifests(project, database, { ...config, layout: 'single-node' });
    assert.ok(singleNode.ok, JSON.stringify(!singleNode.ok && singleNode.error));
    const { cluster, pooler } = singleNode.value;
    assert.equal(cluster.spec.instances, 1);
    assert.equal(pooler.spec.instances, 1);
    const multiNode = manifestsFor();
    assert.deepEqual({ ...cluster.spec, instances: 2 }, multiNode.cluster.spec);
    assert.deepEqual({ ...pooler.spec, instances: 2 }, multiNode.pooler.spec);
    assert.deepEqual(singleNode.value.objectStore, multiNode.objectStore);
    assert.deepEqual(singleNode.value.scheduledBackup, multiNode.scheduledBackup);
    assert.equal(singleNode.value.readPooler, undefined, 'no standby to read from');
});

test('a restored Database on a single-node cluster runs one instance too', () => {
    const result = restoredDatabaseManifests(project, restoredDatabase, { ...config, layout: 'single-node' }, source);
    assert.ok(result.ok, JSON.stringify(!result.ok && result.error));
    assert.equal(result.value.cluster.spec.instances, 1);
    assert.equal(result.value.pooler.spec.instances, 1);
});

test('PgBouncer drops connections to a primary in a dark Site within seconds', () => {
    const parameters = manifestsFor().pooler.spec.pgbouncer.parameters ?? {};
    assert.equal(parameters.max_prepared_statements, '200');
    // A role per Service and Job has a pool each; together they stay below Postgres's own limit.
    assert.equal(parameters.max_db_connections, '40');
    assert.equal(parameters.tcp_keepalive, '1');
    // Idle: probes after 10 s, every 5 s, 3 misses: dropped after 25 s.
    assert.equal(Number(parameters.tcp_keepidle) + Number(parameters.tcp_keepintvl) * Number(parameters.tcp_keepcnt), 25);
    assert.equal(parameters.tcp_user_timeout, '10000');
    assert.equal(parameters.server_connect_timeout, '5');
});

test('a rolling restart keeps the primary in place and pauses writes briefly', () => {
    const { cluster, pooler } = manifestsFor();
    assert.equal(cluster.spec.primaryUpdateMethod, 'restart');
    assert.equal(cluster.spec.smartShutdownTimeout, 30);
    assert.equal(pooler.spec.pgbouncer.parameters?.server_login_retry, '1');
});

test("the Pooler's name clashes with none of the Cluster's", () => {
    const { cluster, pooler } = manifestsFor();
    const clusterServices = ['rw', 'ro', 'r'].map((suffix) => `${cluster.metadata.name}-${suffix}`);
    assert.equal([cluster.metadata.name, ...clusterServices].includes(pooler.metadata.name), false);
});

test('WAL is archived to Hetzner Object Storage NBG1 through the Barman Cloud Plugin', () => {
    const { cluster, objectStore } = manifestsFor();
    assert.equal(objectStore.apiVersion, 'barmancloud.cnpg.io/v1');
    assert.equal(objectStore.kind, 'ObjectStore');
    assert.equal(BACKUP_ENDPOINT, 'https://nbg1.your-objectstorage.com');
    assert.equal(objectStore.spec.configuration.endpointURL, BACKUP_ENDPOINT);
    assert.deepEqual(objectStore.spec.configuration.s3Credentials, {
        accessKeyId: { name: 'backup-s3', key: BACKUP_CREDENTIAL_KEYS.accessKeyId },
        secretAccessKey: { name: 'backup-s3', key: BACKUP_CREDENTIAL_KEYS.secretAccessKey },
    });
    assert.equal(objectStore.spec.retentionPolicy, '30d');
    assert.deepEqual(cluster.spec.plugins, [
        { name: BARMAN_CLOUD_PLUGIN, isWALArchiver: true, parameters: { barmanObjectName: objectStore.metadata.name } },
    ]);
});

test('each Database archives into its own folder, named by ids', () => {
    const { objectStore } = manifestsFor();
    assert.equal(objectStore.spec.configuration.destinationPath, `s3://openupstream-backups/c1/project-${project.id}`);
    // Barman appends the Cluster's name.
    assert.equal(objectStore.metadata.name, `db-${database.id}`);
});

test('base backups are scheduled through the plugin, the first one at once', () => {
    const { cluster, scheduledBackup } = manifestsFor();
    assert.ok(scheduledBackup !== undefined);
    assert.equal(scheduledBackup.kind, 'ScheduledBackup');
    assert.deepEqual(scheduledBackup.spec, {
        cluster: { name: cluster.metadata.name },
        schedule: '0 0 3 * * *',
        method: 'plugin',
        pluginConfiguration: { name: BARMAN_CLOUD_PLUGIN },
        immediate: true,
        target: 'prefer-standby',
        backupOwnerReference: 'self',
    });
});

test("everything lives in the Project's namespace, named by ids, labelled with names", () => {
    const manifests = manifestsFor();
    assert.ok(manifests.scheduledBackup !== undefined);
    const objects = [manifests.objectStore, manifests.cluster, manifests.pooler, manifests.scheduledBackup];
    for (const object of objects) {
        assert.equal(object.metadata.namespace, `project-${project.id}`);
        assert.equal(object.metadata.labels[LABELS.projectId], project.id);
        assert.equal(object.metadata.labels[LABELS.projectName], 'shop-prod');
        assert.equal(object.metadata.labels[LABELS.databaseId], database.id);
        assert.equal(object.metadata.labels[LABELS.databaseName], 'orders');
    }
    assert.equal(manifests.cluster.metadata.name, `db-${database.id}`);
    assert.equal(manifests.pooler.metadata.name, `db-${database.id}-pooler`);
    assert.equal(manifests.cluster.metadata.labels[LABELS.managedBy], 'openupstream-operators');
    // CloudNativePG sets managed-by on what it creates; everything else is passed on.
    const { [LABELS.managedBy]: _, ...passedOn } = manifests.cluster.metadata.labels;
    assert.deepEqual(manifests.cluster.spec.inheritedMetadata?.labels, passedOn);
    assert.deepEqual(manifests.pooler.spec.template?.metadata?.labels, passedOn);
});

test('names stay within the Kubernetes and CloudNativePG limits', () => {
    const { cluster, pooler, scheduledBackup } = manifestsFor();
    assert.ok(scheduledBackup !== undefined);
    assert.ok(cluster.metadata.name.length <= 50, 'CloudNativePG rejects longer Cluster names');
    assert.match(cluster.metadata.name, /^[a-z]([-a-z0-9]*[a-z0-9])?$/);
    assert.ok(pooler.metadata.name.length <= 63);
    // Backups are named <scheduled backup>-<YYYYMMDDhhmmss>.
    assert.ok(`${scheduledBackup.metadata.name}-20261017030000`.length <= 63);
});

test('a Home site outside the compute Sites is rejected', () => {
    assert.deepEqual(errorsFor({ homeSite: 'not a site' }), [{ kind: 'invalid-site', value: 'not a site' }]);
});

test('ids must be lowercase UUIDs and the Database must belong to the Project', () => {
    const upper = database.id.toUpperCase();
    assert.deepEqual(errorsFor({ id: upper }), [{ kind: 'invalid-id', field: 'database.id', value: upper }]);
    assert.deepEqual(errorsFor({ projectId: '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928' }), [
        { kind: 'project-mismatch', projectId: project.id, databaseProjectId: '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928' },
    ]);
});

test('names must be usable as label values', () => {
    assert.deepEqual(errorsFor({ name: 'Orders' }), [{ kind: 'invalid-name', field: 'database.name', value: 'Orders' }]);
    assert.deepEqual(errorsFor({}, { ...project, name: 'shop_prod' }), [
        { kind: 'invalid-name', field: 'project.name', value: 'shop_prod' },
    ]);
});

test('every problem is reported at once', () => {
    const kinds = errorsFor({ memoryMb: 128, storageGb: -1, homeSite: '-x' }).map((e) => e.kind);
    assert.deepEqual(kinds, ['invalid-site', 'memory-below-floor', 'invalid-storage']);
});

test('the same Database always gives the same objects and is left untouched', () => {
    const frozen = Object.freeze({ ...database });
    const first = databaseManifests(project, frozen, config);
    assert.deepEqual(databaseManifests(project, frozen, config), first);
    assert.deepEqual(frozen, database);
});

const restoredDatabase: Database = { ...database, id: 'a7c4e2f1-3d5b-4c6e-8f9a-0b1c2d3e4f5a', serverId: 'a7c4e2f1-3d5b-4c6e-8f9a-0b1c2d3e4f5a', name: 'orders-restored' };
const source = { database, targetTime: '2026-10-17T10:30:00Z' };

test("a restored Database replays the source's archive up to the target time", () => {
    const result = restoredDatabaseManifests(project, restoredDatabase, config, source);
    assert.ok(result.ok, JSON.stringify(!result.ok && result.error));
    const { cluster, objectStore } = result.value;
    assert.deepEqual(cluster.spec.bootstrap, {
        recovery: { source: 'origin', recoveryTarget: { targetTime: '2026-10-17T10:30:00Z' } },
    });
    assert.deepEqual(cluster.spec.externalClusters, [
        {
            name: 'origin',
            plugin: {
                name: BARMAN_CLOUD_PLUGIN,
                parameters: { barmanObjectName: `db-${database.id}`, serverName: `db-${database.id}` },
            },
        },
    ]);
    // It archives into its own folder, never into the source's.
    assert.equal(objectStore.metadata.name, `db-${restoredDatabase.id}`);
    assert.deepEqual(cluster.spec.plugins?.[0]?.parameters, { barmanObjectName: `db-${restoredDatabase.id}` });
});

test('without a target time a restored Database replays the whole archive', () => {
    const result = restoredDatabaseManifests(project, restoredDatabase, config, { database });
    assert.ok(result.ok, JSON.stringify(!result.ok && result.error));
    assert.deepEqual(result.value.cluster.spec.bootstrap, { recovery: { source: 'origin' } });
});

test('everything else about a restored Database is that of a new one', () => {
    const restored = restoredDatabaseManifests(project, restoredDatabase, config, source);
    const fresh = databaseManifests(project, restoredDatabase, config);
    assert.ok(restored.ok && fresh.ok);
    const { bootstrap: _restoredBootstrap, externalClusters: _sources, ...restoredSpec } = restored.value.cluster.spec;
    const { bootstrap: _freshBootstrap, ...freshSpec } = fresh.value.cluster.spec;
    assert.deepEqual(restoredSpec, freshSpec);
    assert.deepEqual(restored.value.pooler, fresh.value.pooler);
    assert.deepEqual(restored.value.scheduledBackup, fresh.value.scheduledBackup);
});

test('a restore cannot target its own source, a malformed id or a time without a zone', () => {
    const result = restoredDatabaseManifests(project, database, config, {
        database,
        targetTime: '2026-10-17 10:30:00',
    });
    assert.deepEqual(result.ok ? [] : result.error, [
        { kind: 'restore-into-source', databaseId: database.id },
        { kind: 'invalid-target-time', value: '2026-10-17 10:30:00' },
    ]);
    const badId = restoredDatabaseManifests(project, restoredDatabase, config, {
        ...source,
        database: { ...database, id: 'orders' },
    });
    assert.deepEqual(badId.ok ? [] : badId.error, [{ kind: 'invalid-id', field: 'source.databaseId', value: 'orders' }]);
});

test("a restored Database's own problems are reported with the source's", () => {
    const result = restoredDatabaseManifests(project, { ...restoredDatabase, memoryMb: 128 }, config, {
        ...source,
        targetTime: 'yesterday',
    });
    assert.deepEqual(
        result.ok ? [] : result.error.map((error) => error.kind),
        ['memory-below-floor', 'invalid-target-time'],
    );
});

test('a restore reads only an archive of its own Project', () => {
    const otherProject = '7e6d5c4b-3a29-4180-9f8e-7d6c5b4a3928';
    const result = restoredDatabaseManifests(project, restoredDatabase, config, {
        ...source,
        database: { ...database, projectId: otherProject },
    });
    assert.deepEqual(result.ok ? [] : result.error, [
        { kind: 'source-in-other-project', projectId: project.id, sourceProjectId: otherProject },
    ]);
});

test('target times must exist on the calendar', () => {
    for (const targetTime of ['2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-10-17T24:00:00Z', '2026-10-17T10:60:00Z']) {
        const result = restoredDatabaseManifests(project, restoredDatabase, config, { ...source, targetTime });
        assert.deepEqual(result.ok ? [] : result.error, [{ kind: 'invalid-target-time', value: targetTime }], targetTime);
    }
    for (const targetTime of ['2028-02-29T10:00:00Z', '2026-10-17T10:30:00.123+02:00', '2026-12-31T23:59:59-05:30']) {
        assert.ok(restoredDatabaseManifests(project, restoredDatabase, config, { ...source, targetTime }).ok, targetTime);
    }
});

test('a DatabaseConfig without a valid backup prefix is refused, so clusters never share backup folders', () => {
    assert.equal(databaseConfigProblem(config), undefined);
    for (const prefix of [undefined, '', 'a/b', 'Upper']) {
        const backup = { ...config.backup, prefix } as unknown as DatabaseConfig['backup'];
        assert.match(databaseConfigProblem({ ...config, backup }) ?? '', /backup.prefix must be the cluster id/, String(prefix));
    }
});

test('a grow resizes the pods in place', () => {
    assert.equal(manifestsFor().cluster.spec.resourcesUpdateStrategy, 'inPlace');
});

test('shared_buffers stays through a grow and follows the memory when less of it restarts the instances', () => {
    const live: LiveCluster = { memoryMb: 1024, sharedBuffersMb: 256 };
    const buffers = (memoryMb: number, now?: LiveCluster) => sharedBuffersMbFor({ memoryMb }, now);
    assert.equal(buffers(1024), 256, 'a new Database: a quarter');
    assert.equal(buffers(4096, live), 256, 'a grow: no new value, so no restart');
    assert.equal(buffers(4096, { ...live, memoryMb: 4096 }), 256, 'and it stays on the passes after');
    assert.equal(buffers(2048, { ...live, memoryMb: 4096 }), 512, 'less memory restarts the instances: the quarter');
    assert.equal(buffers(512, live), 128, 'a shrink below the old size');
    assert.equal(buffers(1024, { ...live, sharedBuffersMb: 512 }), 256, 'never more than the quarter');
    assert.equal(buffers(4096, { memoryMb: 1024 }), 1024, 'a Cluster that states none gets the quarter');

    const grown = databaseManifests(project, { ...database, memoryMb: 4096 }, config, [], live);
    assert.ok(grown.ok);
    assert.equal(grown.value.cluster.spec.postgresql?.parameters?.['shared_buffers'], '256MB');
    assert.equal(grown.value.cluster.spec.resources?.limits?.['memory'], '4096Mi');
});

test('what a Cluster asks for now is read from the form the manifests write', () => {
    const { cluster } = manifestsFor({ memoryMb: 1024 });
    assert.deepEqual(liveClusterOf(cluster), { memoryMb: 1024, sharedBuffersMb: 256 });
    assert.deepEqual(liveClusterOf({ spec: { resources: { limits: { memory: '1Gi' } }, postgresql: { parameters: { shared_buffers: '1GB' } } } }), {}, 'other units: absent');
    assert.deepEqual(liveClusterOf({}), {});
});

test("with the control plane's app credentials the Cluster reads the app user's verifier from their Secret", () => {
    const ours = databaseManifests(project, database, config, [], undefined, true);
    assert.ok(ours.ok);
    assert.deepEqual(ours.value.cluster.spec.bootstrap?.initdb?.secret, { name: `db-${database.id}-app-scram` });
    assert.equal(manifestsFor().cluster.spec.bootstrap?.initdb?.secret, undefined, "a Database from before: CloudNativePG's own Secret");
});

test('a second PgBouncer reaches only the standby, one per Site, set up like the first', () => {
    const { pooler, readPooler } = manifestsFor();
    assert.ok(readPooler);
    assert.equal(readPooler.metadata.name, `db-${database.id}-pooler-ro`);
    assert.equal(readPooler.spec.type, 'ro', 'replicas only: nothing answers while no standby is ready (decision 157)');
    assert.equal(readPooler.spec.instances, 2);
    assert.deepEqual(readPooler.spec.cluster, pooler.spec.cluster);
    assert.deepEqual(readPooler.spec.pgbouncer, {
        ...pooler.spec.pgbouncer,
        // No two minutes in the queue without a standby, and no connection kept to a standby that became the primary.
        parameters: { ...pooler.spec.pgbouncer.parameters, query_wait_timeout: '30', server_lifetime: '30' },
    });
    assert.equal(pooler.spec.pgbouncer.parameters?.['query_wait_timeout'], undefined, "the primary's Pooler keeps PgBouncer's 120 s: it is paused through a restart");
    assert.deepEqual(readPooler.spec.template?.spec?.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution, [
        { labelSelector: { matchLabels: { 'cnpg.io/poolerName': readPooler.metadata.name } }, topologyKey: ZONE_LABEL },
    ]);
});

test("a Service's or Job's own role is in the Cluster as a member of oup_connect alone; without a login it stays", () => {
    const roles = [
        { id: '77777777-7777-4777-8777-777777777777', name: 'svc_api', login: true },
        { id: '88888888-8888-4888-8888-888888888888', name: 'job_nightly_report', login: false },
    ];
    const made = databaseManifests(project, database, config, roles);
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    const managed = made.value.cluster.spec.managed?.roles ?? [];
    assert.deepEqual(
        managed.map((role) => [role.name, role.ensure, role.login, role.inRoles, role.passwordSecret?.name]),
        [
            ['svc_api', 'present', true, ['oup_connect'], 'pg-role-77777777-7777-4777-8777-777777777777'],
            ['job_nightly_report', 'present', false, ['oup_connect'], 'pg-role-88888888-8888-4888-8888-888888888888'],
        ],
    );
    // A name the control plane would not make is not put into a Cluster.
    const invalid = databaseManifests(project, database, config, [{ id: roles[0]?.id ?? '', name: 'app', login: true }]);
    assert.equal(invalid.ok, false);
});

test('no setup statement has what Kubernetes rewrites in a container argument', () => {
    // CloudNativePG passes the statements as arguments of the bootstrap container: `$$` arrives as `$`, `$(NAME)` as a variable's value.
    const statements = manifestsFor().cluster.spec.bootstrap?.initdb?.postInitApplicationSQL ?? [];
    assert.ok(statements.length > 0);
    assert.deepEqual(statements.filter((statement) => /\$\$|\$\(/.test(statement)), []);
});

test("a Database with the cleanup function keeps the platform's two roles in its Cluster; a dropped role is absent and no longer the cleaner's", () => {
    const roles = [
        { id: '77777777-7777-4777-8777-777777777777', name: 'svc_api', login: true },
        { id: '88888888-8888-4888-8888-888888888888', name: 'job_nightly', login: false },
        { id: '99999999-9999-4999-8999-999999999999', name: 'svc_gone', login: false, dropped: true as const },
    ];
    const made = databaseManifests(project, database, config, roles, undefined, false, true);
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    const managed = made.value.cluster.spec.managed?.roles ?? [];
    assert.deepEqual(managed.map((role) => [role.name, role.ensure]), [
        ['svc_api', 'present'],
        ['job_nightly', 'present'],
        ['svc_gone', 'absent'],
        ['oup_admin', 'present'],
        ['oup_cleaner', 'present'],
    ]);
    const admin = managed.find((role) => role.name === 'oup_admin');
    assert.deepEqual([admin?.login, admin?.inRoles, admin?.passwordSecret?.name], [true, ['oup_connect'], `db-${database.id}-admin`]);
    const cleaner = managed.find((role) => role.name === 'oup_cleaner');
    // A member of the owner and of every role it may have to clean up, and nobody can log in as it.
    assert.deepEqual([cleaner?.login, cleaner?.inRoles, cleaner?.passwordSecret], [false, ['app', 'svc_api', 'job_nightly'], undefined]);
    // Without the mark (a Database from before): neither role.
    const before = databaseManifests(project, database, config, roles.slice(0, 2));
    assert.ok(before.ok);
    assert.deepEqual(before.value.cluster.spec.managed?.roles?.map((role) => role.name), ['svc_api', 'job_nightly']);
    // And with it but no role of anybody's yet: the two alone.
    const alone = databaseManifests(project, database, config, [], undefined, false, true);
    assert.ok(alone.ok);
    assert.deepEqual(alone.value.cluster.spec.managed?.roles?.map((role) => [role.name, role.inRoles]), [['oup_admin', ['oup_connect']], ['oup_cleaner', ['app']]]);
});

test('a Database with the per-Database layout gets a database and owner named after it and its setup at bootstrap (decision 189)', () => {
    const initdb = manifestsFor({ postgresName: 'orders' }).cluster.spec.bootstrap?.initdb;
    assert.equal(initdb?.database, 'orders');
    assert.equal(initdb?.owner, 'oup_owner_orders');
    assert.deepEqual(initdb?.postInitSQL, [
        'CREATE ROLE oup_cleaner NOLOGIN',
        'CREATE ROLE oup_admin NOLOGIN',
        'CREATE ROLE oup_connect_orders NOLOGIN',
        'CREATE ROLE oup_read_orders NOLOGIN',
        'CREATE ROLE oup_write_orders NOLOGIN',
    ]);
    // template1, so every database made later has pgvector and the two functions; none of it uses Postgres's predefined roles.
    const template = initdb?.postInitTemplateSQL ?? [];
    assert.ok(template.some((statement) => statement.startsWith('CREATE FUNCTION oup.setup() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog')));
    assert.ok(template.some((statement) => statement.startsWith('CREATE FUNCTION oup.drop_owned(role_name text)')));
    assert.ok(template.includes('CREATE EXTENSION IF NOT EXISTS vector'));
    assert.ok(template.includes('GRANT EXECUTE ON FUNCTION oup.setup() TO oup_admin'));
    assert.deepEqual(initdb?.postInitApplicationSQL, ['GRANT CONNECT ON DATABASE orders TO oup_connect_orders, oup_admin', 'SELECT oup.setup()']);
    const statements = [...(initdb?.postInitSQL ?? []), ...template, ...(initdb?.postInitApplicationSQL ?? [])];
    assert.deepEqual(statements.filter((statement) => /pg_(read|write)_all_data|\$\$|\$\(/.test(statement)), []);
});

test("with the per-Database layout, roles join that Database's groups and the owner, never a predefined role", () => {
    const layout = { ...database, postgresName: 'orders' };
    const roles = [
        { id: '11111111-1111-4111-8111-111111111111', databaseId: database.id, access: 'read' as const, memberId: 'm1' },
        { id: '22222222-2222-4222-8222-222222222222', databaseId: database.id, access: 'write' as const, memberId: 'm1' },
        { id: '33333333-3333-4333-8333-333333333333', databaseId: database.id, access: 'owner' as const, memberId: 'm1' },
        { id: '77777777-7777-4777-8777-777777777777', name: 'svc_api', login: true },
    ];
    const made = databaseManifests(project, layout, config, roles, undefined, false, true);
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    const managed = made.value.cluster.spec.managed?.roles ?? [];
    assert.deepEqual(
        managed.map((role) => [role.name.replace(/_[0-9a-f]{32}$/, ''), role.inRoles]),
        [
            ['oup_read', ['oup_connect_orders', 'oup_read_orders']],
            ['oup_write', ['oup_connect_orders', 'oup_write_orders']],
            ['oup_owner', ['oup_owner_orders']],
            ['svc_api', ['oup_connect_orders']],
            ['oup_admin', []],
            ['oup_cleaner', ['oup_owner_orders', 'svc_api']],
        ],
    );
});

test('a restore with the per-Database layout names its database and owner, or CloudNativePG would add an app database', () => {
    const result = restoredDatabaseManifests(project, { ...restoredDatabase, postgresName: 'orders' }, config, source);
    assert.ok(result.ok, JSON.stringify(!result.ok && result.error));
    assert.deepEqual(result.value.cluster.spec.bootstrap, {
        recovery: { source: 'origin', database: 'orders', owner: 'oup_owner_orders', recoveryTarget: { targetTime: '2026-10-17T10:30:00Z' } },
    });
});

test('a postgresName that is not what the control plane makes of a name is refused, since it goes into SQL', () => {
    for (const postgresName of ['Orders', 'orders-1', 'orders; drop', '1orders', 'a'.repeat(52)]) {
        assert.deepEqual(errorsFor({ postgresName }), [{ kind: 'invalid-name', field: 'database.postgresName', value: postgresName }]);
    }
});


test('a server of the per-Database layout is one Cluster with a Pooler pair, Database resource and roles per Database (decision 189)', () => {
    const main = { ...database, postgresName: 'orders' };
    const auth = { ...database, id: 'b1b2c3d4-0000-4000-8000-000000000002', name: 'auth', postgresName: 'auth' };
    const api = { id: '77777777-7777-4777-8777-777777777777', name: 'svc_api', login: true };
    const apiInAuth = { id: '78787878-7878-4878-8878-787878787878', name: 'svc_api', login: false };
    const made = serverManifests(
        project,
        { id: database.id, name: 'orders', initdbName: 'orders', retiredPostgresNames: ['old'] },
        [
            { database: main, roles: [api], appCredentials: true },
            { database: auth, roles: [apiInAuth], appCredentials: true },
        ],
        config,
        { databaseNames: ['orders', 'auth'] },
        true,
    );
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    const { cluster, poolers, databases, primaryAliases } = made.value;
    assert.equal(cluster.metadata.name, `db-${database.id}`);
    assert.equal(cluster.spec.bootstrap?.initdb?.database, 'orders', 'bootstrapped with the server\'s first database, for good');
    assert.equal(cluster.metadata.annotations?.['openupstream.io/poolers'], `db-${database.id}-pooler,db-${auth.id}-pooler`);

    const roles = cluster.spec.managed?.roles ?? [];
    const role = (name: string) => roles.find((candidate) => candidate.name === name);
    assert.deepEqual(roles.map((candidate) => [candidate.name, candidate.ensure]), [
        ['oup_connect_orders', 'present'],
        ['oup_read_orders', 'present'],
        ['oup_write_orders', 'present'],
        ['oup_connect_auth', 'present'],
        ['oup_read_auth', 'present'],
        ['oup_write_auth', 'present'],
        ['oup_owner_auth', 'present'],
        ['svc_api', 'present'],
        ['oup_owner_old', 'absent'],
        ['oup_connect_old', 'absent'],
        ['oup_read_old', 'absent'],
        ['oup_write_old', 'absent'],
        ['oup_admin', 'present'],
        ['oup_cleaner', 'present'],
    ]);
    assert.deepEqual([role('svc_api')?.login, role('svc_api')?.inRoles], [true, ['oup_connect_orders', 'oup_connect_auth']], 'one role per server, merged');
    assert.deepEqual([role('oup_owner_auth')?.inRoles, role('oup_owner_auth')?.passwordSecret?.name], [['oup_read_auth', 'oup_write_auth'], `db-${auth.id}-app-scram`]);
    assert.deepEqual(role('oup_cleaner')?.inRoles, ['oup_owner_orders', 'oup_owner_auth', 'svc_api']);

    assert.deepEqual(poolers.map((pooler) => [pooler.metadata.name, pooler.spec.cluster.name, pooler.spec.pgbouncer?.pg_hba?.[0]]), [
        [`db-${database.id}-pooler`, `db-${database.id}`, 'host orders all 0.0.0.0/0 md5'],
        [`db-${database.id}-pooler-ro`, `db-${database.id}`, 'host orders all 0.0.0.0/0 md5'],
        [`db-${auth.id}-pooler`, `db-${database.id}`, 'host auth all 0.0.0.0/0 md5'],
        [`db-${auth.id}-pooler-ro`, `db-${database.id}`, 'host auth all 0.0.0.0/0 md5'],
    ]);
    assert.ok(poolers.every((pooler) => pooler.spec.pgbouncer?.pg_hba?.includes('host all all 0.0.0.0/0 reject')), 'and nothing else');
    assert.deepEqual(databases.map((resource) => [resource.metadata.name, resource.spec.name, resource.spec.owner, resource.spec.databaseReclaimPolicy]), [
        [`db-${database.id}`, 'orders', 'oup_owner_orders', 'delete'],
        [`db-${auth.id}`, 'auth', 'oup_owner_auth', 'delete'],
    ]);
    assert.deepEqual(databases[1]?.spec.permissions.connect, [{ name: 'public', type: 'revoke' }, { name: 'oup_connect_auth' }, { name: 'oup_admin' }]);
    assert.deepEqual(primaryAliases.map((alias) => [alias.metadata.name, alias.spec.selector]), [
        [`db-${auth.id}-rw`, { 'cnpg.io/cluster': `db-${database.id}`, 'cnpg.io/instanceRole': 'primary' }],
    ]);
});

test('a server whose first Database was deleted keeps its bootstrap and is rendered from the Databases left', () => {
    const auth = { ...database, id: 'b1b2c3d4-0000-4000-8000-000000000002', name: 'auth', postgresName: 'auth', serverId: database.id };
    const made = serverManifests(project, { id: database.id, name: 'orders', initdbName: 'orders', retiredPostgresNames: ['orders'] }, [{ database: auth }], config, {
        databaseNames: ['auth'],
    });
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    assert.equal(made.value.cluster.metadata.name, `db-${database.id}`);
    assert.equal(made.value.cluster.spec.bootstrap?.initdb?.database, 'orders');
    assert.deepEqual(made.value.databases.map((resource) => resource.spec.name), ['auth']);
    const roles = made.value.cluster.spec.managed?.roles ?? [];
    assert.ok(!roles.some((role) => role.name === 'oup_owner_orders'), 'the bootstrap owner stays: CloudNativePG sets its password at every promotion');
    assert.deepEqual(
        roles.filter((role) => role.name.endsWith('_orders')).map((role) => [role.name, role.ensure]),
        [
            ['oup_connect_orders', 'absent'],
            ['oup_read_orders', 'absent'],
            ['oup_write_orders', 'absent'],
        ],
        'its groups go, with what was granted through them',
    );
});

test("a retired name's roles are dropped only once no Database resource names its database: CloudNativePG tries a drop once, at a Cluster change", () => {
    const main = { ...database, postgresName: 'orders' };
    const retiredRoles = (live: LiveCluster | undefined) => {
        const made = serverManifests(project, { id: database.id, name: 'orders', initdbName: 'orders', retiredPostgresNames: ['auth'] }, [{ database: main }], config, live);
        assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
        return (made.value.cluster.spec.managed?.roles ?? []).filter((role) => role.name.endsWith('_auth')).map((role) => [role.name, role.ensure]);
    };
    assert.deepEqual(retiredRoles({ databaseNames: ['orders', 'auth'] }), [], 'its database not dropped yet: the roles are left alone');
    assert.deepEqual(retiredRoles(undefined), [], 'not known: they wait');
    assert.deepEqual(retiredRoles({}), [], 'the resources could not be listed: they wait');
    assert.deepEqual(retiredRoles({ databaseNames: ['orders'] }), [
        ['oup_owner_auth', 'absent'],
        ['oup_connect_auth', 'absent'],
        ['oup_read_auth', 'absent'],
        ['oup_write_auth', 'absent'],
    ]);
});

test("a new Database with the bootstrap database's name, once that name is free again, gets the groups back and the bootstrap owner (decision 189)", () => {
    const again = { ...database, id: 'b1b2c3d4-0000-4000-8000-000000000003', name: 'orders', postgresName: 'orders', serverId: database.id };
    const made = serverManifests(project, { id: database.id, name: 'orders', initdbName: 'orders', retiredPostgresNames: [] }, [{ database: again, appCredentials: true }], config);
    assert.ok(made.ok, JSON.stringify(!made.ok && made.error));
    const roles = made.value.cluster.spec.managed?.roles ?? [];
    assert.deepEqual(roles.filter((role) => role.name.endsWith('_orders')).map((role) => [role.name, role.ensure]), [
        ['oup_connect_orders', 'present'],
        ['oup_read_orders', 'present'],
        ['oup_write_orders', 'present'],
    ]);
    assert.deepEqual(made.value.databases.map((resource) => [resource.spec.name, resource.spec.owner]), [['orders', 'oup_owner_orders']]);
    assert.deepEqual(made.value.primaryAliases.map((alias) => alias.metadata.name), [`db-${again.id}-rw`]);
});

test('a development server has one instance and one PgBouncer in its Home site, no WAL archiving and no base backups (decision 201)', () => {
    const production = manifestsFor();
    const development = manifestsFor({ tier: 'development' });
    assert.equal(development.cluster.spec.instances, 1);
    assert.equal(development.cluster.spec.plugins, undefined);
    assert.equal(development.scheduledBackup, undefined);
    assert.equal(development.readPooler, undefined);
    assert.equal(development.pooler.spec.instances, 1);
    assert.deepEqual(development.pooler.spec.template?.spec?.affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution, [
        { weight: 100, preference: { matchExpressions: [{ key: ZONE_LABEL, operator: 'In', values: ['hetzner-fsn1'] }] } },
    ]);
    // Its ObjectStore stays, so backups from a time it was production can still be restored.
    assert.deepEqual(development.objectStore, production.objectStore);
    // Production keeps its standby, archiving, base backups and two PgBouncers, with no preferred Site for them.
    assert.equal(production.cluster.spec.instances, 2);
    assert.equal(production.cluster.spec.plugins?.[0]?.isWALArchiver, true);
    assert.ok(production.scheduledBackup !== undefined);
    assert.equal(production.pooler.spec.instances, 2);
    assert.equal(production.pooler.spec.template?.spec?.affinity?.nodeAffinity?.preferredDuringSchedulingIgnoredDuringExecution, undefined);
});

test('the ScheduledBackup waits until every instance pod runs the plugin, so its first backup finds it (Incus, 2026-11-30)', () => {
    const pod = (sidecar: boolean, ready: boolean) => ({
        spec: { initContainers: [{ name: 'bootstrap-controller' }, ...(sidecar ? [{ name: PLUGIN_SIDECAR }] : [])], containers: [{ name: 'postgres' }] },
        status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
    });
    assert.equal(podsRunPlugin([pod(true, true), pod(true, true)], 2), true);
    assert.equal(podsRunPlugin([pod(true, true), pod(false, true)], 2), false, 'a pod from before the plugin');
    assert.equal(podsRunPlugin([pod(true, true), pod(true, false)], 2), false, 'restarting');
    assert.equal(podsRunPlugin([pod(true, true)], 2), false, 'the standby not there yet');
    assert.equal(archivesWal({ spec: { plugins: [{ name: BARMAN_CLOUD_PLUGIN, isWALArchiver: true }] } }), true);
    assert.equal(archivesWal({ spec: {} }), false);
    const manifests = (live: LiveCluster | undefined) => {
        const result = databaseManifests(project, database, config, [], live);
        assert.ok(result.ok);
        return result.value;
    };
    assert.equal(manifests({ backupReady: false }).scheduledBackup, undefined);
    assert.ok(manifests({ backupReady: true }).scheduledBackup !== undefined);
    assert.ok(manifests(undefined).scheduledBackup !== undefined, 'a new server: at once, as before');
});

test("a server runs its major's image; a major the DatabaseConfig has no image for is refused (decision 220)", () => {
    assert.equal(manifestsFor({ postgresVersion: 18 }).cluster.spec.imageName, config.postgresImages['18']);
    assert.equal(manifestsFor({ postgresVersion: 19 }).cluster.spec.imageName, config.postgresImages['19']);
    assert.deepEqual(errorsFor({ postgresVersion: 16 }), [{ kind: 'no-image', postgresVersion: 16 }]);
    const { postgresVersion: _absent, ...before } = database;
    assert.equal(manifestsFor(before as Database).cluster.spec.imageName, config.postgresImages['17'], 'from a control plane before: 17');
});

test('a DatabaseConfig needs an image for every major a server can be created with', () => {
    const { '19': _missing, ...images } = config.postgresImages;
    assert.match(databaseConfigProblem({ ...config, postgresImages: images }) ?? '', /postgresImages needs an image .*19 missing/);
    assert.match(databaseConfigProblem({ ...config, postgresImages: undefined } as unknown as DatabaseConfig) ?? '', /17, 18, 19 missing/);
});

test('an upgraded server archives under a name of its major, with the image; one never upgraded keeps its Cluster name (decision 220)', () => {
    const upgraded = databaseManifests(project, { ...database, postgresVersion: 18, archiveVersion: 17 }, config);
    assert.ok(upgraded.ok);
    assert.equal(upgraded.value.cluster.spec.imageName, config.postgresImages['18']);
    assert.deepEqual(upgraded.value.cluster.spec.plugins?.[0]?.parameters, { barmanObjectName: `db-${database.id}`, serverName: `db-${database.id}-pg18` });
    const created = databaseManifests(project, { ...database, postgresVersion: 18, archiveVersion: 18 }, config);
    assert.ok(created.ok);
    assert.deepEqual(created.value.cluster.spec.plugins?.[0]?.parameters, { barmanObjectName: `db-${database.id}` });
});

test('no ScheduledBackup while the Cluster runs an older major: made again afterwards, it takes the new major its first base backup', () => {
    const upgrading = databaseManifests(project, { ...database, postgresVersion: 18, archiveVersion: 17 }, config, [], { runningVersion: 17, backupReady: true });
    assert.ok(upgrading.ok);
    assert.equal(upgrading.value.scheduledBackup, undefined);
    const done = databaseManifests(project, { ...database, postgresVersion: 18, archiveVersion: 17 }, config, [], { runningVersion: 18, backupReady: true });
    assert.ok(done.ok);
    assert.equal(done.value.scheduledBackup?.spec.immediate, true);
    assert.equal(isUpgrading({ postgresVersion: 18 }, undefined), false, 'a new Cluster');
});

test("a restore reads the source's archive of the major that holds its target time", () => {
    const result = restoredDatabaseManifests(project, { ...restoredDatabase, postgresVersion: 17 }, config, { ...source, serverName: `db-${database.id}` });
    assert.ok(result.ok);
    assert.deepEqual(result.value.cluster.spec.externalClusters?.[0]?.plugin?.parameters, { barmanObjectName: `db-${database.id}`, serverName: `db-${database.id}` });
    const later = restoredDatabaseManifests(project, { ...restoredDatabase, postgresVersion: 18 }, config, { ...source, serverName: `db-${database.id}-pg18` });
    assert.ok(later.ok);
    assert.equal(later.value.cluster.spec.imageName, config.postgresImages['18']);
    assert.deepEqual(later.value.cluster.spec.externalClusters?.[0]?.plugin?.parameters, { barmanObjectName: `db-${database.id}`, serverName: `db-${database.id}-pg18` });
});

test("the major a Cluster's data directory runs, from its status", () => {
    assert.deepEqual(liveClusterOf({ status: { pgDataImageInfo: { image: 'x', majorVersion: 17 } } }), { runningVersion: 17 });
});
