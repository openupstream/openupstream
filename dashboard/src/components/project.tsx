'use client';

import {
    type ApiResult,
    type Bucket,
    type DatabaseDetails,
    type Domain,
    type FunctionResource,
    type JobDetails,
    type Key,
    type DnsZone,
    type MailDomain,
    type OpenUpstreamClient,
    type Project,
    type PostgresTier,
    type PostgresVersion,
    type PostgresServer,
    DEFAULT_POSTGRES_VERSION,
    type ProjectAlerts,
    type ResourceEvent,
    type ProjectUsage,
    type ResourceKind,
    type ResourceUsage,
    type Route,
    type Secret,
    type ServiceDetails,
    type SiteInfo,
    type DatabaseAccess,
} from '@openupstream/sdk';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { api, refused } from '../lib/session';
import { TIER_CHOICES, VERSION_CHOICES, databaseNameProblem, upgradeChoices, versionLabel, databaseSizes, databaseStorageOf, databaseUrlVariable, formatBytes, groupByServer, placementOf, resizeOf } from '../lib/usage';
import { grantedDatabases } from '../lib/projects';
import { servedAt, ingressOf } from '../lib/routing';
import { zoneLabel } from '../lib/dns';
import { mailDomainLabel } from '../lib/mail';
import { type SectionCounts, type SectionId, sectionOf, shownSections } from '../lib/sections';
import { scheduleLabel } from '../lib/jobs';
import { JobCard, JobForm } from './jobs';
import { BucketCard, BucketForm, DomainCard, DomainForm } from './routing';
import { Keys, LISTED_CALLS } from './keys';
import { DnsDomainCard, DnsDomainForm } from './dns';
import { MailDomainCard, MailDomainForm } from './mail';
import { MailSendingStatus } from './mail-accounts';
import { MailActivity } from './mail-activity';
import { Secrets } from './secrets';
import { useAccounts } from './accounts';
import { ServiceCard, ServiceForm } from './services';
import { FunctionCard } from './functions';
import { SiteName, SiteOptions, SitesContext, useSites } from './sites';
import { Usage } from './usage';
import { defaultSiteOf } from '../lib/sites';
import { alertCounts, alertsLabel, resourceLabel } from '../lib/alerts';
import { AlertsSection } from './alerts';

/**
 * The Project, its Databases, Services, Jobs, Functions, Secrets (names only), Buckets
 * and Domains with their Routes (by the Domain's id), and what its
 * Resources use now; `usage` undefined when the API could not say.
 */
type Loaded = {
    readonly project: Project;
    /**
     * Set when the caller has no role in the Project's Account and reaches it
     * through grants (decision 139): the Databases they may use, with the
     * level; everything else of the Project is closed to them, so it is empty.
     */
    readonly granted?: readonly { readonly database: DatabaseDetails; readonly access: DatabaseAccess }[];
    readonly databases: readonly DatabaseDetails[];
    /** The Postgres servers' names by id (decision 189); empty from a control plane without the route (then a server is named after a Database on it). */
    readonly serverNames: ReadonlyMap<string, string>;
    /** Each server's latest upgrade that failed (decision 220), by the server's id. */
    readonly failedUpgrades: ReadonlyMap<string, NonNullable<PostgresServer['failedUpgrade']>>;
    readonly services: readonly ServiceDetails[];
    readonly jobs: readonly JobDetails[];
    readonly functions: readonly FunctionResource[];
    readonly secrets: readonly Secret[];
    readonly keys: readonly Key[];
    readonly buckets: readonly Bucket[];
    readonly domains: readonly Domain[];
    /** The domains whose DNS records are kept here; undefined on an installation without DNS hosting. */
    readonly dnsZones: readonly DnsZone[] | undefined;
    /** Undefined on an installation without Mail. */
    readonly mailDomains: readonly MailDomain[] | undefined;
    readonly routes: Readonly<Record<string, readonly Route[]>>;
    readonly usage: ProjectUsage | undefined;
    /** The customer alerts firing now (decision 199); undefined when the API could not say. */
    readonly alerts: ProjectAlerts | undefined;
    /** What happened to the Services and Jobs, the newest 50 of 30 days (decision 203); undefined when the API could not say. */
    readonly events: readonly ResourceEvent[] | undefined;
    /** The compute Sites, for the Site selects; empty when the API could not say (then a new Database gets the default Site). */
    readonly sites: readonly SiteInfo[];
};

/** How many events the Alerts section shows, newest first; `oup events` reads further. */
const EVENTS_SHOWN = 50;

/** How often the page asks again while it is in front. */
const REFRESH_MS = 10_000;

/** For a caller without a role in the Account: the Project and the Databases their grants name, nothing else. */
const loadGranted = async (client: OpenUpstreamClient, project: Project): Promise<ApiResult<Loaded>> => {
    const [databases, members] = await Promise.all([client.listDatabases(project.id), client.listMembers(project.accountId)]);
    if (!databases.ok) {
        return databases;
    }
    if (!members.ok) {
        return members;
    }
    // Without a role, the list holds only the caller.
    const grants = members.value.flatMap((member) => member.grants);
    return {
        ok: true,
        value: {
            project,
            granted: grantedDatabases(databases.value, grants),
            databases: databases.value,
            serverNames: new Map(),
            failedUpgrades: new Map(),
            services: [],
            jobs: [],
            functions: [],
            secrets: [],
            keys: [],
            buckets: [],
            domains: [],
            dnsZones: undefined,
            mailDomains: undefined,
            routes: {},
            usage: undefined,
            alerts: undefined,
            events: undefined,
            sites: [],
        },
    };
};

