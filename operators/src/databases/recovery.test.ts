import { test } from 'node:test';
import assert from 'node:assert/strict';
import { platformRows } from '@openupstream/sdk';
import { BARMAN_CLOUD_PLUGIN, type DatabaseConfig } from './manifests.js';
import { platformRecoveryManifests } from './recovery.js';

const config: DatabaseConfig = {
    postgresImages: { '17': 'postgres:17@sha256:'.padEnd(80, '0'), '18': 'postgres:18@sha256:'.padEnd(80, '0'), '19': 'postgres:19@sha256:'.padEnd(80, '0') },
    storageClass: 'topolvm-provisioner',
    backup: { bucket: 'openupstream-backups', prefix: 'new-cluster', credentialsSecret: 'backup-s3', retention: '30d', schedule: '0 0 3 * * *' },
};
const [{ project, database }] = platformRows('hetzner-fsn1') as [ReturnType<typeof platformRows>[number], ...unknown[]];
const name = `db-${database.id}`;
const namespace = `project-${project.id}`;

test('the Database keeps its id, reads the lost cluster’s folder and archives into its own', () => {
    const result = platformRecoveryManifests(project, database, config, { fromClusterId: 'lost-cluster', targetTime: '2026-11-29T13:47:00Z' });
    assert.ok(result.ok);
    const { cluster, objectStore, origin } = result.value;
    assert.equal(cluster.metadata.name, name);
    assert.deepEqual(cluster.spec.bootstrap, { recovery: { source: 'origin', recoveryTarget: { targetTime: '2026-11-29T13:47:00Z' } } });
    assert.deepEqual(cluster.spec.externalClusters, [
        { name: 'origin', plugin: { name: BARMAN_CLOUD_PLUGIN, parameters: { barmanObjectName: `${name}-origin`, serverName: name } } },
    ]);
    assert.equal(origin.metadata.name, `${name}-origin`);
    assert.equal(origin.metadata.namespace, namespace);
    assert.equal(origin.spec.configuration.destinationPath, `s3://openupstream-backups/lost-cluster/${namespace}`);
    assert.deepEqual(origin.spec.configuration.s3Credentials, objectStore.spec.configuration.s3Credentials);
    assert.equal(origin.spec.retentionPolicy, undefined, 'nothing is ever deleted from the lost cluster’s folder');
    assert.equal(objectStore.spec.retentionPolicy, '30d');
    assert.equal(objectStore.metadata.name, name);
    assert.equal(objectStore.spec.configuration.destinationPath, `s3://openupstream-backups/new-cluster/${namespace}`);
});

test('without a target time the whole archive is replayed', () => {
    const result = platformRecoveryManifests(project, database, config, { fromClusterId: 'lost-cluster' });
    assert.ok(result.ok);
    assert.deepEqual(result.value.cluster.spec.bootstrap, { recovery: { source: 'origin' } });
});

test('refused: the cluster’s own folder, an id that is none, a time without a zone', () => {
    const kinds = (fromClusterId: string, targetTime?: string) => {
        const result = platformRecoveryManifests(project, database, config, { fromClusterId, targetTime });
        return result.ok ? [] : result.error.map((error) => error.kind);
    };
    assert.deepEqual(kinds('new-cluster'), ['recover-from-own-archive']);
    assert.deepEqual(kinds('../other'), ['invalid-cluster-id']);
    assert.deepEqual(kinds('lost-cluster', '2026-11-29T13:47:00'), ['invalid-target-time']);
    assert.deepEqual(kinds('lost-cluster', '2026-02-30T13:47:00Z'), ['invalid-target-time']);
});
