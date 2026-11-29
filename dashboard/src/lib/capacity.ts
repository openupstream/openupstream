import type { NamespaceCapacity, NodeAmount, NodeCapacity, PodsAmount } from '@openupstream/sdk';

/** Known values added up; null when none is known. */
const sumKnown = (values: readonly (number | null)[]): number | null => {
    const known = values.filter((value) => value !== null);
    return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
};

/** The nodes' CPU or memory added up: allocatable, requested and used (of the nodes that were measured). */
export const nodesTotal = (nodes: readonly NodeCapacity[], field: 'cpuMillicores' | 'memoryBytes'): NodeAmount => ({
    allocatable: nodes.reduce((total, node) => total + node[field].allocatable, 0),
    requested: nodes.reduce((total, node) => total + node[field].requested, 0),
    used: sumKnown(nodes.map((node) => node[field].used)),
});

/** The namespaces' CPU or memory added up. */
export const podsTotal = (rows: readonly NamespaceCapacity[], field: 'cpuMillicores' | 'memoryBytes'): PodsAmount => ({
    requested: rows.reduce((total, row) => total + row[field].requested, 0),
    used: sumKnown(rows.map((row) => row[field].used)),
});

/** What new pods could still request; never below zero, though pods may request more than a node has when it shrank. */
export const freeOf = (amount: NodeAmount): number => Math.max(0, amount.allocatable - amount.requested);

/** The requested share of what is allocatable, 0 to 1. */
export const requestedShare = (amount: NodeAmount): number => (amount.allocatable <= 0 ? 1 : Math.min(1, Math.max(0, amount.requested / amount.allocatable)));

/** The customers' rows and the platform's, in the API's order. */
export const byOwner = (rows: readonly NamespaceCapacity[]): { readonly customers: readonly NamespaceCapacity[]; readonly platform: readonly NamespaceCapacity[] } => ({
    customers: rows.filter((row) => !row.platform),
    platform: rows.filter((row) => row.platform),
});

/** How a row is named: its Project, or its namespace when it has none (the platform's, or a Project already deleted). */
export const rowName = (row: NamespaceCapacity): string => row.project?.name ?? row.namespace;

/**
 * A namespace that uses more memory than it requests: the scheduler does not
 * see the difference, so a node can fill up. One that requests nothing is
 * not marked: it never asked, and marking it would bury those that did.
 */
export const overRequest = (amount: PodsAmount): boolean => amount.requested > 0 && amount.used !== null && amount.used > amount.requested;
