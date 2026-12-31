/**
 * Entry point of the operators' container (operators/deploy). OPERATOR picks
 * which one this process runs, each as its own Deployment with its own
 * ServiceAccount, so each has only the rights it needs.
 *
 * Environment:
 * - OPERATOR: `databases` (default), `routes`, `services`, `jobs`,
 *   `functions` or `dns`
 * - CONTROL_PLANE_URL: the control plane's internal API, e.g.
 *   http://control-plane.project-<id>.svc:8081
 * - TOKEN_PATH: the projected ServiceAccount token for the control plane's
 *   audience
 * - INTERVAL_SECONDS: time between passes, default 30
 * - for `databases`: DATABASE_CONFIG_PATH, a DatabaseConfig as JSON (a
 *   ConfigMap), and BACKUP_CREDENTIALS, `<namespace>/<name>` of the backup
 *   credentials Secret; for Projects' database tunnels (decision 126) both
 *   FORWARDER_IMAGE, this image pinned by digest, and TUNNEL_AUTH_URL, the
 *   control plane's tunnel check. Without them no tunnel is applied
 * - for `routes`: CLUSTER_ISSUER, the ClusterIssuer of custom domains'
 *   certificates
 * - for `dns`: DNS_NAMESERVERS, the installation's two nameserver names, and
 *   BUNNY_API_KEY, a bunny.net key that may manage DNS zones
 */
import { readFile } from 'node:fs/promises';
import { KubeConfig } from '@kubernetes/client-node';
import { INTERNAL_DATABASES_PATH, INTERNAL_DNS_ZONES_PATH, INTERNAL_FUNCTIONS_PATH, INTERNAL_JOBS_PATH, INTERNAL_SERVICES_PATH } from '@openupstream/sdk';
import { controlPlaneDnsReports, controlPlaneDnsZones, controlPlaneFunctions, controlPlaneJobs, controlPlaneRoutings, controlPlaneRows, controlPlaneServices, controlPlaneWatch } from './control-plane.js';
import { type PassLog, databasesPass, runPasses, wakeup } from './databases/loop.js';
import { databaseConfigProblem, type DatabaseConfig } from './databases/manifests.js';
import { runGuard } from './databases/pause.js';
import { bunnyProvider } from './dns/bunny.js';
import { dnsPass, parseNameservers } from './dns/loop.js';
import { followRows } from './follow.js';
import { functionsPass } from './functions/loop.js';
import { jobsPass } from './jobs/loop.js';
import { kubeFrom } from './kube.js';
import { nodesFor } from './nodes.js';
import { routesPass } from './routes/loop.js';
import { servicesPass } from './services/loop.js';

const log = (entry: Record<string, unknown>): void =>
    console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const required = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === '') {
        log({ msg: `${name} is not set` });
        process.exit(1);
    }
    return value;
};

const operator = process.env['OPERATOR'] ?? 'databases';
if (operator !== 'databases' && operator !== 'routes' && operator !== 'services' && operator !== 'jobs' && operator !== 'functions' && operator !== 'dns') {
    log({ msg: 'OPERATOR must be databases, routes, services, jobs, functions or dns', operator });
    process.exit(1);
}
const controlPlaneUrl = required('CONTROL_PLANE_URL');
const tokenPath = required('TOKEN_PATH');
const intervalSeconds = Number(process.env['INTERVAL_SECONDS'] ?? 30);
if (!Number.isFinite(intervalSeconds) || intervalSeconds < 1) {
    log({ msg: 'INTERVAL_SECONDS must be a number of seconds, at least 1' });
    process.exit(1);
}
const intervalMs = intervalSeconds * 1000;

const kubeConfig = new KubeConfig();
kubeConfig.loadFromDefault();
const kube = kubeFrom(kubeConfig);
const token = () => readFile(tokenPath, 'utf8');
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
const wait = wakeup();

