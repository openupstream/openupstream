/**
 * Services of one Project as the public API sees them, and every Service as
 * the Services operator gets it. Callers check first that the Project is
 * live and the caller's (projects/store.ts). The image's digest is resolved
 * by the caller before a row is written (registry.ts), so every row can be
 * deployed as it is.
 *
 * Deleting removes the row at once: a Service keeps no data, and the
 * Services operator removes its Deployment within one pass, as it does for
 * every object of its own no row asks for.
 *
 * A public Service has a hostname of its own (decision 182): a Domain of
 * the kind `service` with one Route `/` to it, which the Routes operator
 * serves like any other. It goes with the Service, or when the Service is
 * made private again.
 */
import { type CpuBurst, type ServiceRollout, type DefinitionDatabaseAccess, type NamedDatabase, type PreDeployState, type RowDatabase, type Service, type ServiceRow, type Site, serviceEnvSecret, servicePrivateUrl } from '@openupstream/sdk';
import { envVersionSql } from '../environment/version.js';
import pg from 'pg';
import { ACCOUNT_HELD, FOREIGN_KEY_VIOLATION, SERVICE_ORIGIN, SERVICE_ROUTED, UNIQUE_VIOLATION, unlessCodes } from '../db/errors.js';
import { inTransaction } from '../db/transaction.js';
import { parseImageReference, pinnedImage } from '../registry.js';
import { type Result, err, ok } from '../result.js';

interface Row {
    id: string;
    project_id: string;
    name: string;
    image: string;
    image_digest: string;
    deployed_at: Date;
    replicas: number;
    memory_mb: number;
    cpu_millicores: number;
    cpu_burst: CpuBurst;
    rollout: ServiceRollout;
    command: string[] | null;
    args: string[] | null;
    port: number | null;
    home_site: Site | null;
    has_registry_auth: boolean;
    secret_names: string[];
    variables: Record<string, string>;
    named_databases: NamedDatabase[];
    pre_deploy_job_id: string | null;
    pre_deploy_state: PreDeployState | null;
    pre_deploy_run: string | null;
    public_hostname: string | null;
    created_at: Date;
}

type Db = pg.Pool | pg.PoolClient;

/**
 * The Databases the row of the table or alias `t` names, in its order, as a
 * JSON array of `{name, access}`; one that was deleted since is left out.
 */
export const namedDatabasesSql = (t: string): string =>
    `coalesce(
        (select json_agg(json_build_object('name', d.name, 'access', x.e->>'access') order by x.ord)
         from jsonb_array_elements(${t}.databases) with ordinality x(e, ord)
         join databases d on d.id = (x.e->>'id')::uuid and d.deleted_at is null),
        '[]'::json
    )`;

/** What a definition stores of a Database it names. */
export interface StoredDatabase {
    readonly id: string;
    readonly access: DefinitionDatabaseAccess;
}

/** The columns toService reads, of the table aliased `t` when given. */
const columns = (t = '') =>
    `${t}id, ${t}project_id, ${t}name, ${t}image, ${t}image_digest, ${t}deployed_at, ${t}replicas, ${t}memory_mb,
     ${t}cpu_millicores, ${t}cpu_burst, ${t}rollout, ${t}command, ${t}args, ${t}port, ${t}home_site, ${t}registry_auth is not null as has_registry_auth, ${t}secret_names,
     ${t}variables, ${namedDatabasesSql(t === '' ? 'services' : t.slice(0, -1))} as named_databases, ${t}pre_deploy_job_id, ${t}pre_deploy_state, ${t}pre_deploy_run,
     (select d.hostname from domains d where d.service_id = ${t === '' ? 'services.' : t}id) as public_hostname, ${t}created_at`;
const COLUMNS = columns();

/** node-postgres sends arrays as Postgres arrays; jsonb wants their JSON. */
const asJson = (value: readonly string[] | null): string | null => (value === null ? null : JSON.stringify(value));

