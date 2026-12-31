// Every monitoring container keeps a memory request and limit (ARCHITECTURE.md,
// decision 185), at the path its chart reads, and the scrapes drop only the
// series decision 187 names. CI has no Helm, so this reads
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

/**
 * The containers' resources by file and path, with the peak measured on the Incus dev cluster (2026-11-29), in MiB.
 * Prometheus's is after the series cut of decision 187, once its head had turned over.
 */
const CONTAINERS = [
    ['kube-prometheus-stack-values.yaml', 'prometheus.prometheusSpec.resources', 1167],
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

// The series dropped at scrape (decision 187): what Prometheus would keep
// of a sample, with its relabel rules applied as Prometheus does, the
// regular expression anchored and the source labels joined with ';'.
const kept = (rules, labels) =>
    rules.every((rule) => rule.action !== 'drop' || !new RegExp(`^(?:${rule.regex})$`).test(rule.sourceLabels.map((name) => labels[name] ?? '').join(';')));

const stack = values('kube-prometheus-stack-values.yaml');
const kubelet = stack.kubelet.serviceMonitor.metricRelabelings;
const apiserver = stack.kubeApiServer.serviceMonitor.metricRelabelings;

test("the kubelet job drops the API server's, etcd's and the scheduler's copies and keeps its own", () => {
    for (const name of ['apiserver_request_total', 'etcd_request_duration_seconds_bucket', 'scheduler_pending_pods', 'workqueue_depth', 'aggregator_unavailable_apiservice', 'authentication_attempts']) {
        assert.equal(kept(kubelet, { __name__: name }), false, name);
    }
    // What the kubelet's alerts, dashboard and the control plane read from it.
    for (const name of ['kubelet_volume_stats_used_bytes', 'kubelet_running_pods', 'rest_client_requests_total', 'storage_operation_duration_seconds_count', 'process_cpu_seconds_total']) {
        assert.equal(kept(kubelet, { __name__: name }), true, name);
    }
    assert.equal(kept(kubelet, { __name__: 'storage_operation_duration_seconds_bucket', le: '2.5' }), false, "the chart's bucket rule stays");
});

test('the apiserver job drops only histograms nothing reads; the SLO, error and work queue series stay', () => {
    for (const name of ['apiserver_request_body_size_bytes_bucket', 'etcd_request_duration_seconds_bucket', 'apiserver_watch_list_duration_seconds_bucket']) {
        assert.equal(kept(apiserver, { __name__: name, le: '1' }), false, name);
    }
    // Read by kube-prometheus-stack's rules and its API server dashboard.
    for (const name of [
        'apiserver_request_sli_duration_seconds_bucket',
        'apiserver_request_total',
        'apiserver_request_duration_seconds_count',
        'apiserver_client_certificate_expiration_seconds_bucket',
        'aggregator_unavailable_apiservice',
        'workqueue_queue_duration_seconds_bucket',
        'etcd_request_duration_seconds_sum',
    ]) {
        assert.equal(kept(apiserver, { __name__: name, le: '1' }), true, name);
    }
    assert.equal(kept(apiserver, { __name__: 'apiserver_request_sli_duration_seconds_bucket', le: '0.15' }), false, "the chart's bucket rule stays");
});

// Two kinds of alerts (decision 199, ADR-0017): every rule has an owner,
// customer alerts are never mailed, and each names the Resource it is about.
const rules = (file) => values(file).spec.groups.flatMap((group) => group.rules);
const stackRoutes = stack.alertmanager.config.route.routes;

test("every platform rule carries owner: platform", () => {
    for (const rule of rules('rules.yaml')) {
        assert.equal(rule.labels?.owner, 'platform', rule.alert);
    }
});

test("the runner's memory guard alerts on its first refusal, not on a Function's own concurrency (decision 227)", () => {
    const rule = rules('rules.yaml').find((candidate) => candidate.alert === 'FunctionRunnerFull');
    assert.ok(rule, 'FunctionRunnerFull');
    assert.match(rule.expr, /increase\(oup_function_refused_total\{reason="runner-full"\}\[10m\]\)\) > 0/);
    assert.equal(rule.for, undefined, 'at once');
});

