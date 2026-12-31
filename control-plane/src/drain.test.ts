import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, type IncomingMessage, type Server, createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { drainable } from './drain.js';

/** Asks over one connection, kept open between requests as the operators' `fetch` keeps it. */
function caller(server: Server) {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const { port } = server.address() as AddressInfo;
    const ask = () =>
        new Promise<{ status: number | undefined; connection: string | undefined; body: string }>((resolve, reject) => {
            get({ host: '127.0.0.1', port, agent }, (res: IncomingMessage) => {
                let body = '';
                res.on('data', (chunk: Buffer) => (body += chunk.toString()));
                res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body }));
                res.on('error', reject);
            }).on('error', reject);
        });
    return { ask, agent };
}

const listening = (server: Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

test('a request under way at the end is answered, and its connection takes no other', async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
        requests += 1;
        setTimeout(() => res.writeHead(304).end(), 50);
    });
    const drain = drainable(server);
    await listening(server);
    const { ask, agent } = caller(server);
    const first = await ask();
    assert.equal(first.connection, 'keep-alive');
    const underWay = ask();
    await sleep(20);
    const ended = drain.end(5_000);
    assert.deepEqual(await underWay, { status: 304, connection: 'close', body: '' });
    await assert.rejects(ask(), { code: 'ECONNREFUSED' });
    assert.equal(await ended, true);
    assert.equal(requests, 2);
    agent.destroy();
});

test("a Hono app's server ends the same way", async () => {
    const app = new Hono().get('/', async (c) => {
        await sleep(50);
        return c.json({ ok: true });
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    const drain = drainable(server);
    await new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
    const { ask, agent } = caller(server);
    const underWay = ask();
    await sleep(20);
    const ended = drain.end(5_000);
    assert.deepEqual(await underWay, { status: 200, connection: 'close', body: '{"ok":true}' });
    assert.equal(await ended, true);
    agent.destroy();
});

test('an answer already begun is finished, then its connection closes', async () => {
    const server = createServer((_req, res) => {
        res.writeHead(200);
        res.write('begun, ');
        setTimeout(() => res.end('done'), 60);
    });
    const drain = drainable(server);
    await listening(server);
    const { ask, agent } = caller(server);
    const underWay = ask();
    await sleep(30);
    const ended = drain.end(5_000);
    assert.equal((await underWay).body, 'begun, done');
    assert.equal(await ended, true);
    agent.destroy();
});

test('what does not end by itself is cut off after the limit', async () => {
    const server = createServer((_req, res) => {
        res.writeHead(200);
        res.write('a followed log');
    });
    const drain = drainable(server);
    await listening(server);
    const { ask, agent } = caller(server);
    const underWay = ask();
    const cutOff = assert.rejects(underWay);
    await sleep(30);
    assert.equal(await drain.end(100), false);
    await cutOff;
    agent.destroy();
});
