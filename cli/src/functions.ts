/**
 * `oup function`: Functions (Front Functions to customers; ARCHITECTURE.md,
 * decisions 212 and 216).
 *
 * `oup function deploy` brings a Function to what its flags say, whether or
 * not it exists yet, as `oup service deploy` does for a Service: the
 * component is uploaded first (the same bytes answer the same digest), then
 * `planFunctionDeploy`, which is pure, creates the Function, changes what
 * differs, or leaves it as it is. Flags left out keep what the Function has;
 * on creation the API's defaults apply, and it has no origins, Secrets or
 * Variables.
 */
import { FUNCTION_LIMITS, type FunctionInput, type FunctionPatch, type FunctionResource } from '@openupstream/sdk';
import { type DesiredEnvironment, environmentChange } from './environment.js';
import { type Result, err, ok } from './result.js';

/** What the flags ask for; `undefined`: keep what the Function has (or the API's default). */
export interface DesiredFunction {
    readonly name: string;
    /** The digest of the component just uploaded. */
    readonly component: string;
    readonly memoryMb?: number;
    readonly cpuMs?: number;
    readonly timeoutMs?: number;
    readonly concurrency?: number;
    /** The Buckets and Services it reaches by name, the whole list; undefined: as it is. */
    readonly origins?: readonly string[];
    /** The Secrets it names and its Variables (environment.ts); a list left out stays. */
    readonly environment?: Omit<DesiredEnvironment, 'databases'>;
}

export type FunctionDeployPlan =
    | { readonly kind: 'create'; readonly input: FunctionInput }
    | { readonly kind: 'update'; readonly functionId: string; readonly patch: FunctionPatch }
    | { readonly kind: 'unchanged'; readonly functionId: string };

const sameList = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export function planFunctionDeploy(existing: FunctionResource | undefined, desired: DesiredFunction): FunctionDeployPlan {
    const environment = desired.environment ?? {};
    if (existing === undefined) {
        return {
            kind: 'create',
            input: {
                name: desired.name,
                component: desired.component,
                ...(desired.memoryMb === undefined ? {} : { memoryMb: desired.memoryMb }),
                ...(desired.cpuMs === undefined ? {} : { cpuMs: desired.cpuMs }),
                ...(desired.timeoutMs === undefined ? {} : { timeoutMs: desired.timeoutMs }),
                ...(desired.concurrency === undefined ? {} : { concurrency: desired.concurrency }),
                ...(desired.origins === undefined || desired.origins.length === 0 ? {} : { origins: [...desired.origins] }),
                ...(environment.secrets === undefined || environment.secrets.length === 0 ? {} : { secrets: environment.secrets }),
                ...(environment.variables === undefined || Object.keys(environment.variables).length === 0 ? {} : { variables: environment.variables }),
            },
        };
    }
    const limits = Object.fromEntries(
        (['memoryMb', 'cpuMs', 'timeoutMs', 'concurrency'] as const).flatMap((key) =>
            desired[key] === undefined || desired[key] === existing[key] ? [] : [[key, desired[key]]],
        ),
    ) as Pick<FunctionPatch, 'memoryMb' | 'cpuMs' | 'timeoutMs' | 'concurrency'>;
    const origins = existing.origins.map((origin) => origin.name);
    const patch: FunctionPatch = {
        ...(desired.component === existing.component ? {} : { component: desired.component }),
        ...limits,
        ...(desired.origins === undefined || sameList(origins, desired.origins) ? {} : { origins: [...desired.origins] }),
        ...environmentChange({ secrets: existing.secrets, variables: existing.variables, databases: [] }, environment),
    };
    return Object.keys(patch).length === 0 ? { kind: 'unchanged', functionId: existing.id } : { kind: 'update', functionId: existing.id, patch };
}

/** A digest shortened for a line: `sha256:` and its first 12 hex digits. */
export const shortDigest = (digest: string): string => digest.slice(0, 'sha256:'.length + 12);

