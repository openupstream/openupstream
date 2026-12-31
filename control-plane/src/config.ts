/**
 * The control plane's settings, from its environment (control-plane/deploy).
 * Every problem is reported at once, before anything starts.
 */
import { COMPONENTS_PORT, DNS_LABEL, KEYS_PORT, MAIL_PORT, PLATFORM, projectNamespace } from '@openupstream/sdk';
import { BACKUP_ENDPOINT, CLUSTER_PREFIX } from './backups.js';
import { retentionInterval } from './cleanup.js';
import type { DnsHosting } from './dns/store.js';
import type { GarageConfig } from './garage.js';
import { type KeyEncryptionKey, parseKeyEncryptionKey } from './secrets/envelope.js';
import { type Result, err, ok } from './result.js';

export interface Config {
    readonly databaseUrl: string;
    readonly port: number;
    readonly internalPort: number;
    /** Where Prometheus reads the Site checks (src/metrics.ts). */
    readonly metricsPort: number;
    /** The key API's (decision 167), reachable from Project namespaces only. */
    readonly keysPort: number;
    /** Serves Functions' components to the runner (decision 216), reachable from its namespace only. */
    readonly componentsPort: number;
    /** The mail API's (decision 262), reachable from Project namespaces only. */
    readonly mailPort: number;
    readonly allowedCallers: ReadonlySet<string>;
    /** ServiceAccounts that may read Accounts and place or lift Holds: the billing service. None by default. */
    readonly billingCallers: ReadonlySet<string>;
    /** ServiceAccounts that may list the routing table: the Routes operator. */
    readonly routesCallers: ReadonlySet<string>;
    /** ServiceAccounts that may list Services: the Services operator. */
    readonly servicesCallers: ReadonlySet<string>;
    /** ServiceAccounts that may list Jobs: the Jobs operator. */
    readonly jobsCallers: ReadonlySet<string>;
    /** ServiceAccounts that may list Functions: the Functions operator. */
    readonly functionsCallers: ReadonlySet<string>;
    /** MAIL_CALLERS: who may lease Mail's deliveries and report on them (the sender). */
    readonly mailCallers: ReadonlySet<string>;
    /** ServiceAccounts that may list DNS zones and report on them: the DNS operator. */
    readonly dnsCallers: ReadonlySet<string>;
    /** MADAUTH_CALLERS: who may pass on madAuth's deleted users and revoked API keys (its sidecar). */
    readonly madauthCallers: ReadonlySet<string>;
    /** The Holds every new Account starts with, e.g. `payment-method`. None by default: no gate. */
    readonly newAccountHolds: readonly string[];
    readonly auth: {
        /** madAuth's public URL, the `iss` of its session tokens. */
        readonly issuer: string;
        /** madAuth inside the cluster: its JWKS and API key checks. */
        readonly madauthUrl: string;
        /** A JWKS document instead of madAuth's (tests). */
        readonly jwks?: string;
        /**
         * `oup`'s client ID in madAuth, registered with the device grant
         * (decision 87): its access tokens are accepted, and `GET /v1/login`
         * tells the CLI. Unset: the CLI cannot sign in, API keys still work.
         */
        readonly cliClientId?: string;
    };
    readonly backup: {
        readonly endpoint: string;
        readonly region: string;
        readonly bucket: string;
        /** This cluster's folder in the bucket, before every Database's (decision 149). */
        readonly prefix: string;
        readonly accessKeyId: string;
        readonly secretAccessKey: string;
        /** A Postgres interval, e.g. `7 days`. */
        readonly retention: string;
    };
    readonly garage: GarageConfig;
    /** Wraps every Project's data key (ARCHITECTURE.md, "Secrets"). */
    readonly kek: KeyEncryptionKey;
    /** Customer hostnames live under it, e.g. Buckets at `<bucket>.s3.<customerDomain>` (decision 68). */
    readonly customerDomain: string;
    /** Our own hostnames live under it (decision 67); like the customer domain, no Account may claim it. */
    readonly platformDomain: string;
    /** DNS hosting (decision 246); without DNS_NAMESERVERS the installation has no DNS zones. */
    readonly dnsHosting?: DnsHosting;
    readonly cleanupIntervalMs: number;
    /** The platform's Prometheus, where storage auto-grow reads volume usage (decision 111); without it, nothing grows by itself. */
    readonly prometheusUrl: string | undefined;
    /**
     * `dedicated`: each Database instance has a volume of its own size
     * (TopoLVM). `shared`: the volumes are directories of the node's disk
     * (a single node's local-path, decision 112), whose usage is the whole
     * disk's: then storage does not grow by itself, and the API takes a
     * Database's disk use from Postgres (decision 124).
     */
    readonly databaseVolumes: 'dedicated' | 'shared';
    /** SIGNUP, as madAuth has it (decision 86): `GET /v1/signup` tells the website (decision 215). */
    readonly signup: 'open' | 'closed';
    /**
     * WEBSITE_URL without a trailing slash: the website with the privacy
     * notice and the Impressum, which `GET /v1/legal` gives the dashboard
     * (decision 226); undefined: the dashboard links neither.
     */
    readonly websiteUrl?: string;
    /** The waitlist while sign-up is closed (decisions 86 and 215); undefined: not served. */
    readonly waitlist?: WaitlistConfig;
    /** How the control plane's own e-mails, the invitations (decision 142), go out; undefined: none, inviting is refused. */
    readonly mail?: MailConfig;
    /** MAIL_HOST_DOMAIN: the domain Mail's hosts and DKIM keys live under (decision 245), e.g. `oupmail.net`; undefined: the installation has no Mail. */
    readonly mailHostDomain?: string;
}

