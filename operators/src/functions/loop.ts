/**
 * The Functions operator: a reconcile pass every interval, and whenever the
 * Functions or the Nodes change, run by runPasses (../databases/loop.ts).
 */
import type { FetchFunctions } from '../control-plane.js';
import type { PassLog } from '../databases/loop.js';
import type { Kube } from '../kube.js';
import { type ListNodes, nodeBlocks } from '../nodes.js';
import { RUNNER_CONFIG_SECRET, RUNNER_NAMESPACE } from './manifests.js';
import { readFunctionSecrets, reconcileFunctions } from './reconcile.js';

/** One pass, reduced to a log entry. Never throws. */
export async function functionsPass(fetchFunctions: FetchFunctions, listNodes: ListNodes, kube: Kube): Promise<PassLog> {
    const rows = await fetchFunctions();
    if (!rows.ok) {
        // Nothing is applied, written or deleted without a listing.
        return { msg: 'cannot get the Functions', error: rows.error };
    }
    // Fail closed (decision 105), as the Services operator does: the policy and configuration in place stay.
    const nodes = await listNodes();
    if (!nodes.ok) {
        return { msg: 'cannot get the Nodes, nothing applied', error: nodes.error };
    }
    const blocks = nodeBlocks(nodes.value);
    if (!blocks.ok) {
        return { msg: 'cannot get the Nodes, nothing applied', error: blocks.error };
    }
    const secrets = await readFunctionSecrets(kube, rows.value);
    if (!secrets.ok) {
        // Leaving the Function out would take it down; the configuration in place stays.
        return { msg: "cannot read a Function's Secrets, nothing applied", error: secrets.error };
    }
    const { applied, removed, failed, waiting, config } = await reconcileFunctions(kube, rows.value, secrets.value, nodes.value, blocks.value);
    return {
        msg: 'functions pass done',
        functions: rows.value.length,
        applied: applied.length,
        config: config.ok ? config.value : 'failed',
        ...(waiting.length === 0 ? {} : { waitingForSecrets: waiting }),
        ...(removed.length === 0 ? {} : { removed: removed.map((ref) => `${ref.kind} ${ref.namespace}/${ref.name}`) }),
        ...(failed.length === 0 && config.ok ? {} : { failed: [...failed, ...(config.ok ? [] : [{ ref: { apiVersion: 'v1', kind: 'Secret', namespace: RUNNER_NAMESPACE, name: RUNNER_CONFIG_SECRET }, error: config.error }])] }),
    };
}
