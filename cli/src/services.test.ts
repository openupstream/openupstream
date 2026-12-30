import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServiceDetails, ServiceState } from '@openupstream/sdk';
import { DEFAULTS, formatServices, planServiceDeploy, waitUntilRunning } from './services.js';
import { trimLineBreak } from './stdin.js';

const existing: ServiceDetails = {
    id: '44444444-4444-4444-8444-444444444444',
    projectId: '11111111-1111-4111-8111-111111111111',
    name: 'api',
    image: 'ghcr.io/acme/api:v1',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    deployedAt: '2026-11-01T00:00:00Z',
    replicas: 2,
    memoryMb: 256,
    cpuMillicores: 250,
    cpuBurst: 2,
    rollout: 'overlap',
    port: 8080,
    homeSite: null,
    registryAuth: false,
    secrets: [],
    variables: {},
    createdAt: '2026-11-01T00:00:00Z',
    state: 'running',
    overridden: [],
    preDeployJobId: null,
    preDeploy: null,
    publicHostname: null,
};

test('a new Service is created with the defaults for what the flags leave out; it needs a port', () => {
    assert.deepEqual(planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80 }), {
        kind: 'create',
        input: { name: 'api', image: 'nginx', port: 80, ...DEFAULTS },
    });
    assert.equal(planServiceDeploy(undefined, { name: 'api', image: 'nginx' }).kind, 'invalid');
    const worker = planServiceDeploy(undefined, { name: 'worker', image: 'nginx', port: null });
    assert.ok(worker.kind === 'create' && !('port' in worker.input), 'a worker is created without a port');
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', port: null }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { port: null, image: 'ghcr.io/acme/api:v1' },
    });
});

test('the same settings deploy the tag again; flags left out keep what the Service has', () => {
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1' }), { kind: 'redeploy', serviceId: existing.id });
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', port: 8080, replicas: 2 }), {
        kind: 'redeploy',
        serviceId: existing.id,
    });
});

test('a change sends only what differs, always with the image, so the tag is resolved again', () => {
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', replicas: 3, memoryMb: 256 }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { replicas: 3, image: 'ghcr.io/acme/api:v1' },
    });
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v2', homeSite: 'ovh-lim' }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { homeSite: 'ovh-lim', image: 'ghcr.io/acme/api:v2' },
    });
    const auth = { username: 'ci', password: 'token' };
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', registryAuth: auth }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { image: 'ghcr.io/acme/api:v1', registryAuth: auth },
    });
});

test('--cpu-burst goes to a new Service only when given, and to an existing one only when it differs (decision 198)', () => {
    const created = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, cpuBurst: 4 });
    assert.ok(created.kind === 'create' && created.input.cpuBurst === 4);
    const defaulted = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80 });
    assert.ok(defaulted.kind === 'create' && !('cpuBurst' in defaulted.input), "left out, the API's default");
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', cpuBurst: 2 }), { kind: 'redeploy', serviceId: existing.id });
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', cpuBurst: 1 }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { cpuBurst: 1, image: 'ghcr.io/acme/api:v1' },
    });
});

test('--rollout goes to a new Service only when given, and to an existing one only when it differs (decision 161)', () => {
    const created = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80, rollout: 'stopFirst' });
    assert.ok(created.kind === 'create' && created.input.rollout === 'stopFirst');
    const defaulted = planServiceDeploy(undefined, { name: 'api', image: 'nginx', port: 80 });
    assert.ok(defaulted.kind === 'create' && !('rollout' in defaulted.input), "left out, the API's default");
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', rollout: 'overlap' }), { kind: 'redeploy', serviceId: existing.id });
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: 'ghcr.io/acme/api:v1', rollout: 'stopFirst' }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { rollout: 'stopFirst', image: 'ghcr.io/acme/api:v1' },
    });
});