const toService = (row: Row): Service => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    image: row.image,
    imageDigest: row.image_digest,
    deployedAt: row.deployed_at.toISOString(),
    replicas: row.replicas,
    memoryMb: row.memory_mb,
    cpuMillicores: row.cpu_millicores,
    cpuBurst: row.cpu_burst,
    rollout: row.rollout,
    command: row.command,
    args: row.args,
    port: row.port,
    homeSite: row.home_site,
    registryAuth: row.has_registry_auth,
    secrets: row.secret_names,
    variables: row.variables,
    databases: row.named_databases,
    preDeployJobId: row.pre_deploy_job_id,
    preDeploy: row.pre_deploy_state === null ? null : { state: row.pre_deploy_state, runId: row.pre_deploy_run },
    publicHostname: row.public_hostname,
    privateUrl: servicePrivateUrl({ name: row.name, port: row.port, projectId: row.project_id }),
    createdAt: row.created_at.toISOString(),
});

/** Where a Service's sealed registry credentials are bound (secrets/store.ts, sealProjectValue). */
export const registryAuthName = (serviceId: string): string => `service/${serviceId}/registry-auth`;

export async function listServices(pool: pg.Pool, projectId: string): Promise<Service[]> {
    const { rows } = await pool.query<Row>(`select ${COLUMNS} from services where project_id = $1 order by created_at, id`, [projectId]);
    return rows.map(toService);
}

export async function getService(pool: Db, projectId: string, id: string): Promise<Service | undefined> {
    const { rows } = await pool.query<Row>(`select ${COLUMNS} from services where id = $1 and project_id = $2`, [id, projectId]);
    return rows.map(toService)[0];
}

/** A Service's sealed registry credentials; undefined when it has none or does not exist. */
export async function sealedRegistryAuth(pool: pg.Pool, projectId: string, id: string): Promise<Buffer | undefined> {
    const { rows } = await pool.query<{ registry_auth: Buffer | null }>(
        'select registry_auth from services where id = $1 and project_id = $2',
        [id, projectId],
    );
    return rows[0]?.registry_auth ?? undefined;
}

/** A Service as it is written; `id` is chosen before, since its sealed credentials are bound to it. */
export interface ServiceRecord {
    readonly id: string;
    readonly name: string;
    readonly image: string;
    readonly imageDigest: string;
    readonly replicas: number;
    readonly memoryMb: number;
    readonly cpuMillicores: number;
    readonly cpuBurst: CpuBurst;
    readonly rollout: ServiceRollout;
    /** Instead of the image's entrypoint and command (decision 239); the image's when left out. */
    readonly command?: readonly string[] | undefined;
    readonly args?: readonly string[] | undefined;
    /** null: a worker, which serves no HTTP. */
    readonly port: number | null;
    readonly homeSite: Site | null;
    readonly registryAuth: Buffer | null;
    /** What its definition names for its containers (decision 170); none when left out. */
    readonly secrets?: readonly string[] | undefined;
    readonly variables?: Readonly<Record<string, string>> | undefined;
    /** Its pre-deploy Job (decision 173): its first rollout then waits for that Job's run. */
    readonly preDeployJobId?: string | undefined;
    /** The Databases it names (decision 173), by id; none when left out. */
    readonly databases?: readonly StoredDatabase[] | undefined;
    /** Its own hostname, when it is public (decision 182); it needs a port. */
    readonly publicHostname?: string | undefined;
}

/**
 * Gives the Service the hostname, with a Route `/` to it, unless it has one
 * already. The caller has the Service's row locked, with its port.
 */
const makePublic = (client: pg.PoolClient, projectId: string, serviceId: string, hostname: string) =>
    client.query(
        `with domain as (
             insert into domains (project_id, hostname, kind, verified_at, service_id) values ($1, $3, 'service', now(), $2)
             on conflict (service_id) where service_id is not null do nothing
             returning id
         )
         insert into routes (project_id, domain_id, path_prefix, service_id) select $1, id, '/', $2 from domain`,
        [projectId, serviceId, hostname],
    );

