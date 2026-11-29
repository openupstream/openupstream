import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Secret } from '@openupstream/sdk';
import { desiredDatabases, desiredEnvironment, environmentChange, parseEnvFile, parseNamedDatabase, removedNames } from './environment.js';
import { planJobDeploy } from './jobs.js';
import { formatSecrets, secretSetMessage } from './secrets.js';
import { planServiceDeploy, waitUntilRunning } from './services.js';

const has = { secrets: ['API_KEY', 'DB_PASSWORD'], variables: { LOG_LEVEL: 'info', BASE_URL: 'https://x' }, databases: [{ name: 'main', access: 'own' as const }] };

test('without a flag both lists stay as they are', () => {
    assert.deepEqual(desiredEnvironment(has, {}, []), { ok: true, value: {} });
    assert.deepEqual(desiredEnvironment(undefined, { secret: [], env: [] }, []), { ok: true, value: {} });
});

test('--secret, --env and --env-file state the whole list; a flag wins over a file, a later file over an earlier', () => {
    const desired = desiredEnvironment(
        has,
        { secret: ['API_KEY', 'API_KEY', 'NEW'], env: ['LOG_LEVEL=debug', 'EMPTY=', 'URL=a=b'] },
        [
            { path: 'a.env', text: 'LOG_LEVEL=warn\nFROM_A=1\n' },
            { path: 'b.env', text: 'FROM_A=2' },
        ],
    );
    assert.deepEqual(desired, { ok: true, value: { secrets: ['API_KEY', 'NEW'], variables: { LOG_LEVEL: 'debug', FROM_A: '2', EMPTY: '', URL: 'a=b' } } });
    assert.deepEqual(desiredEnvironment(has, { 'no-secrets': true, 'no-env': true }, []), { ok: true, value: { secrets: [], variables: {} } });
});

test('--add-secret, --remove-secret, --set-env and --unset-env change one entry and keep the rest', () => {
    const desired = desiredEnvironment(has, { 'add-secret': ['NEW', 'API_KEY'], 'remove-secret': ['DB_PASSWORD'], 'set-env': ['LOG_LEVEL=debug', 'ADDED=1'], 'unset-env': ['BASE_URL'] }, []);
    assert.deepEqual(desired, { ok: true, value: { secrets: ['API_KEY', 'NEW'], variables: { LOG_LEVEL: 'debug', ADDED: '1' } } });
    // A new Service starts from nothing.
    assert.deepEqual(desiredEnvironment(undefined, { 'add-secret': ['A'], 'set-env': ['X=1'] }, []), { ok: true, value: { secrets: ['A'], variables: { X: '1' } } });
    // One kind of list alone leaves the other.
    assert.deepEqual(desiredEnvironment(has, { 'add-secret': ['NEW'] }, []), { ok: true, value: { secrets: ['API_KEY', 'DB_PASSWORD', 'NEW'] } });
});

test('what cannot be meant is refused', () => {
    const refused = (flags: Parameters<typeof desiredEnvironment>[1], files: Parameters<typeof desiredEnvironment>[2] = []) => {
        const result = desiredEnvironment(has, flags, files);
        return result.ok ? undefined : result.error;
    };
    assert.match(refused({ secret: ['A'], 'no-secrets': true }) ?? '', /exclude/);
    assert.match(refused({ env: ['A=1'], 'no-env': true }) ?? '', /exclude/);
    assert.match(refused({ secret: ['A'], 'add-secret': ['B'] }) ?? '', /one kind/);
    assert.match(refused({ 'no-env': true, 'set-env': ['A=1'] }) ?? '', /one kind/);
    assert.match(refused({ env: ['NOVALUE'] }) ?? '', /--env takes NAME=value, not NOVALUE/);
    assert.match(refused({ 'set-env': ['=x'] }) ?? '', /--set-env takes NAME=value/);
    assert.match(refused({ 'remove-secret': ['NOPE'] }) ?? '', /does not name that Secret/);
    assert.equal(refused({ 'add-secret': ['API_KEY'], 'remove-secret': ['API_KEY'] }), '--add-secret and --remove-secret both name API_KEY');
    assert.equal(refused({ 'set-env': ['LOG_LEVEL=debug'], 'unset-env': ['LOG_LEVEL'] }), '--set-env and --unset-env both name LOG_LEVEL');
    assert.match(refused({ 'unset-env': ['NOPE'] }) ?? '', /no Variable of that name/);
    assert.equal(refused({}, [{ path: 'bad.env', text: 'OK=1\nnot a pair' }]), 'bad.env, line 2: expected NAME=value');
});

test('an env file: comments and empty lines skipped, export dropped, one pair of quotes taken off, nothing else read into it', () => {
    const parsed = parseEnvFile(['\uFEFF# settings', '', 'A=1', 'export B=two words', 'C="quoted # not a comment"', "D='single'", 'E=$A and "half', ' F = spaced ', 'G='].join('\r\n'), '.env');
    assert.deepEqual(parsed, {
        ok: true,
        value: [
            ['A', '1'],
            ['B', 'two words'],
            ['C', 'quoted # not a comment'],
            ['D', 'single'],
            ['E', '$A and "half'],
            ['F', 'spaced'],
            ['G', ''],
        ],
    });
    assert.deepEqual(parseEnvFile('\uFEFFA=1', '.env'), { ok: true, value: [['A', '1']] });
});