/** SES as `from` in `region`, with the send-only key in AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or the log (dev cluster, tests). */
export type MailConfig = { readonly kind: 'ses'; readonly from: string; readonly region: string } | { readonly kind: 'log' };

/**
 * MAIL: `ses` (with MAIL_FROM and SES_REGION) or `log`, the same settings
 * madAuth's sidecar takes; unset, the control plane sends no e-mail of its
 * own. Problems are added to `problems`.
 */
function mailFrom(env: Env, problems: string[]): MailConfig | undefined {
    switch (env['MAIL'] ?? '') {
        case '':
            return undefined;
        case 'log':
            return { kind: 'log' };
        case 'ses': {
            const from = env['MAIL_FROM'] ?? '';
            const region = env['SES_REGION'] ?? '';
            if (from === '' || region === '' || env['AWS_ACCESS_KEY_ID'] === undefined) {
                problems.push('MAIL=ses needs MAIL_FROM, SES_REGION and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY');
                return undefined;
            }
            return { kind: 'ses', from, region };
        }
        default:
            problems.push('MAIL must be ses, log or unset');
            return undefined;
    }
}

export interface WaitlistConfig {
    readonly port: number;
    /** The website, without a trailing slash: its pages have the form, the privacy notice and the Impressum. */
    readonly websiteUrl: string;
    /** How its e-mails go out: the control plane's MAIL. */
    readonly mail: MailConfig;
}

/** The ServiceAccounts the internal API answers by default. */
export const DEFAULT_ALLOWED_CALLERS = ['system:serviceaccount:openupstream-system:databases-operator'];
export const DEFAULT_ROUTES_CALLERS = ['system:serviceaccount:openupstream-system:routes-operator'];
export const DEFAULT_SERVICES_CALLERS = ['system:serviceaccount:openupstream-system:services-operator'];
export const DEFAULT_JOBS_CALLERS = ['system:serviceaccount:openupstream-system:jobs-operator'];
export const DEFAULT_FUNCTIONS_CALLERS = ['system:serviceaccount:openupstream-system:functions-operator'];
export const DEFAULT_MAIL_CALLERS = ['system:serviceaccount:openupstream-system:mail-sender'];
export const DEFAULT_DNS_CALLERS = ['system:serviceaccount:openupstream-system:dns-operator'];
/** madAuth's pod, whose sidecar passes on its events, runs in the platform Project's namespace (infra/madauth). */
export const DEFAULT_MADAUTH_CALLERS = [`system:serviceaccount:${projectNamespace(PLATFORM.project.id)}:madauth`];

