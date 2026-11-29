/**
 * reveal: the Job of the keys demo. With the grant `decrypt` on the Key it
 * reads back what the Service stored, which the Service itself cannot. It
 * prints that it could, not the passwords: a Job's output is a log.
 */
import { keys } from '@openupstream/sdk/keys';
import { poolFromEnv } from '../shared/database.js';
import { log } from '../shared/http.js';
import { postgresStore } from './store.js';
import { revealed } from './vault.js';

const pool = poolFromEnv(1);
if (pool === undefined) {
    log({ msg: 'DATABASE_URL is not set: name a Database on the deploy (--database main:owner)' });
    process.exit(1);
}
const keyName = process.env['KEY_NAME'] ?? 'demo';
const client = keys();
const entries = await (await postgresStore(pool)).list();
// One after the other: a Service or Job may make 20 calls a second per Key, and all at once would be refused.
const decryptedCount = await entries.reduce(async (before, entry) => {
    const count = await before;
    const decrypted = await client.decryptText(keyName, entry.ciphertext, { user: entry.user });
    log(decrypted.ok ? { msg: 'decrypted', entry: revealed(entry.user, decrypted.value) } : { msg: 'not decrypted', user: entry.user, error: decrypted.error.message });
    return decrypted.ok ? count + 1 : count;
}, Promise.resolve(0));
log({ msg: 'reveal done', entries: entries.length, decrypted: decryptedCount });
await pool.end();
process.exit(decryptedCount === entries.length ? 0 : 1);
