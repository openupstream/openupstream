// The Postgres servers migration (ARCHITECTURE.md, decision 189,
// ADR-0015): every Database gets a server of its own under its id, and,
// until the contract release, the columns that moved stay equal on both
// tables, so the release before keeps working during a rollout (decision
// 163).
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

/** As the release before writes a Database: on `databases` alone. */
const insertOldStyle = async (projectId: string, name: string): Promise<string> => {
    const { rows } = await db.pool.query<{ id: string }>(
        `insert into databases (project_id, name, home_site, memory_mb, storage_gb, max_storage_gb) values ($1, $2, 'ovh-lim', 512, 4, 20) returning id`,
        [projectId, name],
    );
    return rows[0]?.id ?? '';
};

const server = async (id: string) =>
    (await db.pool.query('select project_id, name, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb, deleted_at, objects_removed_at from postgres_servers where id = $1', [id])).rows[0];

const databaseColumns = async (id: string) =>
    (await db.pool.query('select server_id, home_site, memory_mb, storage_gb, auto_grow, max_storage_gb from databases where id = $1', [id])).rows[0];

test('the migration gives every Database, deleted ones too, a server with its id, name and sizes', async () => {
    const after = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql') && name >= `${MIGRATION}.sql`).length;
    await run('down', after);
    const projectId = await newProject();
    const live = await insertOldStyle(projectId, 'main');
    const deleted = await insertOldStyle(projectId, 'old');
    await db.pool.query(`update databases set deleted_at = now() - interval '1 day', objects_removed_at = now() where id = $1`, [deleted]);
    await run('up', after);

    assert.deepEqual(await server(live), {
        project_id: projectId, name: 'main', home_site: 'ovh-lim', memory_mb: 512, storage_gb: 4, auto_grow: true, max_storage_gb: 20, deleted_at: null, objects_removed_at: null,
    });
    assert.equal((await databaseColumns(live))?.server_id, live);
    assert.notEqual((await server(deleted))?.deleted_at, null);
    assert.notEqual((await server(deleted))?.objects_removed_at, null);
});

test('a Database written as the release before writes it gets a server, which follows its changes and its delete', async () => {
    const projectId = await newProject();
    const id = await insertOldStyle(projectId, 'main');
    assert.equal((await server(id))?.memory_mb, 512);

    await db.pool.query('update databases set memory_mb = 1024, storage_gb = 8, auto_grow = false, max_storage_gb = null where id = $1', [id]);
    assert.deepEqual(
        { ...(await server(id)) },
        { project_id: projectId, name: 'main', home_site: 'ovh-lim', memory_mb: 1024, storage_gb: 8, auto_grow: false, max_storage_gb: null, deleted_at: null, objects_removed_at: null },
    );

    await db.pool.query('update databases set deleted_at = now() where id = $1', [id]);
    assert.notEqual((await server(id))?.deleted_at, null);
    await db.pool.query('update databases set objects_removed_at = now() where id = $1', [id]);
    assert.notEqual((await server(id))?.objects_removed_at, null);

    await db.pool.query('delete from databases where id = $1', [id]);
    assert.equal(await server(id), undefined);
});

test('a server made for the release before has the layout app; a Database must fit its server\'s layout', async () => {
    const projectId = await newProject();
    const id = await insertOldStyle(projectId, 'main');
    assert.equal((await db.pool.query('select layout from postgres_servers where id = $1', [id])).rows[0]?.layout, 'app');
    const check = (error: unknown) => error instanceof pg.DatabaseError && error.code === '23514';
    await assert.rejects(db.pool.query(`update databases set postgres_name = 'main' where id = $1`, [id]), check);
    const { rows } = await db.pool.query<{ id: string }>(
        `insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb, layout) values ($1, 'new', 'hetzner-fsn1', 256, 1, 'databases') returning id`,
        [projectId],
    );
    await assert.rejects(db.pool.query(`insert into databases (id, project_id, name, server_id) values ($1, $2, 'new', $1)`, [rows[0]?.id, projectId]), check);
});

