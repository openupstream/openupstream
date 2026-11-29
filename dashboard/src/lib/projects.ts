import { type Account, DNS_LABEL, type DatabaseAccess, type Grant, type Project, type ProjectResources } from '@openupstream/sdk';

/** What is wrong with a Project name, before the API is asked; undefined when nothing is. */
export const projectNameProblem = (name: string, existing: readonly Pick<Project, 'name'>[]): string | undefined =>
    !DNS_LABEL.test(name)
        ? 'Lowercase letters, digits and hyphens, starting with a letter, at most 63 characters, e.g. production.'
        : existing.some((project) => project.name === name)
          ? `A Project named ${name} exists.`
          : undefined;

/** The Projects of one Account, by name. */
export const projectsOf = (account: Pick<Account, 'id'>, projects: readonly Project[]): readonly Project[] =>
    projects.filter((project) => project.accountId === account.id).toSorted((a, b) => a.name.localeCompare(b.name));

const KINDS: readonly (readonly [keyof ProjectResources, string, string])[] = [
    ['databases', 'Database', 'Databases'],
    ['services', 'Service', 'Services'],
    ['jobs', 'Job', 'Jobs'],
    ['buckets', 'Bucket', 'Buckets'],
];

/**
 * What a Project holds, in words: the kinds it has some of, counted
 * (decision 173). Undefined when the API did not say: an older control
 * plane, or a caller who reaches the Project through a grant alone.
 */
export const resourcesLabel = (resources: ProjectResources | undefined): string | undefined => {
    if (resources === undefined) {
        return undefined;
    }
    const held = KINDS.flatMap(([kind, one, several]) => (resources[kind] === 0 ? [] : [`${resources[kind]} ${resources[kind] === 1 ? one : several}`]));
    return held.length === 0 ? 'empty' : held.join(', ');
};

/**
 * For a Member without a role (decision 139): each Database of the Project
 * they hold a grant on, with the grant's level, in the API's order.
 */
export const grantedDatabases = <D extends { readonly id: string }>(
    databases: readonly D[],
    grants: readonly Pick<Grant, 'databaseId' | 'access'>[],
): { readonly database: D; readonly access: DatabaseAccess }[] =>
    databases.flatMap((database) => {
        const grant = grants.find((candidate) => candidate.databaseId === database.id);
        return grant === undefined ? [] : [{ database, access: grant.access }];
    });
