import { DATABASE_MIN_MEMORY_MB, DEFAULT_POSTGRES_VERSION, DNS_LABEL, type Database, type Measured, POSTGRES_VERSIONS, type PostgresTier, type PostgresVersion, type ResourceUsage } from '@openupstream/sdk';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** Bytes in the largest unit that keeps the number at 1 or more; 1 GB is 2^30 bytes, as the sizes are. */
export const formatBytes = (bytes: number): string => {
    const power = bytes < 1 ? 0 : Math.min(UNITS.length - 1, Math.floor(Math.log2(bytes) / 10));
    const value = bytes / 2 ** (10 * power);
    return `${power === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[power]}`;
};

/** Millicores as CPUs: `0.13 CPU`. */
export const formatCpu = (millicores: number): string => `${(millicores / 1000).toFixed(2)} CPU`;

/** `used of allocated`, whichever of the two is known; undefined when neither is. */
export const formatMeasured = (measured: Measured, format: (value: number) => string): string | undefined =>
    measured.used !== null && measured.allocated !== null
        ? `${format(measured.used)} of ${format(measured.allocated)}`
        : measured.used !== null
          ? format(measured.used)
          : measured.allocated !== null
            ? `${format(measured.allocated)} allocated`
            : undefined;

/** The used share of what was allocated, 0 to 1; undefined when it cannot be said. */
/**
 * CPU, where what was given is a guaranteed share, not a cap: Services, Jobs
 * and Databases use idle cores beyond it (decisions 151 and 192).
 * `1.40 CPU, 0.25 CPU guaranteed`.
 */
export const formatGuaranteed = (measured: Measured, format: (value: number) => string): string | undefined =>
    measured.used !== null && measured.allocated !== null
        ? `${format(measured.used)}, ${format(measured.allocated)} guaranteed`
        : measured.used === null && measured.allocated !== null
          ? `${format(measured.allocated)} guaranteed`
          : formatMeasured(measured, format);

/**
 * What a Postgres server's used storage holds (decision 207): its
 * Databases, its write-ahead log, and the rest (Postgres's own databases,
 * temporary files, the filesystem). Undefined unless all of it was
 * measured. The figures come from different instances' fullest, so the
 * rest is never below zero.
 */
export interface StorageSplit {
    readonly databases: number;
    readonly wal: number;
    readonly other: number;
}

export const storageSplitOf = (usage: ResourceUsage): StorageSplit | undefined => {
    const used = usage.storageBytes.used;
    const wal = usage.walBytes;
    const sizes = (usage.databases ?? []).map((database) => database.storageBytes);
    if (used === null || wal === undefined || wal === null || usage.databases === undefined || sizes.some((size) => size === null)) {
        return undefined;
    }
    const databases = sizes.reduce<number>((total, size) => total + (size ?? 0), 0);
    return { databases, wal, other: Math.max(0, used - databases - wal) };
};

/** `20.3 MB Databases`, `577 MB WAL`, `94.0 MB other`: each part, which a line break must not split. */
export const storageSplitParts = (split: StorageSplit): readonly string[] => [
    `${formatBytes(split.databases)} Databases`,
    `${formatBytes(split.wal)} WAL`,
    `${formatBytes(split.other)} other`,
];

/** A Database's own size from its server's usage (decision 206); null: not measured, or an API before it. */
export const databaseStorageOf = (usage: ResourceUsage | undefined, databaseId: string): number | null =>
    usage?.databases?.find((database) => database.id === databaseId)?.storageBytes ?? null;

export const usedShare = (measured: Measured): number | undefined =>
    measured.used === null || measured.allocated === null || measured.allocated <= 0 ? undefined : Math.min(1, Math.max(0, measured.used / measured.allocated));

/** What a form's number field holds, when it is a whole number; undefined otherwise. */
export const whole = (text: string): number | undefined => (/^\d{1,7}$/.test(text.trim()) ? Number(text.trim()) : undefined);

/** Whether a form's number is there and within its limits. */
export const within = (value: number | undefined, least: number, most: number): value is number => value !== undefined && value >= least && value <= most;

export interface DatabaseSizes {
    readonly memoryMb: number;
    readonly storageGb: number;
}