const load = async (client: OpenUpstreamClient, id: string): Promise<ApiResult<Loaded>> => {
    const [reached, accounts] = await Promise.all([client.getProject(id), client.listAccounts()]);
    if (reached.ok && accounts.ok && accounts.value.find((account) => account.id === reached.value.accountId)?.role === null) {
        return loadGranted(client, reached.value);
    }
    const [project, databases, servers, services, jobs, functions, secrets, keys, buckets, domains, dnsZones, mailDomains, usage, sites, alerts, events] = await Promise.all([
        client.getProject(id),
        client.listDatabases(id),
        client.listPostgresServers(id),
        client.listServices(id),
        client.listJobs(id),
        client.listFunctions(id),
        client.listSecrets(id),
        client.listKeys(id),
        client.listBuckets(id),
        client.listDomains(id),
        client.listDnsZones(id),
        client.listMailDomains(id),
        client.getUsage(id),
        client.listSites(),
        client.listAlerts(id),
        client.listEvents(id, { limit: EVENTS_SHOWN }),
    ]);
    if (!project.ok) {
        return project;
    }
    if (!databases.ok) {
        return databases;
    }
    if (!services.ok) {
        return services;
    }
    if (!jobs.ok) {
        return jobs;
    }
    if (!secrets.ok) {
        return secrets;
    }
    // A 404 is a control plane from before Functions (decision 216): the Project has none there.
    if (!functions.ok && functions.error.status !== 404) {
        return functions;
    }
    // A 404 is a control plane from before Postgres servers: their Databases name them then.
    if (!servers.ok && servers.error.status !== 404) {
        return servers;
    }
    // A 404 is a control plane from before Keys (or its old replica during an update): the Project has none there.
    if (!keys.ok && keys.error.status !== 404) {
        return keys;
    }
    if (!buckets.ok) {
        return buckets;
    }
    if (!domains.ok) {
        return domains;
    }
    // A 503 is an installation without DNS hosting, a 404 a control plane from before it.
    if (!dnsZones.ok && dnsZones.error.status !== 404 && dnsZones.error.status !== 503) {
        return dnsZones;
    }
    // A 503 is an installation without Mail, a 404 a control plane from before it.
    if (!mailDomains.ok && mailDomains.error.status !== 404 && mailDomains.error.status !== 503) {
        return mailDomains;
    }
    const routes = await Promise.all(domains.value.map((domain) => client.listRoutes(id, domain.id)));
    // A 404 is a Domain deleted since the list: it has no Routes, and the next load no longer has it.
    const failed = routes.find((result) => !result.ok && result.error.status !== 404);
    return failed !== undefined && !failed.ok
        ? failed
        : {
              ok: true,
              value: {
                  project: project.value,
                  databases: databases.value,
                  serverNames: new Map(servers.ok ? servers.value.map((server) => [server.id, server.name]) : []),
                  failedUpgrades: new Map(servers.ok ? servers.value.flatMap((server) => (server.failedUpgrade === undefined ? [] : [[server.id, server.failedUpgrade] as const])) : []),
                  services: services.value,
                  jobs: jobs.value,
                  functions: functions.ok ? functions.value : [],
                  secrets: secrets.value,
                  keys: keys.ok ? keys.value : [],
                  buckets: buckets.value,
                  domains: domains.value,
                  dnsZones: dnsZones.ok ? dnsZones.value : undefined,
                  mailDomains: mailDomains.ok ? mailDomains.value : undefined,
                  routes: Object.fromEntries(domains.value.map((domain, index) => [domain.id, routes[index]?.ok ? routes[index].value : []])),
                  usage: usage.ok ? usage.value : undefined,
                  // A control plane from before decision 199 answers 404: shown as not readable.
                  alerts: alerts.ok ? alerts.value : undefined,
                  events: events.ok ? events.value : undefined,
                  sites: sites.ok ? sites.value : [],
              },
          };
};

