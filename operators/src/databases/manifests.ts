/**
 * Database → Kubernetes objects (ARCHITECTURE.md, "Postgres" and "Backups").
 *
 * One Database becomes four objects in its Project's namespace:
 *
 * A development server (decision 201) has one instance, one PgBouncer, no
 * WAL archiving and no ScheduledBackup; its ObjectStore stays, so backups
 * from a time it was production can still be restored.
 *
 * - a CloudNativePG `Cluster` with two instances: the primary in the Home
 *   site, the standby in another compute Site (ADR-0007; one instance, no
 *   standby, on a single-node dev cluster: decision 112);
 * - a PgBouncer `Pooler` of type `rw`, so it follows the primary;
 * - a Barman Cloud `ObjectStore` on Hetzner Object Storage NBG1, the WAL
 *   archive and base backup target;
 * - a `ScheduledBackup` taking base backups into it.
 *
 * The Cluster also carries the callers' own roles (decision 126, ADR-0005),
 * which CloudNativePG creates with the password from each role's Secret;
 * the control plane writes those Secrets.
 *
 * Pure: no I/O. Invalid input is returned as errors, never thrown.
 */
import {
    SITE_ID,
    DATABASE_MIN_MEMORY_MB,
    type Database,
    type DatabaseAccess,
    ADMIN_ROLE,
    CLEANER_ROLE,
    CLEANUP_FUNCTION,
    CONNECT_GROUP_ROLE,
    type DatabaseRoleRow,
    type DefinitionRoleRow,
    PLATFORM_SCHEMA,
    databaseAdminSecret,
    type Project,
    type Site,
    clusterName,
    databaseAppVerifierSecret,
    databaseCpuMillicores,
    databaseRoleName,
    databaseRoleSecret,
    type PostgresNames,
    type PostgresTier,
    POSTGRES_VERSIONS,
    archiveServerName,
    poolerName,
    postgresNamesOf,
    readPoolerName,
} from '@openupstream/sdk';
import type { Cluster, ObjectStore, Pooler, ScheduledBackup } from '../generated/index.js';
import {
    DNS_LABEL,
    LABELS,
    MANAGED_BY,
    type Manifest,
    type ObjectMeta,
    UUID,
    ZONE_LABEL,
    projectNamespace,
    requireComputeSite,
} from '../kubernetes.js';
import { type Result, err, ok } from '../result.js';

export const BARMAN_CLOUD_PLUGIN = 'barman-cloud.cloudnative-pg.io';

/** Hetzner Object Storage in Nuremberg, where no Database instance runs. */
export const BACKUP_ENDPOINT = 'https://nbg1.your-objectstorage.com';

/** The keys of the backup credentials Secret. */
export const BACKUP_CREDENTIAL_KEYS = { accessKeyId: 'ACCESS_KEY_ID', secretAccessKey: 'ACCESS_SECRET_KEY' } as const;

export const DATABASE_INSTANCES = 2;
export const POOLER_INSTANCES = 2;

/**
 * How the cluster is laid out (ARCHITECTURE.md, decision 112): one node per
 * Site, or a single node standing in for all of them, for development only.
 */
export type ClusterLayout = 'multi-node' | 'single-node';

/** Whether a server runs as development (decision 201); a row from before tiers is production. */
export const isDevelopment = (database: { readonly tier?: PostgresTier | undefined }): boolean => database.tier === 'development';

/** Instances of a Database's Cluster and of its Pooler: one per compute Site, or one on a single node or for a development server. */
export const instancesFor = (layout: ClusterLayout | undefined, tier?: PostgresTier): { database: number; pooler: number } =>
    layout === 'single-node' || tier === 'development' ? { database: 1, pooler: 1 } : { database: DATABASE_INSTANCES, pooler: POOLER_INSTANCES };

/**
 * A primary in a dark Site sends no TCP reset, so without these PgBouncer
 * keeps its connections to it until server_idle_timeout (10 minutes) and
 * writes stall long after the failover (measured 2026-10-17). Keepalives
 * drop an idle dead connection after about 25 s, tcp_user_timeout one with
 * unacknowledged data after 10 s.
 */
export const POOLER_DEAD_SERVER_DETECTION = {
    tcp_keepalive: '1',
    tcp_keepidle: '10',
    tcp_keepintvl: '5',
    tcp_keepcnt: '3',
    tcp_user_timeout: '10000',
    server_connect_timeout: '5',
} as const;

/**
 * One failed login to Postgres (the old primary going down in a restart)
 * makes PgBouncer refuse every client for server_login_retry, 15 s by
 * default. At 1 s a memory resize paused writes for 12 s instead of 16 s
 * (dev cluster, 2026-11-15).
 */
export const POOLER_LOGIN_RETRY = { server_login_retry: '1' } as const;

/**
 * What the Pooler to the standby sets apart from the primary's (decision
 * 157; dev cluster, 2026-11-28).
 *
 * - It queues a query for 30 s while no standby answers, then fails it.
 *   PgBouncer's 120 s would hang every read for two minutes during a Site
 *   outage; a restart of the standby left readers waiting 15 s, which 30 s
 *   rides out.
 * - It closes a connection to Postgres after 30 s instead of an hour. A
 *   standby that is promoted keeps the connections it has, so the Pooler
 *   went on reading from what had become the primary, 40 s after a
 *   switchover and with no end in sight. A connection opened anew goes
 *   through the `ro` Service, to an instance that is a standby then.
 */
/**
 * The CPU each PgBouncer of a Pooler requests (decision 194): no memory,
 * no limit. Without a request it had the lowest CPU weight on its node,
 * below every Service once those burst into idle cores (decision 192), so
 * one busy Service could slow every Database's connections there.
 */
export const POOLER_CPU_MILLICORES = 25;

export const READ_POOLER = { query_wait_timeout: '30', server_lifetime: '30' } as const;

/**
 * How a rolling restart (a new memory size, a new image) treats the
 * primary (decision 110): restarted in place, after the standby, so it
 * stays in its Home site; its smart shutdown waits at most 30 s for
 * PgBouncer's connections, which never close by themselves, instead of
 * CloudNativePG's 180 s. Writes keep flowing during that wait; a resize
 * took 1.5 instead of 4 minutes, with one pause of 12 s.
 */
export const PRIMARY_RESTART = { primaryUpdateMethod: 'restart', smartShutdownTimeout: 30 } as const;

/**
 * A grow of memory, and of the CPU share that follows it, resizes the
 * running pods (decision 152): no restart, no switchover. CloudNativePG
 * recreates them as before where Kubernetes cannot resize in place, a
 * lower memory limit among it.
 */
export const RESIZE_IN_PLACE = { resourcesUpdateStrategy: 'inPlace' } as const;

/** The application database and its owner, as CloudNativePG names them. */
const APP_DATABASE = 'app';

/**
 * The group roles of a Database (decision 173, ADR-0014), made by a
 * superuser when the Cluster is created, since nothing of the platform's
 * is one afterwards:
 * - `oup_connect` may connect, and nothing else. A Service's or Job's own
 *   role is a member of it; a membership does not keep a role from being
 *   dropped, as a grant of its own would.
 * - `oup_read` reads every table, `oup_write` also changes rows; neither
 *   changes the schema. They cover tables created later.
 * - The owner may grant the two to a Service's or Job's role, and take
 *   them away, without holding them itself: ADMIN only. A membership the
 *   owner granted is one CloudNativePG leaves alone; one a superuser
 *   granted it revokes (tried on the dev cluster, 2026-11-29).
 * Needs Postgres 16 or later, for the options of a membership. A restored
 * Database runs none of this and has the roles its source had.
 */