/**
 * Every stored change of a Service is a deploy, and each one gets its row in
 * `service_deploys` in the statement that stores it (decision 177,
 * ./deploy-times.ts): an insert over the CTE `cte`, which returns the
 * Service's columns and its `pre_deploy_seq`. `requestedAt` is the
 * parameter with the request's arrival; null stands for now.
 */
const recordDeploySql = (cte: string, requestedAt: string): string =>
    `insert into service_deploys (service_id, project_id, requested_at, pre_deploy_seq)
     select id, project_id, coalesce(${requestedAt}::timestamptz, now()), case when pre_deploy_job_id is null then null else pre_deploy_seq end
     from ${cte}`;

export type CreateServiceError =
    | { readonly kind: 'name-taken'; readonly name: string }
    | { readonly kind: 'held' }
    | { readonly kind: 'project-deleted' };

export async function createService(
    pool: pg.Pool,
    projectId: string,
    record: ServiceRecord,
    requestedAt?: Date,
): Promise<Result<Service, CreateServiceError>> {
    return inTransaction(pool, (client) => insertService(client, projectId, record, requestedAt), (result) => result.ok);
}

async function insertService(
    client: pg.PoolClient,
    projectId: string,
    record: ServiceRecord,
    requestedAt?: Date,
): Promise<Result<Service, CreateServiceError>> {
    const inserted = await unlessCodes<pg.QueryResult<Row>, CreateServiceError>(
        client.query<Row>(
            `with created as (
                 insert into services (id, project_id, name, image, image_digest, replicas, memory_mb, cpu_millicores, port, home_site, registry_auth,
                                       secret_names, variables, env_version, pre_deploy_job_id, pre_deploy_state, pre_deploy_seq, databases, cpu_burst, rollout, command, args)
                 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ${envVersionSql('$2::uuid', '$12::text[]')},
                         $14, case when $14::uuid is null then null else 'pending' end, case when $14::uuid is null then 0 else 1 end, $15, $17, $18, $19, $20)
                 returning ${COLUMNS}, pre_deploy_seq
             ), deploy as (${recordDeploySql('created', '$16')})
             select * from created`,
            [
                record.id,
                projectId,
                record.name,
                record.image,
                record.imageDigest,
                record.replicas,
                record.memoryMb,
                record.cpuMillicores,
                record.port,
                record.homeSite,
                record.registryAuth,
                [...(record.secrets ?? [])],
                JSON.stringify(record.variables ?? {}),
                record.preDeployJobId ?? null,
                JSON.stringify(record.databases ?? []),
                requestedAt ?? null,
                record.cpuBurst,
                record.rollout,
                asJson(record.command ?? null),
                asJson(record.args ?? null),
            ],
        ),
        {
            [UNIQUE_VIOLATION]: { kind: 'name-taken', name: record.name },
            [ACCOUNT_HELD]: { kind: 'held' },
            [FOREIGN_KEY_VIOLATION]: { kind: 'project-deleted' },
        },
    );
    if (!inserted.ok) {
        return inserted;
    }
    const service = toService(inserted.value.rows[0] as Row);
    if (record.publicHostname === undefined) {
        return ok(service);
    }
    await makePublic(client, projectId, service.id, record.publicHostname);
    return ok({ ...service, publicHostname: record.publicHostname });
}

/**
 * The columns a change writes; undefined leaves one as it is. A new digest
 * also moves `deployed_at`: the Service was deployed again, even when the
 * digest stayed the same.
 */