type Env = Readonly<Record<string, string | undefined>>;

/** JSON.parse only throws; this answers. */
const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

const isJwks = (text: string): boolean => {
    const parsed = parseJson(text);
    return typeof parsed === 'object' && parsed !== null && 'keys' in parsed && Array.isArray(parsed.keys);
};

/** A comma-separated list, without empty entries. */
const list = (value: string | undefined): string[] => (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');

const port = (value: string | undefined, fallback: number): number | undefined => {
    const n = Number(value ?? fallback);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
};

export function configFrom(env: Env): Result<Config, string[]> {
    const problems: string[] = [];
    const required = (name: string): string => {
        const value = env[name];
        if (value === undefined || value === '') {
            problems.push(`${name} is not set`);
            return '';
        }
        return value;
    };
    const databaseUrl = required('DATABASE_URL');
    const issuer = required('AUTH_ISSUER');
    const madauthUrl = required('MADAUTH_URL');
    if (madauthUrl !== '' && !URL.canParse(madauthUrl)) {
        problems.push('MADAUTH_URL must be a URL');
    }
    const cliClientId = env['CLI_CLIENT_ID'] ?? '';
    const jwks = env['AUTH_JWKS'] ?? '';
    if (jwks !== '' && !isJwks(jwks)) {
        problems.push('AUTH_JWKS must be a JWKS document: {"keys": [...]}');
    }
    const bucket = required('BACKUP_BUCKET');
    const backupPrefix = required('BACKUP_PREFIX');
    if (backupPrefix !== '' && !CLUSTER_PREFIX.test(backupPrefix)) {
        problems.push('BACKUP_PREFIX must be lowercase letters, digits and dashes, e.g. 20261127-a1b2c3');
    }
    const accessKeyId = required('ACCESS_KEY_ID');
    const secretAccessKey = required('ACCESS_SECRET_KEY');
    const retention = retentionInterval(required('BACKUP_RETENTION'));
    if (retention === undefined && env['BACKUP_RETENTION']) {
        problems.push('BACKUP_RETENTION must be days, e.g. 30d');
    }
    const garageAdminUrl = required('GARAGE_ADMIN_URL');
    const garageS3Url = required('GARAGE_S3_URL');
    if ([garageAdminUrl, garageS3Url].some((url) => url !== '' && !URL.canParse(url))) {
        problems.push('GARAGE_ADMIN_URL and GARAGE_S3_URL must be URLs');
    }
    const garageAdminToken = required('GARAGE_ADMIN_TOKEN');
    const kekId = required('SECRETS_KEK_ID');
    const kekBase64 = required('SECRETS_KEK');
    const kek = kekId === '' || kekBase64 === '' ? undefined : parseKeyEncryptionKey(kekId, kekBase64);
    if (kek !== undefined && !kek.ok) {
        problems.push(`SECRETS_KEK: ${kek.error.kind === 'invalid-key' ? kek.error.message : kek.error.kind}`);
    }
    const domainName = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
    const customerDomain = required('CUSTOMER_DOMAIN');
    if (customerDomain !== '' && !domainName.test(customerDomain)) {
        problems.push('CUSTOMER_DOMAIN must be a domain name, e.g. openupstream.app');
    }
    const databaseVolumes = env['DATABASE_VOLUMES'] || 'dedicated';
    if (databaseVolumes !== 'dedicated' && databaseVolumes !== 'shared') {
        problems.push('DATABASE_VOLUMES must be dedicated or shared');
    }
    const platformDomain = required('PLATFORM_DOMAIN');
    if (platformDomain !== '' && !domainName.test(platformDomain)) {
        problems.push('PLATFORM_DOMAIN must be a domain name, e.g. console.openupstream.com');
    }
    const mailHostDomain = env['MAIL_HOST_DOMAIN'] ?? '';
    if (mailHostDomain !== '' && !domainName.test(mailHostDomain)) {
        problems.push('MAIL_HOST_DOMAIN must be a domain name, e.g. oupmail.net');
    }
    const dnsHosting = dnsHostingFrom(env, customerDomain, domainName, problems);
    const publicPort = port(env['PORT'], 8080);
    const internalPort = port(env['INTERNAL_PORT'], 8081);
    const metricsPort = port(env['METRICS_PORT'], 8083);
    const keysPort = port(env['KEYS_PORT'], KEYS_PORT);
    if (publicPort === undefined || internalPort === undefined || metricsPort === undefined || keysPort === undefined) {
        problems.push('PORT, INTERNAL_PORT, METRICS_PORT and KEYS_PORT must be port numbers');
    }
    const componentsPort = port(env['COMPONENTS_PORT'], COMPONENTS_PORT);
    const mailPort = port(env['MAIL_PORT'], MAIL_PORT);
    if (componentsPort === undefined || mailPort === undefined) {
        problems.push('COMPONENTS_PORT and MAIL_PORT must be port numbers');
    }
    const newAccountHolds = list(env['NEW_ACCOUNT_HOLDS']);
    if (!newAccountHolds.every((reason) => DNS_LABEL.test(reason))) {
        problems.push('NEW_ACCOUNT_HOLDS must be reasons that are DNS labels, e.g. payment-method');
    }
    const cleanupSeconds = Number(env['CLEANUP_INTERVAL_SECONDS'] ?? 30);
    if (!Number.isFinite(cleanupSeconds) || cleanupSeconds < 1) {
        problems.push('CLEANUP_INTERVAL_SECONDS must be a number of seconds, at least 1');
    }
    const mail = mailFrom(env, problems);
    const signup = env['SIGNUP'] ?? 'open';
    if (signup !== 'open' && signup !== 'closed') {
        problems.push('SIGNUP must be open or closed');
    }
    const waitlist = signup === 'closed' ? waitlistFrom(env, mail, problems) : undefined;
    // With SIGNUP=closed the waitlist checks it and says why it needs it.
    const websiteUrl = websiteUrlFrom(env['WEBSITE_URL']);
    if (signup !== 'closed' && env['WEBSITE_URL'] && websiteUrl === undefined) {
        problems.push('WEBSITE_URL must be the http(s) URL of the website, e.g. https://openupstream.com');
    }
    if (
        problems.length > 0 ||
        retention === undefined ||
        publicPort === undefined ||
        internalPort === undefined ||
        metricsPort === undefined ||
        keysPort === undefined ||
        componentsPort === undefined ||
        mailPort === undefined ||
        kek === undefined ||
        !kek.ok
    ) {
        return err(problems);
    }
    return ok({
        databaseUrl,
        port: publicPort,
        internalPort,
        metricsPort,
        keysPort,
        componentsPort,
        mailPort,
        allowedCallers: new Set(list(env['ALLOWED_CALLERS'] ?? DEFAULT_ALLOWED_CALLERS.join(','))),
        billingCallers: new Set(list(env['BILLING_CALLERS'])),
        routesCallers: new Set(list(env['ROUTES_CALLERS'] ?? DEFAULT_ROUTES_CALLERS.join(','))),
        servicesCallers: new Set(list(env['SERVICES_CALLERS'] ?? DEFAULT_SERVICES_CALLERS.join(','))),
        jobsCallers: new Set(list(env['JOBS_CALLERS'] ?? DEFAULT_JOBS_CALLERS.join(','))),
        functionsCallers: new Set(list(env['FUNCTIONS_CALLERS'] ?? DEFAULT_FUNCTIONS_CALLERS.join(','))),
        mailCallers: new Set(list(env['MAIL_CALLERS'] ?? DEFAULT_MAIL_CALLERS.join(','))),
        dnsCallers: new Set(list(env['DNS_CALLERS'] ?? DEFAULT_DNS_CALLERS.join(','))),
        madauthCallers: new Set(list(env['MADAUTH_CALLERS'] ?? DEFAULT_MADAUTH_CALLERS.join(','))),
        newAccountHolds,
        auth: { issuer, madauthUrl, ...(jwks === '' ? {} : { jwks }), ...(cliClientId === '' ? {} : { cliClientId }) },
        backup: {
            endpoint: env['BACKUP_ENDPOINT'] ?? BACKUP_ENDPOINT,
            region: env['BACKUP_REGION'] ?? 'nbg1',
            bucket,
            prefix: backupPrefix,
            accessKeyId,
            secretAccessKey,
            retention,
        },
        garage: { adminUrl: garageAdminUrl, adminToken: garageAdminToken, s3Url: garageS3Url },
        kek: kek.value,
        customerDomain,
        platformDomain,
        ...(dnsHosting === undefined ? {} : { dnsHosting }),
        cleanupIntervalMs: cleanupSeconds * 1000,
        prometheusUrl: env['PROMETHEUS_URL'] || undefined,
        databaseVolumes: databaseVolumes === 'shared' ? 'shared' : 'dedicated',
        signup: signup === 'closed' ? 'closed' : 'open',
        ...(websiteUrl === undefined ? {} : { websiteUrl }),
        ...(waitlist === undefined ? {} : { waitlist }),
        ...(mail === undefined ? {} : { mail }),
        ...(mailHostDomain === '' ? {} : { mailHostDomain }),
    });
}

/** DNS hosting's settings; off without DNS_NAMESERVERS. Problems are added to `problems`. */
function dnsHostingFrom(env: Env, customerDomain: string, domainName: RegExp, problems: string[]): DnsHosting | undefined {
    const nameservers = list(env['DNS_NAMESERVERS']);
    if (nameservers.length === 0) {
        return undefined;
    }
    if (nameservers.length !== 2 || nameservers[0] === nameservers[1] || !nameservers.every((name) => domainName.test(name))) {
        problems.push('DNS_NAMESERVERS must be two different hostnames, e.g. ns1.oupdns.net,ns2.oupdns.eu');
    }
    const count = (name: string, fallback: number, max: number): number => {
        const value = Number(env[name] || fallback);
        if (!Number.isInteger(value) || value < 1 || value > max) {
            problems.push(`${name} must be a whole number from 1 to ${max}`);
        }
        return value;
    };
    return { nameservers, zonesPerAccount: count('DNS_ZONES_PER_ACCOUNT', 10, 10_000), recordsPerZone: count('DNS_RECORDS_PER_ZONE', 1_000, 5_000), ingress: `ingress.${customerDomain}` };
}

/** An http(s) URL without its trailing slashes, or undefined when it is none. */
function websiteUrlFrom(value: string | undefined): string | undefined {
    const url = (value ?? '').replace(/\/+$/, '');
    return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) ? url : undefined;
}

/**
 * SIGNUP=closed turns the waitlist on. It then needs WEBSITE_URL, the
 * website whose pages have its form, privacy notice and Impressum, and
 * MAIL, as double opt-in sends an e-mail. Problems are added to `problems`.
 */
function waitlistFrom(env: Env, mail: MailConfig | undefined, problems: string[]): WaitlistConfig | undefined {
    const before = problems.length;
    const websiteUrl = websiteUrlFrom(env['WEBSITE_URL']) ?? '';
    if (websiteUrl === '') {
        problems.push('SIGNUP=closed needs WEBSITE_URL, the http(s) URL of the website with the waitlist form, e.g. https://openupstream.com');
    }
    const waitlistPort = port(env['WAITLIST_PORT'], 8082);
    if (waitlistPort === undefined) {
        problems.push('WAITLIST_PORT must be a port number');
    }
    if (mail === undefined) {
        problems.push('SIGNUP=closed needs MAIL (ses or log): the waitlist sends an e-mail to confirm each address');
    }
    return problems.length > before || mail === undefined || waitlistPort === undefined ? undefined : { port: waitlistPort, websiteUrl, mail };
}