export const GROUP_ROLES_SQL = [
    'CREATE ROLE oup_connect NOLOGIN',
    `GRANT CONNECT ON DATABASE ${APP_DATABASE} TO oup_connect`,
    'CREATE ROLE oup_read NOLOGIN IN ROLE pg_read_all_data',
    'CREATE ROLE oup_write NOLOGIN IN ROLE pg_read_all_data, pg_write_all_data',
    `GRANT oup_read, oup_write TO ${APP_DATABASE} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
] as const;

/**
 * What deleting a deleted Service's or Job's role takes (decision 173,
 * ADR-0014), made by a superuser when the Cluster is created. Postgres
 * drops no role that holds grants, and only who gave a grant, or the
 * object's owner, may take it away. So:
 * - `oup_cleaner` cannot log in and is a member of the owner; the Cluster
 *   keeps it a member of every Service's and Job's role too
 *   (cleanupRoles).
 * - `oup.drop_owned(role_name)` runs as it (SECURITY DEFINER, with a fixed
 *   search_path), takes only a role name the platform makes and runs DROP
 *   OWNED BY for it: the role's grants go, nothing of the owner's does.
 *   Its schema is the superuser's, so the Database's owner can neither
 *   call, replace nor drop it.
 * - `oup_admin`, which the control plane logs in as, may execute that
 *   function and nothing else. The Cluster gives it its login and
 *   password.
 * Tried on the dev cluster, 2026-11-29.
 *
 * The function's body is quoted with `$fn$`, not `$$`: CloudNativePG hands
 * these statements to the bootstrap container as arguments, where
 * Kubernetes reads `$$` as an escaped `$` and `$(NAME)` as a variable, so
 * `$$` reached Postgres as `$` and no new Database started (seen on the
 * dev cluster, 2026-11-29).
 */
export const CLEANUP_SQL = [
    `CREATE ROLE ${CLEANER_ROLE} NOLOGIN IN ROLE ${APP_DATABASE}`,
    `CREATE ROLE ${ADMIN_ROLE} NOLOGIN IN ROLE ${CONNECT_GROUP_ROLE}`,
    `CREATE SCHEMA ${PLATFORM_SCHEMA}`,
    `REVOKE ALL ON SCHEMA ${PLATFORM_SCHEMA} FROM PUBLIC`,
    `GRANT USAGE ON SCHEMA ${PLATFORM_SCHEMA} TO ${ADMIN_ROLE}`,
    `CREATE FUNCTION ${PLATFORM_SCHEMA}.${CLEANUP_FUNCTION}(role_name text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$ BEGIN IF role_name !~ '^(svc|job)_[a-z0-9_]{1,59}$' THEN RAISE EXCEPTION 'not the role of a Service or Job: %', role_name; END IF; EXECUTE format('DROP OWNED BY %I', role_name); END $fn$`,
    `ALTER FUNCTION ${PLATFORM_SCHEMA}.${CLEANUP_FUNCTION}(text) OWNER TO ${CLEANER_ROLE}`,
    `REVOKE ALL ON FUNCTION ${PLATFORM_SCHEMA}.${CLEANUP_FUNCTION}(text) FROM PUBLIC`,
    `GRANT EXECUTE ON FUNCTION ${PLATFORM_SCHEMA}.${CLEANUP_FUNCTION}(text) TO ${ADMIN_ROLE}`,
] as const;

/**
 * Run once in the application database when a Cluster is created.
 * CloudNativePG 1.31 no longer lets every role connect to it, and a `read`
 * or `write` role (ROLE_GRANTS) neither owns it nor inherits from its
 * owner, so the predefined roles they are members of get CONNECT.
 */
export const POST_INIT_SQL = [
    'CREATE EXTENSION IF NOT EXISTS vector',
    `GRANT CONNECT ON DATABASE ${APP_DATABASE} TO pg_read_all_data, pg_write_all_data`,
    ...GROUP_ROLES_SQL,
    ...CLEANUP_SQL,
] as const;

/**
 * A server with the per-Database layout (decision 189, ADR-0015 section
 * 3a): what needs a superuser is put into `template1` when the Cluster is
 * created, so every database created later is a copy that has it.
 * - pgvector, in every database.
 * - `oup.setup()`, the superuser's, `SECURITY DEFINER`, without arguments:
 *   takes the names from `current_database()` and gives the owner ADMIN on
 *   its two groups and the default privileges that make them cover what it
 *   creates. Only `oup_admin` may call it.
 * - `oup.drop_owned(role_name)`, as CLEANUP_SQL's, owned by `oup_cleaner`.
 * The schema is the superuser's, so a database's owner can neither call,
 * replace nor drop them. Bodies are quoted with `$fn$` (see CLEANUP_SQL).
 */
export const SETUP_FUNCTION = 'setup';
const SETUP_BODY = [
    "DECLARE db text := current_database(); BEGIN",
    "IF db !~ '^[a-z][a-z0-9_]{0,50}$' THEN RAISE EXCEPTION 'not a Database: %', db; END IF;",
    "EXECUTE format('GRANT %I, %I TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', 'oup_read_' || db, 'oup_write_' || db, 'oup_owner_' || db);",
    "EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT USAGE ON SCHEMAS TO %I, %I', 'oup_owner_' || db, 'oup_read_' || db, 'oup_write_' || db);",
    "EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT ON TABLES TO %I', 'oup_owner_' || db, 'oup_read_' || db);",
    "EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', 'oup_owner_' || db, 'oup_write_' || db);",
    "EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I GRANT SELECT, USAGE ON SEQUENCES TO %I', 'oup_owner_' || db, 'oup_write_' || db);",
    "EXECUTE format('GRANT USAGE ON SCHEMA public TO %I, %I', 'oup_read_' || db, 'oup_write_' || db);",
    'END',
].join(' ');
export const TEMPLATE_SQL = [
    'CREATE EXTENSION IF NOT EXISTS vector',
    `CREATE SCHEMA ${PLATFORM_SCHEMA}`,
    `REVOKE ALL ON SCHEMA ${PLATFORM_SCHEMA} FROM PUBLIC`,
    `GRANT USAGE ON SCHEMA ${PLATFORM_SCHEMA} TO ${ADMIN_ROLE}`,
    `CREATE FUNCTION ${PLATFORM_SCHEMA}.${SETUP_FUNCTION}() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$ ${SETUP_BODY} $fn$`,
    `REVOKE ALL ON FUNCTION ${PLATFORM_SCHEMA}.${SETUP_FUNCTION}() FROM PUBLIC`,
    `GRANT EXECUTE ON FUNCTION ${PLATFORM_SCHEMA}.${SETUP_FUNCTION}() TO ${ADMIN_ROLE}`,
    ...CLEANUP_SQL.slice(CLEANUP_SQL.findIndex((statement) => statement.startsWith('CREATE FUNCTION'))),
] as const;

/** Made in the `postgres` database when the Cluster is created: the server's two roles and its first Database's groups. */
export const serverInitSQL = (names: PostgresNames): readonly string[] => [
    `CREATE ROLE ${CLEANER_ROLE} NOLOGIN`,
    `CREATE ROLE ${ADMIN_ROLE} NOLOGIN`,
    `CREATE ROLE ${names.connect} NOLOGIN`,
    `CREATE ROLE ${names.read} NOLOGIN`,
    `CREATE ROLE ${names.write} NOLOGIN`,
];

/**
 * Run in the first Database once CloudNativePG made it, as the superuser:
 * who may connect, and its setup, which needs the owner to exist. A
 * Database added to a running server gets the same from a `Database`
 * resource and the control plane's call of `oup.setup()` (step 2).
 */
export const firstDatabaseSQL = (names: PostgresNames): readonly string[] => [
    `GRANT CONNECT ON DATABASE ${names.database} TO ${names.connect}, ${ADMIN_ROLE}`,
    `SELECT ${PLATFORM_SCHEMA}.${SETUP_FUNCTION}()`,
];

/** What a Database's Cluster asks for now, read from Kubernetes; a field it does not state, or states in another form, is absent. */
export interface LiveCluster {
    readonly memoryMb?: number;
    readonly sharedBuffersMb?: number;
    /**
     * The Postgres names of the CloudNativePG `Database` resources that name
     * this Cluster, one being deleted included; absent when they could not
     * be listed.
     */
    readonly databaseNames?: readonly string[];
    /**
     * Whether its ScheduledBackup may be applied: it exists already, or
     * every instance pod runs the Barman Cloud plugin's sidecar and is
     * ready. False while not (a development server just made production,
     * whose pods restart to get the plugin); absent when not known.
     * A ScheduledBackup takes its first base backup when it is created.
     */
    readonly backupReady?: boolean;
    /**
     * The major its data directory last ran with
     * (`status.pgDataImageInfo.majorVersion`); absent before it first ran.
     */
    readonly runningVersion?: number;
}

/**
 * Whether the server's Cluster runs an older major than the row asks for:
 * CloudNativePG's upgrade is asked for or under way (decision 220).
 */
export const isUpgrading = (database: Pick<Database, 'postgresVersion'>, live: LiveCluster | undefined): boolean =>
    live?.runningVersion !== undefined && live.runningVersion < postgresVersionOf(database);

/** The plugin's sidecar in an instance pod (an init container that keeps running). */
export const PLUGIN_SIDECAR = 'plugin-barman-cloud';

/** Whether the Cluster's spec archives WAL through the plugin, as a production server's does. */
export const archivesWal = (cluster: Readonly<Record<string, unknown>>): boolean =>
    ((cluster['spec'] as Cluster['spec'] | undefined)?.plugins ?? []).some((plugin) => plugin.name === BARMAN_CLOUD_PLUGIN && plugin.isWALArchiver === true);

/** Whether `instances` pods are there, each with the plugin's sidecar and ready. */
export const podsRunPlugin = (pods: readonly Readonly<Record<string, unknown>>[], instances: number): boolean =>
    pods.length >= instances &&
    pods.every((pod) => {
        const spec = pod['spec'] as { initContainers?: { name?: string }[]; containers?: { name?: string }[] } | undefined;
        const status = pod['status'] as { conditions?: { type?: string; status?: string }[] } | undefined;
        const sidecar = [...(spec?.initContainers ?? []), ...(spec?.containers ?? [])].some((container) => container.name === PLUGIN_SIDECAR);
        return sidecar && (status?.conditions ?? []).some((condition) => condition.type === 'Ready' && condition.status === 'True');
    });

const numberIn = (value: unknown, unit: string): number | undefined => {
    const match = typeof value === 'string' ? new RegExp(`^(\\d+)${unit}$`).exec(value) : null;
    return match === null ? undefined : Number(match[1]);
};

/** The fields of a Cluster, as this module writes them, that the next one depends on. */
export const liveClusterOf = (cluster: Readonly<Record<string, unknown>>): LiveCluster => {
    const spec = cluster['spec'] as Cluster['spec'] | undefined;
    const memoryMb = numberIn(spec?.resources?.limits?.['memory'], 'Mi');
    const sharedBuffersMb = numberIn(spec?.postgresql?.parameters?.['shared_buffers'], 'MB');
    const runningVersion = (cluster['status'] as { readonly pgDataImageInfo?: { readonly majorVersion?: unknown } } | undefined)?.pgDataImageInfo?.majorVersion;
    return {
        ...(memoryMb === undefined ? {} : { memoryMb }),
        ...(sharedBuffersMb === undefined ? {} : { sharedBuffersMb }),
        ...(typeof runningVersion === 'number' ? { runningVersion } : {}),
    };
};

/**
 * `shared_buffers` is a quarter of the memory, but Postgres takes a new
 * value only with a restart, which a grow in place must not cause (decision
 * 152). So a running Cluster keeps its value, and gets the quarter of its
 * memory when its instances restart anyway, for less memory. Not with a new
 * image, which restarts them too: CloudNativePG refuses an image and a
 * configuration change in one update where the primary is switched over,
 * and it is not tried where it is restarted, as here. Never more than the
 * quarter, so a value that is too large is corrected.
 */
export const sharedBuffersMbFor = (database: Pick<Database, 'memoryMb'>, live?: LiveCluster): number => {
    const quarter = Math.floor(database.memoryMb / 4);
    if (live?.memoryMb === undefined || live.sharedBuffersMb === undefined) {
        return quarter;
    }
    return database.memoryMb < live.memoryMb ? quarter : Math.min(live.sharedBuffersMb, quarter);
};

/**
 * How much WAL a server keeps beyond what crash recovery needs (decision
 * 210). CloudNativePG's default `wal_keep_size` of 512 MB held more than a
 * small server's data (577 MB of WAL for 20 MB of Databases, decision 207)
 * and counted towards its storage. A production server's standby has a
 * replication slot and restores from the archive what the slot no longer
 * holds, so the kept WAL is scaled to the storage: 3% of it, at least 64
 * MB, at most the 512 MB from before. A slot may hold at most a fifth of
 * the storage (`max_slot_wal_keep_size`, unlimited by default): a standby
 * that falls further behind loses its slot and catches up from the archive
 * instead of filling the volume. A development server has no standby and
 * archives nothing (decision 201), so it keeps none. Both take effect on a
 * reload, so a change never restarts Postgres.
 */
export const walParametersFor = (database: { readonly storageGb: number; readonly tier?: PostgresTier | undefined }): Record<string, string> => {
    if (isDevelopment(database)) {
        return { wal_keep_size: '0' };
    }
    const storageMb = database.storageGb * 1024;
    const keepMb = Math.min(512, Math.max(64, Math.floor(storageMb * 0.03)));
    return { wal_keep_size: `${keepMb}MB`, max_slot_wal_keep_size: `${Math.floor(storageMb / 5)}MB` };
};

/**
 * What a caller's role is granted at each level (decision 126): Postgres's
 * predefined roles for reading and writing every table, or membership in
 * `app`. An `owner` role also sets `app` as its own default role, through
 * `oup`; nothing here can, since CloudNativePG runs no SQL after bootstrap.
 */
export const ROLE_GRANTS: Readonly<Record<DatabaseAccess, readonly string[]>> = {
    read: ['pg_read_all_data'],
    write: ['pg_read_all_data', 'pg_write_all_data'],
    owner: ['app'],
};

/**
 * ROLE_GRANTS of a Database with the per-Database layout (decision 189):
 * its own groups, which reach only its database, and CONNECT through its
 * connect group; at `owner` its owner.
 */
export const roleGrantsFor = (database: Pick<Database, 'postgresName'>, access: DatabaseAccess): readonly string[] => {
    if (database.postgresName === undefined) {
        return ROLE_GRANTS[access];
    }
    const names = postgresNamesOf(database);
    return { read: [names.connect, names.read], write: [names.connect, names.write], owner: [names.owner] }[access];
};

/** An `owner` role's connections go to the primary past the Pooler, each a Postgres backend: at most this many at once. */
export const OWNER_CONNECTION_LIMIT = 5;

/** The roles of a Cluster: the callers', the Services' and Jobs', and the platform's two where the Database has the cleanup function. */
const managedRolesFor = (database: Pick<Database, 'id' | 'postgresName'>, roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[], cleanup: boolean) => [
    ...roles.map((role) => managedRoleFor(database, role)),
    ...(cleanup ? cleanupRoles(database, roles) : []),
];

/** A Database's `postgresName`: the stem of role names of at most 63 characters (`oup_connect_` is 12). */
const POSTGRES_NAME = /^[a-z][a-z0-9_]{0,50}$/;

/** A Service's or Job's role is named by the control plane; anything else is not put into a Cluster. */
const DEFINITION_ROLE_NAME = /^(svc|job)_[a-z0-9_]{1,59}$/;

/**
 * A caller's role as CloudNativePG manages it: logs in with its Secret's
 * password, inherits its grants. A dropped one (decision 143) is only
 * named, `ensure: absent`, with no Secret, which the control plane deleted.
 */
export const managedRoleFor = (database: Pick<Database, 'postgresName'>, role: DatabaseRoleRow | DefinitionRoleRow) =>
    'name' in role
        ? role.dropped === true
            ? { name: role.name, comment: `openupstream role ${role.id} of a deleted Service or Job`, ensure: 'absent' as const }
            : definitionRole(database, role)
        : role.dropped === true
        ? { name: databaseRoleName(role), comment: `openupstream ${role.access} role ${role.id}, dropped`, ensure: 'absent' as const }
        : presentRole(database, role);

/**
 * A Service's or Job's own role (decision 173): a member of the group role
 * that may connect and of nothing else, so what it may do is what the
 * Database's owner granted it in SQL, which CloudNativePG leaves alone (it
 * revokes only memberships a superuser granted). Without `login` the role
 * stays, with its grants, and cannot sign in: Postgres drops no role that
 * holds grants.
 */
const definitionRole = (database: Pick<Database, 'postgresName'>, role: DefinitionRoleRow) => ({
    name: role.name,
    comment: `openupstream role ${role.id} of a Service or Job`,
    ensure: 'present' as const,
    login: role.login,
    inherit: true,
    inRoles: [postgresNamesOf(database).connect],
    passwordSecret: { name: databaseRoleSecret(role) },
    connectionLimit: -1,
});

/**
 * The platform's two roles in a Database that has the cleanup function
 * (CLEANUP_SQL): `oup_admin` with its login and the password the control
 * plane wrote, and `oup_cleaner` as a member of the owner and of every
 * Service's and Job's role there is, since CloudNativePG takes away a
 * membership a superuser granted that the Cluster does not name.
 */
const cleanupRoles = (
    database: Pick<Database, 'id' | 'postgresName'>,
    roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[],
    owners: readonly string[] = [postgresNamesOf(database).owner],
) => [
    {
        name: ADMIN_ROLE,
        comment: 'openupstream: calls the cleanup function',
        ensure: 'present' as const,
        login: true,
        inherit: true,
        // With the per-Database layout it has CONNECT on each database itself, and is a member of nothing.
        inRoles: database.postgresName === undefined ? [CONNECT_GROUP_ROLE] : [],
        passwordSecret: { name: databaseAdminSecret(database) },
        connectionLimit: 2,
    },
    {
        name: CLEANER_ROLE,
        comment: 'openupstream: the cleanup function runs as it',
        ensure: 'present' as const,
        login: false,
        inherit: true,
        inRoles: [...owners, ...new Set(roles.flatMap((role) => ('name' in role && role.dropped !== true ? [role.name] : [])))],
        connectionLimit: -1,
    },
];

const presentRole = (database: Pick<Database, 'postgresName'>, role: DatabaseRoleRow) => ({
    name: databaseRoleName(role),
    comment: `openupstream ${role.access} role ${role.id}`,
    ensure: 'present' as const,
    login: true,
    inherit: true,
    inRoles: [...roleGrantsFor(database, role.access)],
    passwordSecret: { name: databaseRoleSecret(role) },
    connectionLimit: role.access === 'owner' ? OWNER_CONNECTION_LIMIT : -1,
});

/** A cluster's backup folder: what `backup.prefix` must look like (decision 149). */
export const CLUSTER_PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * What is wrong with a DatabaseConfig read from JSON, or undefined. Without a
 * prefix every cluster would archive into the same folders again.
 */
export function databaseConfigProblem(config: Partial<DatabaseConfig>): string | undefined {
    const missing = POSTGRES_VERSIONS.filter((version) => !config.postgresImages?.[version]);
    return !CLUSTER_PREFIX.test(config.backup?.prefix ?? '')
        ? 'backup.prefix must be the cluster id (lowercase letters, digits, dashes)'
        : missing.length > 0
          ? `postgresImages needs an image for every major a server can be created with: ${missing.join(', ')} missing`
          : undefined;
}

/** Platform settings that are the same for every Database. */
export interface DatabaseConfig {
    /**
     * The Postgres image of each major (decision 220), by the major as a
     * string, pinned by digest: one for every major in POSTGRES_VERSIONS,
     * and one for an older major servers still run. A new digest of a
     * major is its next minor release, which restarts its servers.
     */
    readonly postgresImages: Readonly<Record<string, string>>;
    /** The TopoLVM StorageClass on the compute Sites' NVMe. */
    readonly storageClass: string;
    readonly backup: {
        /** Bucket in the separate Hetzner project for backups. */
        readonly bucket: string;
        /**
         * This cluster's folder in the bucket, generated once per install
         * (decision 149), so clusters sharing the bucket, or installed again,
         * never find each other's archives.
         */
        readonly prefix: string;
        /**
         * Secret in the Project's namespace with that project's S3
         * credentials under BACKUP_CREDENTIAL_KEYS.
         */
        readonly credentialsSecret: string;
        /** Point-in-time recovery window, e.g. `30d`. */
        readonly retention: string;
        /** CloudNativePG cron with a leading seconds field, e.g. `0 0 3 * * *`. */
        readonly schedule: string;
    };
    /** Absent: `multi-node`. */
    readonly layout?: ClusterLayout;
}

export type ClusterManifest = Manifest<Cluster, 'postgresql.cnpg.io/v1', 'Cluster'>;
export type PoolerManifest = Manifest<Pooler, 'postgresql.cnpg.io/v1', 'Pooler'>;
export type ObjectStoreManifest = Manifest<ObjectStore, 'barmancloud.cnpg.io/v1', 'ObjectStore'>;
export type ScheduledBackupManifest = Manifest<ScheduledBackup, 'postgresql.cnpg.io/v1', 'ScheduledBackup'>;

export interface DatabaseManifests {
    readonly objectStore: ObjectStoreManifest;
    readonly cluster: ClusterManifest;
    readonly pooler: PoolerManifest;
    /**
     * The Pooler to the standby, for the read URL (decision 157); absent
     * where a Database has no standby (a single node).
     */
    readonly readPooler?: PoolerManifest;
    /** Absent for a development server (decision 201). */
    readonly scheduledBackup?: ScheduledBackupManifest;
    /** A lost cluster's archive of this server, only read, while it is recovered from it (decision 235). Applied before the Cluster. */
    readonly origin?: ObjectStoreManifest;
}

export type DatabaseManifestError =
    | { readonly kind: 'invalid-id'; readonly field: 'project.id' | 'database.id'; readonly value: string }
    | { readonly kind: 'invalid-name'; readonly field: 'project.name' | 'database.name' | 'database.postgresName'; readonly value: string }
    | { readonly kind: 'project-mismatch'; readonly projectId: string; readonly databaseProjectId: string }
    | { readonly kind: 'invalid-site'; readonly value: string }
    | { readonly kind: 'invalid-memory'; readonly memoryMb: number }
    | { readonly kind: 'memory-below-floor'; readonly memoryMb: number; readonly minimumMb: number }
    | { readonly kind: 'invalid-storage'; readonly storageGb: number }
    | { readonly kind: 'invalid-role'; readonly id: string; readonly access: string }
    | { readonly kind: 'no-image'; readonly postgresVersion: number };

export { clusterName, poolerName, readPoolerName } from '@openupstream/sdk';

/**
 * Rows come from the database as strings; the type alone does not guarantee
 * this. Which Sites are compute Sites is the nodes' (ADR-0007): the control
 * plane checked that, and the required node affinity keeps the pods there.
 */
const isSite = (value: string): value is Site => SITE_ID.test(value);

const validate = (project: Project, database: Database, roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[]): DatabaseManifestError[] => {
    const checks: [boolean, DatabaseManifestError][] = [
        [UUID.test(project.id), { kind: 'invalid-id', field: 'project.id', value: project.id }],
        [UUID.test(database.id), { kind: 'invalid-id', field: 'database.id', value: database.id }],
        [DNS_LABEL.test(project.name), { kind: 'invalid-name', field: 'project.name', value: project.name }],
        [DNS_LABEL.test(database.name), { kind: 'invalid-name', field: 'database.name', value: database.name }],
        // Put into SQL and role names, so only what postgresNameFor makes of a new Database's name (decision 189).
        [
            database.postgresName === undefined || POSTGRES_NAME.test(database.postgresName),
            { kind: 'invalid-name', field: 'database.postgresName', value: database.postgresName ?? '' },
        ],
        [
            database.projectId === project.id,
            { kind: 'project-mismatch', projectId: project.id, databaseProjectId: database.projectId },
        ],
        [isSite(database.homeSite), { kind: 'invalid-site', value: database.homeSite }],
        [Number.isInteger(database.memoryMb), { kind: 'invalid-memory', memoryMb: database.memoryMb }],
        [
            !(database.memoryMb < DATABASE_MIN_MEMORY_MB),
            { kind: 'memory-below-floor', memoryMb: database.memoryMb, minimumMb: DATABASE_MIN_MEMORY_MB },
        ],
        [
            Number.isInteger(database.storageGb) && database.storageGb > 0,
            { kind: 'invalid-storage', storageGb: database.storageGb },
        ],
        // A role's name and Secret are made of its id and level, so both must be what the control plane writes.
        ...roles.map((role): [boolean, DatabaseManifestError] =>
            'name' in role
                ? [UUID.test(role.id) && DEFINITION_ROLE_NAME.test(role.name), { kind: 'invalid-role', id: role.id, access: role.name }]
                : [UUID.test(role.id) && Object.hasOwn(ROLE_GRANTS, role.access), { kind: 'invalid-role', id: role.id, access: role.access }],
        ),
    ];
    return checks.filter(([valid]) => !valid).map(([, error]) => error);
};

/**
 * A server's Postgres major: absent from a control plane before decision
 * 220, whose servers all ran 17.
 */
export const postgresVersionOf = (database: Pick<Database, 'postgresVersion'>): number => (database as Partial<Database>).postgresVersion ?? 17;

/** What the operator knows of a server beyond its Database row: the major archived under its Cluster's name. */
export interface ArchiveOf {
    /** Absent: its postgresVersion (a control plane before decision 220). */
    readonly archiveVersion?: number;
}

/** Barman's server name for the server's backups of its current major (archiveServerName). */
export const archiveNameOf = (database: Pick<Database, 'id' | 'postgresVersion'> & ArchiveOf): string =>
    archiveServerName(database, postgresVersionOf(database), database.archiveVersion ?? postgresVersionOf(database));

/** The image of the server's major; undefined when the DatabaseConfig has none. */
export const postgresImageFor = (config: DatabaseConfig, database: Pick<Database, 'postgresVersion'>): string | undefined =>
    config.postgresImages[String(postgresVersionOf(database))];

const labelsFor = (project: Project, database: Database): Record<string, string> => ({
    [LABELS.projectId]: project.id,
    [LABELS.projectName]: project.name,
    [LABELS.databaseId]: database.id,
    [LABELS.databaseName]: database.name,
    [LABELS.managedBy]: MANAGED_BY,
});

/**
 * Labels for what CloudNativePG creates (pods, Services, PVCs): without
 * managed-by, which CloudNativePG sets on those itself.
 */
const inheritedLabels = (meta: ObjectMeta): Record<string, string> =>
    Object.fromEntries(Object.entries(meta.labels).filter(([key]) => key !== LABELS.managedBy));

const objectStoreFor = (meta: ObjectMeta, config: DatabaseConfig): ObjectStoreManifest => ({
    apiVersion: 'barmancloud.cnpg.io/v1',
    kind: 'ObjectStore',
    metadata: meta,
    spec: {
        configuration: {
            // Barman appends the Cluster's name, so each Database gets
            // s3://<bucket>/<cluster prefix>/project-<id>/db-<id>/. Ids, not
            // names: a new Database under an old name must not find the old
            // archive; the prefix does the same across clusters, whose
            // platform Databases share their ids.
            destinationPath: `s3://${config.backup.bucket}/${config.backup.prefix}/${meta.namespace}`,
            endpointURL: BACKUP_ENDPOINT,
            s3Credentials: {
                accessKeyId: { name: config.backup.credentialsSecret, key: BACKUP_CREDENTIAL_KEYS.accessKeyId },
                secretAccessKey: {
                    name: config.backup.credentialsSecret,
                    key: BACKUP_CREDENTIAL_KEYS.secretAccessKey,
                },
            },
            wal: { compression: 'gzip' },
            data: { compression: 'gzip' },
        },
        retentionPolicy: config.backup.retention,
    },
});