const databases = async (): Promise<() => Promise<PassLog>> => {
    const [credentialsNamespace, credentialsName] = required('BACKUP_CREDENTIALS').split('/');
    if (credentialsNamespace === undefined || credentialsName === undefined) {
        log({ msg: 'BACKUP_CREDENTIALS must be <namespace>/<name>' });
        process.exit(1);
    }
    const config: DatabaseConfig = JSON.parse(await readFile(required('DATABASE_CONFIG_PATH'), 'utf8'));
    const problem = databaseConfigProblem(config);
    if (problem !== undefined) {
        log({ msg: `database-config.json: ${problem}` });
        process.exit(1);
    }
    const fetchRows = controlPlaneRows(controlPlaneUrl, token);
    const [forwarderImage, authUrl] = [process.env['FORWARDER_IMAGE'] ?? '', process.env['TUNNEL_AUTH_URL'] ?? ''];
    if ((forwarderImage === '') !== (authUrl === '')) {
        log({ msg: 'FORWARDER_IMAGE and TUNNEL_AUTH_URL go together' });
        process.exit(1);
    }
    const tunnel = forwarderImage === '' ? undefined : { forwarderImage, authUrl };
    if (tunnel === undefined) {
        log({ msg: 'no FORWARDER_IMAGE: Projects get no database tunnel' });
    }
    return () =>
        databasesPass(fetchRows, kube, config, {
            backupCredentials: { namespace: credentialsNamespace, name: credentialsName },
            ...(tunnel === undefined ? {} : { tunnel }),
        });
};
const routes = (): (() => Promise<PassLog>) => {
    const settings = { clusterIssuer: required('CLUSTER_ISSUER') };
    const fetchRoutings = controlPlaneRoutings(controlPlaneUrl, token);
    return () => routesPass(fetchRoutings, kube, settings);
};

const services = (): (() => Promise<PassLog>) => {
    const fetchServices = controlPlaneServices(controlPlaneUrl, token);
    const listNodes = nodesFor(kubeConfig, wait.wake, log, stop.signal);
    return () => servicesPass(fetchServices, listNodes, kube);
};

const jobs = (): (() => Promise<PassLog>) => {
    const fetchJobs = controlPlaneJobs(controlPlaneUrl, token);
    const listNodes = nodesFor(kubeConfig, wait.wake, log, stop.signal);
    return () => jobsPass(fetchJobs, listNodes, kube);
};

const functions = (): (() => Promise<PassLog>) => {
    const fetchFunctions = controlPlaneFunctions(controlPlaneUrl, token);
    const listNodes = nodesFor(kubeConfig, wait.wake, log, stop.signal);
    return () => functionsPass(fetchFunctions, listNodes, kube);
};

const dns = (): (() => Promise<PassLog>) => {
    const nameservers = parseNameservers(required('DNS_NAMESERVERS'));
    if (nameservers === undefined) {
        log({ msg: 'DNS_NAMESERVERS must be two host names, separated by a comma' });
        process.exit(1);
    }
    const provider = bunnyProvider({ apiKey: required('BUNNY_API_KEY') });
    const fetchZones = controlPlaneDnsZones(controlPlaneUrl, token);
    const reports = controlPlaneDnsReports(controlPlaneUrl, token);
    return () => dnsPass(fetchZones, provider, reports, nameservers);
};

const passes = { databases, routes, services, jobs, functions, dns } as const;
const pass = await passes[operator]();
log({ msg: `${operator} operator started`, controlPlaneUrl, intervalMs });
// Next to the Databases pass: Poolers are paused while a primary restarts (decision 152).
const guard = operator === 'databases' ? runGuard(kube, log, stop.signal) : Promise.resolve();
// A deploy waits for the Services operator, a pre-deploy run for the Jobs operator, and a Service's or Job's role in a
// Database for the Databases operator: all three are woken by a change (decision 178), and so is the Functions
// operator, so a changed Function reaches the runner within seconds, and the DNS operator, so a record is served as soon.
const followed = {
    databases: INTERNAL_DATABASES_PATH,
    services: INTERNAL_SERVICES_PATH,
    jobs: INTERNAL_JOBS_PATH,
    functions: INTERNAL_FUNCTIONS_PATH,
    dns: INTERNAL_DNS_ZONES_PATH,
} as const;
const follower =
    operator !== 'routes'
        ? followRows(controlPlaneWatch(controlPlaneUrl, followed[operator], token), wait.wake, log, stop.signal)
        : Promise.resolve();
await Promise.all([runPasses(pass, intervalMs, log, stop.signal, wait), guard, follower]);