export interface ServiceChanges {
    readonly image?: string | undefined;
    readonly imageDigest?: string | undefined;
    readonly replicas?: number | undefined;
    readonly memoryMb?: number | undefined;
    readonly cpuMillicores?: number | undefined;
    readonly cpuBurst?: CpuBurst | undefined;
    readonly rollout?: ServiceRollout | undefined;
    /** null: the image's again. */
    readonly command?: readonly string[] | null | undefined;
    readonly args?: readonly string[] | null | undefined;
    readonly port?: number | null | undefined;
    readonly homeSite?: Site | null | undefined;
    readonly registryAuth?: Buffer | null | undefined;
    /** Each replaces the whole list or map. */
    readonly secrets?: readonly string[] | undefined;
    readonly variables?: Readonly<Record<string, string>> | undefined;
    /** null: no pre-deploy Job any more. */
    readonly preDeployJobId?: string | null | undefined;
    /** Replaces the whole list. */
    readonly databases?: readonly StoredDatabase[] | undefined;
    /**
     * Makes it public with this hostname, unless it is public already; null
     * makes it private. Not a deploy: its pods stay as they are.
     */
    readonly publicHostname?: string | null | undefined;
}

type ColumnChange = Exclude<keyof ServiceChanges, 'publicHostname'>;

const COLUMN_OF: Record<ColumnChange, string> = {
    image: 'image',
    imageDigest: 'image_digest',
    replicas: 'replicas',
    memoryMb: 'memory_mb',
    cpuMillicores: 'cpu_millicores',
    cpuBurst: 'cpu_burst',
    rollout: 'rollout',
    command: 'command',
    args: 'args',
    port: 'port',
    homeSite: 'home_site',
    registryAuth: 'registry_auth',
    secrets: 'secret_names',
    variables: 'variables',
    preDeployJobId: 'pre_deploy_job_id',
    databases: 'databases',
};

/** The pre-deploy Job a Service has after `changes`, as SQL over the statement's parameters and the row before it. */
const preDeployJobSql = (changes: ServiceChanges, entries: readonly ColumnChange[]): string =>
    changes.preDeployJobId === undefined ? 'pre_deploy_job_id' : `$${entries.indexOf('preDeployJobId') + 3}::uuid`;

/** A change's value as its column takes it: what goes into jsonb as JSON, the rest as it is. */
const columnValue = (changes: ServiceChanges, key: ColumnChange): unknown => {
    switch (key) {
        case 'variables':
        case 'databases':
            return JSON.stringify(changes[key]);
        case 'command':
        case 'args':
            return asJson(changes[key] ?? null);
        case 'secrets':
            return [...(changes.secrets ?? [])];
        default:
            return changes[key];
    }
};

export type UpdateServiceError = 'not-found' | 'routed' | 'origin' | 'no-port';

/**
 * The changed Service; `routed` when the change removes the port of a
 * Service a Route serves (its own hostname's too, unless it is made private
 * with the same change), `origin` when a Function names it as an origin
 * (decision 216), `no-port` when a Service without a port is made public.
 */
export async function updateService(
    pool: pg.Pool,
    projectId: string,
    id: string,
    changes: ServiceChanges,
    requestedAt?: Date,
): Promise<Result<Service, UpdateServiceError>> {
    return inTransaction(pool, (client) => changeService(client, projectId, id, changes, requestedAt), (result) => result.ok);
}

