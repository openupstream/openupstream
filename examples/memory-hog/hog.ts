/**
 * The memory hog's settings, from its environment. Pure, so it is tested
 * without allocating anything.
 *
 * - HOG_MB: how many MB to fill and then hold; unset, it fills until it is
 *   stopped for its memory, which is what ServiceOutOfMemory is about
 * - HOG_STEP_MB (default 16): how much it fills at each step
 * - HOG_INTERVAL_MS (default 1000): the time between two steps
 */
import { parseWhole } from '../worker/tasks.js';

type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export interface HogPlan {
    /** undefined: no end, until the memory limit stops it. */
    readonly targetMb: number | undefined;
    readonly stepMb: number;
    readonly intervalMs: number;
}

export function hogPlan(env: Readonly<Record<string, string | undefined>>): Result<HogPlan, string> {
    const step = parseWhole(env['HOG_STEP_MB'], 'HOG_STEP_MB', 16, 1, 1024);
    const interval = parseWhole(env['HOG_INTERVAL_MS'], 'HOG_INTERVAL_MS', 1000, 10, 60_000);
    const target = env['HOG_MB'] === undefined || env['HOG_MB'] === '' ? undefined : parseWhole(env['HOG_MB'], 'HOG_MB', 0, 1, 65_536);
    if (!step.ok) {
        return step;
    }
    if (!interval.ok) {
        return interval;
    }
    if (target !== undefined && !target.ok) {
        return target;
    }
    return { ok: true, value: { targetMb: target?.value, stepMb: step.value, intervalMs: interval.value } };
}

/** How many MB the next step fills: a step, or what is left to the target. */
export const nextStepMb = (plan: HogPlan, heldMb: number): number =>
    plan.targetMb === undefined ? plan.stepMb : Math.max(0, Math.min(plan.stepMb, plan.targetMb - heldMb));
