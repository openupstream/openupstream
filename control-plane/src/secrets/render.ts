/**
 * Renders a Project's Secrets into the Kubernetes Secret its Services and
 * Jobs read with `envFrom` (ARCHITECTURE.md, "Secrets"; decision 91), and
 * their registry credentials into the one they pull with. The
 * control plane does this itself, since it alone holds the key-encryption
 * key: no decrypted value ever crosses the internal API.
 *
 * `syncProjectSecrets` writes one Project's Secret; the API calls it after
 * every change, so a new value reaches the cluster at once. `secretsPass`
 * writes every Project's, every interval, so a change whose write failed,
 * or that came before the Project had a namespace, arrives within one pass.
 */
import { PROJECT_REGISTRY_AUTH, type RegistryAuth, databaseRoleSecret, functionEnvSecret, jobEnvSecret, projectNamespace, serviceEnvSecret } from '@openupstream/sdk';
import type pg from 'pg';
import { envVersionSql } from '../environment/version.js';
import type { ControlPlaneKube, SecretManifest } from '../kube.js';
import { type Result, err, ok } from '../result.js';
import { appSecretManifests, projectAppCredentials } from '../databases/credentials.js';
import { adminSecretManifest, projectAdminCredentials } from '../databases/cleanup.js';
import { projectDefinitionRoles, repairDefinitionRoles } from '../databases/definition-roles.js';
import { endDroppedOwnerSessions, projectRoles, recentlyDroppedRoles, roleSecretManifest } from '../databases/roles.js';
import { jobRegistryAuthName } from '../jobs/store.js';
import { credentialKey, parseImageReference } from '../registry.js';
import { registryAuthName } from '../services/store.js';
import type { KeyEncryptionKey } from './envelope.js';
import { openProjectValue, readSecretValues } from './store.js';

export interface SecretsDeps {
    readonly pool: pg.Pool;
    readonly kube: ControlPlaneKube;
    readonly kek: KeyEncryptionKey;
    readonly log: (entry: Record<string, unknown>) => void;
}

const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

const secretManifest = (projectId: string, name: string, type: string, data: Record<string, string>): SecretManifest => ({
    apiVersion: 'v1',
    kind: 'Secret',
    type,
    metadata: {
        name,
        namespace: projectNamespace(projectId),
        labels: { 'openupstream.io/project-id': projectId, 'app.kubernetes.io/managed-by': 'openupstream-control-plane' },
    },
    data,
});

/**
 * A Service's or Job's own Kubernetes Secret (decision 170): the values of
 * the Secrets its definition names, and no others. A name the Project has
 * no Secret for is left out, which the API prevents and only a list from
 * before its checks can hold.
 */
export const definitionSecretManifest = (projectId: string, name: string, names: readonly string[], values: ReadonlyMap<string, string>): SecretManifest =>
    secretManifest(
        projectId,
        name,
        'Opaque',
        Object.fromEntries(names.flatMap((secret) => (values.has(secret) ? [[secret, base64(values.get(secret) as string)]] : []))),
    );

interface Definition {
    kind: 'service' | 'job' | 'function';
    id: string;
    secret_names: string[];
    version: string;
    env_version: string | null;
}

/** Each kind of definition's table and the name of its Kubernetes Secret. */
const DEFINITION_TABLE = { service: 'services', job: 'jobs', function: 'functions' } as const;
const envSecretOf = (definition: Pick<Definition, 'kind' | 'id'>): string =>
    definition.kind === 'service' ? serviceEnvSecret(definition) : definition.kind === 'job' ? jobEnvSecret(definition) : functionEnvSecret(definition);

/**
 * Every Service, Job and Function of the Project with the Secrets it names
 * and their version: the names and each one's update time, no values. It
 * changes when the list or one of its Secrets does, and with it a Service
 * rolls and the Functions operator reads the Function's values again.
 */
const definitionsOf = async (pool: pg.Pool, projectId: string): Promise<Definition[]> => {
    const version = (t: string) => envVersionSql(`${t}.project_id`, `${t}.secret_names`);
    const { rows } = await pool.query<Definition>(
        `select 'service' as kind, s.id, s.secret_names, ${version('s')} as version, s.env_version from services s where s.project_id = $1
         union all
         select 'job' as kind, j.id, j.secret_names, ${version('j')} as version, j.env_version from jobs j where j.project_id = $1
         union all
         select 'function' as kind, f.id, f.secret_names, ${version('f')} as version, f.env_version from functions f where f.project_id = $1`,
        [projectId],
    );
    return rows;
};

/**
 * Writes each definition's Kubernetes Secret with the values it names, and
 * only then records the version, so a Service never rolls before its values
 * are there. A definition that names none gets none. Then deletes the
 * Kubernetes Secrets queued for removal: those of deleted Services and Jobs
 * and of ones that stopped naming any Secret.
 */
