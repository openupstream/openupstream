/**
 * The `migrate` Job of the worker demo: creates the queue's table and
 * gives each of the demo's containers the rights it needs on it, and no
 * others (ARCHITECTURE.md, decision 173). It runs as the Database's owner
 * (`--database main:owner`), as the worker Service's pre-deploy Job; the
 * worker and the other Jobs each connect with a role of their own, which
 * can do nothing until this Job has granted it something.
 *
 * Its arguments say which role does what: `worker=svc_worker
 * enqueue=job_enqueue cleanup=job_cleanup` on the platform, where a
 * Service's role is `svc_<name>` and a Job's `job_<name>`. Without
 * arguments it only creates the table, which is all a single local
 * Postgres user needs. A role exists once a deploy has named the Database,
 * a few seconds after it at most, so a named role that is not there yet is
 * waited for; one that never comes fails the run, and the Service keeps
 * running what it ran before.
 */
import { log } from '../shared/http.js';
import { poolFromEnv } from '../shared/database.js';
import { type Part, awaitRoles, migrate, parseRoles } from './store.js';
import { sleep } from './tasks.js';

const roles = parseRoles(process.argv.slice(2));
if (!roles.ok) {
    log({ msg: roles.error });
    process.exit(2);
}
const pool = poolFromEnv(2);
if (pool === undefined) {
    log({ msg: 'DATABASE_URL is not set: name a Database on the deploy (--database main:owner)' });
    process.exit(1);
}

const missing = await awaitRoles(pool, Object.values(roles.value), { tries: 30, wait: () => sleep(2000) });
if (missing.length > 0) {
    log({ msg: 'these roles do not exist: deploy their Service or Job with the Database named first', roles: missing });
    await pool.end();
    process.exit(1);
}
await migrate(pool, roles.value);
log({ msg: 'table created and rights granted', roles: roles.value satisfies Partial<Record<Part, string>> });
await pool.end();
