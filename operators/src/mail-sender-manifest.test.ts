import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { CONTROL_PLANE_NAME, MAIL_POOLS, PLATFORM, projectNamespace } from '@openupstream/sdk';
import { EGRESS_EXCEPT_V4 } from './kubernetes.js';
import { MAIL_POOL_LABEL, RETURNS_PORT } from './mail-address-agent/address.js';

// Mail's manifests copy names and ranges from the code; these tests keep them in step (decision 257).
const read = (name: string, pool = 'main') =>
    parseAllDocuments(readFileSync(new URL(`../deploy/${name}`, import.meta.url), 'utf8').replaceAll('POOL_NAME', pool)).map((document) => document.toJS());
const shared = read('mail-sender.yaml');
const named = (kind: string, name: string) => {
    const found = shared.find((manifest) => manifest.kind === kind && manifest.metadata.name === name);
    assert.ok(found, `no ${kind} ${name}`);
    return found;
};

test('the sender reaches DNS, the internal API and port 25 at public addresses, and only the internet reaches it, where it listens', () => {
    const { spec } = named('NetworkPolicy', 'mail-sender');
    assert.deepEqual(spec.policyTypes, ['Ingress', 'Egress']);
    assert.deepEqual(spec.ingress, [{ from: [{ ipBlock: { cidr: '0.0.0.0/0', except: EGRESS_EXCEPT_V4 } }], ports: [{ port: RETURNS_PORT, protocol: 'TCP' }] }]);
    const [dns, controlPlane, internet, ...more] = spec.egress;
    assert.deepEqual(more, []);
    assert.deepEqual(dns.ports.map((port: { port: number }) => port.port), [53, 53]);
    assert.equal(controlPlane.to[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'], projectNamespace(PLATFORM.project.id));
    assert.deepEqual(internet, { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: EGRESS_EXCEPT_V4 } }], ports: [{ port: 25, protocol: 'TCP' }] });
});

test("each pool's sender is an unprivileged pod on that pool's node, under the policy, one at a time", () => {
    for (const pool of MAIL_POOLS) {
        const [deployment] = read('mail-sender-deployment.yaml', pool);
        const { template, strategy, replicas, selector } = deployment.spec;
        assert.equal(deployment.metadata.name, `mail-sender-${pool}`);
        assert.deepEqual([replicas, strategy.type], [1, 'Recreate']);
        assert.deepEqual(selector.matchLabels, template.metadata.labels);
        assert.equal(template.metadata.labels['app.kubernetes.io/name'], named('NetworkPolicy', 'mail-sender').spec.podSelector.matchLabels['app.kubernetes.io/name']);
        assert.deepEqual(template.spec.nodeSelector, { [MAIL_POOL_LABEL]: pool });
        assert.equal(template.spec.hostNetwork, undefined, 'NetworkPolicies do not apply on the node network');
        const [container] = template.spec.containers;
        const env = Object.fromEntries(container.env.map((entry: { name: string; value?: string }) => [entry.name, entry.value]));
        assert.equal(env['MAIL_POOL'], pool);
        assert.equal(env['CONTROL_PLANE_URL'], `http://${CONTROL_PLANE_NAME}.${projectNamespace(PLATFORM.project.id)}.svc:8081`);
        assert.deepEqual(container.securityContext.capabilities, { drop: ['ALL'] });
        assert.ok(container.volumeMounts.every((mount: { readOnly?: boolean }) => mount.readOnly === true));
    }
});

test('the agent may do what it calls: its node, the pods of its namespace', () => {
    assert.deepEqual(named('ClusterRole', 'openupstream-mail-address-agent').rules, [{ apiGroups: [''], resources: ['nodes'], verbs: ['get'] }]);
    assert.deepEqual(named('Role', 'mail-address-agent').rules, [{ apiGroups: [''], resources: ['pods'], verbs: ['list'] }]);
    const [container] = named('DaemonSet', 'mail-address-agent').spec.template.spec.containers;
    assert.deepEqual(container.securityContext.capabilities, { drop: ['ALL'], add: ['NET_ADMIN'] });
});
