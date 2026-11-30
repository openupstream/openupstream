/**
 * Whether the compute Sites have room for a Database (ARCHITECTURE.md,
 * decisions 109 and 110), checked before its row says a size no node can
 * give: disk from TopoLVM's free space, memory and CPU from each node's
 * allocatable less what its pods request (decision 151: an instance requests
 * CPU in proportion to its memory, so the CPU left on a node caps the memory
 * a Database can still take there). A Database the scheduler cannot place
 * stays `provisioning`; a volume TopoLVM cannot grow keeps its old size, and
 * a memory size no node fits leaves the restarted standby Pending, while the
 * row (and the bill) has the new size (dev cluster, 2026-11-15). Racy by
 * nature, as two requests can take the same room; the check catches the
 * plain case.
 *
 * Pure: the caller reads the free bytes per node and where the instances are.
 */
import { DATABASE_MILLICORES_PER_GIB, type Site } from '@openupstream/sdk';
import { type Result, err, ok } from '../result.js';

/** Free bytes per node. */
export type NodeRoom = ReadonlyMap<string, number>;

/**
 * A new Database (or a restore) needs `bytes` on a node in its Home site,
 * for the primary, and, with a standby (a production server, decision
 * 201), on a node in one other compute Site (ADR-0007). `siteOf` maps the
 * compute nodes to their Site. The error is the most a Database in that
 * Home site could get now.
 */
export function roomForNew(
    room: NodeRoom,
    siteOf: ReadonlyMap<string, Site>,
    home: Site,
    bytes: number,
    standby = true,
): Result<void, { readonly largest: number }> {
    const largest = standby ? largestWithStandby(room, siteOf, home) : largestIn(room, siteOf, home);
    return bytes <= largest ? ok(undefined) : err({ largest });
}

/** A development server that becomes production needs `bytes` for its new standby on a node outside its Home site. */
export function roomForStandby(room: NodeRoom, siteOf: ReadonlyMap<string, Site>, home: Site, bytes: number): Result<void, { readonly largest: number }> {
    const largest = Math.max(0, ...otherSites(siteOf, home).map((site) => largestIn(room, siteOf, site)));
    return bytes <= largest ? ok(undefined) : err({ largest });
}

const largestIn = (room: NodeRoom, siteOf: ReadonlyMap<string, Site>, site: Site): number =>
    Math.max(0, ...[...room].filter(([node]) => siteOf.get(node) === site).map(([, free]) => free));

const otherSites = (siteOf: ReadonlyMap<string, Site>, home: Site): Site[] => [...new Set(siteOf.values())].filter((site) => site !== home);

/** The most a node in `home` and one node in another compute Site both have. */
const largestWithStandby = (room: NodeRoom, siteOf: ReadonlyMap<string, Site>, home: Site): number =>
    Math.min(largestIn(room, siteOf, home), Math.max(0, ...otherSites(siteOf, home).map((site) => largestIn(room, siteOf, site))));

/**
 * The most a new Database in `home` could get now, for the admins' view
 * (decision 183): as `roomForNew` counts it, or, with no other compute Site
 * (a single node, whose Databases have no standby), what `home` has.
 */
export const largestForNew = (room: NodeRoom, siteOf: ReadonlyMap<string, Site>, home: Site): number =>
    otherSites(siteOf, home).length === 0 ? largestIn(room, siteOf, home) : largestWithStandby(room, siteOf, home);

/** A grow needs the extra bytes on every node that holds one of the Database's instances. */
export function roomForGrowth(room: NodeRoom, instanceNodes: readonly string[], extraBytes: number): Result<void, { readonly largest: number }> {
    const largest = Math.min(...instanceNodes.map((node) => room.get(node) ?? 0));
    return extraBytes <= largest ? ok(undefined) : err({ largest });
}

export const GiB = 1024 ** 3;
export const MiB = 1024 ** 2;

/**
 * The memory a Database instance could still take on a node: what is free,
 * or less if the node has too little CPU left for that memory's share.
 */
export const databaseMemoryRoom = (free: { readonly memoryBytes: number; readonly cpuMillicores: number }): number =>
    Math.max(0, Math.min(free.memoryBytes, Math.floor((free.cpuMillicores * GiB) / DATABASE_MILLICORES_PER_GIB)));
