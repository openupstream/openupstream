/**
 * `oup alerts`: the Project's customer alerts firing now (decision 199), each
 * with what to change. Pure, so it is tested without an API.
 */
import type { CustomerAlert, ProjectAlerts } from '@openupstream/sdk';

const KIND = { database: 'Database', postgres_server: 'Postgres server', service: 'Service', job: 'Job', bucket: 'Bucket' } as const;

const resourceOf = (alert: CustomerAlert): string =>
    `${(KIND as Readonly<Record<string, string>>)[alert.resource.kind] ?? alert.resource.kind} ${alert.resource.name ?? `${alert.resource.id} (deleted)`}${
        alert.instance === null ? '' : `, instance ${alert.instance}`
    }`;

/** Since when, to the minute, in UTC: `2026-11-30 14:05 UTC`. */
const sinceOf = (since: string): string => `${since.slice(0, 10)} ${since.slice(11, 16)} UTC`;

/** One block per alert: what fired on what since when, what happened, and the fix. */
export const formatAlerts = (alerts: ProjectAlerts, project: string): string[] => {
    if (!alerts.available) {
        return [`Alerts cannot be read now: the installation's monitoring did not answer. That does not mean ${project} has none.`];
    }
    if (alerts.alerts.length === 0) {
        return [`No alerts in ${project}.`];
    }
    return alerts.alerts.flatMap((alert, index) => [
        ...(index === 0 ? [] : ['']),
        `${alert.severity === 'critical' ? 'CRITICAL' : 'WARNING'}  ${alert.name}  ${resourceOf(alert)}  since ${sinceOf(alert.since)}`,
        `    ${alert.summary}`,
        `    Fix: ${alert.fix}`,
    ]);
};
