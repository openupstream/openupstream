/**
 * One pass of the Services operator: apply what planServices wants, then
 * delete the objects of ours that it no longer wants (a deleted Service, a
 * Project whose last Service went). Like the Routes operator it deletes:
 * a Service keeps no data, and one that ran on after its deletion would be
 * billed and served. Pruning only follows a successful listing from the
 * control plane, so a failed fetch never takes anything down.
 *
 * A Service's own objects carry its id as a label, which is how the ones
 * of a held Service are told apart from the Project's shared ones.
 */
import { SERVICE_ID_LABEL, type ServiceRow } from '@openupstream/sdk';
import type { Kube, KubeObject } from '../kube.js';
import type { NodeBlocks } from '../nodes.js';
import { type OwnedReport, applyAndPrune } from '../owned.js';
import { COMPONENT_LABEL, PRUNED_KINDS, SERVICES_COMPONENT, planServices } from './manifests.js';

export async function reconcileServices(kube: Kube, rows: readonly ServiceRow[], nodes: NodeBlocks): Promise<OwnedReport> {
    // A Service whose rollout waits for its pre-deploy Job (decision 173) keeps the objects it has, and a new one
    // gets none yet: what the plan wants for it is neither applied nor pruned.
    const held = new Set(rows.filter((row) => row.held === true).map((row) => row.service.id));
    const isHeld = (object: KubeObject) => held.has(object.metadata.labels?.[SERVICE_ID_LABEL] ?? '');
    const plan = planServices(rows, nodes);
    return applyAndPrune(
        kube,
        plan.filter((object) => !isHeld(object)),
        PRUNED_KINDS,
        `${COMPONENT_LABEL}=${SERVICES_COMPONENT}`,
        plan.filter(isHeld),
    );
}
