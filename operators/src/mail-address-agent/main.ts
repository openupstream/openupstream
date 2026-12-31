/**
 * The mail address agent (ARCHITECTURE.md, "Mail"; decision 257): on each
 * mail node (operators/deploy/mail-sender.yaml), on the node's network. The
 * sender is an ordinary pod behind NetworkPolicies, whose connections would
 * leave from whatever address the node uses for all its pods; a rule of
 * this agent's makes those to port 25 leave from the node's mail address,
 * and another leads what connects to port 25 of that address to the sender.
 *
 * Every two seconds it reads its node's labels and the senders running on
 * it, writes the rule where it changed or is gone, and then a file per
 * sender's pod address with the address it now sends from. A sender without
 * its file sends nothing, so no mail leaves from another address: the file
 * is written after the rule and removed before it.
 *
 * It needs root with NET_ADMIN on the node's network, as the bandwidth
 * agent does. A rule stays while the agent is down; a new sender pod waits
 * for it.
 *
 * Environment:
 * - NODE_NAME: this node
 * - NAMESPACE: the senders'
 * - ADDRESS_DIRECTORY: where the files go
 */
import { spawn } from 'node:child_process';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isIPv4 } from 'node:net';
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import { attemptWithin } from '../kube.js';
import { type Result, err, ok } from '../result.js';
import { mailAddressFile, mailAddressOf, nodeAddressesOf, rules } from './address.js';

const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const required = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === '') {
        log({ msg: `${name} is not set` });
        process.exit(1);
    }
    return value;
};

const run = (command: string, args: readonly string[], input = ''): Promise<Result<string, string>> =>
    new Promise((resolve) => {
        const child = spawn(command, [...args], { stdio: 'pipe' });
        const out: Buffer[] = [];
        const problems: Buffer[] = [];
        child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => problems.push(chunk));
        child.once('error', (error) => resolve(err(error.message)));
        child.once('close', (code) => resolve(code === 0 ? ok(Buffer.concat(out).toString('utf8')) : err(Buffer.concat(problems).toString('utf8').trim())));
        // A command that ends before reading its input is reported by its exit code.
        child.stdin.on('error', () => undefined);
        child.stdin.end(input);
    });

const nodeName = required('NODE_NAME');
const namespace = required('NAMESPACE');
const directory = required('ADDRESS_DIRECTORY');
const INTERVAL_MS = 2_000;
const SENDERS = 'app.kubernetes.io/name=mail-sender';

const kubeConfig = new KubeConfig();
kubeConfig.loadFromDefault();
const core = kubeConfig.makeApiClient(CoreV1Api);

/** The rules last written; undefined at the start, when nothing is known of the node's. */
let written: string | undefined;

async function pass(): Promise<Result<string, string>> {
    const [node, pods, links] = await Promise.all([
        attemptWithin(() => core.readNode({ name: nodeName }), 10_000),
        attemptWithin(() => core.listNamespacedPod({ namespace, labelSelector: SENDERS, fieldSelector: `spec.nodeName=${nodeName}` }), 10_000),
        run('ip', ['-j', '-4', 'addr', 'show']),
    ]);
    // Without an answer the rule and the files stay as they are.
    if (!node.ok || !pods.ok) {
        return err(`Kubernetes API: ${!node.ok ? node.error.message : !pods.ok ? pods.error.message : ''}`);
    }
    if (!links.ok) {
        return links;
    }
    const mail = mailAddressOf(node.value.metadata?.labels ?? {}, nodeAddressesOf(links.value));
    const podIps = mail.ok
        ? pods.value.items
              .filter((pod) => pod.status?.phase === 'Pending' || pod.status?.phase === 'Running')
              .flatMap((pod) => (pod.status?.podIP !== undefined && isIPv4(pod.status.podIP) ? [pod.status.podIP] : []))
              .sort()
        : [];
    // The one that runs and is not ending; while the next one starts, servers try again.
    const listener = mail.ok
        ? pods.value.items.find(
              (pod) => pod.status?.phase === 'Running' && pod.metadata?.deletionTimestamp === undefined && pod.status.podIP !== undefined && podIps.includes(pod.status.podIP),
          )?.status?.podIP
        : undefined;
    const wanted = rules(podIps, mail.ok ? mail.value.address : undefined, listener);
    const file = mail.ok ? mailAddressFile(mail.value) : '';
    const present = await readdir(directory);
    // One whose rule goes, or whose address changes, stops first.
    const right = await Promise.all(
        present.map(async (name) => podIps.some((ip) => name === `${ip}.address`) && (await readFile(join(directory, name), 'utf8').catch(() => '')) === file),
    );
    const kept = new Set(present.filter((_, index) => right[index]));
    await Promise.all(present.filter((name) => !kept.has(name)).map((name) => rm(join(directory, name), { force: true })));

    const listed = await run('nft', ['list', 'table', 'ip', 'openupstream-mail']);
    const inPlace = listed.ok && podIps.every((ip) => listed.value.includes(ip)) && (podIps.length === 0 || listed.value.includes('snat to')) && (listener === undefined || listed.value.includes(`dnat to ${listener}:`));
    if (wanted !== written || !inPlace) {
        const applied = await run('nft', ['-f', '-'], wanted);
        if (!applied.ok) {
            await Promise.all(podIps.map((ip) => rm(join(directory, `${ip}.address`), { force: true })));
            return err(`nft: ${applied.error}`);
        }
        written = wanted;
        log({ msg: 'rules written', senders: podIps, listener: listener ?? null, ...(mail.ok ? { address: mail.value.address } : {}) });
    }
    for (const ip of podIps.filter((podIp) => !kept.has(`${podIp}.address`))) {
        const path = join(directory, `${ip}.address`);
        // Moved into place whole: the sender may read at any time.
        await writeFile(`${path}.new`, file, { mode: 0o644 });
        await rename(`${path}.new`, path);
    }
    return mail.ok ? ok('') : mail;
}

const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
log({ msg: 'mail address agent started', node: nodeName });
let problem: string | undefined;
while (!stop.signal.aborted) {
    const done = await pass().catch((error: unknown) => err(error instanceof Error ? error.message : String(error)));
    const now = done.ok ? undefined : done.error;
    if (now !== problem) {
        log(now === undefined ? { msg: 'in order again' } : { msg: 'cannot set the mail address', problem: now });
        problem = now;
    }
    await sleep(INTERVAL_MS, undefined, { signal: stop.signal }).catch(() => undefined);
}