const clusterFor = (
    meta: ObjectMeta,
    database: Database & ArchiveOf,
    config: DatabaseConfig,
    image: string,
    roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[],
    live: LiveCluster | undefined,
    appCredentials: boolean,
    cleanup: boolean,
): ClusterManifest => ({
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'Cluster',
    metadata: meta,
    spec: {
        instances: instancesFor(config.layout, database.tier).database,
        // A newer major than the running one is CloudNativePG's offline in-place upgrade (decision 220).
        imageName: image,
        ...PRIMARY_RESTART,
        ...RESIZE_IN_PLACE,
        // Pods, Services and PVCs carry the labels too, so usage can be
        // attributed to the Database.
        inheritedMetadata: { labels: inheritedLabels(meta) },
        affinity: {
            // One instance per Site, never both in one.
            enablePodAntiAffinity: true,
            topologyKey: ZONE_LABEL,
            podAntiAffinityType: 'required',
            nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: requireComputeSite(),
                // CloudNativePG creates the primary first; this puts it in
                // the Home site and the anti-affinity puts the standby in the
                // other one.
                preferredDuringSchedulingIgnoredDuringExecution: [
                    {
                        weight: 100,
                        preference: {
                            matchExpressions: [{ key: ZONE_LABEL, operator: 'In', values: [database.homeSite] }],
                        },
                    },
                ],
            },
        },
        // CPU: a share in proportion to the memory, no limit (decision 151).
        resources: {
            requests: { memory: `${database.memoryMb}Mi`, cpu: `${databaseCpuMillicores(database.memoryMb)}m` },
            limits: { memory: `${database.memoryMb}Mi` },
        },
        postgresql: {
            // Postgres' default of 128 MB would be half the memory floor.
            parameters: { shared_buffers: `${sharedBuffersMbFor(database, live)}MB`, ...walParametersFor(database) },
        },
        storage: {
            storageClass: config.storageClass,
            size: `${database.storageGb}Gi`,
            resizeInUseVolumes: true,
        },
        bootstrap: {
            initdb: {
                ...(database.postgresName === undefined
                    ? { postInitApplicationSQL: [...POST_INIT_SQL] }
                    : {
                          // The per-Database layout (decision 189): the database and owner named after it.
                          database: postgresNamesOf(database).database,
                          owner: postgresNamesOf(database).owner,
                          postInitSQL: [...serverInitSQL(postgresNamesOf(database))],
                          postInitTemplateSQL: [...TEMPLATE_SQL],
                          postInitApplicationSQL: [...firstDatabaseSQL(postgresNamesOf(database))],
                      }),
                // The `app` user's password as a SCRAM verifier, from the control plane
                // (decision 156): CloudNativePG applies it unchanged whenever an
                // instance becomes primary, where it would salt a password of its own
                // anew and so break the Pooler's next login. Read while the Cluster
                // runs, too, so it may be added to one that exists.
                ...(appCredentials ? { secret: { name: databaseAppVerifierSecret(database) } } : {}),
            },
        },
        ...(roles.length === 0 && !cleanup ? {} : { managed: { roles: managedRolesFor(database, roles, cleanup) } }),
        // A development server archives no WAL (decision 201).
        ...(isDevelopment(database)
            ? {}
            : {
                  plugins: [
                      {
                          name: BARMAN_CLOUD_PLUGIN,
                          isWALArchiver: true,
                          // Each major archives under a name of its own, changed with the image (decision 220).
                          parameters: { barmanObjectName: meta.name, ...(archiveNameOf(database) === meta.name ? {} : { serverName: archiveNameOf(database) }) },
                      },
                  ],
              }),
    },
});

