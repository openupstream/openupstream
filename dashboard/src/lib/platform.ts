import type { PlatformComponent, PlatformDatabase, PlatformDatabaseInstance, PlatformInstance, PlatformReport, SiteInfo } from '@openupstream/sdk';
import { siteName } from './sites';

/** Where a pod runs: its Site's name, or unknown (not scheduled yet, or on a node without a Site label). */
export const instanceSite = (instance: PlatformInstance, sites: readonly SiteInfo[]): string =>
    instance.site === null ? 'Site unknown' : siteName(instance.site, sites);

/** A Database's instance as one line: its role, where it runs, and whether it runs. */
export const databaseInstanceLine = (instance: PlatformDatabaseInstance, sites: readonly SiteInfo[]): string =>
    `${instance.primary ? 'primary' : 'standby'} in ${instanceSite(instance, sites)}${instance.running ? '' : ', not running'}`;

/** A component's replicas as a phrase. */
export const replicasLabel = (component: PlatformComponent): string =>
    component.state === 'absent'
        ? 'not deployed'
        : component.state === 'unknown'
          ? 'could not be read'
          : `${component.availableReplicas} of ${component.replicas} available`;

/** What a component's state is called on the page; `absent` reads as what it means. */
export const componentStateLabel = (component: PlatformComponent): string => (component.state === 'absent' ? 'not deployed' : component.state);

/** Only the dashboard may be left out of an installation; the others missing need a look. */
const OPTIONAL_COMPONENTS: readonly string[] = ['dashboard'];

/** The names of what needs a look: a Database not ready or failed over, a component not running (the dashboard may be absent). */
export const needsAttention = (report: Pick<PlatformReport, 'databases' | 'components'>): string[] => [
    ...report.databases.filter((database: PlatformDatabase) => database.state !== 'ready' || database.failedOver).map((database) => `Database ${database.name}`),
    ...report.components.filter((component) => component.state !== 'running' && !(component.state === 'absent' && OPTIONAL_COMPONENTS.includes(component.name))).map((component) => component.name),
];
