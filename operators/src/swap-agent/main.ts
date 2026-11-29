/**
 * The swap agent (ARCHITECTURE.md, decision 193): a second container of the
 * CPU agent's pod on every compute node (operators/deploy/cpu-agent.yaml).
 * Every 10 s it lists its node's pods and writes each gVisor pod's swap limit
 * (./limits.ts) to the pod's cgroup, where it differs. The kubelet does not
 * manage a pod cgroup's `memory.swap.max`, and a pod's limit changes only
 * with its requests, so a write is rare; the pass also puts back a value
 * something else changed.
 *
 * Root, to write the cgroup files (owned by root), with no capabilities; the
 * CPU agent beside it stays an unprivileged reader.
 *
 * Environment:
 * - NODE_NAME: this node (the downward API)
 * - CGROUP_ROOT: default /sys/fs/cgroup/kubepods.slice (the systemd driver)
 */
import { readFile, writeFile } from 'node:fs/promises';
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import { needsWrite, writesFor } from './limits.js';

const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const node = process.env['NODE_NAME'] ?? '';
if (node === '') {
    log({ msg: 'NODE_NAME is not set' });
    process.exit(1);
}
const root = process.env['CGROUP_ROOT'] ?? '/sys/fs/cgroup/kubepods.slice';
const PASS_MS = 10_000;

const kubeConfig = new KubeConfig();
kubeConfig.loadFromDefault();
const core = kubeConfig.makeApiClient(CoreV1Api);

const text = (path: string): Promise<string | undefined> => readFile(path, 'utf8').then((value) => value, () => undefined);
/** What was written last per pod, so a value something else keeps changing is logged once, not every pass. */
const written = new Map<string, number>();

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
    const present = new Set(writes.map((write) => write.uid));
    for (const uid of written.keys()) {
        if (!present.has(uid)) {
            written.delete(uid);
        }
    }
    for (const write of writes) {
        // A pod whose cgroup is not there (yet, or any more) reads undefined and is skipped.
        if (needsWrite(await text(write.file), write.limit)) {
            await writeFile(write.file, String(write.limit)).then(
                () => {
                    if (written.get(write.uid) !== write.limit) {
                        log({ msg: 'swap limit set', pod: write.uid, bytes: write.limit });
                    }
                    written.set(write.uid, write.limit);
                },
                (error: unknown) => log({ msg: 'cannot set swap limit', pod: write.uid, error: error instanceof Error ? error.message : String(error) }),
            );
        }
    }
}

const loop = (): void => void pass().finally(() => setTimeout(loop, PASS_MS));
log({ msg: 'swap agent started', node, root });
loop();