/**
 * How many connections one Pooler pod opens to Postgres at most, whatever
 * the number of roles: PgBouncer keeps a pool of up to 20 per role, and
 * with a role per Service and Job (decision 173) a few busy ones would use
 * up Postgres's 100 `max_connections`, where the one shared `app` could
 * not. Past the limit a client waits for a free connection instead of
 * being refused. Two Pooler pods reach the primary, so 80 of the 100 are
 * theirs at most; the rest is for replication's and CloudNativePG's own,
 * `owner` roles past the Pooler (5 each) and the reserved ones.
 */
export const POOLER_SERVER_LIMIT = { max_db_connections: '40' } as const;

/**
 * A Pooler of the Database: `rw` follows the primary; `ro` reaches only
 * replicas, so nothing answers through it while no standby is ready
 * (decision 157).
 */
const poolerFor = (
    meta: ObjectMeta,
    cluster: string,
    config: DatabaseConfig,
    database: Pick<Database, 'homeSite' | 'tier'>,
    type: 'rw' | 'ro' = 'rw',
    pgHba?: readonly string[],
): PoolerManifest => ({
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'Pooler',
    metadata: meta,
    spec: {
        cluster: { name: cluster },
        instances: instancesFor(config.layout, database.tier).pooler,
        type,
        // One PgBouncer per Site (the anti-affinity below), so a rollout that starts the new pod first never places
        // it: each Site still has its old one, and the rollout hangs (seen on the Incus dev cluster, 2026-11-29, when
        // decision 194 changed the template). Replaced one at a time instead; clients keep the other Site's meanwhile.
        deploymentStrategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 0, maxUnavailable: 1 } },
        pgbouncer: {
            poolMode: 'transaction',
            parameters: {
                // Lets clients use protocol-level prepared statements in
                // transaction mode.
                max_prepared_statements: '200',
                ...POOLER_SERVER_LIMIT,
                ...POOLER_DEAD_SERVER_DETECTION,
                ...POOLER_LOGIN_RETRY,
                ...(type === 'ro' ? READ_POOLER : {}),
            },
            ...(pgHba === undefined ? {} : { pg_hba: [...pgHba] }),
        },
        template: {
            metadata: { labels: inheritedLabels(meta) },
            spec: {
                // CloudNativePG fills in the rest of its `pgbouncer` container.
                containers: [{ name: 'pgbouncer', resources: { requests: { cpu: `${POOLER_CPU_MILLICORES}m` } } }],
                affinity: {
                    nodeAffinity: {
                        requiredDuringSchedulingIgnoredDuringExecution: requireComputeSite(),
                        // A development server's one PgBouncer goes where its one instance does (decision 201).
                        ...(isDevelopment(database)
                            ? {
                                  preferredDuringSchedulingIgnoredDuringExecution: [
                                      { weight: 100, preference: { matchExpressions: [{ key: ZONE_LABEL, operator: 'In', values: [database.homeSite] }] } },
                                  ],
                              }
                            : {}),
                    },
                    // One PgBouncer per Site, so either Site can fail.
                    podAntiAffinity: {
                        requiredDuringSchedulingIgnoredDuringExecution: [
                            {
                                labelSelector: { matchLabels: { 'cnpg.io/poolerName': meta.name } },
                                topologyKey: ZONE_LABEL,
                            },
                        ],
                    },
                },
            },
        },
    },
});