async function syncDefinitionSecrets(
    deps: Pick<SecretsDeps, 'pool' | 'kube'>,
    projectId: string,
    definitions: readonly Definition[],
    values: ReadonlyMap<string, string>,
): Promise<Result<'applied' | 'no-namespace', string>> {
    for (const definition of definitions) {
        const name = envSecretOf(definition);
        if (definition.secret_names.length > 0) {
            const written = await deps.kube.applySecret(definitionSecretManifest(projectId, name, definition.secret_names, values));
            if (!written.ok || written.value === 'no-namespace') {
                return written;
            }
            // Named again after a removal was queued: it stays. And the other way: a definition that was deleted or
            // stopped naming Secrets since this write read it had its Kubernetes Secret removed already, and this
            // write put it back, so it is queued again.
            const table = DEFINITION_TABLE[definition.kind];
            await deps.pool.query(
                `with named as (select 1 from ${table} where id = $3 and cardinality(secret_names) > 0),
                      kept as (delete from env_secret_removals where project_id = $1 and name = $2 and exists (select 1 from named))
                 insert into env_secret_removals (project_id, name) select $1, $2 where not exists (select 1 from named) on conflict do nothing`,
                [projectId, name, definition.id],
            );
        }
        if (definition.env_version !== definition.version) {
            await deps.pool.query(`update ${DEFINITION_TABLE[definition.kind]} set env_version = $2 where id = $1`, [definition.id, definition.version]);
        }
    }
    const removals = await deps.pool.query<{ name: string }>('select name from env_secret_removals where project_id = $1 order by name', [projectId]);
    for (const { name } of removals.rows) {
        const removed = await deps.kube.remove({ apiVersion: 'v1', kind: 'Secret', namespace: projectNamespace(projectId), name });
        if (!removed.ok) {
            return removed;
        }
        await deps.pool.query('delete from env_secret_removals where project_id = $1 and name = $2', [projectId, name]);
    }
    return ok('applied');
}

/**
 * The Project's registry credentials as kubelet reads them: one entry per
 * Service's repository (`ghcr.io/acme/api`), which kubelet matches against
 * the image it pulls. Empty when no Service has any.
 */
export const registryAuthManifest = (projectId: string, credentials: ReadonlyMap<string, RegistryAuth>): SecretManifest =>
    secretManifest(projectId, PROJECT_REGISTRY_AUTH, 'kubernetes.io/dockerconfigjson', {
        '.dockerconfigjson': base64(
            JSON.stringify({
                auths: Object.fromEntries(
                    [...credentials].map(([key, { username, password }]) => [
                        key,
                        { username, password, auth: base64(`${username}:${password}`) },
                    ]),
                ),
            }),
        ),
    });

/** Every Service's and Job's registry credentials, opened, by the key kubelet matches. */
async function registryCredentials(
    deps: Pick<SecretsDeps, 'pool' | 'kek'>,
    projectId: string,
): Promise<Result<ReadonlyMap<string, RegistryAuth>, string>> {
    const { rows } = await deps.pool.query<{ kind: 'Service' | 'Job'; id: string; image: string; registry_auth: Buffer }>(
        `select 'Service' as kind, id, image, registry_auth, created_at from services where project_id = $1 and registry_auth is not null
         union all
         select 'Job' as kind, id, image, registry_auth, created_at from jobs where project_id = $1 and registry_auth is not null
         order by created_at, id`,
        [projectId],
    );
    const credentials = new Map<string, RegistryAuth>();
    for (const row of rows) {
        const image = parseImageReference(row.image);
        const name = row.kind === 'Service' ? registryAuthName(row.id) : jobRegistryAuthName(row.id);
        const opened = await openProjectValue(deps.pool, deps.kek, projectId, name, row.registry_auth);
        if (!opened.ok) {
            return err(`cannot open the registry credentials of ${row.kind} ${row.id}: ${opened.error.kind}`);
        }
        if (image.ok) {
            credentials.set(credentialKey(image.value), JSON.parse(opened.value) as RegistryAuth);
        }
    }
    return ok(credentials);
}

/**
 * Writes the Project's registry credentials (an empty Secret when it has
 * none), each Service's and Job's Secret with the values it names
 * (decision 170), the `app` user's two of each Database (decision 156)
 * and one per role of its Databases (decision 126).
 * `no-namespace` until an operator has created the Project's namespace.
 */
