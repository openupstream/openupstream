/**
 * keys: a Service that stores passwords it cannot read back
 * (ARCHITECTURE.md, "Keys"; decisions 167 to 169). It encrypts with the Key
 * KEY_NAME (default `demo`) of its Project through `@openupstream/sdk/keys`
 * and keeps the ciphertexts in the Project's Database. Give it the grant
 * `encrypt`, and the Job `reveal` (this image, `node
 * examples/dist/keys/reveal.js`) the grant `decrypt`.
 */
import { createServer } from 'node:http';
import { keys } from '@openupstream/sdk/keys';
import { poolFromEnv } from '../shared/database.js';
import { log, portFromEnv, sendJson } from '../shared/http.js';
import { postgresStore } from './store.js';
import { vaultHandler } from './vault.js';

const pool = poolFromEnv(5);
if (pool === undefined) {
    log({ msg: 'DATABASE_URL is not set: name a Database on the deploy (--database main:owner)' });
    process.exit(1);
}
const keyName = process.env['KEY_NAME'] ?? 'demo';
const handler = vaultHandler({ store: await postgresStore(pool), keys: keys(), keyName });
const server = createServer((request, response) => {
    handler(request, response).catch((error: unknown) => {
        log({ msg: 'request failed', error: error instanceof Error ? error.message : String(error) });
        if (!response.headersSent) {
            sendJson(response, 503, { error: 'the database did not answer' });
        }
    });
});
server.listen(portFromEnv(), () => log({ msg: 'keys demo listening', port: portFromEnv(), key: keyName }));

process.on('SIGTERM', () => {
    log({ msg: 'stopping' });
    server.close(() => void pool.end().then(() => process.exit(0)));
});
