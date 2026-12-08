/**
 * Prints the manifests of one Database as YAML, for `kubectl apply` against a
 * dev cluster (infra/dev-cluster) or in a runbook. Not used by the operators
 * themselves.
 *
 *   npx tsx scripts/render-database.ts <project.json> <database.json> <config.json>
 *     [--restore-from <database id> [--target-time <RFC 3339>]]
 *     [--recover-from-cluster <lost cluster id> [--target-time <RFC 3339>]]
 *
 * With --restore-from, the Database starts as a copy of that Database at the
 * target time, or at the latest point its archive reaches without one
 * (docs/runbooks/restore-from-backup.md). The API does this itself for a
 * Database created with `restoreFrom`.
 *
 * With --recover-from-cluster, the Database is created again under its own
 * id from its archive in a lost cluster's folder of the backup bucket
 * (decision 235), as the Databases operator does for a server whose row
 * names another cluster; <config.json> is this cluster's, with its own
 * backup prefix.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import { databaseManifests, restoredDatabaseManifests } from '../src/databases/manifests.js';

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'restore-from': { type: 'string' }, 'recover-from-cluster': { type: 'string' }, 'target-time': { type: 'string' } },
});
const [projectPath, databasePath, configPath] = positionals;
const restoreFrom = values['restore-from'];
const recoverFrom = values['recover-from-cluster'];
const targetTime = values['target-time'];
if (
    projectPath === undefined ||
    databasePath === undefined ||
    configPath === undefined ||
    (restoreFrom === undefined && recoverFrom === undefined && targetTime !== undefined) ||
    (restoreFrom !== undefined && recoverFrom !== undefined)
) {
    console.error(
        'usage: render-database.ts <project.json> <database.json> <config.json> [--restore-from <id> | --recover-from-cluster <cluster id>] [--target-time <time>]',
    );
    process.exit(2);
}
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const [project, database, config] = [read(projectPath), read(databasePath), read(configPath)];

const result =
    recoverFrom !== undefined
        ? restoredDatabaseManifests(project, database, config, { database: { id: database.id, projectId: project.id }, clusterId: recoverFrom, targetTime })
        : restoreFrom === undefined
          ? databaseManifests(project, database, config)
          : // The source is in the same Project: its ObjectStore is read from this namespace.
            restoredDatabaseManifests(project, database, config, {
                database: { id: restoreFrom, projectId: project.id },
                targetTime,
            });
if (!result.ok) {
    console.error(JSON.stringify(result.error, null, 2));
    process.exit(1);
}
const { objectStore, origin, cluster, pooler, scheduledBackup } = result.value;
process.stdout.write(
    [objectStore, origin, cluster, pooler, scheduledBackup]
        .filter((m) => m !== undefined)
        .map((m) => stringify(m))
        .join('---\n'),
);