/** A size in bytes as people read it: B, KB or MB (powers of 1024). */
export const formatBytes = (bytes: number): string =>
    bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const listOf = (names: readonly string[]): string => (names.length === 0 ? 'none' : names.join(', '));

/** What a change does, one line per field, for `oup function deploy` to print. */
export const describeChange = (existing: FunctionResource, patch: FunctionPatch, sizeBytes: number): string[] => [
    ...(patch.component === undefined ? [] : [`component ${shortDigest(existing.component)} → ${shortDigest(patch.component)} (${formatBytes(sizeBytes)})`]),
    ...(patch.memoryMb === undefined ? [] : [`memory ${existing.memoryMb} → ${patch.memoryMb} MB`]),
    ...(patch.cpuMs === undefined ? [] : [`CPU budget ${existing.cpuMs} → ${patch.cpuMs} ms`]),
    ...(patch.timeoutMs === undefined ? [] : [`timeout ${existing.timeoutMs} → ${patch.timeoutMs} ms`]),
    ...(patch.concurrency === undefined ? [] : [`concurrency ${existing.concurrency} → ${patch.concurrency} requests per Site`]),
    ...(patch.origins === undefined ? [] : [`origins ${listOf(existing.origins.map((origin) => origin.name))} → ${listOf(patch.origins)}`]),
    ...(patch.secrets === undefined ? [] : [`Secrets ${listOf(existing.secrets)} → ${listOf(patch.secrets)}`]),
    ...(patch.variables === undefined ? [] : [`Variables ${listOf(Object.keys(existing.variables))} → ${listOf(Object.keys(patch.variables))}`]),
];

/** `--memory`, `--cpu-ms`, `--timeout-ms` or `--concurrency` as a whole number within the runner's range. */
export const parseLimit = (flag: 'memory' | 'cpu-ms' | 'timeout-ms' | 'concurrency', value: string | undefined): Result<number | undefined, string> => {
    if (value === undefined) {
        return ok(undefined);
    }
    const [min, max, unit] =
        flag === 'memory'
            ? [FUNCTION_LIMITS.minMemoryMb, FUNCTION_LIMITS.maxMemoryMb, 'MB']
            : flag === 'cpu-ms'
              ? [FUNCTION_LIMITS.minCpuMs, FUNCTION_LIMITS.maxCpuMs, 'ms']
              : flag === 'timeout-ms'
                ? [FUNCTION_LIMITS.minTimeoutMs, FUNCTION_LIMITS.maxTimeoutMs, 'ms']
                : [FUNCTION_LIMITS.minConcurrency, FUNCTION_LIMITS.maxConcurrency, 'requests at once per Site'];
    const n = Number(value);
    return /^\d+$/.test(value) && n >= min && n <= max ? ok(n) : err(`--${flag} takes a whole number from ${min} to ${max} (${unit}), not ${value}`);
};

/** What is wrong with a component file before it is sent; undefined when nothing is. */
export const componentProblem = (path: string, sizeBytes: number): string | undefined =>
    sizeBytes === 0
        ? `${path} is empty`
        : sizeBytes > FUNCTION_LIMITS.maxComponentBytes
          ? `${path} has ${formatBytes(sizeBytes)}; a component has at most ${formatBytes(FUNCTION_LIMITS.maxComponentBytes)}`
          : undefined;

/** One line per Function: name, limits, component, origins. */
export const formatFunctions = (functions: readonly FunctionResource[]): string[] =>
    functions.map(
        (fn) =>
            `${fn.name.padEnd(24)} ${`${fn.memoryMb} MB`.padStart(6)}  ${`${fn.cpuMs} ms CPU`.padStart(12)}  ${`${fn.timeoutMs} ms`.padStart(8)}  ${`${fn.concurrency} at once`.padStart(11)}  ${shortDigest(fn.component)} (${formatBytes(fn.sizeBytes)})${
                fn.origins.length === 0 ? '' : `  origins: ${fn.origins.map((origin) => origin.name).join(', ')}`
            }`,
    );