test('a command after -- goes to a new Service, to an existing one only when it differs; null goes back to the image (decision 239)', () => {
    const command = ['cloudflared', 'tunnel', 'run'];
    const image = 'ghcr.io/acme/api:v1';
    const created = planServiceDeploy(undefined, { name: 'tunnel', image: 'cloudflare/cloudflared', port: null, command });
    assert.ok(created.kind === 'create');
    assert.deepEqual(created.input.command, command);
    const plain = planServiceDeploy(undefined, { name: 'tunnel', image: 'cloudflare/cloudflared', port: null, command: null });
    assert.ok(plain.kind === 'create' && !('command' in plain.input), "the image's own");
    const running = { ...existing, command, args: null };
    assert.deepEqual(planServiceDeploy(running, { name: 'api', image }), { kind: 'redeploy', serviceId: existing.id }, 'left out: kept');
    assert.deepEqual(planServiceDeploy(running, { name: 'api', image, command: [...command] }), { kind: 'redeploy', serviceId: existing.id });
    assert.deepEqual(planServiceDeploy(running, { name: 'api', image, command: ['sh'] }), { kind: 'update', serviceId: existing.id, patch: { command: ['sh'], image } });
    assert.deepEqual(planServiceDeploy(running, { name: 'api', image, command: null }), { kind: 'update', serviceId: existing.id, patch: { command: null, image } });
});

test('the list shows state, replicas, image and the start of the digest', () => {
    assert.deepEqual(formatServices([existing]), [
        `api                      running     2×  ghcr.io/acme/api:v1 (sha256:aaaaaaaaaaaa)`,
    ]);
    assert.deepEqual(formatServices([{ ...existing, publicHostname: 'api-a1b2c3d4.openupstream.app' }]), [
        `api                      running     2×  ghcr.io/acme/api:v1 (sha256:aaaaaaaaaaaa)  https://api-a1b2c3d4.openupstream.app`,
    ]);
});

test('--public gives a new Service its own hostname, a worker cannot have one; on an existing one it changes only what differs (decision 182)', () => {
    const created = planServiceDeploy(undefined, { name: 'web', image: 'nginx', port: 80, public: true });
    assert.equal(created.kind === 'create' && created.input.public, true);
    const plain = planServiceDeploy(undefined, { name: 'web', image: 'nginx', port: 80 });
    assert.ok(plain.kind === 'create' && !('public' in plain.input), 'private unless asked');
    assert.equal(planServiceDeploy(undefined, { name: 'worker', image: 'nginx', port: null, public: true }).kind, 'invalid');

    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: existing.image, public: true }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { public: true },
    }, 'public alone is no deploy');
    assert.deepEqual(planServiceDeploy(existing, { name: 'api', image: existing.image, replicas: 3, public: true }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { replicas: 3, image: existing.image, public: true },
    });
    const isPublic = { ...existing, publicHostname: 'api-a1b2c3d4.openupstream.app' };
    assert.deepEqual(planServiceDeploy(isPublic, { name: 'api', image: existing.image, public: true }), { kind: 'redeploy', serviceId: existing.id });
    assert.deepEqual(planServiceDeploy(isPublic, { name: 'api', image: existing.image }), { kind: 'redeploy', serviceId: existing.id }, 'left out: as it is');
    assert.deepEqual(planServiceDeploy(isPublic, { name: 'api', image: existing.image, public: false }), {
        kind: 'update',
        serviceId: existing.id,
        patch: { public: false },
    });
});

test('waiting reports each state once and ends when running, or when the time is up', async () => {
    const states: ServiceState[] = ['deploying', 'deploying', 'running'];
    const reported: ServiceState[] = [];
    const reads = [...states];
    const done = await waitUntilRunning(async () => ({ ok: true, value: { ...existing, state: reads.shift() ?? 'running' } }), {
        timeoutMs: 1_000,
        intervalMs: 1,
        report: (state) => reported.push(state),
    });
    assert.deepEqual(done, { ok: true });
    assert.deepEqual(reported, ['deploying', 'running']);
    const stuck = await waitUntilRunning(async () => ({ ok: true, value: { ...existing, state: 'deploying' } }), {
        timeoutMs: 20,
        intervalMs: 5,
        report: () => undefined,
    });
    assert.equal(stuck.ok, false);
});

test("a piped value loses one trailing line break, as echo adds it, and nothing else", () => {
    assert.equal(trimLineBreak('s3cr3t\n'), 's3cr3t');
    assert.equal(trimLineBreak('s3cr3t\r\n'), 's3cr3t');
    assert.equal(trimLineBreak('s3cr3t\n\n'), 's3cr3t\n');
    assert.equal(trimLineBreak(' spaced '), ' spaced ');
});