async function changeService(
    client: pg.PoolClient,
    projectId: string,
    id: string,
    changes: ServiceChanges,
    requestedAt?: Date,
): Promise<Result<Service, UpdateServiceError>> {
    if (changes.publicHostname === null) {
        // First, so the same change may remove the port its Route held.
        await client.query("delete from domains where service_id = $1 and project_id = $2 and kind = 'service'", [id, projectId]);
    }
    const entries = (Object.keys(COLUMN_OF) as ColumnChange[]).filter((key) => changes[key] !== undefined);
    const assignments = [
        ...entries.map((key, i) => `${COLUMN_OF[key]} = $${i + 3}`),
        ...(changes.imageDigest === undefined ? [] : ['deployed_at = now()']),
        // Naming its first Secret changes the pod template anyway (it gets `envFrom`): the version is recorded with
        // it, so the Service rolls once and not again when the secrets pass has written the values. With a list
        // before, the pass records it after its write, so no pod restarts into the old values.
        ...(changes.secrets === undefined
            ? []
            : [`env_version = case when cardinality(secret_names) = 0 then ${envVersionSql('services.project_id', `$${entries.indexOf('secrets') + 3}::text[]`)} else env_version end`]),
        // Every change is a deploy, and one of a Service with a pre-deploy Job waits for that Job's run
        // (decision 173, ./pre-deploy.ts): set in the statement that stores the change, so the operator never
        // sees the new definition without the hold. The Job is the one this change gives, else the one it has.
        // A deploy rolls the Service, so its pod template takes over the request the sizing pass wants (decision 193);
        // a new memory size starts the history again, at the limit. Right-hand sides read the row as it was.
        // Only a memory size that differs from the stored one resets; one sent unchanged is an ordinary deploy.
        ...(changes.memoryMb !== undefined
            ? [
                  `memory_request_mb = case when memory_mb = $${entries.indexOf('memoryMb') + 3}::integer then memory_request_mb end`,
                  `template_memory_request_mb = case when memory_mb = $${entries.indexOf('memoryMb') + 3}::integer then memory_request_mb end`,
                  `memory_sized_since = case when memory_mb = $${entries.indexOf('memoryMb') + 3}::integer then memory_sized_since else now() end`,
              ]
            : entries.length === 0
              ? []
              : ['template_memory_request_mb = memory_request_mb']),
        ...(entries.length === 0
            ? []
            : [
                  `pre_deploy_state = case when ${preDeployJobSql(changes, entries)} is null then null else 'pending' end`,
                  'pre_deploy_run = null',
                  `pre_deploy_seq = pre_deploy_seq + case when ${preDeployJobSql(changes, entries)} is null then 0 else 1 end`,
              ]),
    ];
    const updated =
        assignments.length === 0
            ? ok(await getService(client, projectId, id))
            : await unlessCodes(
                  client
                      .query<Row>(
                          `with updated as (update services set ${assignments.join(', ')} where id = $1 and project_id = $2 returning ${COLUMNS}, pre_deploy_seq),
                                deploy as (${recordDeploySql('updated', `$${entries.length + 3}`)})
                           select * from updated`,
                          [id, projectId, ...entries.map((key) => columnValue(changes, key)), requestedAt ?? null],
                      )
                      .then(({ rows }) => rows.map(toService)[0]),
                  { [SERVICE_ROUTED]: 'routed' as const, [SERVICE_ORIGIN]: 'origin' as const },
              );
    if (!updated.ok) {
        return updated;
    }
    if (updated.value === undefined) {
        return err('not-found');
    }
    if (changes.secrets?.length === 0) {
        // It names no Secret any more: its Kubernetes Secret goes (decision 170).
        await queueEnvSecretRemoval(client, projectId, serviceEnvSecret({ id }));
    }
    if (typeof changes.publicHostname !== 'string' || updated.value.publicHostname !== null) {
        return ok(updated.value);
    }
    // Share-locked until the Route is committed, so the port cannot go under it (as createServiceRoute does).
    const locked = await client.query<{ port: number | null }>('select port from services where id = $1 and project_id = $2 for share', [id, projectId]);
    if ((locked.rows[0]?.port ?? null) === null) {
        return err('no-port');
    }
    await makePublic(client, projectId, id, changes.publicHostname);
    const changed = await getService(client, projectId, id);
    return changed === undefined ? err('not-found') : ok(changed);
}

/** Leaves a definition's Kubernetes Secret for the secrets pass to delete, which tries until it is gone. */
export async function queueEnvSecretRemoval(pool: Db, projectId: string, name: string): Promise<void> {
    await pool.query('insert into env_secret_removals (project_id, name) values ($1, $2) on conflict do nothing', [projectId, name]);
}

export type DeleteServiceOutcome = 'deleted' | 'not-found' | 'routed' | 'origin';

