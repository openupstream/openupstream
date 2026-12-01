import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FUNCTION_LIMITS, type FunctionResource } from '@openupstream/sdk';
import { componentProblem, describeChange, formatBytes, formatFunctions, parseLimit, planFunctionDeploy, shortDigest } from './functions.js';

const digest = (c: string) => `sha256:${c.repeat(64)}`;

const existing: FunctionResource = {
    id: '55555555-5555-4555-8555-555555555555',
    projectId: '11111111-1111-4111-8111-111111111111',
    name: 'router',
    component: digest('a'),
    sizeBytes: 2_300_000,
    memoryMb: 64,
    cpuMs: 50,
    timeoutMs: 30_000,
    concurrency: 10,
    origins: [{ name: 'site', kind: 'bucket', id: 'b1' }],
    secrets: ['TOKEN'],
    variables: { MODE: 'live' },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
};

test("a new Function is created with only what the flags give; the API's defaults do the rest", () => {
    assert.deepEqual(planFunctionDeploy(undefined, { name: 'router', component: digest('a') }), { kind: 'create', input: { name: 'router', component: digest('a') } });
    assert.deepEqual(
        planFunctionDeploy(undefined, { name: 'router', component: digest('a'), memoryMb: 128, cpuMs: 10, timeoutMs: 5000, concurrency: 20, origins: ['site', 'api'], environment: { secrets: ['TOKEN'], variables: { MODE: 'live' } } }),
        {
            kind: 'create',
            input: { name: 'router', component: digest('a'), memoryMb: 128, cpuMs: 10, timeoutMs: 5000, concurrency: 20, origins: ['site', 'api'], secrets: ['TOKEN'], variables: { MODE: 'live' } },
        },
    );
});

test('the same component and settings change nothing; flags left out keep what the Function has', () => {
    assert.deepEqual(planFunctionDeploy(existing, { name: 'router', component: digest('a') }), { kind: 'unchanged', functionId: existing.id });
    assert.deepEqual(
        planFunctionDeploy(existing, { name: 'router', component: digest('a'), memoryMb: 64, concurrency: 10, origins: ['site'], environment: { secrets: ['TOKEN'], variables: { MODE: 'live' } } }),
        { kind: 'unchanged', functionId: existing.id },
    );
});

test('a change sends only what differs', () => {
    assert.deepEqual(planFunctionDeploy(existing, { name: 'router', component: digest('b'), memoryMb: 128, cpuMs: 50, concurrency: 1 }), {
        kind: 'update',
        functionId: existing.id,
        patch: { component: digest('b'), memoryMb: 128, concurrency: 1 },
    });
    assert.deepEqual(planFunctionDeploy(existing, { name: 'router', component: digest('a'), origins: [], environment: { variables: {} } }), {
        kind: 'update',
        functionId: existing.id,
        patch: { origins: [], variables: {} },
    });
});

test('what changed, a line per field', () => {
    assert.deepEqual(
        describeChange(existing, { component: digest('b'), timeoutMs: 1000, concurrency: 50, origins: ['site', 'api'], secrets: [] }, 1536),
        [
            `component sha256:aaaaaaaaaaaa → sha256:bbbbbbbbbbbb (1.5 KB)`,
            'timeout 30000 → 1000 ms',
            'concurrency 10 → 50 requests per Site',
            'origins site → site, api',
            'Secrets TOKEN → none',
        ],
    );
});

test("limits are whole numbers within the runner's ranges", () => {
    assert.deepEqual(parseLimit('memory', undefined), { ok: true, value: undefined });
    assert.deepEqual(parseLimit('memory', '512'), { ok: true, value: 512 });
    assert.deepEqual(parseLimit('cpu-ms', '1'), { ok: true, value: 1 });
    assert.deepEqual(parseLimit('concurrency', '100'), { ok: true, value: 100 });
    for (const [flag, value] of [['memory', '513'], ['memory', '0'], ['cpu-ms', '1.5'], ['timeout-ms', '60001'], ['timeout-ms', '-1'], ['cpu-ms', ''], ['concurrency', '0'], ['concurrency', '101']] as const) {
        const parsed = parseLimit(flag, value);
        assert.ok(!parsed.ok && parsed.error.startsWith(`--${flag} takes a whole number`), `${flag} ${value}`);
    }
});

test('a component file: not empty, at most 32 MiB', () => {
    assert.equal(componentProblem('router.wasm', 1), undefined);
    assert.equal(componentProblem('router.wasm', FUNCTION_LIMITS.maxComponentBytes), undefined);
    assert.match(componentProblem('router.wasm', 0) ?? '', /empty/);
    assert.match(componentProblem('router.wasm', FUNCTION_LIMITS.maxComponentBytes + 1) ?? '', /at most 32\.0 MB/);
});

test('Functions in a list; sizes and digests as people read them', () => {
    assert.equal(shortDigest(digest('c')), 'sha256:cccccccccccc');
    assert.deepEqual([formatBytes(900), formatBytes(2048), formatBytes(2_300_000)], ['900 B', '2.0 KB', '2.2 MB']);
    assert.deepEqual(
        formatFunctions([existing, { ...existing, name: 'plain', origins: [] }]).map((line) => line.replace(/ +/g, ' ')),
        ['router 64 MB 50 ms CPU 30000 ms 10 at once sha256:aaaaaaaaaaaa (2.2 MB) origins: site', 'plain 64 MB 50 ms CPU 30000 ms 10 at once sha256:aaaaaaaaaaaa (2.2 MB)'],
    );
});
