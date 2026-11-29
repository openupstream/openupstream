// Every monitoring container keeps a memory request and limit (ARCHITECTURE.md,
// decision 185), at the path its chart reads. CI has no Helm, so this reads
// the values files; `helm template` showed these paths reach the pods
// (kube-prometheus-stack 93.1.1, loki 7.5.0, alloy 1.15.0). Run by `npm test`
// at the repository root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const here = dirname(fileURLToPath(import.meta.url));
const values = (file) => parse(readFileSync(join(here, file), 'utf8'));
const at = (object, path) => path.split('.').reduce((value, key) => value?.[key], object);

const MIB = { Mi: 1, Gi: 1024 };
const mib = (quantity) => {
    const match = /^(\d+)(Mi|Gi)$/.exec(quantity ?? '');
    return match === null ? undefined : Number(match[1]) * MIB[match[2]];
};

/** The containers' resources by file and path, with the peak measured on the Incus dev cluster (2026-11-29), in MiB. */
const CONTAINERS = [
    ['kube-prometheus-stack-values.yaml', 'prometheus.prometheusSpec.resources', 1489],
    ['kube-prometheus-stack-values.yaml', 'alertmanager.alertmanagerSpec.resources', 50],
    ['kube-prometheus-stack-values.yaml', 'prometheusOperator.resources', 84],
    ['kube-prometheus-stack-values.yaml', 'prometheusOperator.prometheusConfigReloader.resources', 21],
    ['kube-prometheus-stack-values.yaml', 'kube-state-metrics.resources', 87],
    ['kube-prometheus-stack-values.yaml', 'prometheus-node-exporter.resources', 34],
    ['kube-prometheus-stack-values.yaml', 'grafana.resources', 826],
    ['kube-prometheus-stack-values.yaml', 'grafana.sidecar.resources', 100],
    ['loki-values.yaml', 'singleBinary.resources', 256],
    ['loki-values.yaml', 'sidecar.resources', 90],
    ['alloy-values.yaml', 'alloy.resources', 340],
];

for (const [file, path, peak] of CONTAINERS) {
    test(`${file} ${path}: a memory request at least its peak, and a limit above it`, () => {
        const resources = at(values(file), path);
        const request = mib(resources?.requests?.memory);
        const limit = mib(resources?.limits?.memory);
        assert.ok(request !== undefined, `no memory request at ${path}`);
        assert.ok(limit !== undefined, `no memory limit at ${path}`);
        assert.ok(request >= peak, `request ${request} MiB below the ${peak} MiB peak`);
        assert.ok(limit > request, `limit ${limit} MiB not above the request`);
    });
}