/** One Project: its Databases, Services, Jobs, Functions, Buckets and Domains with their Routes, to create, change and delete, and what every Resource uses now with its instances. */
export function ProjectPage({ id }: { readonly id: string }) {
    const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
    const [problem, setProblem] = useState<string | undefined>(undefined);

    // Answers can arrive out of order (a poll in flight while a change reloads): only the newest request's counts.
    const asked = useRef(0);
    const refresh = useCallback(async () => {
        const request = ++asked.current;
        const result = await load(await api(), id);
        if (request !== asked.current) {
            return;
        }
        setProblem(result.ok ? undefined : result.error.status === 404 ? 'This Project does not exist, or you are not a Member of its Account.' : refused(result.error));
        if (result.ok) {
            setLoaded(result.value);
        }
    }, [id]);
    useEffect(() => {
        void refresh();
        // Only while the page is looked at: a tab left open asks nothing.
        const timer = window.setInterval(() => {
            if (document.visibilityState === 'visible') {
                void refresh();
            }
        }, REFRESH_MS);
        return () => window.clearInterval(timer);
    }, [refresh]);

    // The header names the Account this Project belongs to, whichever was shown before.
    // Once per Project, not whenever the choice changes: choosing another Account here leaves the page.
    const { choose } = useAccounts();
    const accountId = loaded?.project.accountId;
    useEffect(() => {
        if (accountId !== undefined) {
            choose(accountId);
        }
    }, [accountId, choose]);

    const section = useSection();

    /** Runs a change, then loads again; what the API refused otherwise. */
    const change = async (run: (client: OpenUpstreamClient) => Promise<ApiResult<unknown>>): Promise<string | undefined> => {
        const result = await run(await api());
        if (!result.ok) {
            return refused(result.error);
        }
        await refresh();
        return undefined;
    };

    if (loaded === undefined) {
        return problem === undefined ? (
            <p aria-busy="true">Loading…</p>
        ) : (
            <p role="alert">
                {problem} <a href="/">To your Projects</a>
            </p>
        );
    }
    if (loaded.granted !== undefined) {
        return <GrantedProject project={loaded.project} granted={loaded.granted} problem={problem} />;
    }
    const { project, databases, serverNames, failedUpgrades, services, jobs, functions, secrets, keys, buckets, domains, dnsZones, mailDomains, routes, usage, alerts, events, sites } = loaded;
    const secretNames = secrets.map((secret) => secret.name);
    const databaseNames = databases.map((database) => database.name);
    const defaultHostname = domains.find((domain) => domain.kind === 'default')?.hostname;
    const targets = { buckets, services, functions };
    const allRoutes = Object.values(routes).flat();
    const usageOf = (kind: ResourceKind, resourceId: string): ResourceUsage | undefined =>
        usage?.resources.find((resource) => resource.kind === kind && resource.id === resourceId);
    const firing = alerts?.alerts.length ?? 0;
    const counts: SectionCounts = {
        alerts: firing,
        databases: databases.length,
        services: services.length,
        jobs: jobs.length,
        functions: functions.length,
        secrets: secrets.length,
        keys: keys.length,
        buckets: buckets.length,
        domains: domains.length,
        dns: dnsZones?.length ?? 0,
        mail: mailDomains?.length ?? 0,
    };
    return (
        <SitesContext.Provider value={sites}>
            <p>
                <a href="/">← Projects</a>
            </p>
            <h1>{project.name}</h1>
            {problem !== undefined && <p role="alert">{problem}</p>}
            {usage === undefined ? (
                <p className="notice">What the Resources use cannot be read right now.</p>
            ) : (
                !usage.measured && <p className="notice">CPU, memory and disk are not measured right now: this installation's Prometheus did not answer, or it has none.</p>
            )}

            <div className="project">
                <nav className="sections" aria-label="Project">
                    {shownSections({ dns: dnsZones !== undefined, mail: mailDomains !== undefined }).map(({ id: sectionId, label }) => (
                        <a key={sectionId} href={`#${sectionId}`} aria-current={sectionId === section ? 'page' : undefined}>
                            {label}
                            {sectionId !== 'overview' && <small className={sectionId === 'alerts' && firing > 0 ? 'firing' : undefined}>{counts[sectionId]}</small>}
                        </a>
                    ))}
                </nav>

                {/* Every section stays in the page, the others hidden: what is typed or open in one is kept while another is looked at. */}
                <div>
                    <Overview
                        hidden={section !== 'overview'}
                        loaded={loaded}
                        defaultHostname={defaultHostname}
                        onDelete={async () => {
                            // Not through `change`: there is nothing left to load again, so the page goes to the Projects.
                            const result = await (await api()).deleteProject(project.id);
                            if (!result.ok) {
                                return refused(result.error);
                            }
                            window.location.assign('/');
                            return undefined;
                        }}
                    />
                    <AlertsSection hidden={section !== 'alerts'} alerts={alerts} events={events} />
                    <Section
                        hidden={section !== 'databases'}
                        title="Databases"
                        none={databases.length === 0 ? 'No Databases yet. A Database is Postgres with a standby in a second data centre, PgBouncer in front and continuous backups.' : undefined}
                        create={{
                            label: 'New Database',
                            form: (done) => (
                                <>
                                    <DatabaseForm existing={databases} onCreate={(input) => done(change((client) => client.createDatabase(project.id, input)))} />
                                    <DatabaseOnServerForm existing={databases} serverNames={serverNames} onCreate={(input) => done(change((client) => client.createDatabase(project.id, input)))} />
                                </>
                            ),
                        }}
                    >
                        <ul className="resources">
                            {groupByServer(databases, serverNames).map((server) => (
                                <PostgresServerCard
                                    key={server.id}
                                    name={server.name}
                                    databases={server.databases}
                                    usage={usageOf('postgres_server', server.id)}
                                    failedUpgrade={failedUpgrades.get(server.id)}
                                    onResize={(patch) => change((client) => client.updatePostgresServer(project.id, server.id, patch))}
                                    onDelete={(database) => change((client) => client.deleteDatabase(project.id, database.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    <Section
                        hidden={section !== 'services'}
                        title="Services"
                        none={services.length === 0 ? 'No Services yet. A Service is a container that is always on: an HTTP server, or a worker without a port.' : undefined}
                        create={{
                            label: 'New Service',
                            form: (done) => (
                                <ServiceForm existing={services} secrets={secretNames} databases={databaseNames} jobs={jobs} onCreate={(input) => done(change((client) => client.createService(project.id, input)))} />
                            ),
                        }}
                    >
                        <ul className="resources">
                            {services.map((service) => (
                                <ServiceCard
                                    key={service.id}
                                    service={service}
                                    usage={usageOf('service', service.id)}
                                    secrets={secretNames}
                                    databases={databaseNames}
                                    jobs={jobs}
                                    onChange={(patch) => change((client) => client.updateService(project.id, service.id, patch))}
                                    onRedeploy={() => change((client) => client.deployService(project.id, service.id))}
                                    onDelete={() => change((client) => client.deleteService(project.id, service.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    <Section
                        hidden={section !== 'jobs'}
                        title="Jobs"
                        none={jobs.length === 0 ? 'No Jobs yet. A Job is a container that runs to its end: on a schedule, or when started.' : undefined}
                        create={{
                            label: 'New Job',
                            form: (done) => <JobForm existing={jobs} secrets={secretNames} databases={databaseNames} onCreate={(input) => done(change((client) => client.createJob(project.id, input)))} />,
                        }}
                    >
                        <ul className="resources">
                            {jobs.map((job) => (
                                <JobCard
                                    key={job.id}
                                    job={job}
                                    usage={usageOf('job', job.id)}
                                    secrets={secretNames}
                                    databases={databaseNames}
                                    onChange={(patch) => change((client) => client.updateJob(project.id, job.id, patch))}
                                    onRedeploy={() => change((client) => client.deployJob(project.id, job.id))}
                                    onRun={() => change((client) => client.startJobRun(project.id, job.id))}
                                    onDelete={() => change((client) => client.deleteJob(project.id, job.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    <Section
                        hidden={section !== 'functions'}
                        title="Functions"
                        none={
                            functions.length === 0
                                ? 'No Functions yet. A Function (a Front Function) is a WebAssembly component that answers the requests of a Route itself, in front of your site or API. Deploy one with oup function deploy <name> <file.wasm>, then add a Route to it under Domains.'
                                : undefined
                        }
                    >
                        <ul className="resources">
                            {functions.map((fn) => (
                                <FunctionCard
                                    key={fn.id}
                                    fn={fn}
                                    usage={usageOf('function', fn.id)}
                                    servedAt={servedAt('function', fn.id, domains, routes)}
                                    onDelete={() => change((client) => client.deleteFunction(project.id, fn.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    <Section hidden={section !== 'secrets'} title="Secrets">
                        <Secrets secrets={secrets} onDelete={(name) => change((client) => client.deleteSecret(project.id, name))} />
                    </Section>
                    <Section hidden={section !== 'keys'} title="Keys">
                        <Keys
                            keys={keys}
                            loadCalls={(keyId) =>
                                api()
                                    .then((client) => client.listKeyCalls(project.id, keyId, { limit: LISTED_CALLS }))
                                    .then((calls) => (calls.ok ? calls.value : refused(calls.error)))
                            }
                        />
                    </Section>
                    <Section
                        hidden={section !== 'buckets'}
                        title="Buckets"
                        none={buckets.length === 0 ? 'No Buckets yet. A Bucket is S3 object storage with a key of its own; a Route serves it as a static site.' : undefined}
                        create={{
                            label: 'New Bucket',
                            form: (done) => <BucketForm existing={buckets} onCreate={(input) => done(change((client) => client.createBucket(project.id, input)))} />,
                        }}
                    >
                        <ul className="resources">
                            {buckets.map((bucket) => (
                                <BucketCard
                                    key={bucket.id}
                                    bucket={bucket}
                                    usage={usageOf('bucket', bucket.id)}
                                    defaultHostname={defaultHostname}
                                    servedAt={servedAt('bucket', bucket.id, domains, routes)}
                                    onDelete={() => change((client) => client.deleteBucket(project.id, bucket.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    <Section
                        hidden={section !== 'domains'}
                        title="Domains"
                        create={{
                            label: 'New custom domain',
                            form: (done) => <DomainForm existing={domains} onCreate={(input) => done(change((client) => client.createDomain(project.id, input)))} />,
                        }}
                    >
                        <p>
                            <small>
                                The addresses this Project is served at.
                                {dnsZones !== undefined && (
                                    <>
                                        {' '}
                                        Their DNS records stay with your DNS provider, or come here too, under <a href="#dns">DNS</a>.
                                    </>
                                )}
                            </small>
                        </p>
                        <ul className="resources">
                            {domains.map((domain) => (
                                <DomainCard
                                    key={domain.id}
                                    domain={domain}
                                    routes={routes[domain.id] ?? []}
                                    allRoutes={allRoutes}
                                    targets={targets}
                                    ingress={defaultHostname === undefined ? undefined : ingressOf(defaultHostname)}
                                    onVerify={() => change((client) => client.verifyDomain(project.id, domain.id))}
                                    onPoint={() => change((client) => client.pointDomain(project.id, domain.id))}
                                    onDelete={() => change((client) => client.deleteDomain(project.id, domain.id))}
                                    onCreateRoute={(input) => change((client) => client.createRoute(project.id, domain.id, input))}
                                    onDeleteRoute={(route) => change((client) => client.deleteRoute(project.id, domain.id, route.id))}
                                />
                            ))}
                        </ul>
                    </Section>
                    {dnsZones !== undefined && (
                        <Section
                            hidden={section !== 'dns'}
                            title="DNS"
                            none={dnsZones.length === 0 ? 'No domains yet. Bring a domain you own, and all its DNS records are kept and answered here, those for its e-mail too.' : undefined}
                            create={{
                                label: 'Bring a domain',
                                form: (done) => <DnsDomainForm existing={dnsZones} onCreate={(input) => done(change((client) => client.createDnsZone(project.id, input)))} />,
                            }}
                        >
                            {dnsZones.length > 0 && (
                                <p>
                                    <small>
                                        The DNS records of your domains. What this Project serves at a name is set under <a href="#domains">Domains</a>; a name added there gets its record here by itself.
                                    </small>
                                </p>
                            )}
                            <ul className="resources">
                                {dnsZones.map((zone) => (
                                    <DnsDomainCard
                                        key={zone.id}
                                        zone={zone}
                                        onVerify={() => change((client) => client.verifyDnsZone(project.id, zone.id))}
                                        onDelete={(confirm) => change((client) => client.deleteDnsZone(project.id, zone.id, confirm))}
                                        onSwitchDnssec={(on) => change((client) => (on ? client.startDnssec(project.id, zone.id) : client.stopDnssec(project.id, zone.id)))}
                                        onChanged={() => void refresh()}
                                    />
                                ))}
                            </ul>
                        </Section>
                    )}
                    {mailDomains !== undefined && (
                        <Section
                            hidden={section !== 'mail'}
                            title="Mail"
                            none={mailDomains.length === 0 ? 'No Mail domains yet. A Mail domain is a domain of yours that this Project sends e-mail from.' : undefined}
                            create={{
                                label: 'New Mail domain',
                                form: (done) => <MailDomainForm existing={mailDomains} onCreate={(input) => done(change((client) => client.createMailDomain(project.id, input)))} />,
                            }}
                        >
                            <ul className="resources">
                                {mailDomains.map((mail) => (
                                    <MailDomainCard
                                        key={mail.id}
                                        mail={mail}
                                        onVerify={() => change((client) => client.verifyMailDomain(project.id, mail.id))}
                                        onDelete={() => change((client) => client.deleteMailDomain(project.id, mail.id))}
                                    />
                                ))}
                            </ul>
                        </Section>
                    )}
                    {mailDomains !== undefined && section === 'mail' && (
                        <>
                            <MailSendingStatus projectId={project.id} />
                            <MailActivity projectId={project.id} />
                        </>
                    )}
                </div>
            </div>
        </SitesContext.Provider>
    );
}

/** The section the address names (`#services`), followed as it changes; a change starts at the top of the page. */
function useSection(): SectionId {
    const [section, setSection] = useState<SectionId>('overview');
    useEffect(() => {
        const read = () => setSection(sectionOf(window.location.hash));
        const changed = () => {
            read();
            window.scrollTo(0, 0);
        };
        read();
        window.addEventListener('hashchange', changed);
        return () => window.removeEventListener('hashchange', changed);
    }, []);
    return section;
}

/**
 * One section of the page, hidden while another is chosen: its heading, the button that opens the form for
 * a new Resource, and the Resources. The form is open by itself while there
 * is none yet, and closes once it has created one.
 */
function Section(props: {
    readonly hidden: boolean;
    readonly title: string;
    /** What to say while the Project has none of these; undefined when it has some. */
    readonly none?: string | undefined;
    readonly create?: {
        readonly label: string;
        /** `done` passes a change's result on and closes the form when nothing was refused. */
        readonly form: (done: (change: Promise<string | undefined>) => Promise<string | undefined>) => React.ReactNode;
    };
    readonly children: React.ReactNode;
}) {
    const { create } = props;
    // Undefined until the button was used: open then depends on whether there is anything yet.
    const [asked, setAsked] = useState<boolean | undefined>(undefined);
    const open = asked ?? props.none !== undefined;
    const done = async (change: Promise<string | undefined>) => {
        const refusal = await change;
        if (refusal === undefined) {
            setAsked(false);
        }
        return refusal;
    };
    return (
        <section hidden={props.hidden}>
            <div className="section-head">
                <h2>{props.title}</h2>
                {create !== undefined && (
                    <button type="button" className={open ? 'link' : undefined} aria-expanded={open} onClick={() => setAsked(!open)}>
                        {open ? 'Cancel' : create.label}
                    </button>
                )}
            </div>
            {props.none !== undefined && <p>{props.none}</p>}
            {create !== undefined && open && <div className="new-resource">{create.form(done)}</div>}
            {props.children}
        </section>
    );
}

/** Everything the Project has, one line each with its state; a kind's heading leads to its section. Last, deleting the Project. */
function Overview({
    hidden,
    loaded,
    defaultHostname,
    onDelete,
}: {
    readonly hidden: boolean;
    readonly loaded: Loaded;
    readonly defaultHostname: string | undefined;
    readonly onDelete: () => Promise<string | undefined>;
}) {
    const { project, databases, serverNames, services, jobs, functions, secrets, keys, buckets, domains, dnsZones, mailDomains, alerts } = loaded;
    const [refusal, setRefusal] = useState<string | undefined>(undefined);
    const firing = alertCounts(alerts?.alerts ?? []);
    const [deleting, setDeleting] = useState(false);
    const empty = [databases, services, jobs, functions, secrets, keys, buckets].every((list) => list.length === 0);
    return (
        <section className="overview" hidden={hidden}>
            {defaultHostname !== undefined && (
                <p>
                    <small>Served at</small>{' '}
                    <a href={`https://${defaultHostname}`} rel="noreferrer">
                        {defaultHostname}
                    </a>
                </p>
            )}
            {(alerts?.alerts.length ?? 0) > 0 && (
                <p className="notice firing">
                    <a href="#alerts">{alertsLabel(alerts?.alerts.length ?? 0)}</a> on this Project&apos;s Resources need you: {[...new Set(alerts?.alerts.map(resourceLabel))].join(', ')}.
                </p>
            )}
            {empty && (
                <p>
                    This Project is empty. Start with a <a href="#databases">Database</a>, a <a href="#services">Service</a> or a <a href="#buckets">Bucket</a>.
                </p>
            )}
            <Kind
                section="databases"
                title="Databases"
                rows={groupByServer(databases, serverNames).flatMap((server) =>
                    server.databases.map((database) => ({
                        id: database.id,
                        name: database.name,
                        state: database.state,
                        alerts: firing.get(`postgres_server/${server.id}`),
                        // The sizes are the server's: a shared server says so instead of showing them once per Database.
                        detail: server.databases.length === 1 ? `${versionLabel(database.postgresVersion)}, ${database.memoryMb} MB memory, ${database.storageGb} GB storage` : `on the Postgres server ${server.name} with ${server.databases.length - 1} more`,
                    })),
                )}
            />
            <Kind
                section="services"
                title="Services"
                rows={services.map((service) => ({
                    id: service.id,
                    name: service.name,
                    state: service.state,
                    alerts: firing.get(`service/${service.id}`),
                    detail: `${service.image}, ${service.replicas} ${service.replicas === 1 ? 'replica' : 'replicas'}${service.port === null ? ', a worker' : ''}`,
                }))}
            />
            <Kind section="jobs" title="Jobs" rows={jobs.map((job) => ({ id: job.id, name: job.name, state: job.state, alerts: firing.get(`job/${job.id}`), detail: scheduleLabel(job) }))} />
            <Kind
                section="functions"
                title="Functions"
                rows={functions.map((fn) => ({ id: fn.id, name: fn.name, detail: `${fn.memoryMb} MB, ${fn.cpuMs} ms CPU per request${fn.origins.length === 0 ? '' : `, ${fn.origins.length} ${fn.origins.length === 1 ? 'origin' : 'origins'}`}` }))}
            />
            <Kind section="secrets" title="Secrets" rows={secrets.map((secret) => ({ id: secret.id, name: secret.name, detail: `set ${new Date(secret.updatedAt).toLocaleDateString()}` }))} />
            <Kind section="keys" title="Keys" rows={keys.map((key) => ({ id: key.id, name: key.name, state: key.state, detail: `version ${key.version}` }))} />
            <Kind section="buckets" title="Buckets" rows={buckets.map((bucket) => ({ id: bucket.id, name: bucket.name, detail: `created ${new Date(bucket.createdAt).toLocaleDateString()}` }))} />
            <Kind
                section="domains"
                title="Domains"
                rows={domains.map((domain) => ({
                    id: domain.id,
                    name: domain.hostname,
                    detail: domain.kind === 'default' ? 'default' : domain.verification.state === 'pending' ? 'not verified yet' : 'verified',
                }))}
            />
            {dnsZones !== undefined && <Kind section="dns" title="DNS" rows={dnsZones.map((zone) => ({ id: zone.id, name: zone.domain, detail: zoneLabel(zone) }))} />}
            {mailDomains !== undefined && (
                <Kind section="mail" title="Mail" rows={mailDomains.map((mail) => ({ id: mail.id, name: mail.domain, detail: mailDomainLabel(mail) }))} />
            )}
            <h2>Delete this Project</h2>
            <p>
                <small>Deletes {project.name} with everything in it: its Databases and their data, Services, Jobs, Functions, Secrets, Keys, Buckets, Domains and Mail domains. This cannot be undone.{dnsZones !== undefined && dnsZones.length > 0 && ' Its domains under DNS come first: delete each of them there.'}</small>
            </p>
            {refusal !== undefined && <p role="alert">{refusal}</p>}
            <button
                type="button"
                className="link danger"
                disabled={deleting}
                onClick={() => {
                    if (window.confirm(`Delete the Project ${project.name} and everything in it? This cannot be undone.`)) {
                        setDeleting(true);
                        void onDelete().then((refused) => {
                            setRefusal(refused);
                            // Stays disabled once deleted: the page is leaving.
                            setDeleting(refused === undefined);
                        });
                    }
                }}
            >
                Delete Project
            </button>
        </section>
    );
}

/** One kind of Resource in the overview; nothing while the Project has none. */
function Kind(props: {
    readonly section: SectionId;
    readonly title: string;
    readonly rows: readonly { readonly id: string; readonly name: string; readonly state?: string; readonly alerts?: number | undefined; readonly detail: string }[];
}) {
    return props.rows.length === 0 ? null : (
        <>
            <h2>
                <a href={`#${props.section}`}>{props.title}</a>
            </h2>
            <ul className="projects">
                {props.rows.map((row) => (
                    <li key={row.id}>
                        <span>
                            <strong>{row.name}</strong>
                            <small>{row.detail}</small>
                        </span>
                        {row.alerts !== undefined && (
                            <a className="state firing" href="#alerts">
                                {alertsLabel(row.alerts)}
                            </a>
                        )}
                        {row.state !== undefined && <span className={`state ${row.state}`}>{row.state}</span>}
                    </li>
                ))}
            </ul>
        </>
    );
}

/**
 * A Postgres server (decision 189) with the Databases in it: its sizes, Home
 * site, resize and usage once, as they are the server's; each Database with
 * its state, its connection and its delete.
 */
function PostgresServerCard(props: {
    readonly name: string;
    /** Its Databases, at least one: a server is deleted with its last. */
    readonly databases: readonly DatabaseDetails[];
    readonly usage: ResourceUsage | undefined;
    readonly failedUpgrade: PostgresServer['failedUpgrade'];
    readonly onResize: (patch: { memoryMb?: number; storageGb?: number; tier?: PostgresTier; postgresVersion?: PostgresVersion }) => Promise<string | undefined>;
    readonly onDelete: (database: DatabaseDetails) => Promise<string | undefined>;
}) {
    const { name, databases, usage } = props;
    const [resizing, setResizing] = useState(false);
    const [upgrading, setUpgrading] = useState(false);
    // The server's sizes and Site, which each of its Databases shows the same.
    const sizes = databases[0];
    const [tier, setTier] = useState<PostgresTier>(sizes?.tier ?? 'production');
    if (sizes === undefined) {
        return null;
    }
    return (
        <li>
            <div className="resource-head">
                <span>
                    <strong>{name}</strong> <small>Postgres server</small>
                </span>
                <span className="actions">
                    <button
                        type="button"
                        className="link"
                        onClick={() => {
                            // The tier as the server has it now, not as it was when the card first rendered.
                            setTier(sizes.tier);
                            setResizing(!resizing);
                        }}
                    >
                        {resizing ? 'Cancel' : 'Resize'}
                    </button>
                    {upgradeChoices(sizes.postgresVersion).length > 0 && databases.every((database) => database.state === 'ready') && (
                        <button type="button" className="link" onClick={() => setUpgrading(!upgrading)}>
                            {upgrading ? 'Cancel' : 'Upgrade'}
                        </button>
                    )}
                </span>
            </div>
            <small>
                {versionLabel(sizes.postgresVersion)}, {sizes.memoryMb} MB memory, {sizes.storageGb} GB storage
                {sizes.autoGrow ? (sizes.maxStorageGb === null ? ', grows by itself' : `, grows by itself up to ${sizes.maxStorageGb} GB`) : ''}, {placementOf(sizes)} <SiteName id={sizes.homeSite} />
                {databases.length > 1 ? `; shared by its ${databases.length} Databases` : ''}
            </small>
            {resizing && (
                <SizesForm
                    memoryMb={String(sizes.memoryMb)}
                    storageGb={String(sizes.storageGb)}
                    submit="Resize"
                    resetOn={tier}
                    note="A new memory size restarts the instances one after the other; writes pause for seconds in every Database on the server. Storage only grows. Production adds a standby in another Site and starts backups; development removes the standby and stops backups."
                    onSubmit={async (wanted) => {
                        const patch = resizeOf(sizes, { ...wanted, tier });
                        if (typeof patch === 'string') {
                            return patch;
                        }
                        const refusal = await props.onResize(patch);
                        if (refusal === undefined) {
                            setResizing(false);
                        }
                        return refusal;
                    }}
                >
                    <TierField tier={tier} onChange={setTier} />
                </SizesForm>
            )}
            {props.failedUpgrade !== undefined && (
                <p role="alert">
                    The upgrade to Postgres {props.failedUpgrade.postgresVersion} on {new Date(props.failedUpgrade.at).toLocaleString()} failed; the server runs Postgres {sizes.postgresVersion} again, with its data as before.
                </p>
            )}
            {upgrading && (
                <UpgradeForm
                    name={name}
                    current={sizes.postgresVersion}
                    databases={databases.length}
                    onUpgrade={async (postgresVersion) => {
                        const refusal = await props.onResize({ postgresVersion });
                        if (refusal === undefined) {
                            setUpgrading(false);
                        }
                        return refusal;
                    }}
                />
            )}
            {usage !== undefined && <Usage usage={usage} />}
            <ul className="server-databases">
                {databases.map((database) => (
                    <DatabaseRow
                        key={database.id}
                        database={database}
                        storageBytes={databaseStorageOf(usage, database.id)}
                        server={databases.length === 1 ? name : undefined}
                        onDelete={() => props.onDelete(database)}
                    />
                ))}
            </ul>
        </li>
    );
}

/** One Database in its server's card: its state, its own size, how to reach it, and its delete. */
function DatabaseRow(props: {
    readonly database: DatabaseDetails;
    /** Its own data on the server (decision 206); null: not measured. */
    readonly storageBytes: number | null;
    /** Set when it is its server's last Database, which a delete removes with it. */
    readonly server: string | undefined;
    readonly onDelete: () => Promise<string | undefined>;
}) {
    const { database } = props;
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const { connection } = database;
    return (
        <li>
            <div className="resource-head">
                <span>
                    <small>Database</small> <strong>{database.name}</strong> <span className={`state ${database.state}`}>{database.state}</span>
                    {props.storageBytes !== null && (
                        <small className="database-storage" title="Its own data, as Postgres counts it. The server's storage also holds the WAL, Postgres's own databases and temporary files.">
                            {formatBytes(props.storageBytes)} stored
                        </small>
                    )}
                </span>
                <span className="actions">
                    <button
                        type="button"
                        className="link danger"
                        onClick={() => {
                            const server = props.server === undefined ? '' : ` It is the last on the Postgres server ${props.server}, which is deleted with it.`;
                            if (window.confirm(`Delete the Database ${database.name} and its data?${server} Its backups are kept for the retention time.`)) {
                                void props.onDelete().then(setProblem);
                            }
                        }}
                    >
                        Delete
                    </button>
                </span>
            </div>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <details>
                <summary>Connection</summary>
                <dl>
                    <dt>Host</dt>
                    <dd>
                        <code>{connection.host}</code>
                    </dd>
                    <dt>Port</dt>
                    <dd>
                        <code>{connection.port}</code>
                    </dd>
                    <dt>Database</dt>
                    <dd>
                        <code>{connection.database}</code>
                    </dd>
                    <dt>User</dt>
                    <dd>
                        <code>{connection.user}</code>
                    </dd>
                </dl>
                <small>
                    Reached from this Project's Services and Jobs only, which get the whole URL with the password as <code>{databaseUrlVariable(database.name)}</code>.
                </small>
            </details>
        </li>
    );
}

function DatabaseForm(props: {
    readonly existing: readonly DatabaseDetails[];
    readonly onCreate: (input: { name: string; memoryMb: number; storageGb: number; homeSite?: string; tier: PostgresTier; postgresVersion: PostgresVersion }) => Promise<string | undefined>;
}) {
    const [name, setName] = useState('');
    const [tier, setTier] = useState<PostgresTier>('production');
    const [postgresVersion, setPostgresVersion] = useState<PostgresVersion>(DEFAULT_POSTGRES_VERSION);
    // Empty: the default Site, until one is picked.
    const [picked, setPicked] = useState('');
    const homeSite = picked === '' ? defaultSiteOf(useSites()) : picked;
    return (
        <>
            <h3>New Database</h3>
            <SizesForm
                memoryMb="512"
                storageGb="10"
                submit="Create Database"
                resetOn={`${name} ${homeSite} ${tier} ${postgresVersion}`}
                onSubmit={async (sizes) => {
                    const trimmed = name.trim();
                    const found = trimmed === '' ? 'Enter a name.' : databaseNameProblem(trimmed, props.existing);
                    if (found !== undefined) {
                        return found;
                    }
                    const refusal = await props.onCreate({ name: trimmed, ...sizes, ...(homeSite === '' ? {} : { homeSite }), tier, postgresVersion });
                    if (refusal === undefined) {
                        setName('');
                    }
                    return refusal;
                }}
            >
                <label>
                    Name
                    <input value={name} placeholder="main" maxLength={63} onChange={(event) => setName(event.target.value)} />
                </label>
                <label>
                    Primary in
                    <select value={homeSite} onChange={(event) => setPicked(event.target.value)}>
                        {homeSite === '' ? <option value="">The default Site</option> : <SiteOptions current={homeSite} />}
                    </select>
                </label>
                <TierField tier={tier} onChange={setTier} />
                <label>
                    Postgres
                    <select value={postgresVersion} onChange={(event) => setPostgresVersion(VERSION_CHOICES.find((choice) => String(choice.version) === event.target.value)?.version ?? postgresVersion)}>
                        {VERSION_CHOICES.map((choice) => (
                            <option key={choice.version} value={choice.version}>
                                {choice.label}
                            </option>
                        ))}
                    </select>
                </label>
            </SizesForm>
        </>
    );
}

/** Upgrading a server to a newer Postgres major (decision 220): which one, and what it costs, before it starts. */
function UpgradeForm(props: { readonly name: string; readonly current: number; readonly databases: number; readonly onUpgrade: (version: PostgresVersion) => Promise<string | undefined> }) {
    const choices = upgradeChoices(props.current);
    const [version, setVersion] = useState<PostgresVersion | undefined>(choices.at(-1));
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    if (version === undefined) {
        return null;
    }
    return (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                const every = props.databases > 1 ? `all ${props.databases} Databases on ${props.name}` : props.name;
                if (!window.confirm(`Upgrade ${props.name} from Postgres ${props.current} to ${version}? ${every} will be down for minutes. There is no way back.`)) {
                    return;
                }
                setBusy(true);
                void props.onUpgrade(version).then((refusal) => {
                    setProblem(refusal);
                    setBusy(false);
                });
            }}
        >
            <label>
                To
                <select value={version} onChange={(event) => setVersion(choices.find((choice) => String(choice) === event.target.value) ?? version)}>
                    {choices.map((choice) => (
                        <option key={choice} value={choice}>
                            Postgres {choice}
                        </option>
                    ))}
                </select>
            </label>
            <small>
                Runs pg_upgrade: every Database on the server is down for minutes, and the standby is copied anew afterwards. There is no way back; a point in time before the upgrade can be restored from the old major's backups, into a new server on that major, for the backups' retention time. Run ANALYZE afterwards.
            </small>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <button type="submit" disabled={busy}>
                Upgrade
            </button>
        </form>
    );
}

/** A Postgres server's tier (decision 201): production or development. */
function TierField(props: { readonly tier: PostgresTier; readonly onChange: (tier: PostgresTier) => void }) {
    return (
        <label>
            Tier
            <select value={props.tier} onChange={(event) => props.onChange(TIER_CHOICES.find((choice) => choice.tier === event.target.value)?.tier ?? props.tier)}>
                {TIER_CHOICES.map((choice) => (
                    <option key={choice.tier} value={choice.tier}>
                        {choice.label}
                    </option>
                ))}
            </select>
        </label>
    );
}

/** A new Database on an existing Postgres server of the Project (decision 189): no sizes, those are the server's. */
function DatabaseOnServerForm(props: {
    readonly existing: readonly DatabaseDetails[];
    /** The servers' names by id, as the API names them: a server keeps its name when the Database it was named after is deleted. */
    readonly serverNames: ReadonlyMap<string, string>;
    readonly onCreate: (input: { name: string; server: string }) => Promise<string | undefined>;
}) {
    // A server from before (its Database named `app` inside, no postgresName) takes no second Database.
    const servers = groupByServer(
        props.existing.filter((database) => database.postgresName !== undefined),
        props.serverNames,
    );
    const [name, setName] = useState('');
    const [server, setServer] = useState(servers[0]?.name ?? '');
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    useEffect(() => setProblem(undefined), [name, server]);
    if (servers.length === 0) {
        return null;
    }
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const trimmed = name.trim();
        const found = trimmed === '' ? 'Enter a name.' : databaseNameProblem(trimmed, props.existing);
        if (found !== undefined) {
            setProblem(found);
            return;
        }
        setBusy(true);
        const refusal = await props.onCreate({ name: trimmed, server });
        setProblem(refusal);
        setBusy(false);
        if (refusal === undefined) {
            setName('');
        }
    };
    return (
        <>
            <h3>Or on an existing Postgres server</h3>
            <form onSubmit={(event) => void submit(event)}>
                <label>
                    Name
                    <input value={name} placeholder="auth" maxLength={51} onChange={(event) => setName(event.target.value)} />
                </label>
                <label>
                    Server
                    <select value={server} onChange={(event) => setServer(event.target.value)}>
                        {servers.map((candidate) => (
                            <option key={candidate.id} value={candidate.name}>
                                {candidate.name}
                            </option>
                        ))}
                    </select>
                </label>
                <button type="submit" disabled={busy}>
                    Create Database
                </button>
                <small>It shares the server's memory, storage and backups; only its own Services and Jobs reach it.</small>
                {problem !== undefined && <small role="alert">{problem}</small>}
            </form>
        </>
    );
}

/** Memory and storage fields with a button; `children` are further fields in front. Shows what `onSubmit` returns. */
function SizesForm(props: {
    readonly memoryMb: string;
    readonly storageGb: string;
    readonly submit: string;
    readonly note?: string;
    /** The further fields' values: a change of them takes the message away, as a change of the sizes does. */
    readonly resetOn?: string;
    readonly children?: React.ReactNode;
    readonly onSubmit: (sizes: { memoryMb: number; storageGb: number }) => Promise<string | undefined>;
}) {
    const [memoryMb, setMemoryMb] = useState(props.memoryMb);
    const [storageGb, setStorageGb] = useState(props.storageGb);
    const [problem, setProblem] = useState<string | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    // What was wrong is about what was typed then, not about what is typed now.
    useEffect(() => setProblem(undefined), [memoryMb, storageGb, props.resetOn]);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        const sizes = databaseSizes(memoryMb, storageGb);
        if (typeof sizes === 'string') {
            setProblem(sizes);
            return;
        }
        setBusy(true);
        setProblem(await props.onSubmit(sizes));
        setBusy(false);
    };
    return (
        <form onSubmit={(event) => void submit(event)}>
            {props.children}
            <label>
                Memory (MB)
                <input value={memoryMb} inputMode="numeric" onChange={(event) => setMemoryMb(event.target.value)} />
            </label>
            <label>
                Storage (GB)
                <input value={storageGb} inputMode="numeric" onChange={(event) => setStorageGb(event.target.value)} />
            </label>
            <button type="submit" disabled={busy}>
                {props.submit}
            </button>
            {props.note !== undefined && <small>{props.note}</small>}
            {problem !== undefined && <small role="alert">{problem}</small>}
        </form>
    );
}

/**
 * A Project as a Member without a role sees it (decision 139): only the
 * Databases they hold a grant on, and how to reach each at its level.
 */
function GrantedProject({
    project,
    granted,
    problem,
}: {
    readonly project: Project;
    readonly granted: readonly { readonly database: DatabaseDetails; readonly access: DatabaseAccess }[];
    readonly problem: string | undefined;
}) {
    return (
        <>
            <p>
                <a href="/">← Projects</a>
            </p>
            <h1>{project.name}</h1>
            {problem !== undefined && <p role="alert">{problem}</p>}
            <p className="notice">You have no role in this Project&apos;s Account: you see the Databases you were given access to, and nothing else of the Project.</p>
            <section>
                <h2>Databases</h2>
                {granted.length === 0 ? (
                    <p>None any more.</p>
                ) : (
                    <ul className="resources">
                        {granted.map(({ database, access }) => (
                            <li key={database.id}>
                                <h3>{database.name}</h3>
                                <p>
                                    Your access: <strong>{access}</strong>, and the levels below it.
                                </p>
                                <pre>
                                    <code>{`oup pg proxy ${database.name} --project ${project.name} --access ${access}`}</code>
                                </pre>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </>
    );
}
