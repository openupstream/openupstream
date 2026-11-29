/**
 * Prints the manifests that create the platform Project's Databases again
 * under their own ids, from the archive of a lost cluster
 * (docs/runbooks/recover-control-plane.md):
 *
 *   npx tsx scripts/render-platform-recovery.ts <config.json> --home-site <site>
 *     --from-cluster <lost cluster id> [--target-time <RFC 3339>] [--billing]
 *
 * <config.json> is this cluster's DatabaseConfig, whose backup prefix is its
 * own cluster id; --home-site is the default Site, as at the install.
 * --billing adds the billing service's Database, which an installation
 * with BILLING_CALLERS set has (decision 79).
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PLATFORM, platformRows } from '@openupstream/sdk';
import { stringify } from 'yaml';
import { platformRecoveryManifests } from '../src/databases/recovery.js';

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'home-site': { type: 'string' }, 'from-cluster': { type: 'string' }, 'target-time': { type: 'string' }, billing: { type: 'boolean' } },
});
const [configPath] = positionals;
const homeSite = values['home-site'];
const fromClusterId = values['from-cluster'];
if (configPath === undefined || homeSite === undefined || fromClusterId === undefined) {
    console.error('usage: render-platform-recovery.ts <config.json> --home-site <site> --from-cluster <lost cluster id> [--target-time <time>] [--billing]');
    process.exit(2);
}
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const rows = [
    ...platformRows(homeSite),
    ...(values.billing === true ? [{ project: PLATFORM.project, database: { ...PLATFORM.billingDatabase, homeSite } }] : []),
];
const rendered = rows.map(({ project, database }) =>
    platformRecoveryManifests(project, database, config, { fromClusterId, targetTime: values['target-time'] }),
);
const failed = rendered.flatMap((result) => (result.ok ? [] : result.error));
if (failed.length > 0) {
    console.error(JSON.stringify(failed, null, 2));
    process.exit(1);
}
process.stdout.write(
    rendered
        .flatMap((result) => (result.ok ? [result.value.objectStore, result.value.origin, result.value.cluster, result.value.pooler, result.value.scheduledBackup] : []))
        .map((manifest) => stringify(manifest))
        .join('---\n'),
);
