/**
 * The Databases a Service or Job names, and a Service's pre-deploy Job, as
 * the forms hold them (ARCHITECTURE.md, decision 173). Pure.
 */
import { type DefinitionDatabaseAccess, MAX_NAMED_DATABASES, MAX_NAME_WITH_OWN_ROLE, type NamedDatabase, type NamedDatabaseInput, type PreDeployState } from '@openupstream/sdk';

/** What a Database's field holds: not named, or how it is reached. */
export type DatabaseChoice = '' | DefinitionDatabaseAccess;

export const choiceOf = (named: readonly NamedDatabase[], name: string): DatabaseChoice => named.find((database) => database.name === name)?.access ?? '';

/** The list with `name` reached as chosen: taken out, changed where it stands, or added at the end. */
export const withChoice = (named: readonly NamedDatabase[], name: string, choice: DatabaseChoice): NamedDatabase[] =>
    choice === ''
        ? named.filter((database) => database.name !== name)
        : named.some((database) => database.name === name)
          ? named.map((database) => (database.name === name ? { name, access: choice } : database))
          : [...named, { name, access: choice }];

/** The list with `name` in front: the first one's URL is also `DATABASE_URL`. */
export const madeFirst = (named: readonly NamedDatabase[], name: string): NamedDatabase[] => [
    ...named.filter((database) => database.name === name),
    ...named.filter((database) => database.name !== name),
];

/** What is wrong with the list for a Service or Job of that name; undefined when nothing is. The API checks the same and more. */
export const namedProblem = (definition: string, named: readonly NamedDatabase[]): string | undefined =>
    named.length > MAX_NAMED_DATABASES
        ? `At most ${MAX_NAMED_DATABASES} Databases.`
        : definition.length > MAX_NAME_WITH_OWN_ROLE && named.some((database) => database.access === 'own')
          ? `A name of more than ${MAX_NAME_WITH_OWN_ROLE} characters leaves no room for a role name: reach the Database as its owner, or shorten the name.`
          : undefined;

const same = (a: readonly NamedDatabase[], b: readonly NamedDatabase[]): boolean =>
    a.length === b.length && a.every((database, at) => database.name === b[at]?.name && database.access === b[at]?.access);

/** The list only when it differs from the definition's, order included, for the API, which replaces the whole. */
export const namedPatch = (existing: readonly NamedDatabase[], wanted: readonly NamedDatabase[]): { databases?: NamedDatabaseInput[] } =>
    same(existing, wanted) ? {} : { databases: wanted.map(({ name, access }) => ({ name, access })) };

/** For a new Service or Job: only a list that has entries. */
export const namedInput = (wanted: readonly NamedDatabase[]): { databases?: NamedDatabaseInput[] } => namedPatch([], wanted);

/** One line for a card; undefined when it names none. */
export const namedSummary = (named: readonly NamedDatabase[]): string | undefined =>
    named.length === 0
        ? undefined
        : `${named.length === 1 ? 'Database' : 'Databases'} ${named.map((database) => `${database.name} (${database.access === 'owner' ? 'as its owner' : 'with a role of its own'})`).join(', ')}`;

/** Another pre-deploy Job, or none, only when it differs from the Service's. */
export const preDeployPatch = (existing: string | null, wanted: string | null): { preDeployJobId?: string | null } => (existing === wanted ? {} : { preDeployJobId: wanted });

/** For a new Service: only a Job that was chosen. */
export const preDeployInput = (wanted: string | null): { preDeployJobId?: string } => (wanted === null ? {} : { preDeployJobId: wanted });

/** One line for a card: the Job that runs before each rollout, and how its run for the latest deploy stands. */
export const preDeploySummary = (
    service: { readonly preDeployJobId: string | null; readonly preDeploy: { readonly state: PreDeployState } | null },
    jobs: readonly { readonly id: string; readonly name: string }[],
): string | undefined => {
    const job = jobs.find((candidate) => candidate.id === service.preDeployJobId)?.name;
    const run = service.preDeploy === null ? '' : `, its run for the latest deploy ${service.preDeploy.state === 'pending' ? 'is waiting to start' : service.preDeploy.state === 'running' ? 'is running' : service.preDeploy.state}`;
    return service.preDeployJobId === null ? undefined : `Pre-deploy Job ${job ?? '(a Job you cannot see)'}${run}`;
};

/**
 * A change of the other fields together with further changes. `patch` is a
 * text when the other fields do not differ; it stays one only when the
 * further changes are empty too.
 */
export const withChanges = <P extends object, E extends object>(patch: P | string, further: E): (P & E) | (Partial<P> & E) | string =>
    typeof patch === 'string' ? (Object.keys(further).length === 0 ? patch : (further as Partial<P> & E)) : { ...patch, ...further };