test("Mail's rules read what the control plane serves (decision 266)", () => {
    const served = readFileSync(join(here, '../../control-plane/src/mail/metrics.ts'), 'utf8');
    const mail = rules('rules.yaml').filter((rule) => rule.alert.startsWith('Mail'));
    assert.deepEqual(mail.map((rule) => rule.alert), ['MailQueueWaiting', 'MailSenderSilent', 'MailAddressBlocklisted', 'MailDestinationRefusing', 'MailDestinationDeferring', 'MailAccountPaused']);
    for (const name of new Set(mail.flatMap((rule) => rule.expr.match(/openupstream_mail_\w+/g)))) {
        assert.ok(served.includes(`'${name}'`), name);
    }
});

test('every customer rule carries owner: customer, its Resource and words for the customer', () => {
    for (const rule of rules('customer-rules.yaml')) {
        assert.equal(rule.labels?.owner, 'customer', rule.alert);
        assert.match(rule.labels?.resource_kind ?? '', /^(service|job|postgres_server)$/, rule.alert);
        assert.match(rule.expr, /"resource_id"/, `${rule.alert} sets resource_id`);
        assert.match(rule.expr, /namespace!="project-00000000-0000-4000-8000-000000000002"/, `${rule.alert} leaves out the platform Project`);
        assert.ok(rule.annotations?.summary && rule.annotations?.fix, `${rule.alert} has a summary and a fix`);
        assert.doesNotMatch(`${rule.annotations.summary} ${rule.annotations.fix}`, /kubectl|node/i, `${rule.alert} speaks the customer's language`);
    }
});

test('Alertmanager sends customer alerts nowhere, before any other route', () => {
    assert.deepEqual(stackRoutes[0], { receiver: 'null', matchers: ['owner = "customer"'] });
});

test('the cAdvisor series the customer rules read are kept', () => {
    const cadvisor = stack.kubelet.serviceMonitor.cAdvisorMetricRelabelings;
    for (const name of ['container_memory_working_set_bytes', 'container_spec_memory_limit_bytes']) {
        assert.equal(kept(cadvisor, { __name__: name, id: '/kubepods.slice/x', pod: 'svc-x' }), true, name);
    }
});

test("the control plane's metrics keep their namespace label, which the storage alerts join on", () => {
    const docs = readFileSync(join(here, 'scrape.yaml'), 'utf8').split(/^---$/m).map((doc) => parse(doc));
    const monitor = docs.find((doc) => doc?.metadata?.name === 'control-plane');
    assert.equal(monitor.spec.podMetricsEndpoints[0].honorLabels, true);
});

test("the Functions runner's counters are scraped from its metrics port, which only Prometheus reaches (decision 218)", () => {
    const docs = readFileSync(join(here, 'scrape.yaml'), 'utf8').split(/^---$/m).map((doc) => parse(doc));
    const monitor = docs.find((doc) => doc?.metadata?.name === 'function-runner');
    assert.deepEqual(monitor.spec.namespaceSelector, { matchNames: ['function-runner'] });
    assert.deepEqual(monitor.spec.selector.matchLabels, { 'app.kubernetes.io/name': 'function-runner' });
    assert.deepEqual(monitor.spec.podMetricsEndpoints, [{ port: 'metrics', path: '/metrics' }]);
    const runner = readFileSync(join(here, '../function-runner/function-runner.yaml'), 'utf8').split(/^---$/m).map((doc) => parse(doc));
    const ports = runner.find((doc) => doc?.kind === 'Deployment').spec.template.spec.containers[0].ports;
    assert.ok(ports.some((port) => port.name === 'metrics'), 'the runner names the port the PodMonitor scrapes');
});