const scheduledBackupFor = (meta: ObjectMeta, config: DatabaseConfig): ScheduledBackupManifest => ({
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'ScheduledBackup',
    metadata: meta,
    spec: {
        cluster: { name: meta.name },
        schedule: config.backup.schedule,
        method: 'plugin',
        pluginConfiguration: { name: BARMAN_CLOUD_PLUGIN },
        // A Database has a base backup from the start, not only after the
        // first scheduled run.
        immediate: true,
        // Spares the primary the backup's I/O.
        target: 'prefer-standby',
        backupOwnerReference: 'self',
    },
});

/** Where a restored Database's data comes from. */
export interface RestoreSource {
    /**
     * The Database whose backups are restored. Its ObjectStore must still
     * exist, in the same Project: the restore reads it from its own namespace.
     */
    readonly database: Pick<Database, 'id' | 'projectId'>;
    /**
     * RFC 3339 with a time zone, e.g. `2026-10-17T10:30:00Z`; undefined: the
     * latest point the source's archive reaches.
     */
    readonly targetTime?: string | undefined;
    /**
     * The source's archive that holds the target time (archiveServerName,
     * decision 220); absent: the one under the source's Cluster name.
     */
    readonly serverName?: string | undefined;
    /**
     * The id of a lost cluster (decision 235): the archive is read from
     * that cluster's folder in the backup bucket, through an ObjectStore of
     * its own, instead of from the source's ObjectStore here. The source
     * may then be the Database itself: a server created again under its
     * own id after its cluster was lost.
     */
    readonly clusterId?: string | undefined;
}

