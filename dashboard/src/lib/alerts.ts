/**
 * The Project's customer alerts (decision 199) for its page: what to call
 * each, where its Resource is shown, and which Resources have one firing.
 * Pure, so it is tested without a browser.
 */
import type { CustomerAlert, ResourceKind } from '@openupstream/sdk';
import type { SectionId } from './sections';

/** Each alert's name in words; one a newer API sends shows as it is named. */
const TITLES: Readonly<Record<string, string>> = {
    ServiceOutOfMemory: 'Out of memory',
    ServiceMemoryNearLimit: 'Memory nearly full',
    ServiceRestarting: 'Restarting',
    ServiceDiskNearLimit: 'Disk nearly full',
    JobRunOutOfMemory: 'A run ran out of memory',
    JobRunDiskNearLimit: 'Disk nearly full',
    PostgresServerStorageAtMaximum: 'Storage nearly full and not growing',
};

export const alertTitle = (name: string): string => TITLES[name] ?? name;

/** A Function has no customer alerts and no section of the dashboard yet. */
const KINDS: Readonly<Partial<Record<ResourceKind, { readonly label: string; readonly section: SectionId }>>> = {
    database: { label: 'Database', section: 'databases' },
    postgres_server: { label: 'Postgres server', section: 'databases' },
    service: { label: 'Service', section: 'services' },
    job: { label: 'Job', section: 'jobs' },
    bucket: { label: 'Bucket', section: 'buckets' },
};

/** `Service api`, `Postgres server main`; a Resource that is gone by its id. */
export const resourceLabel = (alert: Pick<CustomerAlert, 'resource'>): string =>
    `${KINDS[alert.resource.kind]?.label ?? alert.resource.kind} ${alert.resource.name ?? `${alert.resource.id} (deleted)`}`;

/** The section that shows the alert's Resource; none for a kind this dashboard does not know. */
export const resourceSection = (alert: Pick<CustomerAlert, 'resource'>): SectionId | undefined => KINDS[alert.resource.kind]?.section;

/** How many alerts fire on each Resource, by `kind/id`. */
export const alertCounts = (alerts: readonly Pick<CustomerAlert, 'resource'>[]): ReadonlyMap<string, number> =>
    alerts.reduce((counts, alert) => {
        const key = `${alert.resource.kind}/${alert.resource.id}`;
        return new Map(counts).set(key, (counts.get(key) ?? 0) + 1);
    }, new Map<string, number>());

/** `3 alerts`, `1 alert`. */
export const alertsLabel = (count: number): string => `${count} ${count === 1 ? 'alert' : 'alerts'}`;
