/**
 * The swap agent (ARCHITECTURE.md, decision 193): a second container of the
 * CPU agent's pod on every compute node (operators/deploy/cpu-agent.yaml).
 * Every 10 s it lists its node's pods and writes each gVisor pod's swap limit
 * (./limits.ts) to the pod's cgroup, where it differs. The kubelet does not
 * manage a pod cgroup's `memory.swap.max`, and a pod's limit changes only
 * with its requests, so a write is rare; the pass also puts back a value
 * something else changed.
 *
 * Every 2 s its guard (./guard.ts, decision 204) reads the node's memory,
 * swap and memory pressure, and once the node is nearly out of memory and
 * swap, or stalls on memory, it stops the gVisor pod that holds the most
 * swap (`cgroup.kill` on the pod's cgroup: at once, without the API server,
 * which a node short of memory may not answer). The kubelet then restarts
 * the pod's containers; the memory sizing pass raises its request and, if
 * that does not fit, rolls it onto another node. One pod per 20 s, so what
 * was freed shows before the next.
 *
 * Root, to write the cgroup files (owned by root), with no capabilities; the
 * CPU agent beside it stays an unprivileged reader.
 *
 * Environment:
 * - NODE_NAME: this node (the downward API)
 * - CGROUP_ROOT: default /sys/fs/cgroup/kubepods.slice (the systemd driver)
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import { fullPressureOf, memoryStateOf, reasonToStop, victimOf } from './guard.js';
import { needsWrite, writesFor } from './limits.js';

const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const node = process.env['NODE_NAME'] ?? '';
if (node === '') {
    log({ msg: 'NODE_NAME is not set' });
    process.exit(1);
}
const root = process.env['CGROUP_ROOT'] ?? '/sys/fs/cgroup/kubepods.slice';
const PASS_MS = 10_000;
const GUARD_MS = 2_000;
const GUARD_COOLDOWN_MS = 20_000;

const kubeConfig = new KubeConfig();
kubeConfig.loadFromDefault();
const core = kubeConfig.makeApiClient(CoreV1Api);

const text = (path: string): Promise<string | undefined> => readFile(path, 'utf8').then((value) => value, () => undefined);

/** The gVisor pods' cgroups as the last pass listed them, for the guard. */
let slices: readonly { readonly uid: string; readonly slice: string }[] = [];
let lastStop = 0;

async function pass(): Promise<void> {
    const listed = await core.listPodForAllNamespaces({ fieldSelector: `spec.nodeName=${node},status.phase=Running` }).then(
        (list) => list,
        (error: unknown) => {
            log({ msg: 'cannot list pods', error: error instanceof Error ? error.message : String(error) });
            return undefined;
        },
    );
    if (listed === undefined) {
        return;
    }
    const writes = writesFor(root, listed.items);
    // The guard chooses among customers' pods only, not the platform's own under gVisor (the Functions runner).
    const customers = new Set(listed.items.filter((pod) => pod.metadata?.namespace?.startsWith('project-') === true).map((pod) => pod.metadata?.uid));
    slices = writes.filter((write) => customers.has(write.uid)).map((write) => ({ uid: write.uid, slice: dirname(write.file) }));
    for (const write of writes) {
        // A pod whose cgroup is not there (yet, or any more) reads undefined and is skipped.
        if (needsWrite(await text(write.file), write.limit)) {
            await writeFile(write.file, String(write.limit)).then(
                () => log({ msg: 'swap limit set', pod: write.uid, bytes: write.limit }),
                (error: unknown) => log({ msg: 'cannot set swap limit', pod: write.uid, error: error instanceof Error ? error.message : String(error) }),
            );
        }
    }
}

async function guard(): Promise<void> {
    if (Date.now() - lastStop < GUARD_COOLDOWN_MS) {
        return;
    }
    const memory = memoryStateOf((await text('/proc/meminfo')) ?? '');
    const reason = memory === undefined ? undefined : reasonToStop(memory, fullPressureOf(await text('/proc/pressure/memory')));
    if (reason === undefined) {
        return;
    }
    const candidates = await Promise.all(
        slices.map(async ({ uid, slice }) => ({ uid, slice, swapBytes: Number((await text(join(slice, 'memory.swap.current')))?.trim() ?? 0) || 0 })),
    );
    const victim = victimOf(candidates);
    if (victim === undefined) {
        log({ msg: 'node short of memory, but no pod holds swap', reason });
        return;
    }
    lastStop = Date.now();
    await writeFile(join(victim.slice, 'cgroup.kill'), '1').then(
        () => log({ msg: 'pod stopped: node short of memory', pod: victim.uid, swapBytes: victim.swapBytes, reason }),
        (error: unknown) => log({ msg: 'cannot stop pod', pod: victim.uid, error: error instanceof Error ? error.message : String(error) }),
    );
}

const loop = (): void => void pass().finally(() => setTimeout(loop, PASS_MS));
const guardLoop = (): void => void guard().finally(() => setTimeout(guardLoop, GUARD_MS));
log({ msg: 'swap agent started', node, root });
loop();
guardLoop();