test('a change holds only a list that differs, whatever its order; the names that go are told', () => {
    assert.deepEqual(environmentChange(has, { secrets: ['DB_PASSWORD', 'API_KEY'], variables: { BASE_URL: 'https://x', LOG_LEVEL: 'info' } }), {});
    assert.deepEqual(environmentChange(has, { secrets: ['API_KEY'], variables: { LOG_LEVEL: 'debug' } }), { secrets: ['API_KEY'], variables: { LOG_LEVEL: 'debug' } });
    assert.deepEqual(removedNames(has, { secrets: ['API_KEY'], variables: { LOG_LEVEL: 'debug' } }), { secrets: ['DB_PASSWORD'], variables: ['BASE_URL'], databases: [] });
    assert.deepEqual(removedNames(has, {}), { secrets: [], variables: [], databases: [] });
    assert.deepEqual(removedNames(undefined, { secrets: ['A'] }), { secrets: [], variables: [], databases: [] });
    assert.deepEqual(removedNames(has, { databases: [] }).databases, ['main']);
});

const service = {
    id: '44444444-4444-4444-8444-444444444444',
    projectId: '11111111-1111-4111-8111-111111111111',
    name: 'api',
    image: 'ghcr.io/acme/api:v1',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    deployedAt: '2026-11-01T00:00:00Z',
    replicas: 1,
    memoryMb: 256,
    cpuMillicores: 250,
    port: 8080,
    homeSite: null,
    registryAuth: false,
    createdAt: '2026-11-01T00:00:00Z',
    state: 'running' as const,
    overridden: [],
    preDeployJobId: null,
    preDeploy: null,
    ...has,
};

test('a Service deploy creates with the lists, changes only one that differs, and otherwise deploys the tag again', () => {
    const created = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, environment: { secrets: ['A'], variables: { X: '1' } } });
    assert.deepEqual(created.kind === 'create' ? [created.input.secrets, created.input.variables] : undefined, [['A'], { X: '1' }]);
    const bare = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, environment: {} });
    assert.ok(bare.kind === 'create' && !('secrets' in bare.input) && !('variables' in bare.input));

    assert.equal(planServiceDeploy(service, { name: 'api', image: service.image, environment: { secrets: ['DB_PASSWORD', 'API_KEY'] } }).kind, 'redeploy');
    assert.deepEqual(planServiceDeploy(service, { name: 'api', image: service.image, environment: { secrets: ['API_KEY'] } }), {
        kind: 'update',
        serviceId: service.id,
        patch: { image: service.image, secrets: ['API_KEY'] },
    });
});

test('a Job deploy does the same', () => {
    const job = { ...service, name: 'nightly', command: null, args: null, timeoutSeconds: 3600, schedule: null, timeZone: null, state: 'ready' as const };
    const created = planJobDeploy(undefined, { name: 'nightly', image: 'nginx', environment: { secrets: ['A'] } });
    assert.deepEqual(created.kind === 'create' ? created.input.secrets : undefined, ['A']);
    assert.equal(planJobDeploy(job, { name: 'nightly', image: job.image, environment: {} }).kind, 'redeploy');
    assert.deepEqual(planJobDeploy(job, { name: 'nightly', image: job.image, environment: { variables: {} } }), {
        kind: 'update',
        jobId: job.id,
        patch: { image: job.image, variables: {} },
    });
});

test('the Secrets list says who names each; setting one says what restarts', () => {
    const secret = (name: string, usedBy: Secret['usedBy']): Secret => ({ id: 'i', projectId: 'p', name, createdAt: 't', updatedAt: '2026-11-29T00:00:00Z', usedBy });
    const api = { kind: 'service' as const, id: 's', name: 'api' };
    const nightly = { kind: 'job' as const, id: 'j', name: 'nightly' };
    assert.deepEqual(formatSecrets([secret('API_KEY', [api, nightly]), secret('OLD', [])]), [
        `${'API_KEY'.padEnd(32)} 2026-11-29T00:00:00Z  service api, job nightly`,
        `${'OLD'.padEnd(32)} 2026-11-29T00:00:00Z  unused`,
    ]);
    assert.equal(secretSetMessage(secret('API_KEY', [api, nightly]), 'shop'), 'Set API_KEY in shop; api restarts with it.');
    assert.match(secretSetMessage(secret('JOB_ONLY', [nightly]), 'shop'), /read it at their next run/);
    assert.match(secretSetMessage(secret('NEW', []), 'shop'), /No Service or Job names it yet: deploy one with --secret NEW/);
});