/** Which use a foreign key violation on deleting a Service stands for: a Function's origin or a Route. */
const refusedBy = (error: unknown): DeleteServiceOutcome | undefined =>
    error instanceof pg.DatabaseError && error.code === FOREIGN_KEY_VIOLATION
        ? (error.constraint ?? '').startsWith('function_origins_')
            ? 'origin'
            : 'routed'
        : undefined;

/**
 * A Service that a Route of one of the Project's Domains still targets, or
 * that a Function names as an origin (decision 216), is not deleted; its
 * own hostname goes with it (the foreign key cascades).
 */
export async function deleteService(pool: pg.Pool, projectId: string, id: string): Promise<DeleteServiceOutcome> {
    const routed = await pool.query(
        "select 1 from routes r join domains d on d.id = r.domain_id where r.service_id = $1 and d.kind <> 'service'",
        [id],
    );
    if ((routed.rowCount ?? 0) > 0) {
        return 'routed';
    }
    const named = await pool.query('select 1 from function_origins where service_id = $1 limit 1', [id]);
    if ((named.rowCount ?? 0) > 0) {
        return 'origin';
    }
    // With the row goes its Kubernetes Secret: queued in the same statement, so a deleted Service never leaves its values behind.
    // A Route or an origin created in between: the deferred foreign key refuses the delete.
    return pool
        .query<{ deleted: string }>(
            `with gone as (delete from services where id = $1 and project_id = $2 returning id, project_id),
                  queued as (insert into env_secret_removals (project_id, name) select project_id, $3 from gone on conflict do nothing)
             select count(*) as deleted from gone`,
            [id, projectId, serviceEnvSecret({ id })],
        )
        .then(
            (deleted): DeleteServiceOutcome => (deleted.rows[0]?.deleted === '1' ? 'deleted' : 'not-found'),
            (error: unknown) => refusedBy(error) ?? Promise.reject(error),
        );
}

/**
 * Where a single replica of a Service, or a Job's runs, go, in SQL over the
 * table aliased `t`: its home_site, else the Home site of its Project's
 * oldest live Postgres server (decision 189), else the default Site, the query parameter
 * `defaultSite` (ARCHITECTURE.md, "Containers"; ADR-0007).
 */
export const siteOf = (t: string, defaultSite: string): string =>
    `coalesce(
        ${t}.home_site,
        (select oldest.home_site from postgres_servers oldest where oldest.project_id = ${t}.project_id and oldest.deleted_at is null
         order by oldest.created_at, oldest.id limit 1),
        ${defaultSite}::text
    )`;

/**
 * The Databases the row aliased `t` names, in its order, as a JSON array of
 * `{id, name, access, role}`: its containers get a DATABASE_URL for each
 * (decisions 97 and 173). `role` is the definition's own role there, when
 * it names the Database with `own` and the Database has said the role is
 * there with its login (databases/readiness.ts); `column` is that
 * definition's in `definition_roles`.
 */
export const databasesOf = (t: string, column: 'service_id' | 'job_id'): string =>
    `coalesce(
        (select json_agg(
                    json_build_object('id', d.id, 'name', d.name, 'postgresName', d.postgres_name, 'serverId', d.server_id, 'access', x.e->>'access',
                                      'role', case when r.id is null then null else json_build_object('id', r.id, 'name', r.name) end)
                    order by x.ord)
         from jsonb_array_elements(${t}.databases) with ordinality x(e, ord)
         join databases d on d.id = (x.e->>'id')::uuid and d.deleted_at is null
         left join definition_roles r on r.database_id = d.id and r.${column} = ${t}.id and r.active and r.ready_at is not null),
        '[]'::json
    )`;

/** A named Database as the query above gives it. */
export interface NamedRow {
    readonly id: string;
    readonly name: string;
    readonly postgresName: string | null;
    readonly serverId?: string;
    readonly access: DefinitionDatabaseAccess;
    readonly role: { readonly id: string; readonly name: string } | null;
}