export type RestoreError =
    | DatabaseManifestError
    | { readonly kind: 'invalid-id'; readonly field: 'source.databaseId'; readonly value: string }
    | { readonly kind: 'restore-into-source'; readonly databaseId: string }
    | { readonly kind: 'source-in-other-project'; readonly projectId: string; readonly sourceProjectId: string }
    | { readonly kind: 'invalid-target-time'; readonly value: string }
    | { readonly kind: 'invalid-cluster-id'; readonly value: string }
    | { readonly kind: 'recover-from-own-archive'; readonly clusterId: string };

/** A cluster id as the install writes it (decision 149), safe as a folder name. */
export const CLUSTER_ID = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** The name of the ObjectStore that reads a lost cluster's archive of a server. */
export const originStoreName = (cluster: string): string => `${cluster}-origin`;

/** Date-time with an explicit offset; Postgres would read a bare time as server-local. */
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;

/** RFC3339 shape and a real calendar time: Date.parse turns 02-30 into 03-02. */
export const isRfc3339 = (value: string): boolean => {
    const match = RFC3339.exec(value);
    if (match === null) {
        return false;
    }
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
        number,
        number,
        number,
        number,
        number,
        number,
    ];
    const [offsetHour, offsetMinute] = [Number(match[9] ?? 0), Number(match[10] ?? 0)];
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return (
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= daysInMonth &&
        hour <= 23 &&
        minute <= 59 &&
        second <= 59 &&
        offsetHour <= 23 &&
        offsetMinute <= 59
    );
};

const RESTORE_SOURCE = 'origin';

/**
 * The objects of a new Database that starts as a copy of `source` at its
 * target time (or the latest point its archive reaches), read from the source's ObjectStore (WAL replay across
 * timelines, so also past a failover). The new Database archives into its
 * own folder; the source's archive is only read. Restoring in place is not
 * possible: CloudNativePG only bootstraps a Cluster when it is created.
 */
