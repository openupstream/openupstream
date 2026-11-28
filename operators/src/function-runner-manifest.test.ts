import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { EGRESS_EXCEPT_V4, EGRESS_EXCEPT_V6, INGRESS_NAMESPACE, INGRESS_POD_LABELS, INGRESS_POD_PORTS } from './kubernetes.js';
import { GARAGE_WEB } from './routes/manifests.js';

// The Functions runner's manifest (infra/function-runner) copies what a
// Service's egress policy allows from this package; these tests keep the
// copies in step (decision 159).
type Peer = {
    readonly ipBlock?: { readonly cidr: string; readonly except?: readonly string[] };
    readonly namespaceSelector?: { readonly matchLabels: Record<string, string> };
    readonly podSelector?: { readonly matchLabels: Record<string, string> };
};
type Rule = { readonly to?: readonly Peer[]; readonly from?: readonly Peer[]; readonly ports?: readonly { readonly port: number }[] };
type Manifest = { readonly kind: string; readonly metadata: { readonly name: string }; readonly spec: Record<string, unknown> };

const manifests = parseAllDocuments(readFileSync(new URL('../../infra/function-runner/function-runner.yaml', import.meta.url), 'utf8')).map(
    (document) => document.toJS() as Manifest,
);
const policy = (name: string) => {
    const found = manifests.find((m) => m.kind === 'NetworkPolicy' && m.metadata.name === name);
    assert.ok(found, `no NetworkPolicy ${name}`);
    return found.spec as { readonly egress?: readonly Rule[]; readonly ingress?: readonly Rule[] };
};
const namespaceOf = (peer: Peer | undefined) => peer?.namespaceSelector?.matchLabels['kubernetes.io/metadata.name'];

test("the runner's egress leaves out the same ranges as a Service's", () => {
    const blocks = (policy('function-runner-egress').egress ?? []).flatMap((rule) => rule.to ?? []).flatMap((peer) => (peer.ipBlock ? [peer.ipBlock] : []));
    assert.deepEqual(blocks.find((block) => block.cidr === '0.0.0.0/0')?.except, EGRESS_EXCEPT_V4);
    assert.deepEqual(blocks.find((block) => block.cidr === '::/0')?.except, EGRESS_EXCEPT_V6);
});

test("the runner reaches Traefik's pods on their ports and Garage's website endpoint", () => {
    const egress = policy('function-runner-egress').egress ?? [];
    const traefik = egress.find((rule) => namespaceOf(rule.to?.[0]) === INGRESS_NAMESPACE);
    assert.deepEqual(traefik?.to?.[0]?.podSelector?.matchLabels, INGRESS_POD_LABELS);
    assert.deepEqual(traefik?.ports?.map((p) => p.port), [...INGRESS_POD_PORTS]);
    const garage = egress.find((rule) => namespaceOf(rule.to?.[0]) === 'garage');
    assert.deepEqual(garage?.ports?.map((p) => p.port), [GARAGE_WEB.port]);
});

test('only Traefik reaches the runner', () => {
    const ingress = policy('function-runner-ingress').ingress ?? [];
    assert.equal(ingress.length, 1);
    assert.equal(namespaceOf(ingress[0]?.from?.[0]), INGRESS_NAMESPACE);
    assert.deepEqual(ingress[0]?.from?.[0]?.podSelector?.matchLabels, INGRESS_POD_LABELS);
});

test('the manifest leaves the runner configuration to platform.sh and the operator', () => {
    assert.equal(manifests.filter((m) => m.kind === 'ConfigMap').length, 0, 'applying it again must not empty function-runner-config');
});
