/**
 * One pass of the Jobs operator: apply what planJobs wants, then delete the
 * objects of ours that it no longer wants (a deleted Job, a Project whose
 * last Job went). Deleting a CronJob deletes its runs, running ones too: a
 * deleted Job runs no more. Pruning only follows a successful listing from
 * the control plane, so a failed fetch never takes anything down.
 *
 * A Job's own objects carry its id as a label, which is how the ones of a
 * held Job are told apart from the Project's shared ones.
 */
import { JOB_ID_LABEL, type JobRow } from '@openupstream/sdk';
import type { Kube, KubeObject } from '../kube.js';
import type { NodeBlocks } from '../nodes.js';
import { COMPONENT_LABEL } from '../kubernetes.js';
import { type OwnedReport, applyAndPrune } from '../owned.js';
import { JOBS_COMPONENT, PRUNED_KINDS, planJobs } from './manifests.js';

export async function reconcileJobs(kube: Kube, rows: readonly JobRow[], nodes: NodeBlocks): Promise<OwnedReport> {
    // A Job that waits for its role in a Database (decision 173) keeps the objects it has, and a new one gets
    // none yet: what the plan wants for it is neither applied nor pruned.
    const held = new Set(rows.filter((row) => row.held === true).map((row) => row.job.id));
    const isHeld = (object: KubeObject) => held.has(object.metadata.labels?.[JOB_ID_LABEL] ?? '');
    const plan = planJobs(rows, nodes);
    return applyAndPrune(
        kube,
        plan.filter((object) => !isHeld(object)),
        PRUNED_KINDS,
        `${COMPONENT_LABEL}=${JOBS_COMPONENT}`,
        plan.filter(isHeld),
    );
}
