import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { PRE_STOP_SLEEP_SECONDS } from './services/manifests.js';

// The platform's own Deployments behind a Service stop as a customer
// Service's pods do (decision 146): each copies the sleep of this package.
type Manifest = {
    readonly kind: string;
    readonly spec: {
        readonly template: {
            readonly spec: {
                readonly terminationGracePeriodSeconds?: number;
                readonly containers: readonly { readonly name: string; readonly lifecycle?: unknown }[];
            };
        };
    };
};

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const podOf = (path: string) => {
    const deployment = parseAllDocuments(read(path))
        .map((document) => document.toJS() as Manifest)
        .find((manifest) => manifest.kind === 'Deployment');
    assert.ok(deployment, `no Deployment in ${path}`);
    return deployment.spec.template.spec;
};

const CONTROL_PLANE = 'control-plane/deploy/control-plane.yaml';

for (const path of [CONTROL_PLANE, 'dashboard/deploy/dashboard.yaml', 'infra/madauth/madauth.yaml', 'infra/function-runner/function-runner.yaml']) {
    test(`${path}: every container serves on while its callers stop choosing the pod`, () => {
        for (const container of podOf(path).containers) {
            assert.deepEqual(container.lifecycle, { preStop: { sleep: { seconds: PRE_STOP_SLEEP_SECONDS } } }, container.name);
        }
    });
}

test('the control plane has time for the sleep and its drain before it is killed', () => {
    const drainMs = /DRAIN_LIMIT_MS = ([\d_]+);/.exec(read('control-plane/src/index.ts'))?.[1]?.replaceAll('_', '');
    assert.ok(drainMs, 'no DRAIN_LIMIT_MS');
    assert.ok((podOf(CONTROL_PLANE).terminationGracePeriodSeconds ?? 30) >= PRE_STOP_SLEEP_SECONDS + Number(drainMs) / 1000 + 10);
});
