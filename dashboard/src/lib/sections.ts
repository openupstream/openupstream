import type { Instance } from '@openupstream/sdk';

/** The parts of a Project's page, in the menu's order; one is shown at a time. */
export const SECTIONS = [
    { id: 'overview', label: 'Overview' },
    { id: 'alerts', label: 'Alerts' },
    { id: 'databases', label: 'Databases' },
    { id: 'services', label: 'Services' },
    { id: 'jobs', label: 'Jobs' },
    { id: 'functions', label: 'Functions' },
    { id: 'secrets', label: 'Secrets' },
    { id: 'keys', label: 'Keys' },
    { id: 'buckets', label: 'Buckets' },
    { id: 'domains', label: 'Domains' },
    { id: 'dns', label: 'DNS' },
    { id: 'mail', label: 'Mail' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];

/** The sections that list Resources, each with how many the Project has. */
export type SectionCounts = Readonly<Record<Exclude<SectionId, 'overview'>, number>>;

/** The sections of a Project's menu: DNS and Mail only where the installation has them. */
export const shownSections = (has: { readonly dns: boolean; readonly mail: boolean }): readonly (typeof SECTIONS)[number][] =>
    SECTIONS.filter((section) => (section.id !== 'mail' && section.id !== 'dns') || has[section.id]);

/**
 * The section an address's fragment names (`#services`); the overview for
 * none or one that is not a section.
 */
export const sectionOf = (hash: string): SectionId => SECTIONS.find((section) => `#${section.id}` === hash)?.id ?? 'overview';

/** The states of an instance that need a look, as the state badges mark them; starting and stopping pass by themselves. */
const WRONG: ReadonlySet<Instance['state']> = new Set(['failed', 'restarting']);

/**
 * A Resource's instances in one line, for the closed table: how many are in
 * each state, in the order first seen, and whether one needs a look (it
 * failed, is restarting or has restarted).
 */
export const instancesSummary = (instances: readonly Pick<Instance, 'state' | 'restarts'>[]): { readonly text: string; readonly attention: boolean } => {
    const counts = instances.reduce((map, instance) => new Map(map).set(instance.state, (map.get(instance.state) ?? 0) + 1), new Map<Instance['state'], number>());
    const restarts = instances.reduce((sum, instance) => sum + instance.restarts, 0);
    return {
        text: [...[...counts].map(([state, count]) => `${count} ${state}`), ...(restarts > 0 ? [`${restarts} ${restarts === 1 ? 'restart' : 'restarts'}`] : [])].join(', '),
        attention: restarts > 0 || instances.some((instance) => WRONG.has(instance.state)),
    };
};
