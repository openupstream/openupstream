/**
 * A Project's customer alerts (ARCHITECTURE.md, decision 199, ADR-0017):
 * the firing alerts of `infra/monitoring/customer-rules.yaml` in its
 * namespace, as Prometheus's alerts API has them (with their annotations
 * rendered, which the ALERTS series lack). The rules name the Resource
 * themselves (`resource_kind`, `resource_id`), so an alert still names it
 * once its pod is gone; the Resource's name comes from the rows.
 */
import { type CustomerAlert, type Id, type ResourceKind, RESOURCE_KINDS, UUID, projectNamespace } from '@openupstream/sdk';
import type { PrometheusAlert } from '../prometheus.js';

const UUID_PATTERN = UUID.source.replace(/^\^|\$$/g, '');
/** `svc-<id>-<rest>`, `job-<id>-<rest>`, `db-<id>-<rest>`: the rest is the instance's name in the usage. */
const POD = new RegExp(`^(?:db|svc|job)-${UUID_PATTERN}-(.+)$`);

/** The Project's Resources by kind and id, with their names. */
export type ResourceNames = ReadonlyMap<string, string>;

export const resourceKey = (kind: ResourceKind, id: Id): string => `${kind}/${id}`;

const isKind = (value: string | undefined): value is ResourceKind => (RESOURCE_KINDS as readonly string[]).includes(value ?? '');

/**
 * The firing customer alerts of the Project, newest first. An alert without
 * a Resource of a known kind is left out: a rule that does not name one is a
 * bug in the rules, not something to show.
 */
export function customerAlerts(alerts: readonly PrometheusAlert[], projectId: Id, names: ResourceNames): CustomerAlert[] {
    const namespace = projectNamespace(projectId);
    return alerts
        .filter((alert) => alert.state === 'firing' && alert.labels['owner'] === 'customer' && alert.labels['namespace'] === namespace)
        .flatMap((alert): CustomerAlert[] => {
            const kind = alert.labels['resource_kind'];
            const id = alert.labels['resource_id'];
            if (!isKind(kind) || id === undefined || !UUID.test(id)) {
                return [];
            }
            const instance = POD.exec(alert.labels['pod'] ?? '')?.[1] ?? null;
            return [
                {
                    name: alert.labels['alertname'] ?? 'unknown',
                    resource: { kind, id, name: names.get(resourceKey(kind, id)) ?? null },
                    instance,
                    severity: alert.labels['severity'] === 'critical' ? 'critical' : 'warning',
                    summary: alert.annotations['summary'] ?? '',
                    fix: alert.annotations['fix'] ?? '',
                    since: Number.isNaN(Date.parse(alert.activeAt)) ? new Date(0).toISOString() : new Date(alert.activeAt).toISOString(),
                },
            ];
        })
        .sort((a, b) => b.since.localeCompare(a.since) || a.name.localeCompare(b.name) || (a.instance ?? '').localeCompare(b.instance ?? ''));
}
