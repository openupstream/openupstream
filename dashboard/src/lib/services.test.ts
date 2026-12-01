import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CPU_BURST_CHOICES, NEW_SERVICE, ROLLOUT_CHOICES, burstLabel, fieldsOf, serviceInput, serviceNameProblem, servicePatch, serviceWanted, shortDigest } from './services';

const fields = { ...NEW_SERVICE, image: ' ghcr.io/acme/api:v3 ' };
const wanted = { image: 'ghcr.io/acme/api:v3', port: 8080, replicas: 1, memoryMb: 256, cpuMillicores: 250, cpuBurst: 2, rollout: 'overlap', homeSite: null, public: false } as const;

test('a Service form: whole numbers within the limits, an empty port for a worker, no Site for no choice', () => {
    assert.deepEqual(serviceWanted(fields), wanted);
    assert.deepEqual(serviceWanted({ ...fields, port: ' ', homeSite: 'ovh-lim', replicas: '10' }), { ...wanted, port: null, homeSite: 'ovh-lim', replicas: 10 });
    for (const wrong of [{ image: '' }, { image: 'a b' }, { port: '0' }, { port: '65536' }, { port: 'http' }, { replicas: '0' }, { replicas: '11' }, { memoryMb: '63' }, { memoryMb: '1.5' }, { cpuMillicores: '49' }, { cpuMillicores: '8001' }, { cpuBurst: '3' }, { cpuBurst: '' }, { homeSite: 'not a site' }]) {
        assert.equal(typeof serviceWanted({ ...fields, ...wrong }), 'string', JSON.stringify(wrong));
    }
});

test('a Service name is a DNS label the Project does not have yet', () => {
    assert.equal(serviceNameProblem('api', [{ name: 'web' }]), undefined);
    assert.match(serviceNameProblem('', []) ?? '', /Enter a name/);
    assert.match(serviceNameProblem('Api', []) ?? '', /Lowercase/);
    assert.match(serviceNameProblem('api', [{ name: 'api' }]) ?? '', /exists/);
});

test('a new Service leaves out the port of a worker and a Site not chosen', () => {
    assert.deepEqual(serviceInput('api', wanted), { name: 'api', image: wanted.image, port: 8080, replicas: 1, memoryMb: 256, cpuMillicores: 250, cpuBurst: 2 });
    assert.deepEqual(serviceInput('job', { ...wanted, port: null, homeSite: 'ovh-lim' }), { name: 'job', image: wanted.image, replicas: 1, memoryMb: 256, cpuMillicores: 250, cpuBurst: 2, homeSite: 'ovh-lim' });
});

test('a change sends only what differs, null to take the port or the Site away, and says when nothing differs', () => {
    const { public: _public, ...asIs } = { ...wanted, homeSite: 'ovh-lim' } as const;
    const service = { ...asIs, publicHostname: null };
    const same = { ...asIs, public: false };
    assert.deepEqual(serviceWanted(fieldsOf(service)), same);
    assert.match(String(servicePatch(service, same)), /Nothing is changed/);
    assert.deepEqual(servicePatch(service, { ...same, replicas: 2, memoryMb: 512 }), { replicas: 2, memoryMb: 512 });
    assert.deepEqual(servicePatch(service, { ...same, port: null, homeSite: null, image: 'ghcr.io/acme/api:v4' }), { image: 'ghcr.io/acme/api:v4', port: null, homeSite: null });
});

test('Public gives a Service a hostname of its own; a worker cannot be public; a change sends it only when it differs (decision 182)', () => {
    assert.deepEqual(serviceInput('web', { ...wanted, public: true }), { name: 'web', image: wanted.image, port: 8080, replicas: 1, memoryMb: 256, cpuMillicores: 250, cpuBurst: 2, public: true });
    assert.match(String(serviceWanted({ ...fields, port: '', public: true })), /cannot be public/);
    const { public: _public, ...asIs } = wanted;
    const isPublic = { ...asIs, publicHostname: 'web-a1b2c3d4.openupstream.app' };
    assert.equal(fieldsOf(isPublic).public, true);
    assert.match(String(servicePatch(isPublic, { ...wanted, public: true })), /Nothing is changed/);
    assert.deepEqual(servicePatch(isPublic, wanted), { public: false });
    assert.deepEqual(servicePatch({ ...isPublic, publicHostname: null }, { ...wanted, public: true }), { public: true });
});

test('the CPU burst is one of the choices, sent with a new Service, and in a change only when it differs (decision 198)', () => {
    assert.equal(NEW_SERVICE.cpuBurst, '2', 'the default');
    assert.deepEqual(serviceWanted({ ...fields, cpuBurst: '4' }), { ...wanted, cpuBurst: 4 });
    assert.match(String(serviceWanted({ ...fields, cpuBurst: '3' })), /CPU burst/);
    const { public: _public, ...asIs } = wanted;
    const service = { ...asIs, publicHostname: null };
    assert.deepEqual(servicePatch(service, { ...wanted, cpuBurst: 1 }), { cpuBurst: 1 });
    assert.deepEqual([1, 2, 4].map((burst) => burstLabel(burst as 1 | 2 | 4)), ['no burst', 'bursts to 2×', 'bursts to 4×']);
    assert.deepEqual(CPU_BURST_CHOICES.map((choice) => choice.value), [1, 2, 4]);
});

test('the rollout is one of the choices, sent with a new Service only when not overlap, and in a change only when it differs (decision 161)', () => {
    assert.equal(NEW_SERVICE.rollout, 'overlap', 'the default');
    assert.deepEqual(serviceWanted({ ...fields, rollout: 'stopFirst' }), { ...wanted, rollout: 'stopFirst' });
    assert.match(String(serviceWanted({ ...fields, rollout: 'recreate' })), /rollout/);
    assert.equal(serviceInput('api', { ...wanted, rollout: 'stopFirst' }).rollout, 'stopFirst');
    assert.equal('rollout' in serviceInput('api', wanted), false);
    const { public: _public, ...asIs } = wanted;
    const service = { ...asIs, publicHostname: null };
    assert.deepEqual(servicePatch(service, { ...wanted, rollout: 'stopFirst' }), { rollout: 'stopFirst' });
    assert.deepEqual(ROLLOUT_CHOICES.map((choice) => choice.value), ['overlap', 'stopFirst']);
});

test('a digest short enough to read', () => {
    assert.equal(shortDigest('sha256:3fb9aafb2dd99225bd36830c8a866981be758a48bbe5f0828c0b2f1353ffd585'), '3fb9aafb2dd9');
});