test('the release before inserts a server and its Database the way #175 does: the server gets the layout app, so the insert works', async () => {
    const projectId = await newProject();
    const { rows } = await db.pool.query<{ id: string }>(
        `insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb) values ($1, 'during-rollout', 'hetzner-fsn1', 256, 1) returning id`,
        [projectId],
    );
    await db.pool.query(`insert into databases (id, project_id, name, server_id) values ($1, $2, 'during-rollout', $1)`, [rows[0]?.id, projectId]);
    assert.equal((await db.pool.query('select layout from postgres_servers where id = $1', [rows[0]?.id])).rows[0]?.layout, 'app');
});

test('a change on the server reaches its Databases, so the release before reads it there', async () => {
    const projectId = await newProject();
    const id = await insertOldStyle(projectId, 'main');
    await db.pool.query('update postgres_servers set memory_mb = 2048, storage_gb = 16 where id = $1', [id]);
    assert.deepEqual({ ...(await databaseColumns(id)) }, { server_id: id, home_site: 'ovh-lim', memory_mb: 2048, storage_gb: 16, auto_grow: true, max_storage_gb: 20 });
});

test('a Database inserted with a server takes the moved columns from it; the server must be in its Project', async () => {
    const projectId = await newProject();
    const otherProjectId = await newProject();
    const { rows } = await db.pool.query<{ id: string }>(
        `insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb, layout) values ($1, 'main', 'hetzner-fsn1', 256, 1, 'databases') returning id`,
        [projectId],
    );
    const serverId = rows[0]?.id ?? '';
    await db.pool.query(`insert into databases (id, project_id, name, server_id, postgres_name) values ($1, $2, 'main', $1, 'main')`, [serverId, projectId]);
    assert.deepEqual({ ...(await databaseColumns(serverId)) }, { server_id: serverId, home_site: 'hetzner-fsn1', memory_mb: 256, storage_gb: 1, auto_grow: true, max_storage_gb: null });
    await assert.rejects(
        db.pool.query(`insert into databases (project_id, name, server_id, postgres_name) values ($1, 'elsewhere', $2, 'elsewhere')`, [otherProjectId, serverId]),
        (error: unknown) => error instanceof pg.DatabaseError && error.code === '23503',
    );
});

test('a live server name is unique in its Project, a deleted one is free again', async () => {
    const projectId = await newProject();
    const insertServer = () =>
        db.pool.query<{ id: string }>(`insert into postgres_servers (project_id, name, home_site, memory_mb, storage_gb) values ($1, 'main', 'hetzner-fsn1', 256, 1) returning id`, [projectId]);
    const first = (await insertServer()).rows[0]?.id;
    await assert.rejects(insertServer(), (error: unknown) => error instanceof pg.DatabaseError && error.code === '23505');
    await db.pool.query('update postgres_servers set deleted_at = now() where id = $1', [first]);
    await insertServer();
});

test('creating a Database creates its server under its id and name; resizing sizes the server; deleting it deletes the server', async () => {
    const projectId = await newProject();
    const created = await createDatabase(db.pool, projectId, { name: 'main', homeSite: 'ovh-lim', memoryMb: 512, storageGb: 2 });
    assert.ok(created.ok);
    const id = created.value.id;
    assert.equal((await server(id))?.name, 'main');
    assert.equal((await databaseColumns(id))?.server_id, id);

    const resized = await updateDatabase(db.pool, projectId, id, { memoryMb: 1024 });
    assert.equal(resized?.memoryMb, 1024);
    assert.equal((await server(id))?.memory_mb, 1024);

    const taken = await createDatabase(db.pool, projectId, { name: 'main', homeSite: 'ovh-lim', memoryMb: 512, storageGb: 2 });
    assert.deepEqual(taken, { ok: false, error: { kind: 'name-taken', name: 'main' } });

    assert.equal(await deleteDatabase(db.pool, projectId, id), true);
    assert.notEqual((await server(id))?.deleted_at, null);
    assert.equal(await deleteDatabase(db.pool, projectId, id), false);
});
