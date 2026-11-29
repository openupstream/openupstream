/**
 * What a Service's or Job's definition may name for its containers'
 * environment (ARCHITECTURE.md, decision 170): Secrets of its Project by
 * name, and plain Variables. Pure: whether a named Secret exists is the
 * store's to say (./store.ts).
 */
import { ENVIRONMENT_LIMITS, RESERVED_ENVIRONMENT_PREFIX, SECRET_NAME } from '@openupstream/sdk';

export interface EnvironmentInput {
    readonly secrets?: readonly string[] | undefined;
    readonly variables?: Readonly<Record<string, string>> | undefined;
}

const nameProblem = (name: string): string | undefined =>
    !SECRET_NAME.test(name)
        ? `${JSON.stringify(name)} is no environment variable name: letters, digits and _, not starting with a digit`
        : name.startsWith(RESERVED_ENVIRONMENT_PREFIX)
          ? `${name}: names starting with ${RESERVED_ENVIRONMENT_PREFIX} are the platform's`
          : undefined;

/**
 * Why the lists as given cannot be a definition's, or undefined. `other`
 * is what the definition keeps of the list that is not given, so a name is
 * never in both.
 */
export const environmentProblem = (input: EnvironmentInput, other: EnvironmentInput = {}): string | undefined => {
    const secrets = input.secrets ?? [];
    const variables = Object.entries(input.variables ?? {});
    const badName = [...secrets, ...variables.map(([name]) => name)].map(nameProblem).find((problem) => problem !== undefined);
    if (badName !== undefined) {
        return badName;
    }
    if (new Set(secrets).size !== secrets.length) {
        return 'a Secret is named once';
    }
    if (secrets.length > ENVIRONMENT_LIMITS.maxSecrets) {
        return `at most ${ENVIRONMENT_LIMITS.maxSecrets} Secrets`;
    }
    if (variables.length > ENVIRONMENT_LIMITS.maxVariables) {
        return `at most ${ENVIRONMENT_LIMITS.maxVariables} Variables`;
    }
    const tooLong = variables.find(([, value]) => Buffer.byteLength(value, 'utf8') > ENVIRONMENT_LIMITS.maxVariableValueBytes);
    if (tooLong !== undefined) {
        return `the Variable ${tooLong[0]} is longer than ${ENVIRONMENT_LIMITS.maxVariableValueBytes} bytes`;
    }
    const total = variables.reduce((sum, [name, value]) => sum + Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8'), 0);
    if (total > ENVIRONMENT_LIMITS.maxVariablesTotalBytes) {
        return `the Variables take ${total} bytes together, more than ${ENVIRONMENT_LIMITS.maxVariablesTotalBytes}`;
    }
    const secretNames = input.secrets ?? other.secrets ?? [];
    const variableNames = Object.keys(input.variables ?? other.variables ?? {});
    const both = secretNames.find((name) => variableNames.includes(name));
    return both === undefined ? undefined : `${both} is a Secret and a Variable of this definition; a name is one of the two`;
};