test('a pre-deploy Job is part of a new Service, and of a change only when it differs', () => {
    const base = { ...service, preDeployJobId: null, preDeploy: null };
    const created = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, preDeployJobId: 'job-1' });
    assert.equal(created.kind === 'create' ? created.input.preDeployJobId : undefined, 'job-1');
    const none = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, preDeployJobId: null });
    assert.ok(none.kind === 'create' && !('preDeployJobId' in none.input));

    assert.deepEqual(planServiceDeploy(base, { name: 'api', image: base.image, preDeployJobId: 'job-1' }), { kind: 'update', serviceId: base.id, patch: { image: base.image, preDeployJobId: 'job-1' } });
    assert.equal(planServiceDeploy({ ...base, preDeployJobId: 'job-1' }, { name: 'api', image: base.image, preDeployJobId: 'job-1' }).kind, 'redeploy');
    assert.equal(planServiceDeploy({ ...base, preDeployJobId: 'job-1' }, { name: 'api', image: base.image }).kind, 'redeploy', 'left out: as it is');
    assert.deepEqual(planServiceDeploy({ ...base, preDeployJobId: 'job-1' }, { name: 'api', image: base.image, preDeployJobId: null }), {
        kind: 'update',
        serviceId: base.id,
        patch: { image: base.image, preDeployJobId: null },
    });
});

test('waiting for a deploy ends at once when its pre-deploy Job failed, and says which run', async () => {
    const states = ['pre-deploy', 'pre-deploy', 'pre-deploy-failed', 'running'] as const;
    const seen: string[] = [];
    let reads = 0;
    const ended = await waitUntilRunning(
        async () => {
            const state = states[Math.min(reads++, states.length - 1)] ?? 'running';
            return { ok: true, value: { ...service, state, preDeployJobId: 'job-1', preDeploy: { state: state === 'pre-deploy-failed' ? ('failed' as const) : ('running' as const), runId: 'job-x-pd4' } } };
        },
        { timeoutMs: 60_000, intervalMs: 1, report: (state) => seen.push(state) },
    );
    assert.deepEqual(seen, ['pre-deploy', 'pre-deploy-failed']);
    assert.deepEqual(ended, { ok: false, error: 'its pre-deploy Job failed, so nothing was rolled out and it runs what it ran before', preDeployRun: 'job-x-pd4' });
});

test('--database names a Database with a role of its own, or as its owner; the flags work as those for Secrets', () => {
    assert.deepEqual(parseNamedDatabase('main', '--database'), { ok: true, value: { name: 'main', access: 'own' } });
    assert.deepEqual(parseNamedDatabase('main:owner', '--database'), { ok: true, value: { name: 'main', access: 'owner' } });
    assert.match(String((parseNamedDatabase('main:write', '--database') as { error: string }).error), /the access is own or owner/);
    assert.match(String((parseNamedDatabase(':owner', '--database') as { error: string }).error), /takes <database>/);

    const named = [{ name: 'main', access: 'own' as const }, { name: 'events', access: 'owner' as const }];
    assert.deepEqual(desiredDatabases(named, {}), { ok: true, value: undefined }, 'no flag: as it is');
    assert.deepEqual(desiredDatabases(named, { database: ['events', 'audit:owner'] }), { ok: true, value: [{ name: 'events', access: 'own' }, { name: 'audit', access: 'owner' }] });
    assert.deepEqual(desiredDatabases(named, { 'no-databases': true }), { ok: true, value: [] });
    // One entry: an added one goes last, one that is named keeps its place and takes the access given.
    assert.deepEqual(desiredDatabases(named, { 'add-database': ['audit', 'main:owner'], 'remove-database': ['events'] }), {
        ok: true,
        value: [{ name: 'main', access: 'owner' }, { name: 'audit', access: 'own' }],
    });
    const refused = (flags: Parameters<typeof desiredDatabases>[1]) => {
        const result = desiredDatabases(named, flags);
        return result.ok ? undefined : result.error;
    };
    assert.match(refused({ database: ['main'], 'no-databases': true }) ?? '', /exclude/);
    assert.match(refused({ database: ['main'], 'add-database': ['x'] }) ?? '', /one kind/);
    assert.match(refused({ database: ['main', 'main:owner'] }) ?? '', /named twice/);
    assert.match(refused({ 'remove-database': ['nope'] }) ?? '', /does not name that Database/);
    assert.match(refused({ 'add-database': ['main'], 'remove-database': ['main'] }) ?? '', /both name main/);
});

test('a deploy sends the Databases only when the list differs, in its order', () => {
    const base = { ...service, preDeployJobId: null, preDeploy: null };
    assert.equal(planServiceDeploy(base, { name: 'api', image: base.image, environment: { databases: [{ name: 'main', access: 'own' }] } }).kind, 'redeploy');
    assert.deepEqual(planServiceDeploy(base, { name: 'api', image: base.image, environment: { databases: [{ name: 'main', access: 'owner' }] } }), {
        kind: 'update',
        serviceId: base.id,
        patch: { image: base.image, databases: [{ name: 'main', access: 'owner' }] },
    });
    const created = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, environment: { databases: [{ name: 'main', access: 'own' }] } });
    assert.deepEqual(created.kind === 'create' ? created.input.databases : undefined, [{ name: 'main', access: 'own' }]);
});