/** The sizes a form holds as text; what is wrong with them otherwise. */
export const databaseSizes = (memoryMb: string, storageGb: string): DatabaseSizes | string => {
    const memory = whole(memoryMb);
    const storage = whole(storageGb);
    return memory === undefined || memory < DATABASE_MIN_MEMORY_MB
        ? `Memory is a whole number of MB, at least ${DATABASE_MIN_MEMORY_MB}.`
        : storage === undefined || storage < 1
          ? 'Storage is a whole number of GB, at least 1.'
          : { memoryMb: memory, storageGb: storage };
};

/** What is wrong with a new Database's name; undefined when nothing is. */
export const databaseNameProblem = (name: string, existing: readonly Pick<Database, 'name'>[]): string | undefined =>
    !DNS_LABEL.test(name)
        ? 'Lowercase letters, digits and hyphens, starting with a letter, at most 63 characters, e.g. main.'
        : existing.some((database) => database.name === name)
          ? `A Database named ${name} exists.`
          : undefined;

/** What a resize changes, for the API; a problem when it would shrink the storage or change nothing. */
export const resizeOf = (
    database: DatabaseSizes & { readonly tier?: PostgresTier },
    wanted: DatabaseSizes & { readonly tier?: PostgresTier },
): (Partial<DatabaseSizes> & { tier?: PostgresTier }) | string =>
    wanted.storageGb < database.storageGb
        ? `Storage only grows: it is ${database.storageGb} GB now.`
        : wanted.memoryMb === database.memoryMb && wanted.storageGb === database.storageGb && (wanted.tier ?? database.tier) === database.tier
          ? 'These are the sizes it has.'
          : {
                ...(wanted.memoryMb === database.memoryMb ? {} : { memoryMb: wanted.memoryMb }),
                ...(wanted.storageGb === database.storageGb ? {} : { storageGb: wanted.storageGb }),
                ...(wanted.tier === undefined || wanted.tier === database.tier ? {} : { tier: wanted.tier }),
            };

/** The tiers a Postgres server can have (decision 201), as the forms offer them. */
export const TIER_CHOICES: readonly { readonly tier: PostgresTier; readonly label: string }[] = [
    { tier: 'production', label: 'Production: standby in another Site, backups' },
    { tier: 'development', label: 'Development: one instance, no backups' },
];

/** The majors a new server can have (decision 220), newest first, as the create form offers them. */
export const VERSION_CHOICES: readonly { readonly version: PostgresVersion; readonly label: string }[] = [...POSTGRES_VERSIONS]
    .reverse()
    .map((version) => ({ version, label: `Postgres ${version}${version === DEFAULT_POSTGRES_VERSION ? ' (default)' : ''}` }));

/** The majors a server on `current` can be upgraded to, oldest first: none newer, none. */
export const upgradeChoices = (current: number): PostgresVersion[] => POSTGRES_VERSIONS.filter((version) => version > current);

/** A server's major as its card says it. */
export const versionLabel = (version: number): string => `Postgres ${version}`;

/** Where a server runs, as its card says it. */
export const placementOf = (server: { readonly tier: PostgresTier }): string =>
    server.tier === 'development' ? 'development: one instance, no standby or backups, in' : 'primary in';

/** The variable a Service or Job finds the Database's URL in (decision 97). */
export const databaseUrlVariable = (name: string): string => `DATABASE_URL_${name.toUpperCase().replaceAll('-', '_')}`;

/**
 * The Postgres servers of the Project, as its Databases show them (decision
 * 189): each by its id, named after the Database that has its id or else
 * its first.
 */
export const serversOf = (databases: readonly { readonly id: string; readonly name: string; readonly serverId: string }[]): { id: string; name: string }[] => {
    const ids = [...new Set(databases.map((database) => database.serverId))];
    return ids.map((id) => ({ id, name: (databases.find((database) => database.id === id) ?? databases.find((database) => database.serverId === id))?.name ?? id }));
};

/**
 * The Databases grouped by their Postgres server (decision 189), servers in
 * the order of their first Database. A server is named as the API names it
 * (`names`, by id); where the API did not say, as `serversOf` names it.
 */
export const groupByServer = <D extends { readonly id: string; readonly name: string; readonly serverId: string }>(
    databases: readonly D[],
    names: ReadonlyMap<string, string>,
): { id: string; name: string; databases: D[] }[] =>
    serversOf(databases).map((server) => ({
        id: server.id,
        name: names.get(server.id) ?? server.name,
        databases: databases.filter((database) => database.serverId === server.id),
    }));