export function restoredDatabaseManifests(
    project: Project,
    database: Database & ArchiveOf,
    config: DatabaseConfig,
    source: RestoreSource,
    roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[] = [],
    live?: LiveCluster,
    appCredentials = false,
    cleanup = false,
): Result<DatabaseManifests, RestoreError[]> {
    const checks: [boolean, RestoreError][] = [
        [UUID.test(source.database.id), { kind: 'invalid-id', field: 'source.databaseId', value: source.database.id }],
        // Its own archive is another's only when it lies in another cluster's folder.
        [source.clusterId !== undefined || source.database.id !== database.id, { kind: 'restore-into-source', databaseId: database.id }],
        [source.clusterId === undefined || CLUSTER_PREFIX.test(source.clusterId), { kind: 'invalid-cluster-id', value: source.clusterId ?? '' }],
        // Barman refuses to archive into a folder that is not empty, and the lost cluster's must stay as it is.
        [source.clusterId !== config.backup.prefix, { kind: 'recover-from-own-archive', clusterId: source.clusterId ?? '' }],
        [
            source.database.projectId === project.id,
            { kind: 'source-in-other-project', projectId: project.id, sourceProjectId: source.database.projectId },
        ],
        [
            source.targetTime === undefined || isRfc3339(source.targetTime),
            { kind: 'invalid-target-time', value: source.targetTime ?? '' },
        ],
    ];
    const sourceErrors = checks.filter(([valid]) => !valid).map(([, error]) => error);
    const result = databaseManifests(project, database, config, roles, live, appCredentials, cleanup);
    const errors = [...(result.ok ? [] : result.error), ...sourceErrors];
    if (!result.ok || errors.length > 0) {
        return err(errors);
    }
    const { cluster, objectStore } = result.value;
    const archive = clusterName(source.database);
    // Only read: without a retention policy, so nothing ever deletes from the lost cluster's folder.
    const { retentionPolicy: _retention, ...readOnly } = objectStore.spec;
    const origin: ObjectStoreManifest | undefined =
        source.clusterId === undefined
            ? undefined
            : {
                  ...objectStore,
                  metadata: { ...objectStore.metadata, name: originStoreName(cluster.metadata.name) },
                  spec: {
                      ...readOnly,
                      configuration: {
                          ...objectStore.spec.configuration,
                          destinationPath: `s3://${config.backup.bucket}/${source.clusterId}/${objectStore.metadata.namespace}`,
                      },
                  },
              };
    return ok({
        ...result.value,
        ...(origin === undefined ? {} : { origin }),
        cluster: {
            ...cluster,
            spec: {
                ...cluster.spec,
                bootstrap: {
                    recovery: {
                        source: RESTORE_SOURCE,
                        // Without them CloudNativePG creates an `app` database and owner in the copy (ADR-0015, section 5).
                        ...(database.postgresName === undefined ? {} : { database: postgresNamesOf(database).database, owner: postgresNamesOf(database).owner }),
                        // Without a target, recovery replays every WAL file in the archive.
                        ...(source.targetTime === undefined ? {} : { recoveryTarget: { targetTime: source.targetTime } }),
                    },
                },
                externalClusters: [
                    {
                        name: RESTORE_SOURCE,
                        plugin: {
                            name: BARMAN_CLOUD_PLUGIN,
                            parameters: { barmanObjectName: origin?.metadata.name ?? archive, serverName: source.serverName ?? archive },
                        },
                    },
                ],
            },
        },
    });
}

/**
 * The Kubernetes objects that run `database` with the callers' `roles`, or
 * every reason it cannot run. `live` is its Cluster as it is now, absent
 * for a new one; with `appCredentials` the Cluster reads the `app` user's
 * password from the control plane's Secret (decision 156); with `cleanup`
 * it keeps the platform's two roles (cleanupRoles).
 */
export function databaseManifests(
    project: Project,
    database: Database & ArchiveOf,
    config: DatabaseConfig,
    roles: readonly (DatabaseRoleRow | DefinitionRoleRow)[] = [],
    live?: LiveCluster,
    appCredentials = false,
    cleanup = false,
): Result<DatabaseManifests, DatabaseManifestError[]> {
    const image = postgresImageFor(config, database);
    const errors: DatabaseManifestError[] = [
        ...validate(project, database, roles),
        ...(image === undefined ? [{ kind: 'no-image' as const, postgresVersion: postgresVersionOf(database) }] : []),
    ];
    if (errors.length > 0 || image === undefined) {
        return err(errors);
    }
    const namespace = projectNamespace(project.id);
    const labels = labelsFor(project, database);
    const meta = (name: string): ObjectMeta => ({ name, namespace, labels: { ...labels } });
    const cluster = clusterName(database);
    return ok({
        objectStore: objectStoreFor(meta(cluster), config),
        cluster: clusterFor(meta(cluster), database, config, image, roles, live, appCredentials, cleanup),
        pooler: poolerFor(meta(poolerName(database)), cluster, config, database),
        ...(instancesFor(config.layout, database.tier).database > 1 ? { readPooler: poolerFor(meta(readPoolerName(database)), cluster, config, database, 'ro') } : {}),
        // A ScheduledBackup takes its first base backup when it is created, so not before the
        // instances run the plugin: one made while a development server's pods restarted to
        // become production failed, and the next was a week away (Incus, 2026-11-30).
        // Nor while an upgrade runs: created again once it is done, it takes the new major's first base backup (decision 220).
        ...(isDevelopment(database) || live?.backupReady === false || isUpgrading(database, live) ? {} : { scheduledBackup: scheduledBackupFor(meta(cluster), config) }),
    });
}

/**
 * What a Pooler of a Database on a server of the per-Database layout
 * admits (decision 189, ADR-0015 section 4): its own database and no
 * other. CloudNativePG puts these lines before its own `host all all … md5`
 * and after the local line its admin console uses.
 */
export const poolerHbaFor = (postgresName: string): readonly string[] => [
    `host ${postgresName} all 0.0.0.0/0 md5`,
    `host ${postgresName} all ::/0 md5`,
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
];

/** The annotation on a Cluster that names its read-write Poolers, for the restart guard (pause.ts). */
export const POOLERS_ANNOTATION = 'openupstream.io/poolers';

/** A CloudNativePG `Database` resource (no generated type: only these fields are written). */
export type DatabaseResourceManifest = {
    readonly apiVersion: 'postgresql.cnpg.io/v1';
    readonly kind: 'Database';
    readonly metadata: ObjectMeta;
    readonly spec: {
        readonly cluster: { readonly name: string };
        readonly name: string;
        readonly owner: string;
        readonly ensure: 'present';
        readonly databaseReclaimPolicy: 'delete';
        readonly permissions: { readonly connect: readonly { readonly name: string; readonly type?: 'grant' | 'revoke' }[] };
    };
};

/** A Service named as a Database's primary, selecting its server's primary: `db-<id>-rw` for a Database added to a server. */
export type PrimaryAliasManifest = {
    readonly apiVersion: 'v1';
    readonly kind: 'Service';
    readonly metadata: ObjectMeta;
    readonly spec: {
        readonly selector: Readonly<Record<string, string>>;
        readonly ports: readonly { readonly name: string; readonly port: number; readonly targetPort: number; readonly protocol: 'TCP' }[];
    };
};

/** One Database of a server, as its row has it. */
export interface ServerDatabase {
    readonly database: Database;
    readonly roles?: readonly (DatabaseRoleRow | DefinitionRoleRow)[];
    readonly appCredentials?: boolean;
}

export interface ServerManifests {
    readonly objectStore: ObjectStoreManifest;
    /** A lost cluster's archive of this server, only read, while it is recovered from it (decision 235). Applied before the Cluster. */
    readonly origin?: ObjectStoreManifest;
    readonly cluster: ClusterManifest;
    /** Absent for a development server (decision 201). */
    readonly scheduledBackup?: ScheduledBackupManifest;
    readonly poolers: readonly PoolerManifest[];
    readonly databases: readonly DatabaseResourceManifest[];
    readonly primaryAliases: readonly PrimaryAliasManifest[];
}

/** Several role entries of one Service's or Job's role, one per Database that names it, as one (its role is one per server). */
const mergeRoles = (entries: readonly ReturnType<typeof managedRoleFor>[]): ReturnType<typeof managedRoleFor>[] => {
    const merged = new Map<string, ReturnType<typeof managedRoleFor>>();
    for (const entry of entries) {
        const known = merged.get(entry.name);
        if (known === undefined) {
            merged.set(entry.name, entry);
            continue;
        }
        if (known.ensure === 'absent') {
            // A dropped entry gives way to a present one of the same role.
            merged.set(entry.name, entry);
            continue;
        }
        if (entry.ensure === 'present' && 'inRoles' in known && 'inRoles' in entry) {
            merged.set(entry.name, {
                ...known,
                login: known.login || entry.login,
                inRoles: [...new Set([...(known.inRoles ?? []), ...(entry.inRoles ?? [])])],
            });
        }
    }
    return [...merged.values()];
};

