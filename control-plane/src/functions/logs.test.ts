import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { functionLogFilter, functionLogLine } from './logs.js';

const id = '7d6c1c55-38a6-4f43-9a51-0d2f1c9d7a10';
const other = '0b7c3f43-0e43-4f5e-9d65-2c1f9a8b7e21';

describe("a Function's lines of the runner's log (decision 219)", () => {
    test('a request: its HTTP status, outcome, wall time and CPU time (decision 236)', () => {
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 12, cpuMs: 3, outcome: 'done', status: 200 })),
            'request 200 done (12 ms, 3 ms CPU)',
        );
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 51, cpuMs: 51, outcome: 'failed: used up its CPU budget of 50 ms: …', status: 502 })),
            'request 502 failed: used up its CPU budget of 50 ms: … (51 ms, 51 ms CPU)',
        );
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 30000, cpuMs: 2, outcome: 'timed out', status: 504 })),
            'request 504 timed out (30000 ms, 2 ms CPU)',
        );
    });

    test("a failure that goes on for lines (a trap's backtrace): the times on the first", () => {
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 65, cpuMs: 51, outcome: 'failed: used up its CPU budget of 50 ms: error while executing at wasm backtrace:\n    0:   0x4b33 - <unknown>!<wasm function 108>\n    1:   0xbbf2 - <unknown>!<wasm function 189>', status: 502 })),
            'request 502 failed: used up its CPU budget of 50 ms: error while executing at wasm backtrace: (65 ms, 51 ms CPU)\n    0:   0x4b33 - <unknown>!<wasm function 108>\n    1:   0xbbf2 - <unknown>!<wasm function 189>',
        );
    });

    test('a request line of a runner from before decision 236: no status', () => {
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 12, cpuMs: 3, outcome: 'done' })), 'request done (12 ms, 3 ms CPU)');
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'request', function: id, ms: 12, cpuMs: 3, outcome: 'done', status: '200' })), 'request done (12 ms, 3 ms CPU)');
    });

    test('what the request wrote, as it wrote it; what was dropped past the cap; a component that does not load', () => {
        assert.equal(functionLogLine(id, JSON.stringify({ function: id, stream: 'stdout', line: 'GET /de/ → origin site' })), 'GET /de/ → origin site');
        assert.equal(functionLogLine(id, JSON.stringify({ function: id, stream: 'stderr', line: '' })), '');
        assert.equal(functionLogLine(id, JSON.stringify({ function: id, stream: 'stdout', droppedBytes: 1024 })), '(1024 more bytes of stdout dropped: a request keeps its first 64 KiB)');
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'cannot load the function', function: id, error: 'invalid component' })), 'cannot load the component: invalid component');
    });

    test('a request refused without running: past its concurrency, or the runner full (decision 227)', () => {
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'refused', function: id, reason: 'concurrency', running: 10, concurrency: 10 })),
            'refused: 10 requests already running, answered 429 (concurrency 10)',
        );
        assert.equal(
            functionLogLine(id, JSON.stringify({ msg: 'refused', function: id, reason: 'runner-full', memoryMb: 64, reservedMb: 1500, poolMb: 1536 })),
            'refused: the runner is full, answered 503 (our capacity, not your limit)',
        );
        assert.equal(functionLogLine(other, JSON.stringify({ msg: 'refused', function: id, reason: 'concurrency', running: 1, concurrency: 1 })), undefined);
    });

    test("never another Function's lines, the runner's own, or anything that is no JSON object", () => {
        assert.equal(functionLogLine(id, JSON.stringify({ function: other, stream: 'stdout', line: 'theirs' })), undefined);
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'request', function: other, ms: 1, cpuMs: 1, outcome: 'done' })), undefined);
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'configuration loaded', functions: 2 })), undefined);
        assert.equal(functionLogLine(id, JSON.stringify({ msg: 'component fetched', path: `/components/p/${id}.wasm` })), undefined);
        assert.equal(functionLogLine(id, `plain text naming ${id}`), undefined);
        assert.equal(functionLogLine(id, `{"function":"${id}", broken`), undefined);
        assert.equal(functionLogLine(id, JSON.stringify([id])), undefined);
        assert.equal(functionLogLine(id, JSON.stringify({ function: id, stream: 'stdout' })), undefined, 'a shape it does not know');
    });

    test('the filter rewrites the entry and keeps its pod, Site and time', () => {
        const filter = functionLogFilter(id);
        const entry = { pod: 'function-runner-a', site: 'hetzner-fsn1', time: '2026-12-01T10:00:00Z', previous: false };
        assert.deepEqual(filter.keep({ ...entry, line: JSON.stringify({ function: id, stream: 'stdout', line: 'hi' }) }), { ...entry, line: 'hi' });
        assert.equal(filter.keep({ ...entry, line: JSON.stringify({ function: other, stream: 'stdout', line: 'hi' }) }), undefined);
    });
});
