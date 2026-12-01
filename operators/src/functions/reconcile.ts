/**
 * One pass of the Functions operator: read the Secrets the Functions name,
 * apply the NetworkPolicies planPolicies wants and prune the ones of ours
 * it no longer wants (a Project whose Functions stopped naming a Service),
 * then write the runner's configuration if it changed.
 *
 * Like the Routes and Services operators it deletes what it no longer
 * wants: a policy that stayed would keep admitting the runner. Nothing is
 * done without a listing from the control plane and the Secrets read, so a
 * failed read never takes a Function away.
 */
import { type FunctionRow, functionEnvSecret, projectNamespace } from '@openupstream/sdk';
import { type Kube, type KubeError, parseJson } from '../kube.js';
import type { NodeAddresses, NodeBlocks } from '../nodes.js';
import { type OwnedReport, applyAndPrune } from '../owned.js';
import { type Result, err, ok } from '../result.js';
import {
    COMPONENT_LABEL,
    FUNCTIONS_COMPONENT,
    type FunctionSecrets,
    PRUNED_KINDS,
    RUNNER_CONFIG_KEY,
    RUNNER_CONFIG_SECRET,
    RUNNER_NAMESPACE,
    type RunnerFunction,
    configText,
    planPolicies,
    runnerConfig,
    runnerConfigSecret,
} from './manifests.js';

const decode = (data: Readonly<Record<string, string>>): Record<string, string> =>
    Object.fromEntries(Object.entries(data).map(([name, value]) => [name, Buffer.from(value, 'base64').toString('utf8')]));

/**
 * The values of each Function's Secrets, from its own Kubernetes Secret
 * (the control plane writes it, decision 170). One that does not exist yet
 * is left out, and so is its Function this pass; a failed read is the
 * pass's error.
 */
export async function readFunctionSecrets(kube: Kube, rows: readonly FunctionRow[]): Promise<Result<FunctionSecrets, KubeError & { readonly secret: string }>> {
    const named = rows.filter((row) => row.secrets.length > 0);
    const reads = await Promise.all(
        named.map(async (row) => ({ row, result: await kube.readSecret(projectNamespace(row.projectId), functionEnvSecret(row)) })),
    );
    const failed = reads.find(({ result }) => !result.ok);
    if (failed !== undefined && !failed.result.ok) {
        return err({ ...failed.result.error, secret: `${projectNamespace(failed.row.projectId)}/${functionEnvSecret(failed.row)}` });
    }
    return ok(
        new Map(
            reads.flatMap(({ row, result }) => (result.ok && result.value !== undefined ? [[row.id, decode(result.value)] as const] : [])),
        ),
    );
}

/**
 * The Functions of the configuration the runner holds now, so a Function
 * waiting for its Secret keeps its entry; none when it cannot be read.
 */
export async function heldFunctions(kube: Kube): Promise<Readonly<Record<string, RunnerFunction>>> {
    const current = await kube.readSecret(RUNNER_NAMESPACE, RUNNER_CONFIG_SECRET);
    const held = current.ok ? current.value?.[RUNNER_CONFIG_KEY] : undefined;
    const parsed = held === undefined ? undefined : parseJson(Buffer.from(held, 'base64').toString('utf8'));
    const functions = typeof parsed === 'object' && parsed !== null ? (parsed as { functions?: unknown }).functions : undefined;
    return typeof functions === 'object' && functions !== null ? (functions as Record<string, RunnerFunction>) : {};
}

/** Writes the runner's configuration unless it already holds `text`. */
export async function writeRunnerConfig(kube: Kube, text: string): Promise<Result<'written' | 'unchanged', KubeError>> {
    const current = await kube.readSecret(RUNNER_NAMESPACE, RUNNER_CONFIG_SECRET);
    if (!current.ok) {
        return current;
    }
    const held = current.value?.[RUNNER_CONFIG_KEY];
    if (held !== undefined && Buffer.from(held, 'base64').toString('utf8') === text) {
        return ok('unchanged');
    }
    const applied = await kube.apply(runnerConfigSecret(text), { dryRun: false });
    return applied.ok ? ok('written') : applied;
}

export interface FunctionsReport extends OwnedReport {
    readonly waiting: readonly string[];
    readonly config: Result<'written' | 'unchanged', KubeError>;
}

export async function reconcileFunctions(
    kube: Kube,
    rows: readonly FunctionRow[],
    secrets: FunctionSecrets,
    nodes: readonly NodeAddresses[],
    blocks: NodeBlocks,
): Promise<FunctionsReport> {
    const { config, waiting } = runnerConfig(rows, secrets, nodes, await heldFunctions(kube));
    // The policies first, so a Function's origins admit the runner by the time it serves the Function.
    const owned = await applyAndPrune(kube, planPolicies(rows, blocks), PRUNED_KINDS, `${COMPONENT_LABEL}=${FUNCTIONS_COMPONENT}`);
    return { ...owned, waiting, config: await writeRunnerConfig(kube, configText(config)) };
}
