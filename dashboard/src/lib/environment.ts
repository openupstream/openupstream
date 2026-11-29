/**
 * The Secrets a Service or Job names and its Variables, as the forms hold
 * them (ARCHITECTURE.md, decision 170). Pure.
 */
import { ENVIRONMENT_LIMITS, RESERVED_ENVIRONMENT_PREFIX, SECRET_NAME } from '@openupstream/sdk';

/** What the fields hold, as ticked and typed; a Variable's row may be empty or half filled. */
export interface EnvironmentFields {
    readonly secrets: readonly string[];
    readonly variables: readonly { readonly name: string; readonly value: string }[];
}

/** What the fields mean. */
export interface Environment {
    readonly secrets: readonly string[];
    readonly variables: Readonly<Record<string, string>>;
}

export const NO_ENVIRONMENT: EnvironmentFields = { secrets: [], variables: [] };

const byName = <T>(entries: readonly (readonly [string, T])[]): (readonly [string, T])[] => [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

export const environmentFieldsOf = (definition: Environment): EnvironmentFields => ({
    secrets: [...definition.secrets],
    variables: byName(Object.entries(definition.variables)).map(([name, value]) => ({ name, value })),
});

/**
 * The fields as lists; what is wrong with them otherwise. A row without a
 * name and a value is left out. The API checks the same and more (that a
 * named Secret exists).
 */
export const environmentWanted = (fields: EnvironmentFields): Environment | string => {
    const rows = fields.variables.map((row) => ({ name: row.name.trim(), value: row.value })).filter((row) => row.name !== '' || row.value !== '');
    const names = rows.map((row) => row.name);
    const noName = names.find((name) => !SECRET_NAME.test(name));
    if (noName !== undefined) {
        return noName === '' ? 'Give every Variable a name.' : `${noName} is no Variable name: letters, digits and _, not starting with a digit.`;
    }
    const reserved = names.find((name) => name.startsWith(RESERVED_ENVIRONMENT_PREFIX));
    if (reserved !== undefined) {
        return `${reserved}: names starting with ${RESERVED_ENVIRONMENT_PREFIX} are the platform's.`;
    }
    const twice = names.find((name, at) => names.indexOf(name) !== at);
    if (twice !== undefined) {
        return `The Variable ${twice} is there twice.`;
    }
    const both = names.find((name) => fields.secrets.includes(name));
    if (both !== undefined) {
        return `${both} is ticked as a Secret and typed as a Variable: a name is one of the two.`;
    }
    if (rows.length > ENVIRONMENT_LIMITS.maxVariables) {
        return `At most ${ENVIRONMENT_LIMITS.maxVariables} Variables.`;
    }
    return { secrets: [...fields.secrets], variables: Object.fromEntries(rows.map((row) => [row.name, row.value])) };
};

const same = (a: Environment, b: Environment) => ({
    secrets: JSON.stringify([...a.secrets].sort()) === JSON.stringify([...b.secrets].sort()),
    variables: JSON.stringify(byName(Object.entries(a.variables))) === JSON.stringify(byName(Object.entries(b.variables))),
});

/** Only a list that differs from the definition's, for the API, which replaces each whole. */
export const environmentPatch = (existing: Environment, wanted: Environment): { secrets?: string[]; variables?: Record<string, string> } => {
    const unchanged = same(existing, wanted);
    return {
        ...(unchanged.secrets ? {} : { secrets: [...wanted.secrets] }),
        ...(unchanged.variables ? {} : { variables: { ...wanted.variables } }),
    };
};

/** For a new Service or Job: only a list that has entries. */
export const environmentInput = (wanted: Environment): { secrets?: string[]; variables?: Record<string, string> } => environmentPatch({ secrets: [], variables: {} }, wanted);

/**
 * A change of the other fields together with a change of the environment.
 * `patch` is a text when the other fields do not differ, which holds only
 * when the environment does not differ either.
 */
export const withEnvironment = <P extends object>(patch: P | string, environment: { secrets?: string[]; variables?: Record<string, string> }): (P & { secrets?: string[]; variables?: Record<string, string> }) | string =>
    typeof patch === 'string' ? (Object.keys(environment).length === 0 ? patch : (environment as P & typeof environment)) : { ...patch, ...environment };

/** How much of a Variable's value a card shows. */
const SUMMARY_VALUE_LENGTH = 40;

/** One line for a card: what the containers get, with the names the platform's own variables replace marked. */
export const environmentSummary = (definition: Environment & { readonly overridden?: readonly string[] }): string | undefined => {
    const mark = (name: string) => ((definition.overridden ?? []).includes(name) ? `${name} (replaced by the platform's)` : name);
    const secrets = [...definition.secrets].sort().map(mark);
    // A value is cut: the form under Change has it whole.
    const short = (value: string) => (value.length > SUMMARY_VALUE_LENGTH ? `${value.slice(0, SUMMARY_VALUE_LENGTH)}…` : value);
    const variables = byName(Object.entries(definition.variables)).map(([name, value]) => `${mark(name)}=${short(value)}`);
    const parts = [
        ...(secrets.length === 0 ? [] : [`${secrets.length === 1 ? 'Secret' : 'Secrets'} ${secrets.join(', ')}`]),
        ...(variables.length === 0 ? [] : [`${variables.length === 1 ? 'Variable' : 'Variables'} ${variables.join(', ')}`]),
    ];
    return parts.length === 0 ? undefined : parts.join('; ');
};