/**
 * The objects of a Postgres server of the per-Database layout and its
 * Databases (decision 189, ADR-0015): one Cluster, ObjectStore and
 * ScheduledBackup, named by the server's id and bootstrapped with its
 * `initdbName`; per Database its Poolers (admitting only its database),
 * a CloudNativePG `Database` resource (made in the running server for a
 * Database added later, its connect group and `oup_admin` the only ones
 * with CONNECT, dropped when the resource is deleted), and for one added
 * later a `db-<id>-rw` Service to the server's primary. Roles: each
 * Database's callers' and definitions' (a definition's role is one per
 * server, its entries merged), the groups and owner of each Database
 * added later (the first's are made by the bootstrap), and the retired
 * names' kept absent.
 */
export function serverManifests(
    project: Project,
    server: { readonly id: string; readonly name: string; readonly initdbName: string; readonly retiredPostgresNames: readonly string[] } & ArchiveOf,
    members: readonly ServerDatabase[],
    config: DatabaseConfig,
    live?: LiveCluster,
    cleanup = false,
    restore?: RestoreSource,
): Result<ServerManifests, (DatabaseManifestError | RestoreError)[]> {
    const head = members.find((member) => member.database.id === server.id) ?? members[0];
    if (head === undefined) {
        return err([]);
    }
    const serverDatabase: Database & ArchiveOf = {
        ...head.database,
        id: server.id,
        name: server.name,
        postgresName: server.initdbName,
        serverId: server.id,
        ...(server.archiveVersion === undefined ? {} : { archiveVersion: server.archiveVersion }),
    };
    const rowErrors = members.flatMap((member) => validate(project, member.database, member.roles ?? []));
    const base =
        restore === undefined
            ? databaseManifests(project, serverDatabase, config, [], live, head.appCredentials === true, cleanup)
            : restoredDatabaseManifests(project, serverDatabase, config, restore, [], live, head.appCredentials === true, cleanup);
    if (!base.ok || rowErrors.length > 0) {
        return err([...(base.ok ? [] : base.error), ...rowErrors]);
    }
    const added = members.filter((member) => member.database.postgresName !== undefined && member.database.postgresName !== server.initdbName);
    const groupRole = (name: string) => ({ name, comment: 'openupstream: a group role of a Database', ensure: 'present' as const, login: false, inherit: true, connectionLimit: -1 });
    const absent = (name: string) => ({ name, comment: 'openupstream: a role of a deleted Database', ensure: 'absent' as const });
    // The bootstrap database's groups are managed too (adopted at first): so they can go with it and come back with
    // a new Database of its name, whose owner is the bootstrap owner, which stays (see `retired`).
    const ofBootstrap = members
        .filter((member) => member.database.postgresName === server.initdbName)
        .slice(0, 1)
        .flatMap((member) => {
            const names = postgresNamesOf(member.database);
            return [groupRole(names.connect), groupRole(names.read), groupRole(names.write)];
        });
    const ofAdded = added.flatMap((member) => {
        const names = postgresNamesOf(member.database);
        return [
            groupRole(names.connect),
            groupRole(names.read),
            groupRole(names.write),
            // Its two groups listed, or CloudNativePG revokes the ADMIN membership oup.setup() gives it (ADR-0015 section 3a).
            {
                name: names.owner,
                comment: `openupstream: the owner of Database ${member.database.id}`,
                ensure: 'present' as const,
                login: true,
                inherit: true,
                inRoles: [names.read, names.write],
                connectionLimit: -1,
                ...(member.appCredentials === true ? { passwordSecret: { name: databaseAppVerifierSecret(member.database) } } : {}),
            },
        ];
    });
    // But the bootstrap's owner: CloudNativePG sets its password from the Cluster's application Secret whenever an
    // instance becomes primary, so that role stays while the server lives; its database and groups go. Only once no
    // `Database` resource names the database any more, so CloudNativePG has dropped it: it drops managed roles only
    // when the Cluster changes, and a drop tried before fails (the database's owner, its privileges) and is not tried
    // again (seen on the dev cluster 2026-11-29). Their entries appearing then is that change.
    const dropped = (postgresName: string) => live?.databaseNames !== undefined && !live.databaseNames.includes(postgresName);
    const retired = server.retiredPostgresNames.filter(dropped).flatMap((postgresName) => {
        const names = postgresNamesOf({ postgresName });
        return [...(postgresName === server.initdbName ? [] : [absent(names.owner)]), absent(names.connect), absent(names.read), absent(names.write)];
    });
    const allRoles = members.flatMap((member) => member.roles ?? []);
    const owners = members.map((member) => postgresNamesOf(member.database).owner);
    const managed = [
        ...ofBootstrap,
        ...ofAdded,
        ...mergeRoles(members.flatMap((member) => (member.roles ?? []).map((role) => managedRoleFor(member.database, role)))),
        ...retired,
        ...(cleanup ? cleanupRoles(serverDatabase, allRoles, owners) : []),
    ];
    const namespace = projectNamespace(project.id);
    const cluster = clusterName(serverDatabase);
    const poolers = members.flatMap((member) => {
        const labels = labelsFor(project, member.database);
        const meta = (name: string): ObjectMeta => ({ name, namespace, labels: { ...labels } });
        const hba = poolerHbaFor(postgresNamesOf(member.database).database);
        return [
            poolerFor(meta(poolerName(member.database)), cluster, config, serverDatabase, 'rw', hba),
            ...(instancesFor(config.layout, serverDatabase.tier).database > 1
                ? [poolerFor(meta(readPoolerName(member.database)), cluster, config, serverDatabase, 'ro', hba)]
                : []),
        ];
    });
    const databases = members.map((member): DatabaseResourceManifest => {
        const names = postgresNamesOf(member.database);
        return {
            apiVersion: 'postgresql.cnpg.io/v1',
            kind: 'Database',
            metadata: { name: clusterName(member.database), namespace, labels: labelsFor(project, member.database) },
            spec: {
                cluster: { name: cluster },
                name: names.database,
                owner: names.owner,
                ensure: 'present',
                databaseReclaimPolicy: 'delete',
                permissions: { connect: [{ name: 'public', type: 'revoke' }, { name: names.connect }, { name: ADMIN_ROLE }] },
            },
        };
    });
    const primaryAliases = members
        .filter((member) => member.database.id !== server.id)
        .map(
            (member): PrimaryAliasManifest => ({
                apiVersion: 'v1',
                kind: 'Service',
                metadata: { name: `${clusterName(member.database)}-rw`, namespace, labels: labelsFor(project, member.database) },
                spec: {
                    selector: { 'cnpg.io/cluster': cluster, 'cnpg.io/instanceRole': 'primary' },
                    ports: [{ name: 'postgres', port: 5432, targetPort: 5432, protocol: 'TCP' }],
                },
            }),
        );
    const rwPoolers = poolers.filter((pooler) => pooler.spec.type === 'rw').map((pooler) => pooler.metadata.name);
    return ok({
        objectStore: base.value.objectStore,
        ...(base.value.origin === undefined ? {} : { origin: base.value.origin }),
        ...(base.value.scheduledBackup === undefined ? {} : { scheduledBackup: base.value.scheduledBackup }),
        cluster: {
            ...base.value.cluster,
            metadata: { ...base.value.cluster.metadata, annotations: { [POOLERS_ANNOTATION]: rwPoolers.join(',') } },
            spec: {
                ...base.value.cluster.spec,
                ...(managed.length === 0 ? {} : { managed: { roles: managed } }),
            },
        },
        poolers,
        databases,
        primaryAliases,
    });
}
