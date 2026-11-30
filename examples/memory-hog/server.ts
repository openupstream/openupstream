/**
 * memory-hog: a Service without a port that fills its memory, to provoke
 * the customer alerts on memory (ARCHITECTURE.md, decisions 199 and 203) on
 * a dev cluster. A Service runs its image's own command, so the alert can
 * only be provoked by an image that allocates by itself. Every step fills a
 * buffer with bytes (not only reserves it), so the memory is really used,
 * and logs how much it holds. Settings in ./hog.ts.
 *
 *   oup service deploy hog --image ghcr.io/openupstream/example-memory-hog:main --no-port --memory 128
 *   oup service deploy hog … --env HOG_MB=110     (hold 110 MB: ServiceMemoryNearLimit)
 */
import { log } from '../shared/http.js';
import { hogPlan, nextStepMb } from './hog.js';

const plan = hogPlan(process.env);
if (!plan.ok) {
    log({ msg: plan.error });
    process.exit(1);
}
const MB = 2 ** 20;
const held: Buffer[] = [];
process.on('SIGTERM', () => process.exit(0));
log({ msg: 'filling memory', targetMb: plan.value.targetMb ?? 'until stopped', stepMb: plan.value.stepMb, intervalMs: plan.value.intervalMs });

const step = (): void => {
    const mb = nextStepMb(plan.value, held.reduce((sum, buffer) => sum + buffer.length / MB, 0));
    if (mb > 0) {
        held.push(Buffer.alloc(mb * MB, 1));
        log({ msg: 'holding', mb: held.reduce((sum, buffer) => sum + buffer.length / MB, 0) });
    }
};
setInterval(step, plan.value.intervalMs);
