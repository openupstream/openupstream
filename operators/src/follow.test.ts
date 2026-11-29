import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INTERNAL_SERVICES_PATH } from '@openupstream/sdk';
import { type RowsTag, type WatchRows, controlPlaneWatch } from './control-plane.js';
import { followRows } from './follow.js';
import { type Result, err, ok } from './result.js';

/** A watch that gives the answers in order, then waits until stopped; what it was asked, by tag. */
function scripted(answers: Result<RowsTag, { kind: 'unreachable'; message: string }>[]) {
    const asked: (string | undefined)[] = [];
    const watch: WatchRows = async (tag, signal) => {
        asked.push(tag);
        const next = answers.shift();
        if (next !== undefined) {
            return next;
        }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return err({ kind: 'unreachable', message: 'stopped' });
    };
    return { watch, asked };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test('a change of the rows wakes the pass; the first answer and an unchanged one do not; each poll sends the last tag', async () => {
    const { watch, asked } = scripted([ok({ tag: 'a', changed: false }), ok({ tag: 'a', changed: false }), ok({ tag: 'b', changed: true })]);
    let woken = 0;
    const stop = new AbortController();
    const following = followRows(watch, () => (woken += 1), () => undefined, stop.signal);
    await settle();
    assert.equal(woken, 1);
    assert.deepEqual(asked, [undefined, 'a', 'a', 'b']);
    stop.abort();
    await following;
});

test('a control plane that cannot be reached is asked again later; one without long-polls is left alone', async () => {
    const logs: Record<string, unknown>[] = [];
    const { watch, asked } = scripted([err({ kind: 'unreachable', message: 'connection refused' }), ok({ tag: undefined, changed: false })]);
    await followRows(watch, () => assert.fail('nothing to wake'), (entry) => logs.push(entry), new AbortController().signal, { retryMs: 5 });
    assert.deepEqual(asked, [undefined, undefined]);
    assert.deepEqual(
        logs.map((entry) => entry['msg']),
        ['cannot follow the rows, passes every interval until it can', 'the control plane does not long-poll: passes every interval only'],
    );
});

test('the watch sends the tag it has and reads the answer: 200 with another tag is a change, 304 is none', async () => {
    const seen: string[] = [];
    let reply = { status: 200, etag: '"t1"' };
    const server = createServer((req, res) => {
        seen.push(`${req.url} ${req.headers.authorization}`);
        res.writeHead(reply.status, { etag: reply.etag });
        res.end(reply.status === 200 ? '[]' : undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const watch = controlPlaneWatch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, INTERNAL_SERVICES_PATH, async () => 'token\n');
    const signal = new AbortController().signal;
    assert.deepEqual(await watch(undefined, signal), ok({ tag: 't1', changed: false }));
    reply = { status: 304, etag: '"t1"' };
    assert.deepEqual(await watch('t1', signal), ok({ tag: 't1', changed: false }));
    reply = { status: 200, etag: '"t2"' };
    assert.deepEqual(await watch('t1', signal), ok({ tag: 't2', changed: true }));
    reply = { status: 503, etag: '' };
    const refused = await watch('t2', signal);
    assert.ok(!refused.ok && refused.error.kind === 'status' && refused.error.status === 503);
    assert.deepEqual(seen.slice(0, 2), [`${INTERNAL_SERVICES_PATH} Bearer token`, `${INTERNAL_SERVICES_PATH}?wait=t1 Bearer token`]);
    server.close();
});