/** The Databases of a row for the operators: with the role where the definition has one. */
export const rowDatabases = (named: readonly NamedRow[]): RowDatabase[] =>
    named.map((database) => ({
        id: database.id,
        name: database.name,
        ...(database.postgresName === null || database.postgresName === undefined ? {} : { postgresName: database.postgresName }),
        ...(database.serverId === undefined ? {} : { serverId: database.serverId }),
        access: database.access,
        ...(database.role === null ? {} : { role: database.role }),
    }));

/**
 * Whether a definition names a Database with a role of its own that is not
 * ready: not stored yet (between the definition's write and its roles'),
 * or not yet there with its login in the Database. Its pods could not log
 * in, so the operators wait.
 */
export const awaitsRole = (named: readonly NamedRow[]): boolean => named.some((database) => database.access === 'own' && database.role === null);

interface OperatorRow extends Row {
    project_name: string;
    account_id: string;
    project_created_at: Date;
    site: Site;
    env_version: string;
    databases: NamedRow[];
    key_access: boolean;
    mail_access: boolean;
    template_memory_request_mb: number | null;
}

/**
 * Every Service of a live Project (or of one Project), as the Services
 * operator needs it, and as the API compares it with the Deployment: the
 * pinned image, where a single replica runs, what it names for its
 * containers and the version of its named Secrets that is in the cluster
 * (secrets/render.ts).
 */
export async function listServiceRows(pool: pg.Pool, defaultSite: Site, projectId?: string): Promise<ServiceRow[]> {
    const { rows } = await pool.query<OperatorRow>(
        `select ${columns('s.')},
                p.name as project_name, p.account_id, p.created_at as project_created_at,
                ${siteOf('s', '$2')} as site,
                coalesce(s.env_version, '') as env_version,
                ${databasesOf('s', 'service_id')} as databases,
                exists (select 1 from key_grants kg where kg.service_id = s.id) as key_access,
                exists (select 1 from mail_grants mg where mg.service_id = s.id) as mail_access,
                s.template_memory_request_mb
         from services s join projects p on p.id = s.project_id
         where p.deleted_at is null and ($1::uuid is null or s.project_id = $1)
         order by s.project_id, s.created_at, s.id`,
        [projectId ?? null, defaultSite],
    );
    return rows.flatMap((row) => {
        // Only an image that parsed was ever written; a row that does not is left out, not deployed wrongly.
        const image = parseImageReference(row.image);
        if (!image.ok) {
            return [];
        }
        const service = toService(row);
        return [
            {
                project: { id: row.project_id, accountId: row.account_id, name: row.project_name, createdAt: row.project_created_at.toISOString() },
                service: {
                    id: service.id,
                    name: service.name,
                    image: service.image,
                    imageDigest: service.imageDigest,
                    replicas: service.replicas,
                    memoryMb: service.memoryMb,
                    cpuMillicores: service.cpuMillicores,
                    cpuBurst: service.cpuBurst,
                    rollout: service.rollout,
                    ...(service.command === null ? {} : { command: service.command }),
                    ...(service.args === null ? {} : { args: service.args }),
                    port: service.port,
                },
                pinnedImage: pinnedImage(image.value, service.imageDigest),
                site: row.site,
                secrets: row.secret_names,
                variables: row.variables,
                envVersion: row.env_version,
                // Only when set, so a Service without a pre-deploy Job has the row it had.
                ...(row.pre_deploy_state === 'pending' || row.pre_deploy_state === 'running' || row.pre_deploy_state === 'failed' || awaitsRole(row.databases)
                    ? { held: true }
                    : {}),
                databases: rowDatabases(row.databases),
                keyAccess: row.key_access,
                // Only when set, so a row without a grant is the one it was.
                ...(row.mail_access ? { mailAccess: true } : {}),
                // Only when below the limit, so a Service the sizing pass has not lowered keeps the row it had.
                ...(row.template_memory_request_mb !== null && row.template_memory_request_mb < service.memoryMb
                    ? { memoryRequestMb: row.template_memory_request_mb }
                    : {}),
            },
        ];
    });
}
