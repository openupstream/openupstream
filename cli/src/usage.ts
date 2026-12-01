/**
 * `oup usage`: what a Project's Resources use now, as a table. Pure, so it
 * is tested without an API. The number formats are the dashboard's
 * (`dashboard/src/lib/usage.ts`), which cannot be imported from here.
 */
import type { DatabaseStorage, Instance, Measured, ProjectUsage, ResourceUsage } from '@openupstream/sdk';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** Bytes in the largest unit that keeps the number at 1 or more; 1 GB is 2^30 bytes, as the sizes are. */
export const formatBytes = (bytes: number): string => {
    const power = bytes < 1 ? 0 : Math.min(UNITS.length - 1, Math.floor(Math.log2(bytes) / 10));
    const value = bytes / 2 ** (10 * power);
    return `${power === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[power]}`;
};

/** Millicores as CPUs: `0.13 CPU`. */
export const formatCpu = (millicores: number): string => `${(millicores / 1000).toFixed(2)} CPU`;

/** `used of allocated`, whichever of the two is known; `-` when neither is. */
export const formatMeasured = (measured: Measured, format: (value: number) => string): string =>
    measured.used !== null && measured.allocated !== null
        ? `${format(measured.used)} of ${format(measured.allocated)}`
        : measured.used !== null
          ? format(measured.used)
          : measured.allocated !== null
            ? `${format(measured.allocated)} allocated`
            : '-';

/**
 * CPU, where what was given is a guaranteed share, not a cap: Services,
 * Jobs and Databases use idle cores beyond it (decisions 151 and 192).
 * `0.51 CPU, 0.25 CPU guaranteed`.
 */
export const formatGuaranteed = (measured: Measured, format: (value: number) => string): string =>
    measured.used !== null && measured.allocated !== null
        ? `${format(measured.used)}, ${format(measured.allocated)} guaranteed`
        : measured.used === null && measured.allocated !== null
          ? `${format(measured.allocated)} guaranteed`
          : formatMeasured(measured, format);

/** Rows as lines, every column as wide as its widest cell. */
const table = (rows: readonly (readonly string[])[], indent = ''): string[] => {
    const widths = (rows[0] ?? []).map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length)));
    return rows.map((row) => `${indent}${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ')}`.trimEnd());
};

const KIND = { database: 'Database', postgres_server: 'Postgres server', service: 'Service', job: 'Job', bucket: 'Bucket' } as const;

const resourceRow = (resource: ResourceUsage): string[] => [
    // A kind a newer API sends shows as it is named, not as an empty column.
    (KIND as Readonly<Record<string, string>>)[resource.kind] ?? resource.kind,
    resource.name,
    formatGuaranteed(resource.cpuMillicores, formatCpu),
    formatMeasured(resource.memoryBytes, formatBytes),
    formatMeasured(resource.storageBytes, formatBytes),
];

/** A Database below its Postgres server, with its own size only (decision 206): CPU and memory are the server's. */
const databaseRow = (database: DatabaseStorage): string[] => ['  Database', database.name, '', '', database.storageBytes === null ? '-' : formatBytes(database.storageBytes)];

/**
 * Below a Postgres server's Databases, the rest of its storage (decision
 * 207): its WAL, and what is left (Postgres's own databases, temporary
 * files, the filesystem), never below zero. Nothing unless all of it was
 * measured, as the dashboard.
 */
const storageRows = (resource: ResourceUsage): string[][] => {
    const used = resource.storageBytes.used;
    const wal = resource.walBytes;
    const sizes = (resource.databases ?? []).map((database) => database.storageBytes);
    if (used === null || wal === undefined || wal === null || resource.databases === undefined || sizes.some((size) => size === null)) {
        return [];
    }
    const other = Math.max(0, used - wal - sizes.reduce<number>((total, size) => total + (size ?? 0), 0));
    return [
        ['  WAL', '', '', '', formatBytes(wal)],
        ['  Other', '', '', '', formatBytes(other)],
    ];
};

/**
 * Functions below the other Resources, in a table of their own: what they
 * are billed by over the last hour (decision 218), as they have no CPU,
 * memory or storage of their own.
 */
const functionLines = (functions: readonly ResourceUsage[]): string[] =>
    functions.length === 0
        ? []
        : [
              '',
              ...table([
                  ['FUNCTION', 'REQUESTS (LAST HOUR)', 'CPU (LAST HOUR)'],
                  ...functions.map((fn) => [fn.name, fn.lastHour ? String(fn.lastHour.requests) : '-', fn.lastHour ? `${fn.lastHour.cpuMs} ms` : '-']),
              ]),
          ];

const orDash = <T>(value: T | null, format: (value: T) => string): string => (value === null ? '-' : format(value));

const instanceRow = (instance: Instance): string[] => [
    `${instance.role} ${instance.name}`,
    instance.site ?? 'not placed',
    `${instance.state}${instance.restarts === 0 ? '' : `, ${instance.restarts} ${instance.restarts === 1 ? 'restart' : 'restarts'}`}`,
    orDash(instance.cpuMillicores, formatCpu),
    orDash(instance.memoryBytes, formatBytes),
    orDash(instance.storageBytes, formatBytes),
];

/**
 * The Project's Resources with what each uses now of what it was given,
 * each Postgres server's Databases below it with their own size and the
 * rest of its storage (its WAL, and what is left), and with
 * `instances` every running copy below its Resource. Says when nothing is
 * measured, and that this is not what is billed.
 */
export const formatUsage = (all: ProjectUsage, project: string, options: { readonly instances: boolean }): string[] => {
    if (all.resources.length === 0) {
        return [`No Resources in ${project}.`];
    }
    const functions = all.resources.filter((resource) => resource.kind === 'function');
    const usage = { ...all, resources: all.resources.filter((resource) => resource.kind !== 'function') };
    const header = ['KIND', 'NAME', 'CPU', 'MEMORY', 'STORAGE'];
    // Each Resource's rows: its own, then its Databases', all in one table so the columns line up.
    const rowsOf = usage.resources.map((resource) => [resourceRow(resource), ...(resource.databases ?? []).map(databaseRow), ...storageRows(resource)]);
    const rows = table([header, ...rowsOf.flat()]);
    const firstRowOf = rowsOf.map((_, index) => 1 + rowsOf.slice(0, index).reduce((sum, list) => sum + list.length, 0));
    // One table for the instances of all Resources, so their columns line up down the page.
    const instanceLines = table(usage.resources.flatMap((resource) => resource.instances.map(instanceRow)), '    ');
    const firstOf = usage.resources.map((_, index) => usage.resources.slice(0, index).reduce((sum, resource) => sum + resource.instances.length, 0));
    const lines = options.instances
        ? [
              rows[0] ?? '',
              ...usage.resources.flatMap((resource, index) => [
                  ...rows.slice(firstRowOf[index] ?? 0, (firstRowOf[index] ?? 0) + (rowsOf[index]?.length ?? 0)),
                  ...instanceLines.slice(firstOf[index] ?? 0, (firstOf[index] ?? 0) + resource.instances.length),
              ]),
          ]
        : rows;
    return [
        ...(usage.resources.length === 0 ? [] : lines),
        ...(usage.resources.length === 0 ? functionLines(functions).slice(1) : functionLines(functions)),
        '',
        usage.measured
            ? `Measured ${usage.measuredAt}: use now of what was given, not what is billed.`
            : 'CPU, memory and disk are not measured right now: this installation has no Prometheus, or it did not answer.',
    ];
};