export async function syncProjectSecrets(
    deps: Pick<SecretsDeps, 'pool' | 'kube' | 'kek'>,
    projectId: string,
): Promise<Result<'applied' | 'no-namespace', string>> {
    // Read before the values: a change in between leaves an older version recorded, so the next pass writes again.
    const definitions = await definitionsOf(deps.pool, projectId);
    const values = await readSecretValues(deps.pool, deps.kek, projectId);
    if (!values.ok) {
        return err(`cannot read the Secrets: ${values.error.kind}`);
    }
    const credentials = await registryCredentials(deps, projectId);
    if (!credentials.ok) {
        return credentials;
    }
    const registry = await deps.kube.applySecret(registryAuthManifest(projectId, credentials.value));
    if (!registry.ok || registry.value === 'no-namespace') {
        return registry;
    }
    const own = await syncDefinitionSecrets(deps, projectId, definitions, values.value);
    if (!own.ok || own.value === 'no-namespace') {
        return own;
    }
    // A password that cannot be opened is reported at the end: the roles' Secrets do not wait for it.
    const apps = await projectAppCredentials(deps.pool, deps.kek, projectId);
    for (const manifest of (apps.ok ? apps.value : []).flatMap((credentials) => appSecretManifests(projectId, credentials))) {
        const written = await deps.kube.applySecret(manifest);
        if (!written.ok) {
            return written;
        }
    }
    // `oup_admin`'s password in each Database that has the cleanup function (decision 173).
    const admins = await projectAdminCredentials(deps.pool, deps.kek, projectId);
    if (!admins.ok) {
        return err(`cannot read the Databases' admin passwords: ${admins.error.kind}`);
    }
    for (const credentials of admins.value) {
        const written = await deps.kube.applySecret(adminSecretManifest(projectId, credentials));
        if (!written.ok) {
            return written;
        }
    }
    const roles = await projectRoles(deps.pool, deps.kek, projectId);
    if (!roles.ok) {
        return err(`cannot read the Database roles: ${roles.error.kind}`);
    }
    // And the roles of the Services and Jobs that name a Database (decision 173): CloudNativePG reads a role's
    // password from its Secret, and so do the definition's pods.
    const repaired = await repairDefinitionRoles(deps.pool, deps.kek, projectId);
    if (!repaired.ok) {
        return err(`cannot make the Services' and Jobs' Database roles: ${repaired.error.kind}`);
    }
    const ofDefinitions = await projectDefinitionRoles(deps.pool, deps.kek, projectId);
    if (!ofDefinitions.ok) {
        return err(`cannot read the Services' and Jobs' Database roles: ${ofDefinitions.error.kind}`);
    }
    for (const role of [...roles.value, ...ofDefinitions.value]) {
        const written = await deps.kube.applySecret(roleSecretManifest(projectId, role));
        if (!written.ok) {
            return written;
        }
    }
    // A role taken from a removed Member (decision 143): its password goes, again after the removal's own delete.
    for (const role of await recentlyDroppedRoles(deps.pool, projectId)) {
        const deleted = await deps.kube.remove({ apiVersion: 'v1', kind: 'Secret', namespace: projectNamespace(projectId), name: databaseRoleSecret(role) });
        if (!deleted.ok) {
            return deleted;
        }
    }
    // And its open `owner` session, if the removal's own attempt failed.
    const ended = await endDroppedOwnerSessions(deps.pool, deps.kube, projectId);
    if (!ended.ok) {
        return ended;
    }
    return apps.ok ? registry : err(`cannot read the Databases' app passwords: ${apps.error.kind}`);
}

/**
 * One pass over every live Project that has ever had a Secret or registry
 * credentials (it has a data key), has a Service or Job, whose pods wait
 * for their Secrets to exist, or has a Kubernetes Secret still to remove. A Project whose write fails is logged; the
 * others go on.
 */
export async function secretsPass(deps: SecretsDeps): Promise<void> {
    const projects = await deps.pool.query<{ id: string }>(
        `select p.id from projects p
         where p.deleted_at is null
           and (exists (select 1 from project_data_keys k where k.project_id = p.id)
                or exists (select 1 from services s where s.project_id = p.id)
                or exists (select 1 from jobs j where j.project_id = p.id)
                or exists (select 1 from functions f where f.project_id = p.id)
                or exists (select 1 from env_secret_removals r where r.project_id = p.id))
         order by p.id`,
    );
    const outcomes = await Promise.all(
        projects.rows.map(async ({ id }) => ({ projectId: id, result: await syncProjectSecrets(deps, id) })),
    );
    const failed = outcomes.flatMap(({ projectId, result }) => (result.ok ? [] : [{ projectId, error: result.error }]));
    for (const failure of failed) {
        deps.log({ msg: 'cannot write the Secrets of a Project', ...failure });
    }
    deps.log({
        msg: 'secrets pass done',
        projects: outcomes.length,
        waitingForNamespace: outcomes.filter(({ result }) => result.ok && result.value === 'no-namespace').length,
        failed: failed.length,
    });
}
