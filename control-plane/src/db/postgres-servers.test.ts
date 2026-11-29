// The Postgres servers (ARCHITECTURE.md, decision 189, ADR-0015): every
// Database is on a server, which the migration gave each existing one
// under its id and name. The columns that moved went from `databases` in
// the contract release (decision 163).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import pg from 'pg';
import { runner } from 'node-pg-migrate';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { MIGRATIONS_DIR } from './migrate.js';
import { createDatabase, deleteDatabase, updateDatabase } from '../databases/store.js';

const MIGRATION = '1765600000000_postgres-servers';

let db: TestDatabase;

before(async () => {
    db = await createTestDatabase();
});

after(async () => {
    await db.close();
});

const run = async (direction: 'up' | 'down', count: number) =>
    runner({ databaseUrl: db.url, dir: MIGRATIONS_DIR, migrationsTable: 'pgmigrations', direction, count, checkOrder: true, log: () => {} });

const newProject = async (): Promise<string> => {
    const account = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('acme-' || md5(random()::text)) returning id`);
    const project = await db.pool.query<{ id: string }>(`insert into projects (account_id, name) values ($1, 'shop') returning id`, [account.rows[0]?.id]);
    return project.rows[0]?.id ?? '';
};

const server = async (id: string) =>
    (await db.pool.query('select project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb, layout, deleted_at, objects_removed_at from postgres_servers where id = $1', [id])).rows[0];

const insertServer = async (projectId: string, name: string, layout: 'app' | 'databases') =>
    (
        await db.pool.query<{ id: string }>(
            `insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb, layout) values ($1, $2, 'hetzner-fsn1', 256, 1, $3) returning id`,
            [projectId, name, layout],
        )
    ).rows[0]?.id ?? '';

const fitsLayout = (error: unknown) => error instanceof pg.DatabaseError && error.code === '23514';

test('the migration gives every Database, deleted ones too, a server with its id, name and sizes, and the layout app', async () => {
    const migrations = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql') && name >= `${MIGRATION}.sql`).length;
    await run('down', migrations);
    const projectId = await newProject();
    const insertOld = async (name: string) =>
        (
            await db.pool.query<{ id: string }>(
                `insert into databases (project_id, name, home_site, memory_mb, storage_gb, max_storage_gb) values ($1, $2, 'ovh-lim', 512, 4, 20) returning id`,
                [projectId, name],
            )
        ).rows[0]?.id ?? '';
    const live = await insertOld('main');
    const deleted = await insertOld('old');
    await db.pool.query(`update databases set deleted_at = now() - interval '1 day', objects_removed_at = now() where id = $1`, [deleted]);
    await run('up', migrations);

    assert.deepEqual(
        { ...(await server(live)) },
        { project_id: projectId, name: 'main', home_site: 'ovh-lim', memory_mb: 512, storage_gb: 4, auto_grow: true, max_storage_gb: 20, layout: 'app', deleted_at: null, objects_removed_at: null },
    );
    assert.equal((await db.pool.query('select server_id from databases where id = $1', [live])).rows[0]?.server_id, live);
    assert.notEqual((await server(deleted))?.deleted_at, null);
    assert.notEqual((await server(deleted))?.objects_removed_at, null);
    const columns = await db.pool.query(`select column_name from information_schema.columns where table_name = 'databases' and column_name in ('memory_mb', 'home_site')`);
    assert.equal(columns.rowCount, 0, 'the contract took the moved columns away');
});

test('a Database must fit its server\'s layout: names on `databases`, none on `app`', async () => {
    const projectId = await newProject();
    const appServer = await insertServer(projectId, 'old', 'app');
    await db.pool.query(`insert into databases (id, project_id, name, server_id) values ($1, $2, 'old', $1)`, [appServer, projectId]);
    await assert.rejects(db.pool.query(`update databases set postgres_name = 'old' where id = $1`, [appServer]), fitsLayout);
    const layoutServer = await insertServer(projectId, 'new', 'databases');
    await assert.rejects(db.pool.query(`insert into databases (id, project_id, name, server_id) values ($1, $2, 'new', $1)`, [layoutServer, projectId]), fitsLayout);
    await db.pool.query(`insert into databases (id, project_id, name, server_id, postgres_name) values ($1, $2, 'new', $1, 'new')`, [layoutServer, projectId]);
});

test('a Database\'s server must be in its Project', async () => {
    const projectId = await newProject();
    const otherProjectId = await newProject();
    const serverId = await insertServer(projectId, 'main', 'databases');
    await assert.rejects(
        db.pool.query(`insert into databases (project_id, name, server_id, postgres_name) values ($1, 'elsewhere', $2, 'elsewhere')`, [otherProjectId, serverId]),
        (error: unknown) => error instanceof pg.DatabaseError && error.code === '23503',
    );
});

test('a live server name is unique in its Project, a deleted one is free again', async () => {
    const projectId = await newProject();
    const first = await insertServer(projectId, 'main', 'databases');
    await assert.rejects(insertServer(projectId, 'main', 'databases'), (error: unknown) => error instanceof pg.DatabaseError && error.code === '23505');
    await db.pool.query('update postgres_servers set deleted_at = now() where id = $1', [first]);
    await insertServer(projectId, 'main', 'databases');
});

test('creating a Database creates its server under its id and name; resizing sizes the server; deleting it deletes the server', async () => {
    const projectId = await newProject();
    const created = await createDatabase(db.pool, projectId, { name: 'main', homeSite: 'ovh-lim', memoryMb: 512, storageGb: 2 });
    assert.ok(created.ok);
    const id = created.value.id;
    assert.equal((await server(id))?.name, 'main');
    assert.equal((await db.pool.query('select server_id from databases where id = $1', [id])).rows[0]?.server_id, id);

    const resized = await updateDatabase(db.pool, projectId, id, { memoryMb: 1024 });
    assert.equal(resized?.memoryMb, 1024);
    assert.equal((await server(id))?.memory_mb, 1024);

    const taken = await createDatabase(db.pool, projectId, { name: 'main', homeSite: 'ovh-lim', memoryMb: 512, storageGb: 2 });
    assert.deepEqual(taken, { ok: false, error: { kind: 'server-name-taken', server: 'main', databases: ['main'] } });

    assert.equal(await deleteDatabase(db.pool, projectId, id), true);
    assert.notEqual((await server(id))?.deleted_at, null);
    assert.equal(await deleteDatabase(db.pool, projectId, id), false);
});
