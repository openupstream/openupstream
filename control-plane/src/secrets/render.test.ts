import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { ControlPlaneKube, SecretManifest } from '../kube.js';
import { err, ok } from '../result.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import type { KeyEncryptionKey } from './envelope.js';
import { definitionSecretManifest, registryAuthManifest, secretsPass, syncProjectSecrets } from './render.js';
import { deleteSecret, putSecret, sealProjectValue } from './store.js';
import { createService, deleteService, updateService } from '../services/store.js';
import { createJob } from '../jobs/store.js';
import { registryAuthName } from '../services/store.js';
import { sealNewAppPassword } from '../databases/credentials.js';
import { roleFor } from '../databases/roles.js';

let db: TestDatabase;
const kek: KeyEncryptionKey = { id: 'kek-1', key: randomBytes(32) };

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

async function createProject(): Promise<string> {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Acme') returning id`);
    // usr_a may open database roles in every Project here (databases/roles.ts asks for a Member with a role).
    await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'usr_a', 'a@example.test', 'owner')`, [
        account.rows[0]?.id,
    ]);
    const project = await db.pool.query<{ id: string }>(
        `insert into projects (account_id, name) values ($1, $2) returning id`,
        [account.rows[0]?.id, `p-${randomBytes(4).toString('hex')}`],
    );
    const id = project.rows[0]?.id;
    assert.ok(id);
    return id;
}

/** Records applied Secrets by namespace and name; `failing` namespaces answer an error, `missing` ones have no namespace. */
const fakeKube = (failing: readonly string[] = [], missing: readonly string[] = []) => {
    const applied = new Map<string, SecretManifest>();
    const kube: ControlPlaneKube = {
        readCluster: async () => ok(undefined),
        readRecoveryWindow: async () => ok(undefined),
        storageCapacity: async () => ok(undefined),
        volumeNodes: async () => ok([]),
        nodeFree: async () => ok(undefined),
        readAllocation: async () => ok({ nodes: [], pods: [] }),
        podsResizing: async () => ok(0),
        growVolumes: async () => ok([]),
        readDeployment: async () => ok(undefined),
        readCronJob: async () => ok(undefined),
        createJob: async () => err('not in this test'),
        listJobs: async () => ok([]),
        deleteJob: async () => ok('not-found'),
        listPods: async () => ok([]),
        listPodTimes: async () => ok([]),
        listPodEvents: async () => ok([]),
        nodeSite: async () => ok(undefined),
        listNodes: async () => ok([]),
        podLog: async () => err('not in this test'),
        remove: async () => ok(undefined),
        applySecret: async (secret) => {
            if (failing.includes(secret.metadata.namespace)) {
                return err('forbidden');
            }
            if (missing.includes(secret.metadata.namespace)) {
                return ok('no-namespace');
            }
            applied.set(`${secret.metadata.namespace}/${secret.metadata.name}`, secret);
            return ok('applied');
        },
    };
    return { kube, applied };
};

test("a definition's manifest holds the values it names, base64 encoded, in the Project's namespace", () => {
    const secret = definitionSecretManifest('11111111-1111-4111-8111-111111111111', 'svc-x-env', ['A', 'GONE'], new Map([['A', 'ä b'], ['OTHER', 'no']]));
    assert.equal(secret.metadata.name, 'svc-x-env');
    assert.equal(secret.metadata.namespace, 'project-11111111-1111-4111-8111-111111111111');
    assert.deepEqual(secret.data, { A: Buffer.from('ä b').toString('base64') });
});

test('a pass writes every live Project that had Secrets or has a Service, not a deleted one, and goes on past a failure', async () => {
    const [withValues, failing, deleted, without, untouched] = [await createProject(), await createProject(), await createProject(), await createProject(), await createProject()];
    for (const projectId of [withValues, failing, deleted]) {
        assert.ok((await putSecret(db.pool, kek, projectId, { name: 'TOKEN', value: `v-${projectId}` })).ok);
    }
    await db.pool.query('update projects set deleted_at = now() where id = $1', [deleted]);
    // A Service alone is enough: its registry credentials Secret is named by its pods.
    await db.pool.query(
        `insert into services (project_id, name, image, image_digest, memory_mb, cpu_millicores, port)
         values ($1, 'web', 'nginx', $2, 128, 100, 80)`,
        [without, `sha256:${'0'.repeat(64)}`],
    );

    const logs: Record<string, unknown>[] = [];
    const { kube, applied } = fakeKube([`project-${failing}`]);
    await secretsPass({ pool: db.pool, kube, kek, log: (entry) => logs.push(entry) });

    assert.ok(applied.has(`project-${withValues}/project-registry-auth`));
    assert.ok(applied.has(`project-${without}/project-registry-auth`));
    assert.ok(!applied.has(`project-${deleted}/project-registry-auth`));
    assert.ok(!applied.has(`project-${untouched}/project-registry-auth`));
    // No Kubernetes Secret holds all of a Project's values any more (decision 170).
    assert.ok([...applied.keys()].every((key) => !key.endsWith('/project-secrets')));
    assert.deepEqual(logs.find((entry) => entry['msg'] === 'cannot write the Secrets of a Project'), {
        msg: 'cannot write the Secrets of a Project',
        projectId: failing,
        error: 'forbidden',
    });
    assert.equal(logs.at(-1)?.['failed'], 1);
});

test("the registry credentials Secret has an entry per Service's repository, as kubelet reads it", async () => {
    const projectId = await createProject();
    const serviceId = '22222222-2222-4222-8222-222222222222';
    const sealed = await sealProjectValue(db.pool, kek, projectId, registryAuthName(serviceId), JSON.stringify({ username: 'ci', password: 'pw' }));
    assert.ok(sealed.ok);
    await db.pool.query(
        `insert into services (id, project_id, name, image, image_digest, memory_mb, cpu_millicores, port, registry_auth)
         values ($1, $2, 'api', 'ghcr.io/acme/api:v1', $3, 256, 250, 8080, $4)`,
        [serviceId, projectId, `sha256:${'a'.repeat(64)}`, sealed.value],
    );
    const { kube, applied } = fakeKube();
    assert.deepEqual(await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId), { ok: true, value: 'applied' });
    const secret = applied.get(`project-${projectId}/project-registry-auth`);
    assert.equal(secret?.type, 'kubernetes.io/dockerconfigjson');
    const config = JSON.parse(Buffer.from(secret?.data['.dockerconfigjson'] ?? '', 'base64').toString('utf8')) as unknown;
    assert.deepEqual(config, {
        auths: { 'ghcr.io/acme/api': { username: 'ci', password: 'pw', auth: Buffer.from('ci:pw').toString('base64') } },
    });
    assert.deepEqual(registryAuthManifest(projectId, new Map()).data, {
        '.dockerconfigjson': Buffer.from('{"auths":{}}').toString('base64'),
    });
});

test('before the Project has a namespace nothing is written, and a failed write is an error', async () => {
    const projectId = await createProject();
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '1' })).ok);
    const missing = fakeKube([], [`project-${projectId}`]);
    assert.deepEqual(await syncProjectSecrets({ pool: db.pool, kube: missing.kube, kek }, projectId), { ok: true, value: 'no-namespace' });
    assert.equal(missing.applied.size, 0);
    assert.equal((await syncProjectSecrets({ pool: db.pool, kube: fakeKube([`project-${projectId}`]).kube, kek }, projectId)).ok, false);
});

test("a pass writes each role's Secret of the Project's live Databases, as CloudNativePG reads it (decision 126)", async () => {
    const projectId = await createProject();
    const databases = await db.pool.query<{ id: string }>(
        `insert into databases (project_id, name, home_site, memory_mb, storage_gb) values ($1, 'main', 'hetzner-fsn1', 256, 1), ($1, 'gone', 'hetzner-fsn1', 256, 1) returning id`,
        [projectId],
    );
    const [live, gone] = databases.rows.map((row) => ({ id: row.id, projectId })) as [{ id: string; projectId: string }, { id: string; projectId: string }];
    const role = await roleFor(db.pool, kek, live, { subject: 'usr_a' }, 'write');
    assert.ok(role.ok);
    const goneRole = await roleFor(db.pool, kek, gone, { subject: 'usr_a' }, 'read');
    assert.ok(goneRole.ok);
    await db.pool.query('update databases set deleted_at = now() where id = $1', [gone.id]);
    const { kube, applied } = fakeKube();
    await secretsPass({ pool: db.pool, kube, kek, log: () => undefined });
    const secret = applied.get(`project-${projectId}/pg-role-${role.value.id}`);
    assert.equal(secret?.type, 'kubernetes.io/basic-auth');
    assert.deepEqual(secret?.data, {
        username: Buffer.from(role.value.name).toString('base64'),
        password: Buffer.from(role.value.password).toString('base64'),
    });
    assert.equal(applied.get(`project-${projectId}/pg-role-${goneRole.value.id}`), undefined);
});

test("a pass writes the app user's password and verifier of each live Database that has one of ours (decision 156)", async () => {
    const projectId = await createProject();
    const databases = await db.pool.query<{ id: string }>(
        `insert into databases (project_id, name, home_site, memory_mb, storage_gb)
         values ($1, 'main', 'hetzner-fsn1', 256, 1), ($1, 'before', 'hetzner-fsn1', 256, 1), ($1, 'gone', 'hetzner-fsn1', 256, 1) returning id`,
        [projectId],
    );
    const [main, before, gone] = databases.rows.map((row) => ({ id: row.id, projectId })) as [{ id: string; projectId: string }, { id: string; projectId: string }, { id: string; projectId: string }];
    const givePassword = async (database: { id: string; projectId: string }) => {
        const sealed = await sealNewAppPassword(db.pool, kek, database);
        assert.ok(sealed.ok);
        await db.pool.query('update databases set app_password = $2 where id = $1', [database.id, sealed.value]);
    };
    await givePassword(main);
    await givePassword(gone);
    await db.pool.query('update databases set deleted_at = now() where id = $1', [gone.id]);
    const first = fakeKube();
    await secretsPass({ pool: db.pool, kube: first.kube, kek, log: () => undefined });
    const decoded = (secret: SecretManifest | undefined) => Buffer.from(secret?.data['password'] ?? '', 'base64').toString('utf8');
    const password = decoded(first.applied.get(`project-${projectId}/db-${main.id}-app`));
    assert.match(password, /^[A-Za-z0-9_-]{32}$/);
    const verifier = decoded(first.applied.get(`project-${projectId}/db-${main.id}-app-scram`));
    assert.match(verifier, /^SCRAM-SHA-256\$4096:/);
    assert.equal(first.applied.get(`project-${projectId}/db-${before.id}-app`), undefined, "a Database from before keeps CloudNativePG's own Secret");
    assert.equal(first.applied.get(`project-${projectId}/db-${gone.id}-app`), undefined);

    // Every render gives the same two: a new verifier would make PgBouncer fail its next login.
    const second = fakeKube();
    await secretsPass({ pool: db.pool, kube: second.kube, kek, log: () => undefined });
    assert.equal(decoded(second.applied.get(`project-${projectId}/db-${main.id}-app`)), password);
    assert.equal(decoded(second.applied.get(`project-${projectId}/db-${main.id}-app-scram`)), verifier);
});

const serviceRecord = (id: string, name: string, secrets: readonly string[]) => ({
    id,
    name,
    image: 'ghcr.io/acme/api:v1',
    imageDigest: `sha256:${'0'.repeat(64)}`,
    replicas: 1,
    memoryMb: 256,
    cpuMillicores: 250,
    port: null,
    homeSite: null,
    registryAuth: null,
    secrets,
});

test('each Service and Job gets a Kubernetes Secret with the values it names and no others; one that names none gets none (decision 170)', async () => {
    const projectId = await createProject();
    for (const [name, value] of [['API_KEY', 'a'], ['SITE_LOGINS', 'b'], ['UNUSED', 'c']] as const) {
        assert.ok((await putSecret(db.pool, kek, projectId, { name, value })).ok);
    }
    const [api, scraper, plain, job] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000004'];
    assert.ok((await createService(db.pool, projectId, serviceRecord(api, 'api', ['API_KEY']))).ok);
    assert.ok((await createService(db.pool, projectId, serviceRecord(scraper, 'scraper', ['SITE_LOGINS', 'API_KEY']))).ok);
    assert.ok((await createService(db.pool, projectId, serviceRecord(plain, 'plain', []))).ok);
    assert.ok(
        (
            await createJob(db.pool, projectId, {
                id: job,
                name: 'nightly',
                image: 'ghcr.io/acme/api:v1',
                imageDigest: `sha256:${'0'.repeat(64)}`,
                command: null,
                args: null,
                memoryMb: 256,
                cpuMillicores: 250,
                timeoutSeconds: 60,
                schedule: null,
                timeZone: null,
                homeSite: null,
                registryAuth: null,
                secrets: ['SITE_LOGINS'],
            })
        ).ok,
    );
    const { kube, applied } = fakeKube();
    assert.deepEqual(await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId), ok('applied'));
    const decoded = (name: string) => {
        const secret = applied.get(`project-${projectId}/${name}`);
        return secret === undefined ? undefined : Object.fromEntries(Object.entries(secret.data).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')]));
    };
    assert.deepEqual(decoded(`svc-${api}-env`), { API_KEY: 'a' });
    assert.deepEqual(decoded(`svc-${scraper}-env`), { SITE_LOGINS: 'b', API_KEY: 'a' });
    assert.deepEqual(decoded(`job-${job}-env`), { SITE_LOGINS: 'b' });
    assert.equal(decoded(`svc-${plain}-env`), undefined);
});

test('changing a Secret moves the version of the Services that name it, after their values are written, and of no other', async () => {
    const projectId = await createProject();
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '1' })).ok);
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'B', value: '1' })).ok);
    const [readsA, readsB] = ['bbbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
    assert.ok((await createService(db.pool, projectId, serviceRecord(readsA, 'reads-a', ['A']))).ok);
    assert.ok((await createService(db.pool, projectId, serviceRecord(readsB, 'reads-b', ['B']))).ok);
    const versions = async () => {
        const { rows } = await db.pool.query<{ id: string; env_version: string | null }>('select id, env_version from services where project_id = $1', [projectId]);
        return Object.fromEntries(rows.map((row) => [row.id, row.env_version]));
    };
    const created = await versions();
    assert.ok(created[readsA], 'known from creation on, so the first write does not roll the new Service again');
    const { kube } = fakeKube();
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.deepEqual(await versions(), created);

    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '2' })).ok);
    assert.deepEqual(await versions(), created, 'not before the write');
    // A failed write records nothing.
    assert.ok(!(await syncProjectSecrets({ pool: db.pool, kube: fakeKube([`project-${projectId}`]).kube, kek }, projectId)).ok);
    assert.deepEqual(await versions(), created);
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    const after = await versions();
    assert.notEqual(after[readsA], created[readsA]);
    assert.equal(after[readsB], created[readsB]);

    // The list is part of it too.
    assert.ok((await updateService(db.pool, projectId, readsB, { secrets: ['B', 'A'] })).ok);
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.notEqual((await versions())[readsB], after[readsB]);
});

test("a deleted Service's Kubernetes Secret, and that of one that names no Secret any more, is deleted, and tried again after a failure", async () => {
    const projectId = await createProject();
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '1' })).ok);
    const [gone, emptied, back] = ['cccccccc-0000-4000-8000-000000000001', 'cccccccc-0000-4000-8000-000000000002', 'cccccccc-0000-4000-8000-000000000003'];
    for (const [id, name] of [[gone, 'gone'], [emptied, 'emptied'], [back, 'back']] as const) {
        assert.ok((await createService(db.pool, projectId, serviceRecord(id, name, ['A']))).ok);
    }
    const removed: string[] = [];
    let failing = true;
    const base = fakeKube();
    const kube: ControlPlaneKube = {
        ...base.kube,
        remove: async (ref) => {
            // Not what this is about: the Secret of before decision 170, deleted with every write.
            if (ref.name === 'project-secrets') {
                return ok(undefined);
            }
            if (failing) {
                return err('connection refused');
            }
            removed.push(`${ref.kind} ${ref.namespace}/${ref.name}`);
            return ok(undefined);
        },
    };
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);

    assert.equal(await deleteService(db.pool, projectId, gone), 'deleted');
    assert.ok((await updateService(db.pool, projectId, emptied, { secrets: [] })).ok);
    // Emptied and named again before the pass: its Secret stays.
    assert.ok((await updateService(db.pool, projectId, back, { secrets: [] })).ok);
    assert.ok((await updateService(db.pool, projectId, back, { secrets: ['A'] })).ok);

    assert.ok(!(await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.deepEqual(removed, []);
    failing = false;
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.deepEqual(removed, [`Secret project-${projectId}/svc-${gone}-env`, `Secret project-${projectId}/svc-${emptied}-env`]);
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.equal(removed.length, 2, 'once');
});

test('a write that read a definition before it stopped naming Secrets queues the Kubernetes Secret it put back; a first Secret has its version at once', async () => {
    const projectId = await createProject();
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '1' })).ok);
    const id = 'dddddddd-0000-4000-8000-000000000001';
    assert.ok((await createService(db.pool, projectId, serviceRecord(id, 'api', ['A']))).ok);
    const removed: string[] = [];
    const base = fakeKube();
    const remove: ControlPlaneKube['remove'] = async (ref) => {
        if (ref.name !== 'project-secrets') {
            removed.push(ref.name);
        }
        return ok(undefined);
    };
    const kube: ControlPlaneKube = {
        ...base.kube,
        // The definition changes while the write is on its way, and the write the change starts finishes first.
        applySecret: async (secret) => {
            if (secret.metadata.name === `svc-${id}-env` && removed.length === 0) {
                assert.ok((await updateService(db.pool, projectId, id, { secrets: [] })).ok);
                assert.ok((await syncProjectSecrets({ pool: db.pool, kube: { ...base.kube, remove }, kek }, projectId)).ok);
            }
            return base.kube.applySecret(secret);
        },
        remove,
    };
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.deepEqual(removed, [`svc-${id}-env`, `svc-${id}-env`], 'removed by the newer write, put back by the older one, and removed again');
    assert.equal((await db.pool.query('select 1 from env_secret_removals where project_id = $1', [projectId])).rowCount, 0);

    const version = async () => (await db.pool.query<{ env_version: string }>('select env_version from services where id = $1', [id])).rows[0]?.env_version;
    const none = await version();
    assert.ok((await updateService(db.pool, projectId, id, { secrets: ['A'] })).ok);
    const first = await version();
    assert.notEqual(first, none, 'with the template change, so the Service rolls once');
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube: fakeKube().kube, kek }, projectId)).ok);
    assert.equal(await version(), first);
});

test("a pass removes a queued Kubernetes Secret of a Project that has nothing else, such as the project-secrets every Project had", async () => {
    const projectId = await createProject();
    await db.pool.query(`insert into env_secret_removals (project_id, name) values ($1, 'project-secrets')`, [projectId]);
    const removed: string[] = [];
    const kube: ControlPlaneKube = {
        ...fakeKube().kube,
        remove: async (ref) => {
            removed.push(`${ref.namespace}/${ref.name}`);
            return ok(undefined);
        },
    };
    await secretsPass({ pool: db.pool, kube, kek, log: () => undefined });
    assert.ok(removed.includes(`project-${projectId}/project-secrets`));
    assert.equal((await db.pool.query('select 1 from env_secret_removals where project_id = $1', [projectId])).rowCount, 0);
});

test("every write deletes project-secrets, which a replica of the release before may have written again", async () => {
    const projectId = await createProject();
    assert.ok((await putSecret(db.pool, kek, projectId, { name: 'A', value: '1' })).ok);
    const removed: string[] = [];
    const kube: ControlPlaneKube = {
        ...fakeKube().kube,
        remove: async (ref) => {
            removed.push(`${ref.namespace}/${ref.name}`);
            return ok(undefined);
        },
    };
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek }, projectId)).ok);
    assert.deepEqual(removed, [`project-${projectId}/project-secrets`, `project-${projectId}/project-secrets`]);
});
