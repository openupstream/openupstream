/**
 * The public API (ARCHITECTURE.md, "Control plane"): the caller's Accounts,
 * and the Projects, Databases, Buckets, Services, Jobs, Domains, routing table and Secrets in them. Every route under /v1 except the
 * health check needs a madAuth session token or API key (./auth.ts), or an
 * Account token (accounts/tokens.ts, decision 144); an API key needs
 * `openupstream:read` for GET and `openupstream:write` for anything else. Another Account's Project answers 404, like one that does
 * not exist.
 */
import {
    ACCOUNT_TOKEN_MAX_DAYS,
    ACCOUNT_TOKEN_PREFIX,
    ACCOUNT_TOKEN_MAX_TRUST_RULES,
    CI_ISSUERS,
    type TrustRule,
    ACCOUNT_TOKEN_ROLES,
    ACCOUNT_TOKEN_MAX_SOURCE_RANGES,
    API_KEY_SCOPES,
    BUCKET_NAME,
    DEFINITION_DATABASE_ACCESS,
    ENVIRONMENT_LIMITS,
    FUNCTION_COMPONENT_DIGEST,
    FUNCTION_LIMITS,
    MAX_NAMED_DATABASES,
    MAX_NAME_WITH_OWN_ROLE,
    type DefinitionDatabaseAccess,
    RESERVED_ENVIRONMENT_PREFIX,
    databaseEnvNames,
    KEY_ACCESS,
    KEY_CALL_LIMITS,
    SITE_ID,
    type Site,
    DATABASE_ACCESS_LEVELS,
    MEMBER_ROLES,
    INVITATION_LIMITS,
    type Invitation,
    DATABASE_MIN_MEMORY_MB,
    DEFAULT_POSTGRES_TIER,
    POSTGRES_TIERS,
    POSTGRES_VERSIONS,
    type PostgresVersion,
    isPostgresVersion,
    DATABASE_NAME_MAX_LENGTH,
    DEFAULT_BOUNCE_LABEL,
    DNS_LABEL,
    RESERVED_SERVICE_NAMES,
    RESERVED_SERVICE_NAME_PREFIXES,
    isReservedServiceName,
    postgresNameFor,
    HOSTNAME,
    MAIL_EVENT_TYPES,
    MAIL_LIMITS,
    DNS_RECORD_TYPES,
    type DnsRecordInput,
    type DnsZone,
    MAX_ZONE_FILE_LENGTH,
    JOB_LIMITS,
    CPU_BURSTS,
    DEFAULT_CPU_BURST,
    SERVICE_ROLLOUTS,
    DEFAULT_SERVICE_ROLLOUT,
    PLATFORM,
    LOG_LIMITS,
    PATH_PREFIX,
    SECRET_NAME,
    SECRET_VALUE_MAX_BYTES,
    SECRETS_MAX_PER_PROJECT,
    SERVICE_LIMITS,
    SERVICE_ID_LABEL,
    TUNNEL_PATH,
    UUID,
    type Bucket,
    type BucketDetails,
    type ProjectAlerts,
    type ResourceEvent,
    type Member,
    type Database,
    type PostgresServer,
    type PostgresServerDetails,
    type DatabaseAccess,
    type DatabaseDetails,
    type DatabaseProxy,
    type DatabaseState,
    type Job,
    type JobDetails,
    type JobRow,
    type JobRun,
    type JobState,
    type KeyEncryptionKeyCopy,
    type PlatformReport,
    type Project,
    JOB_ID_LABEL,
    type RegistryAuth,
    type RouteInput,
    type Service,
    type ServiceDetails,
    type ServiceRow,
    type ServiceState,
    clusterName,
    databaseConnection,
    databaseReadConnection,
    jobObjectName,
    jobSpecVersion,
    projectNamespace,
    serviceObjectName,
    serviceSpecVersion,
    tunnelHostname,
    tunnelPath,
    tunnelTargetOf,
} from '@openupstream/sdk';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { stream } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import type pg from 'pg';
import { z } from 'zod';
import { createAccount, getAccount, holdsOf, listAccounts } from '../accounts/store.js';
import {
    INVITATION_TOKEN,
    acceptInvitation,
    createInvitation,
    declineInvitation,
    forgetInvitation,
    generateInvitationToken,
    invitationTokenHash,
    listInvitations,
    resendInvitation,
    restoreInvitation,
    revokeInvitation,
    viewInvitation,
} from '../accounts/invitations.js';
import { invitationLink, invitationMessage } from '../accounts/invitation-mail.js';
import type { Message } from '../mail.js';
import {
    createAccountToken,
    listAccountTokens,
    normalizedRanges,
    removeTokenGrant,
    revokeAccountToken,
    rollAccountToken,
    setTokenGrant,
    tokenBySecret,
    exchangeForSecret,
    tokenGrantsOf,
    updateAccountToken,
} from '../accounts/tokens.js';
import { type CiTokenDeps, describeClaims, normalizedRule, verifyCiToken } from '../accounts/trust.js';
import { type CallerGrant, changeRole, grantsOf, listMembers, memberOf, removeGrant, removeMember, setGrant } from '../accounts/members.js';
import { type BucketRecord, createBucket, deleteBucket, getBucket, listBuckets } from '../buckets/store.js';
import {
    type CreateFunctionError,
    type FunctionChanges,
    type OriginError,
    type UpdateFunctionError,
    createFunction,
    deleteFunction,
    functionsNaming,
    getFunction,
    listFunctions,
    storeComponent,
    updateFunction,
    wasmKind,
} from '../functions/store.js';
import { GiB, MiB, databaseMemoryRoom, roomForGrowth, roomForNew, roomForStandby } from '../databases/capacity.js';
import { type Archive, type SourceVersions, archiveAt, checkRestore, restoreCheckMessage } from '../databases/restore.js';
import { forgetDroppedRoles, roleFor, roleSecretManifest } from '../databases/roles.js';
import { sealBootstrapOwnerPassword, sealNewAppPassword } from '../databases/credentials.js';
import { type RestoreSourceRecord, addDatabase, createDatabase, deleteDatabase, getDatabase, getRestoreSource, listDatabases, updateServer, upgradeServer } from '../databases/store.js';
import { databasesAt, deleteServer, getRestoreSourceServer, getServer, listServers, postgresNames, restoreServer } from '../databases/servers.js';
import type { DelegationLookup, DsLookup } from '../dns/delegation.js';
import { type SigningError, startSigning, stopSigning } from '../dns/signing.js';
import {
    type DnsHosting,
    type RecordError,
    createRecord,
    createZone,
    deleteRecord,
    deleteZone,
    exportZone,
    getZone,
    importZone,
    listRecords,
    listZones,
    releaseZone,
    setZoneLimit,
    updateRecord,
    verifyZone,
} from '../dns/store.js';
import type { TxtLookup } from '../domains/dns.js';
import { createCustomDomain, defaultHostname, deleteDomain, getDomain, isReserved, listDomains, pointDomain, verifyDomain } from '../domains/store.js';
import { GARAGE_REGION, type ObjectStorage } from '../garage.js';
import { type JobChanges, createJob, deleteJob, getJob, jobRegistryAuthName, listJobRows, listJobs, sealedJobRegistryAuth, updateJob, wantedJobVersion } from '../jobs/store.js';
import { byNewest, isRunOf, runManifest, runOf } from '../jobs/runs.js';
import { isTimeZone, scheduleError } from '../jobs/schedule.js';
import { type ClusterStatus, type ControlPlaneKube, jobStateOf, serviceStateOf, stateOf } from '../kube.js';
import { capacityReport, measureCapacity } from '../capacity-report.js';
import { PLATFORM_COMPONENTS, componentPods, instancePods, platformComponent, platformDatabase } from '../platform-report.js';
import { type LogFilter, openLogStream, siteOf } from '../logs/stream.js';
import { FUNCTION_RUNNER_NAMESPACE, FUNCTION_RUNNER_SELECTOR, functionLogFilter } from '../functions/logs.js';
import { type ReadSites, type Sites, chooseSite, described, nodesReport, siteReader } from '../sites.js';
import { MAX_DESCRIPTION_LENGTH, setSiteDescription, siteDescriptions } from '../site-descriptions.js';
import type { PrometheusAlerts, PrometheusQuery } from '../prometheus.js';
import { customerAlerts, resourceKey } from '../alerts/live.js';
import { eventSummary, listEvents } from '../events/store.js';
import { measure, projectPods, projectUsage, usageOf } from '../usage/live.js';
import { type RegistryDeps, type ResolveError, parseImageReference, resolveDigest } from '../registry.js';
import { createProject, deleteProject, getProject, listAllProjects, listProjects } from '../projects/store.js';
import { type Result, err, ok } from '../result.js';
import { createRoute, deleteRoute, listRoutes } from '../routes/store.js';
import type { KeyEncryptionKey } from '../secrets/envelope.js';
import { confirmKekSaved, isKekSha256, kekSha256, kekTask, kekText } from '../secrets/kek-task.js';
import { syncProjectSecrets } from '../secrets/render.js';
import { preDeployPass } from '../services/pre-deploy.js';
import { type Definition, syncDefinitionRoles } from '../databases/definition-roles.js';
import { type EnvironmentInput, environmentProblem } from '../environment/rules.js';
import { whileNaming } from '../environment/lock.js';
import { deleteSecret, listSecrets, namedSecretsBytes, openProjectValue, putSecret, sealProjectValue, unknownSecrets } from '../secrets/store.js';
import { type MailDns, lookUpRecords, mailHostReport } from '../mail/check.js';
import { type MailBudget, declaredBytes, mailBudget, readWithin } from '../mail/budget.js';
import { deleteMailSuppression, listMailEvents, listMailSuppressions } from '../mail/events.js';
import { deleteMailGrant, putMailGrant } from '../mail/grants.js';
import { dkimPublicKeys } from '../mail/keys.js';
import { sendMessage } from '../mail/send.js';
import { changeMailAccount, listMailAccounts, mailSending } from '../mail/standing.js';
import { createMailDomain, deleteMailDomain, getMailDomain, listMailDomains, mailDomainForCheck, recordCheck } from '../mail/store.js';
import { deleteMailWebhook, getMailWebhook, putMailWebhook, rotateMailWebhookSecret } from '../mail/webhooks.js';
import { listKeyCalls } from '../keys/calls.js';
import { createKey, deleteKeyGrant, getKey, listKeys, putKeyGrant, restoreKey, rotateKey, scheduleKeyDeletion } from '../keys/store.js';
import {
    type ServiceChanges,
    createService,
    deleteService,
    getService,
    listServiceRows,
    listServices,
    registryAuthName,
    sealedRegistryAuth,
    updateService,
    type StoredDatabase,
} from '../services/store.js';
import { ADMIN_ROLE, type AccountTokenIdentity, type AuthError, type Authenticate, type Caller, type Identity, accountsOf } from './auth.js';

export interface ApiDeps {
    readonly pool: pg.Pool;
    readonly authenticate: Authenticate;
    readonly kube: ControlPlaneKube;
    readonly storage: ObjectStorage;
    /** Wraps the Projects' data keys; Secrets are encrypted with those. */
    readonly kek: KeyEncryptionKey;
    /** Where Services' images are resolved to digests (decision 92). */
    readonly registry: RegistryDeps;
    /** Where Buckets are reached: `<bucket>.s3.<customerDomain>` (decision 68). */
    readonly customerDomain: string;
    /** Our own hostnames (decision 67); neither it nor the customer domain can be claimed as a custom domain. */
    readonly platformDomain: string;
    /** Whether madAuth lets anyone sign up (SIGNUP, decision 86), for the website's `GET /v1/signup` (decision 215); `open` when not given. */
    readonly signup?: 'open' | 'closed';
    /** The platform's Prometheus, for what Resources use now (decision 124); without it nothing is measured. */
    readonly prometheus?: PrometheusQuery;
    /** The platform's Prometheus's alerts, for the customer alerts (decision 199); without it none are shown. */
    readonly prometheusAlerts?: PrometheusAlerts;
    /** How to read a Database's disk use (config.ts, `databaseVolumes`); `dedicated` when not given. */
    readonly databaseVolumes?: 'dedicated' | 'shared';
    /** Where custom domains' TXT ownership proofs are looked up. */
    readonly lookupTxt: TxtLookup;
    /** Mail (decision 240): the domain its hosts live under and how records are looked up; undefined: the installation has none, and its routes answer 503. */
    readonly mail?: { readonly hostDomain: string; readonly dns: MailDns; /** Shared with the mail API; one of its own when absent. */ readonly budget?: MailBudget };
    /** DNS hosting (decision 246): its settings and where delegations are looked up; without it the API refuses DNS zones. */
    readonly dns?: { readonly hosting: DnsHosting; readonly lookupDelegation: DelegationLookup; readonly lookupDs: DsLookup };
    /** Where `oup login` signs in (decision 87); without it, `GET /v1/login` answers 404. */
    readonly cliLogin?: { readonly issuer: string; readonly clientId: string };
    /** The website with the privacy notice and the Impressum (WEBSITE_URL, no trailing slash), for `GET /v1/legal` (decision 226). */
    readonly websiteUrl?: string;
    /**
     * The dashboard (decision 120): its browser sends no header but madAuth's
     * session cookie, which this checks. Without it the API reads no cookie.
     */
    readonly cookieSessions?: Authenticate;
    /** The Holds every new Account starts with (ARCHITECTURE.md, decision 78). */
    readonly newAccountHolds?: readonly string[];
    /** How often a followed log stream lists the pods again, and how long it lasts at most (default LOG_LIMITS). */
    readonly logStream?: { readonly pollMs: number; readonly maxMs: number };
    /** The compute Sites (ADR-0007); read from `kube`'s nodes, cached, when not given. */
    readonly sites?: ReadSites;
    readonly log?: (entry: Record<string, unknown>) => void;
    /**
     * Sends the control plane's own e-mails, the invitations (decision 142),
     * through SES or to the log (MAIL); undefined: none configured, and
     * inviting answers 503.
     */
    readonly sendMail?: (to: string, message: Message) => Promise<Result<void, string>>;
    /**
     * The CI issuers' keys and GitHub's owner lookup, for trust rules
     * (decision 234); undefined: none, and tokens with trust rules and the
     * exchange answer 503.
     */
    readonly ciTokens?: CiTokenDeps;
}

/** `?tail=&follow=` of the log stream. */
const logQuery = z.strictObject({
    tail: z.string().regex(/^\d{1,5}$/, 'a whole number').transform(Number).pipe(z.number().max(LOG_LIMITS.maxTailLines)).optional(),
    follow: z.enum(['true', 'false']).optional(),
});

/** madAuth's session cookie: the session token, HttpOnly, for the platform's host alone. */
export const SESSION_COOKIE = 'madauth_session';

/** Set by the Kubernetes Job controller on a run's pods: the run's name. */
const RUN_POD_LABEL = 'batch.kubernetes.io/job-name';

/** How often a followed log stream lists the pods again: new replicas show within this long. */
const LOG_POLL_MS = 5_000;


/** Checked against the compute Sites once parsed (siteFor). */
const siteId = z.string().regex(SITE_ID, 'a Site id, as GET /v1/sites lists them');
/** A Site's description: trimmed, at most MAX_DESCRIPTION_LENGTH characters; empty or null removes it. */
const kekConfirmInput = z.object({ sha256: z.string().max(200) });

const siteDescriptionInput = z.object({
    description: z
        .string()
        .trim()
        .max(MAX_DESCRIPTION_LENGTH, `at most ${MAX_DESCRIPTION_LENGTH} characters`)
        .regex(/^[^\p{Cc}]*$/u, 'no control characters')
        .nullable(),
});

const accountInput = z.strictObject({
    name: z.string().trim().min(1).max(200),
});

const memberPatch = z.strictObject({ role: z.enum(MEMBER_ROLES).nullable() });
const grantInput = z.strictObject({ access: z.enum(DATABASE_ACCESS_LEVELS) });
/** An invitation: a role, or grants on Databases when it has none (decision 142). */
const invitationInput = z
    .strictObject({
        email: z.email().max(254),
        role: z.enum(MEMBER_ROLES).nullable().optional(),
        grants: z
            .array(z.strictObject({ databaseId: z.string().regex(UUID), access: z.enum(DATABASE_ACCESS_LEVELS) }))
            .max(100)
            .optional(),
    })
    .refine((input) => (input.role ?? null) !== null || (input.grants ?? []).length > 0, { message: 'a role, or at least one grant', path: ['role'] })
    .refine((input) => (input.role ?? null) === null || (input.grants ?? []).length === 0, { message: 'a role or grants, not both', path: ['grants'] });
const invitationToken = z.strictObject({ token: z.string().regex(INVITATION_TOKEN, 'the token from the invitation link') });

const DAY_MS = 86_400_000;
const CLOCK_SLACK_MS = 60_000;
/** An Account token's expiry: in the future, at most ACCOUNT_TOKEN_MAX_DAYS away (decision 144). */
const tokenExpiry = z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .refine((date) => date.getTime() > Date.now(), 'in the future')
    // A minute's slack, so a client whose clock runs a little ahead may still ask for the maximum.
    .refine((date) => date.getTime() <= Date.now() + ACCOUNT_TOKEN_MAX_DAYS * DAY_MS + CLOCK_SLACK_MS, `at most ${ACCOUNT_TOKEN_MAX_DAYS} days away`);
const tokenName = z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens');
/** CIDR ranges or single addresses; normalizedRanges checks each one's form. */
const sourceRanges = z.array(z.string().max(64)).max(ACCOUNT_TOKEN_MAX_SOURCE_RANGES);
/** Trust rules (decision 234) as typed; normalizedRule checks their form. */
const trustRules = z
    .array(
        z.strictObject({
            issuer: z.enum(CI_ISSUERS),
            repository: z.string().max(255),
            branch: z.string().max(255).nullable().optional(),
            environment: z.string().max(255).nullable().optional(),
        }),
    )
    .min(1, 'at least one trust rule')
    .max(ACCOUNT_TOKEN_MAX_TRUST_RULES);
const tokenInput = z
    .strictObject({
        name: tokenName,
        role: z.enum(ACCOUNT_TOKEN_ROLES).nullable().optional(),
        expiresAt: tokenExpiry.optional(),
        trustRules: trustRules.optional(),
        sourceRanges: sourceRanges.optional(),
    })
    .refine((input) => (input.expiresAt === undefined) !== (input.trustRules === undefined), {
        message: 'expiresAt for a token with a secret, or trustRules for one that CI runs exchange their ID token for (not both)',
        path: ['expiresAt'],
    });
const tokenPatch = z.strictObject({ name: tokenName.optional(), role: z.enum(ACCOUNT_TOKEN_ROLES).nullable().optional(), sourceRanges: sourceRanges.optional(), trustRules: trustRules.optional() });
const ciTokenExchange = z.strictObject({ accountTokenId: z.uuid(), idToken: z.string().min(1).max(16_384) });

/**
 * The client's address as Traefik saw it (decision 214): the last entry of
 * X-Forwarded-For, which Traefik appends; it trusts no such header from a
 * client, and ForwardAuth passes the client's along. Undefined without one,
 * and a token with source ranges is then refused. Only Traefik reaches the
 * API: customer pods may not connect to the control plane (decision 89).
 */
export const clientAddressOf = (forwardedFor: string | undefined): string | undefined => {
    const last = forwardedFor?.split(',').at(-1)?.trim().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
    // Without a zone (`%eth0`), which Node takes and Postgres's inet does not.
    return last !== undefined && !last.includes('%') && isIP(last) !== 0 ? last : undefined;
};
const tokenRoll = z.strictObject({ expiresAt: tokenExpiry });

/** The madAuth user when the caller is one with a session or `oup`'s access token, not an API key or an Account token. */
const signedIn = (caller: Caller): Identity | undefined => (caller.kind !== 'account-token' && caller.scopes === undefined ? caller : undefined);

/** Whether the caller may make a request with `method` by its kind alone: an Account token may (its rights decide), an API key by its scopes. */
const mayCall = (caller: Caller, method: string): boolean => caller.kind === 'account-token' || scopeAllows(caller.scopes, method);

/** Whether a grant at `granted` allows `asked`: its level and those below it (decision 140). */
export const accessAllows = (granted: DatabaseAccess, asked: DatabaseAccess): boolean =>
    DATABASE_ACCESS_LEVELS.indexOf(granted) >= DATABASE_ACCESS_LEVELS.indexOf(asked);

/** Whether an API key with `scopes` may make a request with `method`; a session (undefined) may make any. */
export const scopeAllows = (scopes: readonly string[] | undefined, method: string): boolean =>
    scopes === undefined ||
    scopes.includes(API_KEY_SCOPES.write) ||
    ((method === 'GET' || method === 'HEAD') && scopes.includes(API_KEY_SCOPES.read));

const proxyInput = z.strictObject({ access: z.enum(DATABASE_ACCESS_LEVELS).optional() });

/** The Project a tunnel host names (`pg-<project id>.<customer domain>`, tunnelHostname), or undefined. */
export const tunnelProjectOf = (host: string, customerDomain: string): string | undefined => {
    const suffix = `.${customerDomain}`;
    const label = host.toLowerCase().endsWith(suffix) ? host.toLowerCase().slice(0, -suffix.length) : '';
    const id = label.startsWith('pg-') ? label.slice(3) : '';
    return UUID.test(id) ? id : undefined;
};

const projectInput = z.strictObject({
    accountId: z.string().regex(UUID),
    name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
});

/** A Postgres major a server can be created with or upgraded to (decision 220). */
const postgresVersion = z
    .int()
    .refine(isPostgresVersion, `one of ${POSTGRES_VERSIONS.join(', ')}`)
    .transform((version) => version as PostgresVersion);

const databaseInput = z.strictObject({
    name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
    homeSite: siteId.optional(),
    memoryMb: z.int().min(DATABASE_MIN_MEMORY_MB),
    storageGb: z.int().min(1),
    autoGrow: z.boolean().optional(),
    maxStorageGb: z.int().min(1).nullable().optional(),
    restoreFrom: z
        .strictObject({
            databaseId: z.string().regex(UUID),
            // An explicit offset: a bare time would be read in some server's zone.
            targetTime: z.iso.datetime({ offset: true }).optional(),
        })
        .optional(),
    tier: z.enum(POSTGRES_TIERS).optional(),
    postgresVersion: postgresVersion.optional(),
    serverName: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens').optional(),
}).refine((input) => input.maxStorageGb == null || input.maxStorageGb >= input.storageGb, {
    message: 'at least storageGb',
    path: ['maxStorageGb'],
}).refine((input) => input.restoreFrom !== undefined || input.name.length <= DATABASE_NAME_MAX_LENGTH, {
    // Its roles are named after it (decision 189); a restore keeps its source's.
    message: `at most ${DATABASE_NAME_MAX_LENGTH} characters, so its roles' names fit Postgres's 63`,
    path: ['name'],
});

/**
 * A Postgres server restored from another of the Project (decision 189,
 * ADR-0015 section 5): a new server with every Database the source held at
 * the target time. Sizes and Site default to the source's.
 */
const serverRestoreInput = z
    .strictObject({
        name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
        restoreFrom: z.strictObject({
            serverId: z.string().regex(UUID),
            targetTime: z.iso.datetime({ offset: true }).optional(),
        }),
        homeSite: siteId.optional(),
        memoryMb: z.int().min(DATABASE_MIN_MEMORY_MB).optional(),
        storageGb: z.int().min(1).optional(),
        autoGrow: z.boolean().optional(),
        maxStorageGb: z.int().min(1).nullable().optional(),
        tier: z.enum(POSTGRES_TIERS).optional(),
    })
    .refine((input) => input.maxStorageGb == null || input.storageGb === undefined || input.maxStorageGb >= input.storageGb, {
        message: 'at least storageGb',
        path: ['maxStorageGb'],
    });

/** A new Database on an existing Postgres server (decision 189): no sizes, Site or restore, which are the server's. */
const databaseOnServerInput = z.strictObject({
    name: z
        .string()
        .regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens')
        .max(DATABASE_NAME_MAX_LENGTH, `at most ${DATABASE_NAME_MAX_LENGTH} characters, so its roles' names fit Postgres's 63`),
    server: z.string().regex(DNS_LABEL, 'the name of a Postgres server of the Project'),
});

const databasePatch = z
    .strictObject({
        memoryMb: z.int().min(DATABASE_MIN_MEMORY_MB).optional(),
        storageGb: z.int().min(1).optional(),
        autoGrow: z.boolean().optional(),
        maxStorageGb: z.int().min(1).nullable().optional(),
        tier: z.enum(POSTGRES_TIERS).optional(),
        postgresVersion: postgresVersion.optional(),
    })
    .refine((patch) => Object.keys(patch).length > 0, 'memoryMb, storageGb, autoGrow, maxStorageGb, tier or postgresVersion')
    // An upgrade takes the server down for minutes (decision 220): on its own, so a resize is never held up by it.
    .refine((patch) => patch.postgresVersion === undefined || Object.keys(patch).length === 1, 'postgresVersion on its own, not with another change');

const bucketInput = z.strictObject({
    name: z.string().regex(BUCKET_NAME, 'a hostname label of 3 to 63 lowercase letters, digits and hyphens'),
});

const domainInput = z.strictObject({
    hostname: z
        .string()
        .transform((hostname) => hostname.toLowerCase().replace(/\.$/, ''))
        .pipe(z.string().regex(HOSTNAME, 'a hostname such as www.example.com: lowercase labels of letters, digits and hyphens')),
});

const mailDomainInput = z
    .strictObject({
        domain: z
            .string()
            .transform((domain) => domain.trim().toLowerCase().replace(/\.$/, ''))
            .pipe(
                z
                    .string()
                    .regex(HOSTNAME, 'a domain such as example.com: lowercase labels of letters, digits and hyphens')
                    .max(MAIL_LIMITS.maxDomainLength, `at most ${MAIL_LIMITS.maxDomainLength} characters`),
            ),
        bounceLabel: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens').optional(),
    })
    .refine((input) => (input.bounceLabel ?? DEFAULT_BOUNCE_LABEL).length + 1 + input.domain.length <= 253, { message: 'too long in front of the domain', path: ['bounceLabel'] });

const dnsZoneInput = z.strictObject({
    domain: z
        .string()
        .transform((domain) => domain.trim().toLowerCase().replace(/\.$/, ''))
        .pipe(z.string().regex(HOSTNAME, 'a domain such as example.com: lowercase labels of letters, digits and hyphens')),
});
/** What the record may hold is checked by dns/records.ts, against its zone. */
const dnsRecordInput = z.strictObject({
    name: z.string().max(254),
    type: z.enum(DNS_RECORD_TYPES),
    ttl: z.int().optional(),
    value: z.string().max(4096).optional(),
});
/** Without the fields that were left out. */
const recordOf = ({ ttl, value, ...record }: z.output<typeof dnsRecordInput>): DnsRecordInput => ({ ...record, ...(ttl === undefined ? {} : { ttl }), ...(value === undefined ? {} : { value }) });
const dnsZoneFileInput = z.strictObject({ zoneFile: z.string().max(MAX_ZONE_FILE_LENGTH) });
const mailAccountInput = z
    .strictObject({ sendLimit: z.int().min(0).max(10_000_000).nullable().optional(), paused: z.boolean().optional(), pool: z.enum(['main', 'probation']).optional() })
    .refine((input) => Object.keys(input).length > 0, 'expected sendLimit, paused or pool');
const dnsZoneLimitInput = z.strictObject({ limit: z.int().min(0).max(10_000).nullable() });
/** Why a domain must stay signed, and what to do. */
const dsInUse = (domain: string, until: Date | null): string =>
    until === null
        ? `its DS record is still at its registrar (for a subdomain: at its domain's DNS provider), so resolvers would refuse unsigned answers. Delete the DS record of ${domain} there, then wait until resolvers have forgotten it`
        : `its DS record is deleted, but resolvers may keep it until ${until.toISOString()}. Try again after that`;
/** How many of a zone file's problems an answer lists. */
const MAX_LISTED_PROBLEMS = 50;

const keyInput = z.strictObject({
    name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
});

const keyGrantInput = z.strictObject({ access: z.enum(KEY_ACCESS) });
/** `GET …/events`: how many (100 unless set, at most 500) and of which Resource. */
const eventsQuery = z.object({
    limit: z.string().regex(/^\d{1,3}$/, 'a whole number').transform(Number).pipe(z.number().min(1).max(500)).optional(),
    resource: z.string().regex(UUID, "a Service's or Job's id").optional(),
});

const keyCallsQuery = z.object({
    limit: z.string().regex(/^\d{1,4}$/, 'a whole number').transform(Number).pipe(z.number().min(1).max(KEY_CALL_LIMITS.maxListed)).optional(),
    before: z.string().regex(/^\d{1,18}$/, "a call's id").optional(),
});

const mailListQuery = {
    limit: z.string().regex(/^\d{1,4}$/, 'a whole number').transform(Number).pipe(z.number().min(1).max(MAIL_LIMITS.maxListed)).optional(),
    before: z.string().regex(/^\d{1,18}$/, "an entry's id").optional(),
};
const mailEventsQuery = z.object({
    ...mailListQuery,
    message: z.string().regex(UUID, "a Message's id").optional(),
    recipient: z.string().max(320).optional(),
    type: z.enum(MAIL_EVENT_TYPES).optional(),
});
const mailSuppressionsQuery = z.object({ ...mailListQuery, address: z.string().max(320).optional() });

const mailWebhookInput = z.strictObject({
    url: z
        .string()
        .max(MAIL_LIMITS.maxWebhookUrlLength)
        .refine((text) => URL.canParse(text) && new URL(text).protocol === 'https:', 'an https:// URL')
        .refine((text) => !URL.canParse(text) || (new URL(text).username === '' && new URL(text).password === ''), 'no user name or password: calls are signed'),
});

const secretValueInput = z.strictObject({
    value: z
        .string()
        .refine((value) => Buffer.byteLength(value, 'utf8') <= SECRET_VALUE_MAX_BYTES, `at most ${SECRET_VALUE_MAX_BYTES} bytes`),
});

const registryAuthInput = z.strictObject({
    username: z.string().min(1).max(256),
    password: z.string().min(1).max(4096),
});

/** An entrypoint or its arguments: at least one entry; null in a PATCH removes it. */
const argList = z.array(z.string().max(JOB_LIMITS.maxArgsTotalBytes)).min(1).max(JOB_LIMITS.maxArgs);

const serviceFields = {
    image: z.string().min(1).max(512),
    port: z.int().min(1).max(65535),
    replicas: z.int().min(1).max(SERVICE_LIMITS.maxReplicas),
    memoryMb: z.int().min(SERVICE_LIMITS.minMemoryMb).max(SERVICE_LIMITS.maxMemoryMb),
    cpuMillicores: z.int().min(SERVICE_LIMITS.minCpuMillicores).max(SERVICE_LIMITS.maxCpuMillicores),
    cpuBurst: z.literal(CPU_BURSTS),
    rollout: z.enum(SERVICE_ROLLOUTS),
    command: argList,
    args: argList,
};

/** What a definition names for its containers (decision 170); what the lists may hold is checked by environmentProblem. */
const environmentFields = {
    secrets: z.array(z.string()).max(ENVIRONMENT_LIMITS.maxSecrets).optional(),
    variables: z.record(z.string(), z.string()).optional(),
    // The Databases a definition names (decision 173), by name; whether they exist is checked by databasesFor.
    databases: z
        .array(z.strictObject({ name: z.string().regex(DNS_LABEL, 'the name of a Database'), access: z.enum(DEFINITION_DATABASE_ACCESS).optional() }))
        .max(MAX_NAMED_DATABASES)
        .optional(),
};

const serviceInput = z.strictObject({
    name: z
        .string()
        .regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens')
        // Its private address is a Kubernetes Service of this name in the Project's namespace (decision 233).
        .refine((name) => !isReservedServiceName(name), {
            message: `a name the platform does not use itself: not ${RESERVED_SERVICE_NAMES.join(', ')}, and not starting with ${RESERVED_SERVICE_NAME_PREFIXES.join(' or ')}`,
        }),
    ...serviceFields,
    port: serviceFields.port.optional(),
    replicas: serviceFields.replicas.optional(),
    cpuBurst: serviceFields.cpuBurst.optional(),
    rollout: serviceFields.rollout.optional(),
    command: serviceFields.command.optional(),
    args: serviceFields.args.optional(),
    homeSite: siteId.optional(),
    registryAuth: registryAuthInput.optional(),
    ...environmentFields,
    preDeployJobId: z.string().regex(UUID, 'the id of a Job').optional(),
    public: z.boolean().optional(),
});

const servicePatch = z.strictObject({
    image: serviceFields.image.optional(),
    port: serviceFields.port.nullable().optional(),
    replicas: serviceFields.replicas.optional(),
    memoryMb: serviceFields.memoryMb.optional(),
    cpuMillicores: serviceFields.cpuMillicores.optional(),
    cpuBurst: serviceFields.cpuBurst.optional(),
    rollout: serviceFields.rollout.optional(),
    command: serviceFields.command.nullable().optional(),
    args: serviceFields.args.nullable().optional(),
    homeSite: siteId.nullable().optional(),
    registryAuth: registryAuthInput.nullable().optional(),
    ...environmentFields,
    preDeployJobId: z.string().regex(UUID, 'the id of a Job').nullable().optional(),
    public: z.boolean().optional(),
});

/** How a refusal names a definition that uses a Secret (decision 170). */
const DEFINITION_NOUN = { service: 'Service', job: 'Job', function: 'Function' } as const;

/** Why a Service cannot have a hostname of its own (decision 182): it serves no HTTP. */
const PUBLIC_NEEDS_PORT = { error: 'a public Service needs a port: give it one, or make it private' } as const;

const jobFields = {
    image: serviceFields.image,
    command: argList,
    args: argList,
    memoryMb: z.int().min(JOB_LIMITS.minMemoryMb).max(JOB_LIMITS.maxMemoryMb),
    cpuMillicores: z.int().min(JOB_LIMITS.minCpuMillicores).max(JOB_LIMITS.maxCpuMillicores),
    cpuBurst: serviceFields.cpuBurst,
    timeoutSeconds: z.int().min(1).max(JOB_LIMITS.maxTimeoutSeconds),
    schedule: z
        .string()
        .max(200)
        .transform((schedule) => schedule.trim())
        .superRefine((schedule, ctx) => {
            const error = scheduleError(schedule);
            if (error !== undefined) {
                ctx.addIssue({ code: 'custom', message: error });
            }
        }),
    timeZone: z.string().max(64).refine(isTimeZone, 'an IANA time zone such as Europe/Berlin'),
};

const jobInput = z.strictObject({
    name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
    image: jobFields.image,
    command: jobFields.command.optional(),
    args: jobFields.args.optional(),
    memoryMb: jobFields.memoryMb,
    cpuMillicores: jobFields.cpuMillicores,
    cpuBurst: jobFields.cpuBurst.optional(),
    timeoutSeconds: jobFields.timeoutSeconds.optional(),
    schedule: jobFields.schedule.optional(),
    timeZone: jobFields.timeZone.optional(),
    homeSite: siteId.optional(),
    registryAuth: registryAuthInput.optional(),
    ...environmentFields,
});

const jobPatch = z.strictObject({
    image: jobFields.image.optional(),
    command: jobFields.command.nullable().optional(),
    args: jobFields.args.nullable().optional(),
    memoryMb: jobFields.memoryMb.optional(),
    cpuMillicores: jobFields.cpuMillicores.optional(),
    cpuBurst: jobFields.cpuBurst.optional(),
    timeoutSeconds: jobFields.timeoutSeconds.optional(),
    schedule: jobFields.schedule.nullable().optional(),
    timeZone: jobFields.timeZone.nullable().optional(),
    homeSite: siteId.nullable().optional(),
    registryAuth: registryAuthInput.nullable().optional(),
    ...environmentFields,
});

const runInput = z.strictObject({
    args: argList.optional(),
    env: z
        .record(z.string().regex(SECRET_NAME, 'an environment variable name'), z.string())
        .refine((env) => Object.keys(env).every((name) => !name.startsWith(RESERVED_ENVIRONMENT_PREFIX)), `names starting with ${RESERVED_ENVIRONMENT_PREFIX} are the platform's`)
        .refine((env) => Object.keys(env).length <= JOB_LIMITS.maxArgs, `at most ${JOB_LIMITS.maxArgs} variables`)
        .optional(),
});

const bytesOf = (texts: readonly string[]): number => texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);

/** Why a definition's command and args are refused together; undefined when they fit. */
const commandError = (definition: Pick<Job, 'command' | 'args'>): string | undefined => {
    const bytes = bytesOf([...(definition.command ?? []), ...(definition.args ?? [])]);
    return bytes > JOB_LIMITS.maxArgsTotalBytes ? `command and args take ${bytes} bytes, more than ${JOB_LIMITS.maxArgsTotalBytes}` : undefined;
};

/** Why a Job's command, args and time zone do not fit together; undefined when they do. */
const jobShapeError = (job: Pick<Job, 'command' | 'args' | 'schedule' | 'timeZone'>): string | undefined => {
    return commandError(job) ?? (job.timeZone !== null && job.schedule === null ? 'timeZone needs a schedule' : undefined);
};

const pathPrefix = z.string().regex(PATH_PREFIX, '`/` or `/segment[/segment…]`, without a trailing slash');
const routeInput = z.union([
    z.strictObject({ pathPrefix, bucketId: z.string().regex(UUID), spaFallback: z.boolean().optional() }),
    z.strictObject({ pathPrefix, serviceId: z.string().regex(UUID) }),
    z.strictObject({ pathPrefix, functionId: z.string().regex(UUID) }),
]);

/** An origin's name: a Bucket's or a Service's, a single DNS label either way, as the runner wants it. */
const ORIGIN_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const functionFields = {
    component: z.string().regex(FUNCTION_COMPONENT_DIGEST, 'the digest POST …/function-components answered: sha256: and 64 hex digits'),
    memoryMb: z.int().min(FUNCTION_LIMITS.minMemoryMb).max(FUNCTION_LIMITS.maxMemoryMb),
    cpuMs: z.int().min(FUNCTION_LIMITS.minCpuMs).max(FUNCTION_LIMITS.maxCpuMs),
    timeoutMs: z.int().min(FUNCTION_LIMITS.minTimeoutMs).max(FUNCTION_LIMITS.maxTimeoutMs),
    concurrency: z.int().min(FUNCTION_LIMITS.minConcurrency).max(FUNCTION_LIMITS.maxConcurrency),
    origins: z
        .array(z.string().regex(ORIGIN_NAME, 'the name of a Bucket or Service of this Project'))
        .max(FUNCTION_LIMITS.maxOrigins)
        .refine((names) => new Set(names).size === names.length, 'an origin is named once'),
};

const functionInput = z.strictObject({
    name: z.string().regex(DNS_LABEL, 'a DNS label: lowercase letters, digits and hyphens'),
    component: functionFields.component,
    memoryMb: functionFields.memoryMb.optional(),
    cpuMs: functionFields.cpuMs.optional(),
    timeoutMs: functionFields.timeoutMs.optional(),
    concurrency: functionFields.concurrency.optional(),
    origins: functionFields.origins.optional(),
    secrets: environmentFields.secrets,
    variables: environmentFields.variables,
});

const functionPatch = z.strictObject({
    component: functionFields.component.optional(),
    memoryMb: functionFields.memoryMb.optional(),
    cpuMs: functionFields.cpuMs.optional(),
    timeoutMs: functionFields.timeoutMs.optional(),
    concurrency: functionFields.concurrency.optional(),
    origins: functionFields.origins.optional(),
    secrets: environmentFields.secrets,
    variables: environmentFields.variables,
});

/** In-cluster connection through the Database's PgBouncer; CloudNativePG's application user and database. */
/** A Postgres server's sizes (decision 189): a server, or a Database's, under the server's id. */
type Sized = Pick<PostgresServer, 'id' | 'projectId' | 'name' | 'homeSite' | 'memoryMb' | 'storageGb' | 'maxStorageGb' | 'tier' | 'postgresVersion'>;

/** A Database's server as far as its sizes go: they are the server's, the Kubernetes objects named by the server's id. */
const serverOf = (database: Database): Sized => ({ ...database, id: database.serverId });

/** What a size is checked for: a new server in its Home site, or a grow of one that exists. */
type RoomTarget = {
    readonly home: Site;
    /** The compute Sites; undefined when they cannot be read, and then a new server's size is accepted unchecked. */
    readonly sites: Sites | undefined;
    readonly existing?: Sized;
    /** A new server's: whether it has a standby (production, decision 201). */
    readonly standby: boolean;
    /** An existing server becoming production: it gets a standby outside its Home site. */
    readonly addsStandby?: boolean;
};

/** Who calls: the Accounts where their Member (or the Account token) has a role, and the grants that count for them. */
type Env = { Variables: { identity: Caller; accountIds: string[]; grants: () => Promise<CallerGrant[]> } };

export function createApi(deps: ApiDeps): Hono<Env> {
    const { pool, authenticate, kube, storage } = deps;
    const app = new Hono<Env>();
    const readSites = deps.sites ?? siteReader(() => kube.listNodes());
    const sitesDown = (c: Context<Env>) => c.json({ error: 'cannot read the Sites now' }, 503);
    /**
     * The Home site for something new or changed: `wanted` when it is a
     * compute Site, the default Site when it is not given; or the response
     * refusing it.
     */
    const siteFor = async (c: Context<Env>, wanted: string | undefined) => {
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return err(sitesDown(c));
        }
        const chosen = chooseSite(sites.value, wanted);
        if (!chosen.ok) {
            return err(
                chosen.error.kind === 'none'
                    ? c.json({ error: 'no compute Site has a node now' }, 503)
                    : c.json({ error: 'invalid request', issues: [{ path: 'homeSite', message: `one of ${chosen.error.sites.join(', ')}` }] }, 400),
            );
        }
        return ok({ site: chosen.value, sites: sites.value });
    };
    /** A Home site given in a request, checked; none given is fine (a Service or Job without one follows its Project). */
    const givenSite = async (c: Context<Env>, wanted: string | null | undefined) => (typeof wanted === 'string' ? siteFor(c, wanted) : ok(undefined));
    /** The default Site, for the rows of Services and Jobs without a Home site; undefined when the Sites cannot be read. */
    const defaultSite = async (): Promise<Site | undefined> => {
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
        }
        return sites.ok ? sites.value.default : undefined;
    };

    /**
     * The archive of the source's server that holds `targetTime` (archiveAt,
     * decision 220), once its backups are checked to reach it; or the
     * response refusing the restore.
     */
    const checkArchive = async (
        c: Context<Env>,
        server: SourceVersions,
        source: Pick<RestoreSourceRecord, 'id' | 'deletedAt'> & { readonly projectId: string },
        targetTime: Date | undefined,
    ): Promise<Result<Archive, Response>> => {
        const archive = archiveAt(server, targetTime);
        const window = await kube.readRecoveryWindow(projectNamespace(source.projectId), clusterName(server), archive.serverName);
        if (!window.ok) {
            deps.log?.({ msg: 'cannot read ObjectStore', server: server.id, error: window.error });
            return err(c.json({ error: 'cannot check the backups now' }, 503));
        }
        // The previous major's archive ends at the upgrade; the current one's backups start after it.
        const upgraded = server.upgradedAt === undefined ? undefined : { to: server.postgresVersion, endsAt: archive.endsAt };
        const checked = checkRestore(source, window.value, targetTime, new Date(), upgraded);
        return checked.ok ? ok(archive) : err(c.json({ error: restoreCheckMessage(source.id, checked.error) }, checked.error.kind === 'no-backup' ? 409 : 400));
    };
    /** The state from the Cluster; `unknown` when Kubernetes cannot be asked, rather than failing the request. */
    const stateFor = async (database: Sized): Promise<DatabaseState> =>
        stateFrom(database, await kube.readCluster(projectNamespace(database.projectId), clusterName(database)));
    /** The state from the Cluster as read. */
    const stateFrom = async (database: Sized, cluster: Result<ClusterStatus | undefined, string>): Promise<DatabaseState> => {
        if (!cluster.ok) {
            deps.log?.({ msg: 'cannot read Cluster', database: database.id, error: cluster.error });
            return 'unknown';
        }
        const state = stateOf(cluster.value, database);
        if (state !== 'ready') {
            return state;
        }
        // A grow resizes the running pods (decision 152): the Cluster has
        // the new size at once, its pods once their node gave it to them.
        const resizing = await kube.podsResizing(projectNamespace(database.projectId), clusterName(database), database.memoryMb);
        if (!resizing.ok) {
            deps.log?.({ msg: "cannot read the Cluster's pods", database: database.id, error: resizing.error });
            return 'unknown';
        }
        return resizing.value > 0 ? 'resizing' : 'ready';
    };
    /**
     * Whether the compute Sites have room for the Database at `wanted`
     * (decisions 109, 110 and 151): a new one needs its storage, memory and
     * the CPU share that comes with it on a node in its Home site and in one
     * other compute Site; a grow needs the extra on the nodes holding its
     * instances. A message for the 507 when not; undefined when there is
     * room, the storage is not TopoLVM (then the compute nodes are not
     * known), or Kubernetes cannot be asked: then the size is accepted, as
     * without the check, so a slow API server does not stop Databases from
     * being created.
     */
    const noRoom = async (wanted: { readonly storageGb: number; readonly memoryMb: number }, target: RoomTarget): Promise<{ readonly value: string | undefined }> => {
        const checked = await roomCheck(wanted, target);
        if (!checked.ok) {
            deps.log?.({ msg: 'cannot read the free room; size accepted unchecked', database: target.existing?.id, error: checked.error });
        }
        return { value: checked.ok ? checked.value : undefined };
    };
    const memoryRoom = async (nodes: readonly string[]): Promise<Result<Map<string, number>, string>> => {
        const free = await Promise.all(nodes.map(async (node) => [node, await kube.nodeFree(node)] as const));
        const failed = free.find(([, room]) => !room.ok);
        if (failed !== undefined && !failed[1].ok) {
            return err(failed[1].error);
        }
        return ok(
            new Map(free.flatMap(([node, room]): [string, number][] => (room.ok && room.value !== undefined ? [[node, databaseMemoryRoom(room.value)]] : []))),
        );
    };
    const roomCheck = async (wanted: { readonly storageGb: number; readonly memoryMb: number }, target: RoomTarget): Promise<Result<string | undefined, string>> => {
        const { existing, home, sites } = target;
        const storage = await kube.storageCapacity();
        if (!storage.ok || storage.value === undefined) {
            return storage.ok ? ok(undefined) : storage;
        }
        const instanceNodes = existing === undefined ? ok([]) : await kube.volumeNodes(projectNamespace(existing.projectId), clusterName(existing));
        if (!instanceNodes.ok) {
            return instanceNodes;
        }
        const free = storage.value;
        const computeNodes = (nodes: Sites['nodes']) => [...free.keys()].filter((node) => nodes.has(node));
        if (existing !== undefined && instanceNodes.value.length > 0) {
            const extraGb = Math.max(0, wanted.storageGb - existing.storageGb);
            const extraMb = Math.max(0, wanted.memoryMb - existing.memoryMb);
            const disk = roomForGrowth(storage.value, instanceNodes.value, extraGb * GiB);
            if (!disk.ok) {
                return ok(`no room to grow ${existing.name} by ${extraGb} GB now; at most ${Math.floor(disk.error.largest / GiB)} GB more`);
            }
            if (extraMb > 0) {
                const memory = await memoryRoom(instanceNodes.value);
                if (!memory.ok) {
                    return memory;
                }
                const fits = roomForGrowth(memory.value, instanceNodes.value, extraMb * MiB);
                if (!fits.ok) {
                    return ok(`no room for ${extraMb} MB more memory for ${existing.name} now; at most ${Math.floor(fits.error.largest / MiB)} MB more`);
                }
            }
            if (target.addsStandby !== true || sites === undefined) {
                return ok(undefined);
            }
            // Its new standby needs the whole size outside the Home site (decision 201).
            const standbyDisk = roomForStandby(storage.value, sites.nodes, home, wanted.storageGb * GiB);
            if (!standbyDisk.ok) {
                return ok(`no room for a standby of ${wanted.storageGb} GB outside ${home} now; at most ${Math.floor(standbyDisk.error.largest / GiB)} GB`);
            }
            const memory = await memoryRoom(computeNodes(sites.nodes));
            if (!memory.ok) {
                return memory;
            }
            const fits = roomForStandby(memory.value, sites.nodes, home, wanted.memoryMb * MiB);
            return ok(fits.ok ? undefined : `no room for a standby of ${wanted.memoryMb} MB outside ${home} now; at most ${Math.floor(fits.error.largest / MiB)} MB`);
        }
        if (sites === undefined) {
            return ok(undefined);
        }
        const where = target.standby ? `in ${home} and another compute Site` : `in ${home}`;
        const disk = roomForNew(storage.value, sites.nodes, home, wanted.storageGb * GiB, target.standby);
        if (!disk.ok) {
            return ok(`no room for ${wanted.storageGb} GB ${where} now; at most ${Math.floor(disk.error.largest / GiB)} GB`);
        }
        const memory = await memoryRoom(computeNodes(sites.nodes));
        if (!memory.ok) {
            return memory;
        }
        const fits = roomForNew(memory.value, sites.nodes, home, wanted.memoryMb * MiB, target.standby);
        return ok(fits.ok ? undefined : `no room for ${wanted.memoryMb} MB of memory ${where} now; at most ${Math.floor(fits.error.largest / MiB)} MB`);
    };
    const insufficientStorage = (c: Context<Env>, message: string) => c.json({ error: message }, 507);

    /**
     * A Database added to a running server is `provisioning` until the
     * control plane has run its setup (decision 189, databases/setup.ts),
     * whatever its server's Cluster says.
     */
    const setUp = async (database: Database): Promise<boolean> => {
        const { rows } = await pool.query<{ set_up: boolean }>('select setup_at is not null as set_up from databases where id = $1', [database.id]);
        return rows[0]?.set_up !== false;
    };
    const details = async (database: Database): Promise<DatabaseDetails> => ({
        ...database,
        state: (await setUp(database)) ? await stateFor(serverOf(database)) : 'provisioning',
        connection: databaseConnection(database),
        readConnection: databaseReadConnection(database),
    });

    app.get('/v1/health', (c) => c.json({ ok: true }));

    // Before the authentication: the website asks it to offer the waitlist or sign-up (decision 215), from its own origin.
    app.get('/v1/signup', (c) => {
        c.header('access-control-allow-origin', '*');
        c.header('cache-control', 'public, max-age=60');
        return c.json({ signup: deps.signup ?? 'open' });
    });

    // Before the authentication: the dashboard links the privacy notice and the Impressum, signed in or not (decision 226).
    app.get('/v1/legal', (c) => {
        if (deps.websiteUrl === undefined) {
            return c.json(notFound, 404);
        }
        c.header('cache-control', 'public, max-age=300');
        return c.json({ privacyUrl: `${deps.websiteUrl}/privacy/`, imprintUrl: `${deps.websiteUrl}/imprint/` });
    });

    // Before the authentication below: the CLI asks this before it has a token.
    app.get('/v1/login', (c) => (deps.cliLogin === undefined ? c.json(notFound, 404) : c.json(deps.cliLogin)));

    // Before the authentication too: an invitation's page shows whom it is for before anyone signs in
    // (decision 142). The token is the secret, sent in the body so no log has it.
    const invitationGone = { error: 'this invitation does not exist any more: it was used, revoked or replaced by a newer one' };
    const invitationExpired = { error: 'this invitation has expired; ask the owner who sent it to send it again' };
    app.post('/v1/invitations/lookup', async (c) => {
        const input = invitationToken.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) {
            return c.json(invitationGone, 404);
        }
        const found = await viewInvitation(pool, invitationTokenHash(input.data.token));
        return found.ok ? c.json(found.value) : found.error === 'expired' ? c.json(invitationExpired, 410) : c.json(invitationGone, 404);
    });

    // A CI run's ID token for a short-lived secret (decision 234). No
    // credential: the ID token, signed by its issuer for this API, is it.
    const ciAudience = `https://${deps.platformDomain}`;
    app.post('/v1/account-tokens/exchange', async (c) => {
        if (deps.ciTokens === undefined) {
            return c.json({ error: 'trust rules for CI are not set up on this installation' }, 503);
        }
        const input = ciTokenExchange.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const claims = await verifyCiToken(input.data.idToken, ciAudience, deps.ciTokens);
        if (!claims.ok) {
            if (claims.error.kind === 'unavailable') {
                deps.log?.({ msg: 'cannot verify a CI ID token', error: claims.error.reason });
                return c.json({ error: 'cannot verify CI ID tokens now' }, 503);
            }
            return c.json({ error: claims.error.reason }, 401);
        }
        const clientAddress = clientAddressOf(c.req.header('x-forwarded-for'));
        const exchanged = await exchangeForSecret(pool, input.data.accountTokenId, claims.value, clientAddress);
        if (!exchanged.ok) {
            return exchanged.error === 'unknown'
                ? c.json({ error: 'no Account token with trust rules has this id; oup token list shows them' }, 401)
                : exchanged.error === 'address'
                  ? c.json({ error: `this Account token may not be used from ${clientAddress ?? 'an unknown address'}; an owner changes its source ranges with oup token from` }, 403)
                  : c.json({ error: `no trust rule of this Account token names the run: ${describeClaims(claims.value)}` }, 403);
        }
        return c.json(exchanged.value);
    });

    /** Trust rules as typed, checked, with each GitHub owner's id looked up (decision 234). */
    const checkedTrustRules = async (
        inputs: readonly { issuer: (typeof CI_ISSUERS)[number]; repository: string; branch?: string | null | undefined; environment?: string | null | undefined }[],
    ): Promise<Result<TrustRule[], { status: 400 | 503; error: string }>> => {
        const ciTokens = deps.ciTokens;
        if (ciTokens === undefined) {
            return err({ status: 503, error: 'trust rules for CI are not set up on this installation' });
        }
        const rules: TrustRule[] = [];
        for (const input of inputs) {
            const rule = normalizedRule(input);
            if (!rule.ok) {
                return err({ status: 400, error: rule.error });
            }
            if (rule.value.issuer === 'gitlab') {
                rules.push({ ...rule.value, ownerId: null });
                continue;
            }
            const owner = rule.value.repository.slice(0, rule.value.repository.indexOf('/'));
            const ownerId = await ciTokens.githubOwnerId(owner);
            if (!ownerId.ok) {
                return err(
                    ownerId.error === 'not-found'
                        ? { status: 400, error: `GitHub has no user or organization ${owner}` }
                        : { status: 503, error: `cannot look up ${owner} at GitHub now; try again` },
                );
            }
            rules.push({ ...rule.value, ownerId: ownerId.value });
        }
        return ok(rules);
    };

    /** The Account token a secret belongs to (decision 144), looked up on every request so a revoked one stops at once. */
    const accountTokenCaller = async (secret: string, clientAddress: string | undefined): Promise<Result<AccountTokenIdentity, AuthError>> => {
        const found = await tokenBySecret(pool, secret, clientAddress);
        if (!found.ok) {
            return err(
                found.error === 'expired'
                    ? { kind: 'expired', reason: 'this Account token has expired; an owner gives it a new secret with oup token roll' }
                    : found.error === 'address'
                      ? { kind: 'address', reason: `this Account token may not be used from ${clientAddress ?? 'an unknown address'}; an owner changes its source ranges with oup token from` }
                      : { kind: 'invalid', reason: 'unknown Account token' },
            );
        }
        return ok({ kind: 'account-token', ...found.value });
    };

    app.use('/v1/*', async (c, next) => {
        const token = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1];
        // The dashboard is served from the API's own host (decision 120), so
        // the session cookie counts only on a request the browser marks as
        // coming from a page of this origin. A page cannot set that header:
        // another site's page that makes the browser send the cookie along
        // (CSRF) is answered like no credential.
        const cookie =
            token === undefined && deps.cookieSessions !== undefined && c.req.header('sec-fetch-site') === 'same-origin'
                ? { value: getCookie(c, SESSION_COOKIE), verify: deps.cookieSessions }
                : undefined;
        const identity: Result<Caller, AuthError> | undefined =
            token !== undefined
                ? token.startsWith(ACCOUNT_TOKEN_PREFIX)
                    ? await accountTokenCaller(token, clientAddressOf(c.req.header('x-forwarded-for')))
                    : await authenticate(token)
                : cookie?.value !== undefined
                  ? await cookie.verify(cookie.value)
                  : undefined;
        if (identity === undefined) {
            return c.json({ error: 'bearer token required' }, 401);
        }
        if (!identity.ok) {
            if (identity.error.kind === 'unavailable') {
                deps.log?.({ msg: 'cannot verify tokens', error: identity.error.reason });
                return c.json({ error: 'cannot verify tokens now' }, 503);
            }
            if (identity.error.kind === 'address') {
                return c.json({ error: identity.error.reason }, 403);
            }
            return c.json({ error: identity.error.kind === 'expired' ? identity.error.reason : 'invalid token' }, 401);
        }
        const caller = identity.value;
        if (!mayCall(caller, c.req.method)) {
            const needed = c.req.method === 'GET' ? API_KEY_SCOPES.read : API_KEY_SCOPES.write;
            return c.json({ error: `this API key lacks the scope ${needed}` }, 403);
        }
        c.set('identity', caller);
        // A token reaches its Account through its role, or only what its grants give.
        c.set('accountIds', caller.kind === 'account-token' ? (caller.role === null ? [] : [caller.accountId]) : await accountsOf(pool, caller));
        // Read once, and only by the routes that look at grants.
        let grants: Promise<CallerGrant[]> | undefined;
        c.set('grants', () => (grants ??= caller.kind === 'account-token' ? tokenGrantsOf(pool, caller.tokenId) : grantsOf(pool, caller.subject)));
        return next();
    });

    const invalid = (issues: z.core.$ZodIssue[]) => ({
        error: 'invalid request',
        issues: issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    });
    const body = (c: { req: { json: () => Promise<unknown> } }) => c.req.json().catch(() => undefined);
    /** An Account with a Hold, e.g. one without a payment method yet, creates no Resources (the schema refuses them). */
    const held = (c: Context<Env>, holds: string[]) =>
        c.json({ error: `this Account may not create Resources now: ${holds.join(', ')}`, holds }, 402);

    /** A 409 for a Bucket or Service that Functions name as an origin (decision 216): they would lose it. */
    const namedAsOrigin = (c: Context<Env>, what: string, functions: readonly string[]) =>
        c.json(
            {
                error: `${functions.map((name) => `Function ${name}`).join(', ')} ${functions.length === 1 ? 'names' : 'name'} ${what} as an origin; take it out of ${functions.length === 1 ? 'its' : 'their'} origins first`,
                functions,
            },
            409,
        );

    /** A 403 for an Account token on a route that needs a person: it never manages the Account or sees its Members. */
    const tokenRefused = (c: Context<Env>, what: string) => c.json({ error: `an Account token cannot ${what}` }, 403);

    /** The compute Sites, read from the nodes (ADR-0007), with their descriptions (ADR-0009); any signed-in caller may ask. */
    app.get('/v1/sites', async (c) => {
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return sitesDown(c);
        }
        return c.json(described(sites.value.list, await siteDescriptions(pool)));
    });

    /**
     * The routes for the installation's admins (ADR-0008): madAuth's role
     * `admin` in a signed token, no API key, no Account token. The 403 for
     * anyone else, or undefined.
     */
    const notAdmin = (c: Context<Env>, what: string) => {
        const caller = c.get('identity');
        return caller.kind === 'account-token' || caller.scopes !== undefined || !(caller.roles ?? []).includes(ADMIN_ROLE)
            ? c.json({ error: `only madAuth's admins may ${what}, signed in` }, 403)
            : undefined;
    };

    /** Every Site and node and what is wrong with the Site labels (ADR-0008). */
    app.get('/v1/admin/nodes', async (c) => {
        const refused = notAdmin(c, 'see the nodes');
        if (refused !== undefined) {
            return refused;
        }
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return sitesDown(c);
        }
        return c.json(nodesReport(sites.value.all, await siteDescriptions(pool)));
    });

    /**
     * The platform's own Project, read-only (decision 164): its Databases and
     * the platform's Deployments, read live like a customer's, with the Site
     * of every pod. The admins are no Members of the platform Account, and no
     * other route serves its Project.
     */
    app.get('/v1/admin/platform', async (c) => {
        const refused = notAdmin(c, 'see the platform');
        if (refused !== undefined) {
            return refused;
        }
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return sitesDown(c);
        }
        const siteOfNode = new Map(sites.value.all.flatMap((node) => (node.site === undefined ? [] : [[node.name, node.site] as const])));
        const namespace = projectNamespace(PLATFORM.project.id);
        /** The pods with `selector`; none when they cannot be listed, which the state shows as unknown already. */
        const podsOf = async (selector: string) => {
            const listed = await kube.listPods(namespace, selector);
            if (!listed.ok) {
                deps.log?.({ msg: 'platform: cannot list the pods', selector, error: listed.error });
            }
            return listed.ok ? listed.value : [];
        };
        const [rows, descriptions] = await Promise.all([listDatabases(pool, PLATFORM.project.id), siteDescriptions(pool)]);
        const [databases, components] = await Promise.all([
            Promise.all(
                rows.map(async (database) => {
                    const [cluster, pods] = await Promise.all([kube.readCluster(namespace, clusterName(database)), podsOf(instancePods(database))]);
                    const primary = cluster.ok ? cluster.value?.currentPrimary : undefined;
                    return platformDatabase(database, await stateFrom(database, cluster), pods, primary, siteOfNode);
                }),
            ),
            Promise.all(
                PLATFORM_COMPONENTS.map(async (name) => {
                    const [deployment, pods] = await Promise.all([kube.readDeployment(namespace, name), podsOf(componentPods(name))]);
                    if (!deployment.ok) {
                        deps.log?.({ msg: 'platform: cannot read the Deployment', name, error: deployment.error });
                    }
                    return platformComponent(name, deployment, pods, siteOfNode);
                }),
            ),
        ]);
        const report: PlatformReport = {
            account: { id: PLATFORM.account.id, name: PLATFORM.account.name },
            project: { id: PLATFORM.project.id, name: PLATFORM.project.name },
            databases,
            components,
            sites: described(sites.value.list, descriptions),
        };
        return c.json(report);
    });

    /**
     * The task "save the key-encryption key" (decision 180): the key is in
     * no backup, so the installation's admins are asked to copy it out until
     * one confirms. Whether it is saved, never the key.
     */
    /** The DNS records the installation itself needs for Mail (decision 253), looked up now. */
    app.get('/v1/admin/mail', async (c) => {
        const refused = notAdmin(c, 'see the installation\'s mail records');
        if (refused !== undefined) {
            return refused;
        }
        return deps.mail === undefined
            ? c.json({ error: 'this installation has no Mail' }, 503)
            : c.json(await mailHostReport(deps.mail.dns, deps.mail.hostDomain, await dkimPublicKeys(pool)));
    });

    /** The Accounts that send, with their pool, limit, rates and pause (decision 266). */
    app.get('/v1/admin/mail/accounts', async (c) => {
        const refused = notAdmin(c, 'see what Accounts send');
        if (refused !== undefined) {
            return refused;
        }
        return deps.mail === undefined ? c.json({ error: 'this installation has no Mail' }, 503) : c.json(await listMailAccounts(pool));
    });

    app.put('/v1/admin/accounts/:accountId/mail', async (c) => {
        const refused = notAdmin(c, "change an Account's sending");
        if (refused !== undefined) {
            return refused;
        }
        if (deps.mail === undefined) {
            return c.json({ error: 'this installation has no Mail' }, 503);
        }
        const input = mailAccountInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const id = c.req.param('accountId');
        const { sendLimit, paused, pool: to } = input.data;
        const change = { ...(sendLimit === undefined ? {} : { sendLimit }), ...(paused === undefined ? {} : { paused }), ...(to === undefined ? {} : { pool: to }) };
        const changed = UUID.test(id) ? await changeMailAccount(pool, id, change) : undefined;
        if (changed === undefined) {
            return c.json(notFound, 404);
        }
        deps.log?.({ msg: "mail: an admin changed an Account's sending", accountId: id, ...change });
        return c.json(changed);
    });

    app.get('/v1/admin/key-encryption-key', async (c) => {
        const refused = notAdmin(c, 'see the key-encryption key task');
        return refused ?? c.json(await kekTask(pool, deps.kek));
    });

    /**
     * The key itself, while its task is open: the one route that returns it.
     * A POST that is never stored by a cache, and every answer is logged.
     * Once someone has confirmed the key it answers 409.
     */
    app.post('/v1/admin/key-encryption-key/copy', async (c) => {
        const refused = notAdmin(c, 'copy the key-encryption key');
        const caller = c.get('identity');
        // An admin is a madAuth user; the second test tells the compiler so.
        if (refused !== undefined || caller.kind === 'account-token') {
            return refused ?? c.json({ error: 'not for Account tokens' }, 403);
        }
        const task = await kekTask(pool, deps.kek);
        if (task.saved !== null) {
            return c.json({ error: `the key-encryption key ${task.id} is saved already and is shown no more` }, 409);
        }
        deps.log?.({ msg: 'the key-encryption key was shown', kekId: deps.kek.id, subject: caller.subject });
        c.header('cache-control', 'no-store');
        const copy: KeyEncryptionKeyCopy = { id: deps.kek.id, key: kekText(deps.kek), sha256: kekSha256(deps.kek) };
        return c.json(copy);
    });

    /** Closes the task: the SHA-256 shows that what was saved is this key. */
    app.post('/v1/admin/key-encryption-key/confirm', async (c) => {
        const refused = notAdmin(c, 'confirm the key-encryption key');
        const caller = c.get('identity');
        if (refused !== undefined || caller.kind === 'account-token') {
            return refused ?? c.json({ error: 'not for Account tokens' }, 403);
        }
        const input = kekConfirmInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        if (!isKekSha256(deps.kek, input.data.sha256)) {
            return c.json({ error: 'that is not the SHA-256 of the key-encryption key; copy it from the task again' }, 400);
        }
        deps.log?.({ msg: 'the key-encryption key was confirmed as saved', kekId: deps.kek.id, subject: caller.subject });
        return c.json(await confirmKekSaved(pool, deps.kek, { subject: caller.subject, email: caller.email }));
    });

    /**
     * How full the nodes are and which namespace fills them how much
     * (decision 183): requests from Kubernetes, use from Prometheus, which
     * may be missing; then the figures used are null.
     */
    app.get('/v1/admin/capacity', async (c) => {
        const refused = notAdmin(c, 'see the capacity');
        if (refused !== undefined) {
            return refused;
        }
        const [sites, allocation, projects, descriptions, measurements] = await Promise.all([
            readSites(),
            kube.readAllocation(),
            listAllProjects(pool),
            siteDescriptions(pool),
            deps.prometheus === undefined ? undefined : measureCapacity(deps.prometheus),
        ]);
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return sitesDown(c);
        }
        if (!allocation.ok) {
            deps.log?.({ msg: 'capacity: cannot read the nodes and pods', error: allocation.error });
            return c.json({ error: 'cannot read the nodes and pods now' }, 503);
        }
        if (measurements !== undefined && !measurements.ok) {
            deps.log?.({ msg: 'capacity: cannot ask Prometheus', error: measurements.error });
        }
        return c.json(
            capacityReport({
                measuredAt: new Date(),
                allocation: allocation.value,
                labels: sites.value.all,
                projects,
                platformProjectId: PLATFORM.project.id,
                sites: described(sites.value.list, descriptions),
                measurements: measurements?.ok === true ? measurements.value : undefined,
            }),
        );
    });

    /** Names a Site that has a node, compute or not, or removes its name with null (ADR-0009). */
    app.put('/v1/admin/sites/:site', async (c) => {
        const refused = notAdmin(c, 'name Sites');
        if (refused !== undefined) {
            return refused;
        }
        const input = siteDescriptionInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const sites = await readSites();
        if (!sites.ok) {
            deps.log?.({ msg: 'cannot read the Sites', error: sites.error });
            return sitesDown(c);
        }
        const site = nodesReport(sites.value.all, new Map()).sites.find((each) => each.id === c.req.param('site'));
        if (site === undefined) {
            return c.json({ error: 'no node is in that Site' }, 404);
        }
        const description = input.data.description === null || input.data.description === '' ? null : input.data.description;
        await setSiteDescription(pool, site.id, description);
        return c.json({ ...site, description });
    });

    /** How many DNS zones an Account may have (ADR-0026); null: the installation's setting. */
    app.put('/v1/admin/accounts/:accountId/dns-zone-limit', async (c) => {
        const refused = notAdmin(c, "set an Account's DNS zones");
        if (refused !== undefined) {
            return refused;
        }
        const input = dnsZoneLimitInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const id = c.req.param('accountId');
        return UUID.test(id) && (await setZoneLimit(pool, id, input.data.limit)) ? c.json({ limit: input.data.limit }) : c.json(notFound, 404);
    });

    app.get('/v1/accounts', async (c) => {
        const caller = c.get('identity');
        if (caller.kind !== 'account-token') {
            return c.json(await listAccounts(pool, caller.subject));
        }
        // A token's own Account, with its role in it.
        const account = await getAccount(pool, caller.accountId);
        return c.json(account === undefined ? [] : [{ ...account, role: caller.role }]);
    });

    app.post('/v1/accounts', async (c) => {
        const input = accountInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const caller = c.get('identity');
        if (caller.kind === 'account-token') {
            return tokenRefused(c, 'create Accounts');
        }
        const { subject, email } = caller;
        if (email === undefined) {
            return c.json({ error: 'your madAuth user has no e-mail address' }, 400);
        }
        const account = await createAccount(pool, subject, email, input.data.name, deps.newAccountHolds ?? []);
        c.header('location', `/v1/accounts/${account.id}`);
        return c.json(account, 201);
    });

    // Members (decisions 138, 141, 143). Owners and developers see them;
    // only an owner changes or removes another, and anyone may leave. None
    // of it with an API key: a leaked key must not change who is in. The
    // schema keeps an owner in every Account.
    const CHANGE_MEMBERS = "change the Account's Members";
    const lastOwner = { error: 'the Account would have no owner; make another Member owner first' };
    const ownersOnly = { error: 'only an owner of the Account may do this' };

    /**
     * The 403 for a caller that may not manage the Account: an Account token,
     * or an API key, which must sign in; undefined for a session or `oup`'s
     * access token.
     */
    const managementRefused = (c: Context<Env>, what: string) => {
        const caller = c.get('identity');
        return caller.kind === 'account-token'
            ? tokenRefused(c, what)
            : caller.scopes !== undefined
              ? c.json({ error: `an API key cannot ${what}; sign in` }, 403)
              : undefined;
    };
    /** The signed-in caller's Member in the Account when it has a role and the ids are well-formed; else the 403 or 404 to answer. */
    const managingMember = async (
        c: Context<Env>,
        accountId: string,
        ids: readonly string[],
        what: string,
    ): Promise<{ readonly refused: Response; readonly caller?: undefined } | { readonly refused?: undefined; readonly caller: Member }> => {
        const refused = managementRefused(c, what);
        const user = signedIn(c.get('identity'));
        if (refused !== undefined || user === undefined) {
            return { refused: refused ?? c.json(notFound, 404) };
        }
        const caller = UUID.test(accountId) ? await memberOf(pool, accountId, user.subject) : undefined;
        return caller?.role == null || !ids.every((id) => UUID.test(id)) ? { refused: c.json(notFound, 404) } : { caller };
    };

    app.get('/v1/accounts/:accountId/members', async (c) => {
        const accountId = c.req.param('accountId');
        const identity = c.get('identity');
        if (identity.kind === 'account-token') {
            return tokenRefused(c, "see the Account's Members");
        }
        if (c.get('accountIds').includes(accountId)) {
            return c.json(await listMembers(pool, accountId));
        }
        // A Member without a role sees themselves and their grants, no one else.
        const self = UUID.test(accountId) ? await memberOf(pool, accountId, identity.subject) : undefined;
        return self === undefined ? c.json(notFound, 404) : c.json([self]);
    });

    app.patch('/v1/accounts/:accountId/members/:memberId', async (c) => {
        const { accountId, memberId } = c.req.param();
        const managing = await managingMember(c, accountId, [memberId], CHANGE_MEMBERS);
        if (managing.refused !== undefined) {
            return managing.refused;
        }
        if (managing.caller.role !== 'owner') {
            return c.json(ownersOnly, 403);
        }
        const input = memberPatch.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const changed = await changeRole(pool, accountId, memberId, input.data.role);
        if (!changed.ok) {
            return changed.error.kind === 'last-owner' ? c.json(lastOwner, 409) : c.json(notFound, 404);
        }
        // Without a role, the Postgres roles their grants do not allow are dropped, as on a removal.
        await forgetDroppedRoles(pool, kube, changed.value.dropped, deps.log ?? (() => undefined));
        return c.json(changed.value.value);
    });

    // Grants (decision 139): an owner gives a Member access to one Database
    // of the Account at a level, changes it or takes it away; never with an
    // API key. A lower level or none drops the Member's Postgres roles above
    // it while they have no role.
    const grantRefusal = async (c: Context<Env>, accountId: string, memberId: string, databaseId: string) => {
        const managing = await managingMember(c, accountId, [memberId, databaseId], CHANGE_MEMBERS);
        return managing.refused ?? (managing.caller.role === 'owner' ? undefined : c.json(ownersOnly, 403));
    };

    app.put('/v1/accounts/:accountId/members/:memberId/grants/:databaseId', async (c) => {
        const { accountId, memberId, databaseId } = c.req.param();
        const refused = await grantRefusal(c, accountId, memberId, databaseId);
        if (refused !== undefined) {
            return refused;
        }
        const input = grantInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const granted = await setGrant(pool, accountId, memberId, databaseId, input.data.access);
        if (!granted.ok) {
            return c.json(notFound, 404);
        }
        await forgetDroppedRoles(pool, kube, granted.value.dropped, deps.log ?? (() => undefined));
        return c.json(granted.value.value, granted.value.created ? 201 : 200);
    });

    app.delete('/v1/accounts/:accountId/members/:memberId/grants/:databaseId', async (c) => {
        const { accountId, memberId, databaseId } = c.req.param();
        const refused = await grantRefusal(c, accountId, memberId, databaseId);
        if (refused !== undefined) {
            return refused;
        }
        const removed = await removeGrant(pool, accountId, memberId, databaseId);
        if (!removed.ok) {
            return c.json(notFound, 404);
        }
        await forgetDroppedRoles(pool, kube, removed.value, deps.log ?? (() => undefined));
        return c.body(null, 204);
    });

    // `me` is the caller: leaving the Account.
    app.delete('/v1/accounts/:accountId/members/:memberId', async (c) => {
        const refused = managementRefused(c, CHANGE_MEMBERS);
        const identity = signedIn(c.get('identity'));
        if (refused !== undefined || identity === undefined) {
            return refused ?? c.json(notFound, 404);
        }
        const { accountId, memberId } = c.req.param();
        const caller = UUID.test(accountId) ? await memberOf(pool, accountId, identity.subject) : undefined;
        const target = memberId === 'me' ? caller?.id : memberId;
        if (caller === undefined || target === undefined || !UUID.test(target) || (target !== caller.id && caller.role == null)) {
            return c.json(notFound, 404);
        }
        if (target !== caller.id && caller.role !== 'owner') {
            return c.json(ownersOnly, 403);
        }
        const removed = await removeMember(pool, accountId, target);
        if (!removed.ok) {
            return removed.error.kind === 'last-owner' ? c.json(lastOwner, 409) : c.json(notFound, 404);
        }
        // The operator drops the roles from the Clusters; their passwords and open `owner` sessions go here.
        await forgetDroppedRoles(pool, kube, removed.value, deps.log ?? (() => undefined));
        return c.body(null, 204);
    });

    // Invitations (decision 142): owners invite an address with a role or
    // grants, see the pending ones, resend and revoke them, with a session or
    // `oup login`, never an API key. Accepting and declining need a session
    // whose address is the invited one.
    const INVITE = 'invite people into the Account';
    const inviteRefusal = async (c: Context<Env>, accountId: string, ids: readonly string[]) => {
        const managing = await managingMember(c, accountId, ids, INVITE);
        return managing.refused !== undefined
            ? { refused: managing.refused }
            : managing.caller.role === 'owner'
              ? { owner: managing.caller }
              : { refused: c.json(ownersOnly, 403) };
    };
    const noMail = { error: 'this installation sends no e-mail (MAIL is not set), so it cannot invite' };
    const sendLimitReached = (limit: 'account-limit' | 'address-limit') =>
        limit === 'account-limit'
            ? { error: `an Account sends at most ${INVITATION_LIMITS.mailsPerAccountPerDay} invitation e-mails a day; try again tomorrow` }
            : { error: `this address got an invitation e-mail within the last hour; try again later` };
    /** Sends the invitation's e-mail with a link carrying `token`; the error text when SES refused it. */
    const mailInvitation = async (invitation: Invitation, token: string): Promise<Result<void, string>> => {
        const account = await getAccount(pool, invitation.accountId);
        const sendMail = deps.sendMail;
        if (sendMail === undefined || account === undefined) {
            return err('no mail sender');
        }
        return sendMail(invitation.email, invitationMessage(invitation, account.name, invitationLink(deps.platformDomain, token)));
    };

    app.get('/v1/accounts/:accountId/invitations', async (c) => {
        const accountId = c.req.param('accountId');
        const refused = (await inviteRefusal(c, accountId, [])).refused;
        return refused ?? c.json(await listInvitations(pool, accountId));
    });

    app.post('/v1/accounts/:accountId/invitations', async (c) => {
        const accountId = c.req.param('accountId');
        const managing = await inviteRefusal(c, accountId, []);
        if (managing.refused !== undefined) {
            return managing.refused;
        }
        const input = invitationInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        if (deps.sendMail === undefined) {
            return c.json(noMail, 503);
        }
        const token = generateInvitationToken();
        const created = await createInvitation(pool, {
            accountId,
            email: input.data.email.trim(),
            role: input.data.role ?? null,
            grants: input.data.grants ?? [],
            invitedBy: managing.owner.email,
            tokenHash: invitationTokenHash(token),
        });
        if (!created.ok) {
            switch (created.error) {
                case 'member':
                    return c.json({ error: 'a Member of the Account has this address' }, 409);
                case 'unknown-database':
                    return c.json({ error: 'a grant names a Database that is not one of the Account' }, 400);
                case 'no-account':
                    return c.json(notFound, 404);
                default:
                    return c.json(sendLimitReached(created.error), 429);
            }
        }
        const sent = await mailInvitation(created.value, token);
        if (!sent.ok) {
            await forgetInvitation(pool, created.value);
            deps.log?.({ msg: 'invitation e-mail not sent', accountId, error: sent.error });
            return c.json({ error: 'the invitation e-mail could not be sent; nothing was stored, try again later' }, 503);
        }
        c.header('location', `/v1/accounts/${accountId}/invitations/${created.value.id}`);
        return c.json(created.value, 201);
    });

    app.post('/v1/accounts/:accountId/invitations/:invitationId/resend', async (c) => {
        const { accountId, invitationId } = c.req.param();
        const refused = (await inviteRefusal(c, accountId, [invitationId])).refused;
        if (refused !== undefined) {
            return refused;
        }
        if (deps.sendMail === undefined) {
            return c.json(noMail, 503);
        }
        const token = generateInvitationToken();
        const resent = await resendInvitation(pool, accountId, invitationId, invitationTokenHash(token));
        if (!resent.ok) {
            return resent.error === 'not-found' ? c.json(notFound, 404) : c.json(sendLimitReached(resent.error), 429);
        }
        const sent = await mailInvitation(resent.value.invitation, token);
        if (!sent.ok) {
            await restoreInvitation(pool, invitationId, resent.value.before);
            deps.log?.({ msg: 'invitation e-mail not sent', accountId, error: sent.error });
            return c.json({ error: 'the invitation e-mail could not be sent; the earlier link still works, try again later' }, 503);
        }
        return c.json(resent.value.invitation);
    });

    app.delete('/v1/accounts/:accountId/invitations/:invitationId', async (c) => {
        const { accountId, invitationId } = c.req.param();
        const refused = (await inviteRefusal(c, accountId, [invitationId])).refused;
        if (refused !== undefined) {
            return refused;
        }
        return (await revokeInvitation(pool, accountId, invitationId)) ? c.body(null, 204) : c.json(notFound, 404);
    });

    /** The signed-in user who answers an invitation, with the address madAuth confirmed; else the response to give. */
    const invitee = (c: Context<Env>): { readonly refused: Response } | { readonly refused?: undefined; readonly subject: string; readonly email: string } => {
        const identity = c.get('identity');
        if (identity.kind === 'account-token') {
            return { refused: tokenRefused(c, 'answer an invitation') };
        }
        if (identity.scopes !== undefined) {
            return { refused: c.json({ error: 'an API key cannot answer an invitation; sign in' }, 403) };
        }
        return identity.email === undefined
            ? { refused: c.json({ error: 'your madAuth user has no e-mail address' }, 400) }
            : { subject: identity.subject, email: identity.email };
    };
    const wrongAddress = { error: 'this invitation is for another e-mail address: sign in with the address it was sent to' };

    app.post('/v1/invitations/accept', async (c) => {
        const user = invitee(c);
        if (user.refused !== undefined) {
            return user.refused;
        }
        const input = invitationToken.safeParse(await body(c));
        if (!input.success) {
            return c.json(invitationGone, 404);
        }
        const accepted = await acceptInvitation(pool, invitationTokenHash(input.data.token), user.subject, user.email);
        if (!accepted.ok) {
            switch (accepted.error) {
                case 'expired':
                    return c.json(invitationExpired, 410);
                case 'wrong-address':
                    return c.json(wrongAddress, 403);
                case 'member':
                    return c.json({ error: 'you are a Member of this Account already' }, 409);
                default:
                    return c.json(invitationGone, 404);
            }
        }
        const member = await memberOf(pool, accepted.value.accountId, user.subject);
        return member === undefined ? c.json(invitationGone, 404) : c.json(member, 201);
    });

    app.post('/v1/invitations/decline', async (c) => {
        const user = invitee(c);
        if (user.refused !== undefined) {
            return user.refused;
        }
        const input = invitationToken.safeParse(await body(c));
        if (!input.success) {
            return c.json(invitationGone, 404);
        }
        const declined = await declineInvitation(pool, invitationTokenHash(input.data.token), user.email);
        if (!declined.ok) {
            return declined.error === 'expired' ? c.json(invitationExpired, 410) : declined.error === 'wrong-address' ? c.json(wrongAddress, 403) : c.json(invitationGone, 404);
        }
        return c.body(null, 204);
    });

    // Account tokens (decision 144): owners create, change, roll and revoke
    // them, with a session or `oup login` only; owners and developers list
    // them, never with their secrets. A token itself manages none.
    const MANAGE_TOKENS = 'manage Account tokens';
    /** The 403 or 404 for a caller that may not change the Account's tokens, or undefined for an owner with a session. */
    const tokenChangeRefusal = async (c: Context<Env>, accountId: string, ids: readonly string[]) => {
        const managing = await managingMember(c, accountId, ids, MANAGE_TOKENS);
        return managing.refused ?? (managing.caller.role === 'owner' ? undefined : c.json(ownersOnly, 403));
    };
    const tokenNameTaken = (name: string) => ({ error: `an Account token named ${name} exists` });

    app.get('/v1/accounts/:accountId/account-tokens', async (c) => {
        const accountId = c.req.param('accountId');
        if (c.get('identity').kind === 'account-token') {
            return tokenRefused(c, MANAGE_TOKENS);
        }
        return c.get('accountIds').includes(accountId) ? c.json(await listAccountTokens(pool, accountId)) : c.json(notFound, 404);
    });

    app.post('/v1/accounts/:accountId/account-tokens', async (c) => {
        const accountId = c.req.param('accountId');
        const refused = await tokenChangeRefusal(c, accountId, []);
        if (refused !== undefined) {
            return refused;
        }
        const input = tokenInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const ranges = await normalizedRanges(pool, input.data.sourceRanges ?? []);
        if (!ranges.ok) {
            return c.json({ error: ranges.error }, 400);
        }
        const rules = input.data.trustRules === undefined ? undefined : await checkedTrustRules(input.data.trustRules);
        if (rules !== undefined && !rules.ok) {
            return c.json({ error: rules.error.error }, rules.error.status);
        }
        const common = { name: input.data.name, role: input.data.role ?? null, sourceRanges: ranges.value };
        const expiresAt = input.data.expiresAt;
        // The schema allows exactly one of the two.
        const kind = rules !== undefined ? { trustRules: rules.value } : expiresAt !== undefined ? { expiresAt } : undefined;
        if (kind === undefined) {
            return c.json({ error: 'expiresAt or trustRules' }, 400);
        }
        const created = await createAccountToken(pool, accountId, { ...common, ...kind });
        if (!created.ok) {
            return created.error.kind === 'name-taken' ? c.json(tokenNameTaken(created.error.name), 409) : c.json(notFound, 404);
        }
        c.header('location', `/v1/accounts/${accountId}/account-tokens/${created.value.id}`);
        return c.json(created.value, 201);
    });

    app.patch('/v1/accounts/:accountId/account-tokens/:tokenId', async (c) => {
        const { accountId, tokenId } = c.req.param();
        const refused = await tokenChangeRefusal(c, accountId, [tokenId]);
        if (refused !== undefined) {
            return refused;
        }
        const input = tokenPatch.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const ranges = input.data.sourceRanges === undefined ? undefined : await normalizedRanges(pool, input.data.sourceRanges);
        if (ranges !== undefined && !ranges.ok) {
            return c.json({ error: ranges.error }, 400);
        }
        const rules = input.data.trustRules === undefined ? undefined : await checkedTrustRules(input.data.trustRules);
        if (rules !== undefined && !rules.ok) {
            return c.json({ error: rules.error.error }, rules.error.status);
        }
        const changed = await updateAccountToken(pool, accountId, tokenId, {
            ...input.data,
            ...(ranges === undefined ? {} : { sourceRanges: ranges.value }),
            trustRules: rules?.value,
        });
        if (!changed.ok) {
            return changed.error.kind === 'name-taken'
                ? c.json(tokenNameTaken(changed.error.name), 409)
                : changed.error.kind === 'has-secret'
                  ? c.json({ error: 'this Account token has a secret; trust rules belong to a token made with them (oup token create --github …)' }, 409)
                  : c.json(notFound, 404);
        }
        // Without the role, the Postgres roles its grants do not allow are dropped, as for a Member.
        await forgetDroppedRoles(pool, kube, changed.value.dropped, deps.log ?? (() => undefined));
        return c.json(changed.value.value);
    });

    app.post('/v1/accounts/:accountId/account-tokens/:tokenId/roll', async (c) => {
        const { accountId, tokenId } = c.req.param();
        const refused = await tokenChangeRefusal(c, accountId, [tokenId]);
        if (refused !== undefined) {
            return refused;
        }
        const input = tokenRoll.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const rolled = await rollAccountToken(pool, accountId, tokenId, input.data.expiresAt);
        return rolled.ok
            ? c.json(rolled.value)
            : rolled.error.kind === 'no-secret'
              ? c.json({ error: 'this Account token has trust rules and no secret to roll; CI runs exchange their ID token for one' }, 409)
              : c.json(notFound, 404);
    });

    app.delete('/v1/accounts/:accountId/account-tokens/:tokenId', async (c) => {
        const { accountId, tokenId } = c.req.param();
        const refused = await tokenChangeRefusal(c, accountId, [tokenId]);
        if (refused !== undefined) {
            return refused;
        }
        const revoked = await revokeAccountToken(pool, accountId, tokenId);
        if (!revoked.ok) {
            return c.json(notFound, 404);
        }
        await forgetDroppedRoles(pool, kube, revoked.value, deps.log ?? (() => undefined));
        return c.body(null, 204);
    });

    app.put('/v1/accounts/:accountId/account-tokens/:tokenId/grants/:databaseId', async (c) => {
        const { accountId, tokenId, databaseId } = c.req.param();
        const refused = await tokenChangeRefusal(c, accountId, [tokenId, databaseId]);
        if (refused !== undefined) {
            return refused;
        }
        const input = grantInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const granted = await setTokenGrant(pool, accountId, tokenId, databaseId, input.data.access);
        if (!granted.ok) {
            return c.json(notFound, 404);
        }
        await forgetDroppedRoles(pool, kube, granted.value.dropped, deps.log ?? (() => undefined));
        return c.json(granted.value.value, granted.value.created ? 201 : 200);
    });

    app.delete('/v1/accounts/:accountId/account-tokens/:tokenId/grants/:databaseId', async (c) => {
        const { accountId, tokenId, databaseId } = c.req.param();
        const refused = await tokenChangeRefusal(c, accountId, [tokenId, databaseId]);
        if (refused !== undefined) {
            return refused;
        }
        const removed = await removeTokenGrant(pool, accountId, tokenId, databaseId);
        if (!removed.ok) {
            return c.json(notFound, 404);
        }
        await forgetDroppedRoles(pool, kube, removed.value, deps.log ?? (() => undefined));
        return c.body(null, 204);
    });

    app.get('/v1/projects', async (c) =>
        c.json(await listProjects(pool, c.get('accountIds'), (await c.get('grants')()).map((grant) => grant.projectId))),
    );

    app.post('/v1/projects', async (c) => {
        const input = projectInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        if (!c.get('accountIds').includes(input.data.accountId)) {
            return c.json({ error: 'not a Member of that Account' }, 403);
        }
        const created = await createProject(pool, input.data.accountId, input.data.name, deps.customerDomain);
        if (!created.ok) {
            return c.json({ error: `a Project named ${created.error.name} exists` }, 409);
        }
        c.header('location', `/v1/projects/${created.value.id}`);
        return c.json(created.value, 201);
    });

    /** The caller's live Project, or undefined for anything else, including a malformed id. */
    const projectOf = (accountIds: string[], id: string) =>
        UUID.test(id) ? getProject(pool, accountIds, id) : Promise.resolve(undefined);
    const notFound = { error: 'not found' };
    /**
     * The caller's live Project through a role, with `grants` undefined (every
     * Database at every level), or through grants on some of its Databases
     * (decision 139), with those. Only the routes that read a Project or its
     * Databases and open `oup pg proxy` use it; every other route stays with
     * `projectOf` and so needs a role.
     */
    const reachedProjectOf = async (c: Context<Env>, id: string): Promise<{ project: Project; grants?: CallerGrant[] } | undefined> => {
        const project = await projectOf(c.get('accountIds'), id);
        if (project !== undefined) {
            return { project };
        }
        const grants = (await c.get('grants')()).filter((grant) => grant.projectId === id);
        const granted = grants[0] === undefined ? undefined : await projectOf([grants[0].accountId], id);
        return granted === undefined ? undefined : { project: granted, grants };
    };
    /** The Database and the highest level the caller may use there: `owner` with a role, else their grant's (decision 140). */
    const usableDatabaseOf = async (c: Context<Env>, projectId: string, id: string) => {
        const reached = await reachedProjectOf(c, projectId);
        const grant = reached?.grants?.find((candidate) => candidate.databaseId === id);
        if (reached === undefined || !UUID.test(id) || (reached.grants !== undefined && grant === undefined)) {
            return undefined;
        }
        const database = await getDatabase(pool, reached.project.id, id);
        return database === undefined ? undefined : { database, access: grant?.access ?? ('owner' as DatabaseAccess) };
    };

    app.get('/v1/projects/:projectId', async (c) => {
        const reached = await reachedProjectOf(c, c.req.param('projectId'));
        return reached === undefined ? c.json(notFound, 404) : c.json(reached.project);
    });

    app.delete('/v1/projects/:projectId', async (c) => {
        const id = c.req.param('projectId');
        const deleted = UUID.test(id) ? await deleteProject(pool, c.get('accountIds'), id) : 'not-found';
        return deleted === 'deleted'
            ? c.body(null, 202)
            : deleted === 'dns-zones'
              ? c.json({ error: 'the Project has DNS zones; delete them first, since their domains stop being answered' }, 409)
              : c.json(notFound, 404);
    });

    app.get('/v1/projects/:projectId/databases', async (c) => {
        const reached = await reachedProjectOf(c, c.req.param('projectId'));
        if (reached === undefined) {
            return c.json(notFound, 404);
        }
        const granted = new Set(reached.grants?.map((grant) => grant.databaseId));
        const databases = (await listDatabases(pool, reached.project.id)).filter((database) => reached.grants === undefined || granted.has(database.id));
        return c.json(await Promise.all(databases.map(details)));
    });

    /**
     * A new Database on an existing server of the Project (decision 189,
     * ADR-0015 step 2): the operator makes it in the running server, the
     * control plane sets it up; until then it is `provisioning`.
     */
    const addToServer = async (c: Context<Env>, project: Project, raw: unknown) => {
        const input = databaseOnServerInput.safeParse(raw);
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const id = randomUUID();
        // A Database of the server's bootstrap name, free again, has the bootstrap owner, which kept its password.
        const bootstrap = await pool.query<{ id: string }>(
            `select s.id from postgres_servers s where s.project_id = $1 and s.name = $2 and s.deleted_at is null and s.initdb_name = $3`,
            [project.id, input.data.server, postgresNameFor(input.data.name)],
        );
        const bootstrapServer = bootstrap.rows[0]?.id;
        const sealed =
            bootstrapServer === undefined
                ? await sealNewAppPassword(pool, deps.kek, { id, projectId: project.id })
                : await sealBootstrapOwnerPassword(pool, deps.kek, project.id, bootstrapServer, id);
        if (!sealed.ok || sealed.value === undefined) {
            deps.log?.({ msg: "cannot seal a Database's owner password", project: project.id, error: sealed.ok ? 'no bootstrap password' : sealed.error.kind });
            return c.json({ error: 'cannot create the Database now' }, 503);
        }
        const added = await addDatabase(pool, project.id, input.data.server, input.data.name, { id, sealedPassword: sealed.value });
        if (!added.ok) {
            const error = added.error;
            switch (error.kind) {
                case 'no-server':
                    return c.json({ error: `no Postgres server ${input.data.server} in this Project` }, 400);
                case 'layout-app':
                    return c.json({ error: `${error.server} was created before Postgres servers could hold several Databases; create the Database on a new server` }, 409);
                case 'postgres-name-taken':
                    return c.json({ error: `${error.server} has, or had, a database named ${error.postgresName}; choose another name` }, 409);
                case 'name-taken':
                    return c.json({ error: `a Database named ${error.name} exists` }, 409);
                default:
                    return held(c, await holdsOf(pool, project.accountId));
            }
        }
        syncSecrets(project.id);
        c.header('location', `/v1/projects/${project.id}/databases/${added.value.id}`);
        const response: DatabaseDetails = {
            ...added.value,
            state: 'provisioning',
            connection: databaseConnection(added.value),
            readConnection: databaseReadConnection(added.value),
        };
        return c.json(response, 201);
    };

    app.post('/v1/projects/:projectId/databases', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const raw = await body(c);
        if (typeof raw === 'object' && raw !== null && 'server' in raw) {
            return addToServer(c, project, raw);
        }
        const input = databaseInput.safeParse(raw);
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const { homeSite, restoreFrom, autoGrow, maxStorageGb, serverName, tier, postgresVersion, ...rest } = input.data;
        // A held Account learns that first, not after the storage or backup checks.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const site = await siteFor(c, homeSite);
        if (!site.ok) {
            return site.error;
        }
        const room = await noRoom(rest, { home: site.value.site, sites: site.value.sites, standby: (tier ?? DEFAULT_POSTGRES_TIER) === 'production' });
        if (room.value !== undefined) {
            return insufficientStorage(c, room.value);
        }
        let archive: Archive | undefined;
        if (restoreFrom !== undefined) {
            const source = await getRestoreSource(pool, project.id, restoreFrom.databaseId);
            if (source === undefined) {
                return c.json({ error: `no Database ${restoreFrom.databaseId} in this Project to restore from` }, 400);
            }
            const targetTime = restoreFrom.targetTime === undefined ? undefined : new Date(restoreFrom.targetTime);
            const checked = await checkArchive(c, source.server, { ...source, projectId: project.id }, targetTime);
            if (!checked.ok) {
                return checked.error;
            }
            archive = checked.value;
            if (postgresVersion !== undefined && postgresVersion !== archive.version) {
                return c.json({ error: `a restore runs the Postgres major of the backups it reads, ${archive.version}; upgrade the copy afterwards` }, 400);
            }
            // A restore copies the whole server (decision 189): one that held other Databases then is restored as a server.
            const others = (await databasesAt(pool, source.serverId, targetTime)).filter((database) => database.id !== source.id);
            if (others.length > 0) {
                return c.json(
                    {
                        error: `its Postgres server also held ${others.map((database) => database.name).join(', ')} then; restore the server instead (oup pg server restore)`,
                        serverId: source.serverId,
                    },
                    409,
                );
            }
        }
        // The `app` user's password goes in with the row (decision 156). Without one the
        // Database still runs, with a password of CloudNativePG's as before.
        const id = randomUUID();
        const sealed = await sealNewAppPassword(pool, deps.kek, { id, projectId: project.id });
        if (!sealed.ok) {
            deps.log?.({ msg: "cannot seal a Database's app password; CloudNativePG generates one", project: project.id, error: sealed.error.kind });
        }
        const created = await createDatabase(
            pool,
            project.id,
            {
            ...rest,
            homeSite: site.value.site,
            ...(autoGrow === undefined ? {} : { autoGrow }),
            ...(maxStorageGb === undefined ? {} : { maxStorageGb }),
            ...(serverName === undefined ? {} : { serverName }),
            ...(tier === undefined ? {} : { tier }),
            ...(archive === undefined ? (postgresVersion === undefined ? {} : { postgresVersion }) : { postgresVersion: archive.version as PostgresVersion, restoreServerName: archive.serverName }),
            ...(restoreFrom === undefined
                ? {}
                : {
                      restoreFrom: {
                          databaseId: restoreFrom.databaseId,
                          ...(restoreFrom.targetTime === undefined ? {} : { targetTime: new Date(restoreFrom.targetTime).toISOString() }),
                      },
                  }),
            },
            sealed.ok ? { id, sealedPassword: sealed.value } : undefined,
        );
        if (!created.ok) {
            return created.error.kind === 'held'
                ? held(c, await holdsOf(pool, project.accountId))
                : created.error.kind === 'server-name-taken'
                  ? c.json(
                        {
                            error: `a Postgres server named ${created.error.server} exists${created.error.databases.length > 0 ? ` (with ${created.error.databases.join(', ')})` : ''}: add the Database to it with server: ${created.error.server}, or name the new server with serverName`,
                        },
                        409,
                    )
                  : c.json({ error: `a Database named ${created.error.name} exists` }, 409);
        }
        if (sealed.ok) {
            // Its Secrets at once, if the Project has its namespace; the secrets pass writes them otherwise.
            syncSecrets(project.id);
        }
        c.header('location', `/v1/projects/${project.id}/databases/${created.value.id}`);
        // The operator creates the Cluster within one pass.
        const response: DatabaseDetails = {
            ...created.value,
            state: 'provisioning',
            connection: databaseConnection(created.value),
            readConnection: databaseReadConnection(created.value),
        };
        return c.json(response, 201);
    });

    const databaseOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getDatabase(pool, project.id, id);
    };

    app.get('/v1/projects/:projectId/databases/:databaseId', async (c) => {
        const usable = await usableDatabaseOf(c, c.req.param('projectId'), c.req.param('databaseId'));
        return usable === undefined ? c.json(notFound, 404) : c.json(await details(usable.database));
    });

    /**
     * Upgrades a Postgres server to a newer major (decision 220): the
     * operator gives its Cluster the new major's image, and CloudNativePG
     * runs `pg_upgrade` with every instance down. Only from `ready`, so not
     * during another upgrade, a restore or a resize; never down. The same
     * major again changes nothing. The response refusing it, or undefined.
     */
    const upgrade = async (c: Context<Env>, server: Sized, version: PostgresVersion) => {
        if (version === server.postgresVersion) {
            return undefined;
        }
        if (version < server.postgresVersion) {
            return c.json({ error: `${server.name} runs Postgres ${server.postgresVersion}; a major cannot be downgraded (restore a backup from before the upgrade instead)` }, 400);
        }
        const state = await stateFor(server);
        if (state !== 'ready') {
            return c.json({ error: `${server.name} is ${state}; upgrade it once it is ready` }, 409);
        }
        const upgraded = await upgradeServer(pool, server.projectId, server.id, server.postgresVersion, version);
        return upgraded ? undefined : c.json({ error: `${server.name} changed meanwhile; read it again` }, 409);
    };

    /**
     * Resizes a Postgres server (decisions 110, 111 and 189): storage only
     * grows, a held Account may only shrink memory, and a grow needs room
     * on the nodes of its instances. The response refusing it, or undefined
     * once the row has the new sizes.
     */
    const resize = async (c: Context<Env>, server: Sized, patch: z.infer<typeof databasePatch>) => {
        if (patch.postgresVersion !== undefined) {
            return upgrade(c, server, patch.postgresVersion);
        }
        const { memoryMb, storageGb, autoGrow, maxStorageGb, tier } = patch;
        // A standby and backups cost more (decision 201), so becoming production counts as a grow.
        const addsStandby = tier === 'production' && server.tier === 'development';
        if (storageGb !== undefined && storageGb < server.storageGb) {
            return c.json({ error: `storage only grows: ${server.name} has ${server.storageGb} GB, and a volume cannot shrink` }, 400);
        }
        const maximum = maxStorageGb === undefined ? server.maxStorageGb : maxStorageGb;
        if (maximum !== null && maximum < (storageGb ?? server.storageGb)) {
            return c.json({ error: `maxStorageGb must be at least the storage, ${storageGb ?? server.storageGb} GB` }, 400);
        }
        // Growing costs more, so a held Account may only shrink memory (decision 78).
        const grows = (memoryMb ?? 0) > server.memoryMb || (storageGb ?? 0) > server.storageGb || addsStandby;
        if (grows) {
            const project = await projectOf(c.get('accountIds'), server.projectId);
            const holds = project === undefined ? [] : await holdsOf(pool, project.accountId);
            if (holds.length > 0) {
                return held(c, holds);
            }
            const room = await noRoom({ storageGb: storageGb ?? server.storageGb, memoryMb: memoryMb ?? server.memoryMb }, {
                home: server.homeSite,
                sites: await readSites().then((sites) => (sites.ok ? sites.value : undefined)),
                existing: server,
                standby: server.tier === 'production',
                addsStandby,
            });
            if (room.value !== undefined) {
                return insufficientStorage(c, room.value);
            }
        }
        const updated = await updateServer(pool, server.projectId, server.id, {
            ...(memoryMb === undefined ? {} : { memoryMb }),
            ...(storageGb === undefined ? {} : { storageGb }),
            ...(autoGrow === undefined ? {} : { autoGrow }),
            ...(maxStorageGb === undefined ? {} : { maxStorageGb }),
            ...(tier === undefined ? {} : { tier }),
        });
        return updated ? undefined : c.json(notFound, 404);
    };

    // Resizes the Database's server (decision 189), as before servers had a route of their own.
    app.patch('/v1/projects/:projectId/databases/:databaseId', async (c) => {
        const database = await databaseOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('databaseId'));
        if (database === undefined) {
            return c.json(notFound, 404);
        }
        const patch = databasePatch.safeParse(await body(c));
        if (!patch.success) {
            return c.json(invalid(patch.error.issues), 400);
        }
        const refused = await resize(c, serverOf(database), patch.data);
        if (refused !== undefined) {
            return refused;
        }
        const updated = await getDatabase(pool, database.projectId, database.id);
        return updated === undefined ? c.json(notFound, 404) : c.json(await details(updated));
    });

    /**
     * The Services and Jobs that name one of these Databases: their
     * containers would start without a Database their definition says
     * they reach (decision 173), so it cannot be deleted. The 409 saying
     * so, or undefined.
     */
    const stillNamed = async (c: Context<Env>, projectId: string, databaseIds: readonly string[], what: string) => {
        const naming = await pool.query<{ kind: string; name: string }>(
            `select 'Service' as kind, name from services s where project_id = $1
                 and exists (select 1 from jsonb_array_elements(s.databases) x(e) where x.e->>'id' = any ($2::text[]))
             union all
             select 'Job', name from jobs j where project_id = $1
                 and exists (select 1 from jsonb_array_elements(j.databases) x(e) where x.e->>'id' = any ($2::text[]))
             order by 1 desc, 2`,
            [projectId, databaseIds],
        );
        if (naming.rows.length === 0) {
            return undefined;
        }
        const users = naming.rows.map((row) => `${row.kind} ${row.name}`);
        return c.json(
            {
                error: `${users.join(', ')} ${users.length === 1 ? 'names' : 'name'} ${what}; take it out of ${users.length === 1 ? 'its' : 'their'} databases first`,
                usedBy: naming.rows,
            },
            409,
        );
    };

    app.delete('/v1/projects/:projectId/databases/:databaseId', async (c) => {
        const database = await databaseOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('databaseId'));
        if (database === undefined) {
            return c.json(notFound, 404);
        }
        const named = await stillNamed(c, database.projectId, [database.id], 'this Database');
        if (named !== undefined) {
            return named;
        }
        // Its server goes with its last Database (decision 189).
        const deleted = await deleteDatabase(pool, database.projectId, database.id);
        return deleted ? c.body(null, 202) : c.json(notFound, 404);
    });

    // Postgres servers (decision 189, ADR-0015): what is sized, placed and
    // billed. For a role in the Account, as creating and resizing Databases
    // is; a grant on a Database does not reach its server.
    const findServer = async (c: Context<Env>) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId') ?? '');
        const id = c.req.param('serverId') ?? '';
        return project === undefined || !UUID.test(id) ? undefined : getServer(pool, project.id, id);
    };
    const serverDetails = async (server: PostgresServer): Promise<PostgresServerDetails> => ({ ...server, state: await stateFor(server) });

    app.get('/v1/projects/:projectId/postgres-servers', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        return project === undefined ? c.json(notFound, 404) : c.json(await listServers(pool, project.id));
    });

    app.get('/v1/projects/:projectId/postgres-servers/:serverId', async (c) => {
        const server = await findServer(c);
        return server === undefined ? c.json(notFound, 404) : c.json(await serverDetails(server));
    });

    app.patch('/v1/projects/:projectId/postgres-servers/:serverId', async (c) => {
        const server = await findServer(c);
        if (server === undefined) {
            return c.json(notFound, 404);
        }
        const patch = databasePatch.safeParse(await body(c));
        if (!patch.success) {
            return c.json(invalid(patch.error.issues), 400);
        }
        const refused = await resize(c, server, patch.data);
        if (refused !== undefined) {
            return refused;
        }
        const updated = await getServer(pool, server.projectId, server.id);
        return updated === undefined ? c.json(notFound, 404) : c.json(await serverDetails(updated));
    });

    // Restores a server into a new one (decision 189, ADR-0015 section 5): the only way to create a server on its own.
    app.post('/v1/projects/:projectId/postgres-servers', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = serverRestoreInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const source = await getRestoreSourceServer(pool, project.id, input.data.restoreFrom.serverId);
        if (source === undefined) {
            return c.json({ error: `no Postgres server ${input.data.restoreFrom.serverId} in this Project to restore from` }, 400);
        }
        const targetTime = input.data.restoreFrom.targetTime === undefined ? undefined : new Date(input.data.restoreFrom.targetTime);
        const checked = await checkArchive(c, source, { ...source, projectId: project.id }, targetTime);
        if (!checked.ok) {
            return checked.error;
        }
        const heldThen = await databasesAt(pool, source.id, targetTime);
        if (heldThen.length === 0) {
            return c.json({ error: `${source.name} held no Database at that time` }, 400);
        }
        const tooLong = heldThen.map((database) => `${database.name}-${input.data.name}`).filter((name) => !DNS_LABEL.test(name));
        if (tooLong.length > 0) {
            return c.json({ error: `the restored Databases would be named ${tooLong.join(', ')}, longer than a name may be; choose a shorter server name` }, 409);
        }
        const site = await siteFor(c, input.data.homeSite ?? source.homeSite);
        if (!site.ok) {
            return site.error;
        }
        const sizes = { memoryMb: input.data.memoryMb ?? source.memoryMb, storageGb: input.data.storageGb ?? source.storageGb };
        const tier = input.data.tier ?? source.tier;
        const room = await noRoom(sizes, { home: site.value.site, sites: site.value.sites, standby: tier === 'production' });
        if (room.value !== undefined) {
            return insufficientStorage(c, room.value);
        }
        // Each copy gets an owner password of its own (decision 156), applied once its restore has finished.
        const copies: { source: (typeof heldThen)[number]; id: string; sealedPassword: Buffer | undefined }[] = [];
        for (const database of heldThen) {
            const id = randomUUID();
            const sealed = await sealNewAppPassword(pool, deps.kek, { id, projectId: project.id });
            copies.push({ source: database, id, sealedPassword: sealed.ok ? sealed.value : undefined });
        }
        const restored = await restoreServer(
            pool,
            project.id,
            {
                name: input.data.name,
                source: source.id,
                ...(targetTime === undefined ? {} : { targetTime: targetTime.toISOString() }),
                homeSite: site.value.site,
                ...sizes,
                ...(input.data.autoGrow === undefined ? {} : { autoGrow: input.data.autoGrow }),
                ...(input.data.maxStorageGb === undefined ? {} : { maxStorageGb: input.data.maxStorageGb }),
                tier,
                archive: checked.value,
            },
            copies,
        );
        if (!restored.ok) {
            return restored.error.kind === 'held'
                ? held(c, await holdsOf(pool, project.accountId))
                : c.json({ error: `a Postgres server or Database of these names exists: ${input.data.name}, ${heldThen.map((database) => `${database.name}-${input.data.name}`).join(', ')}` }, 409);
        }
        syncSecrets(project.id);
        c.header('location', `/v1/projects/${project.id}/postgres-servers/${restored.value.id}`);
        const response: PostgresServerDetails = { ...restored.value, state: 'provisioning' };
        return c.json(response, 201);
    });

    // Deletes the server with every Database on it; their backups are kept for the retention window.
    app.delete('/v1/projects/:projectId/postgres-servers/:serverId', async (c) => {
        const server = await findServer(c);
        if (server === undefined) {
            return c.json(notFound, 404);
        }
        const named = await stillNamed(c, server.projectId, server.databases.map((database) => database.id), 'a Database of this server');
        if (named !== undefined) {
            return named;
        }
        const deleted = await deleteServer(pool, server.projectId, server.id);
        return deleted ? c.body(null, 202) : c.json(notFound, 404);
    });

    // The caller's own role and the tunnel to it (decision 126, ADR-0005). A
    // POST, since the first ask creates the role: an API key needs
    // openupstream:write at every level, `read` included (decision 64).
    app.post('/v1/projects/:projectId/databases/:databaseId/proxy', async (c) => {
        const usable = await usableDatabaseOf(c, c.req.param('projectId'), c.req.param('databaseId'));
        if (usable === undefined) {
            return c.json(notFound, 404);
        }
        const { database } = usable;
        const input = proxyInput.safeParse((await body(c)) ?? {});
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        if (!accessAllows(usable.access, input.data.access ?? 'read')) {
            return c.json({ error: `your grant on this Database allows ${usable.access} at most` }, 403);
        }
        const identity = c.get('identity');
        // An API key gets roles of its own, which needs madAuth's id for it.
        if (identity.kind !== 'account-token' && identity.scopes !== undefined && identity.apiKeyId === undefined) {
            return c.json({ error: 'madAuth did not name this API key; cannot give it a role' }, 503);
        }
        const access = input.data.access ?? 'read';
        const role = await roleFor(
            pool,
            deps.kek,
            database,
            identity.kind === 'account-token' ? { accountTokenId: identity.tokenId } : { subject: identity.subject, apiKeyId: identity.apiKeyId },
            access,
        );
        if (!role.ok && role.error.kind === 'project-not-found') {
            // The Database went, or the caller was removed from the Account, while the request ran.
            return c.json(notFound, 404);
        }
        if (!role.ok) {
            deps.log?.({ msg: 'cannot open a database role', database: database.id, error: role.error.kind });
            return c.json({ error: 'cannot open the role now' }, 500);
        }
        if (role.value.created) {
            // At once, so the operator finds it with the role; the Secrets pass writes it otherwise.
            const written = await kube.applySecret(roleSecretManifest(database.projectId, role.value));
            if (!written.ok) {
                deps.log?.({ msg: 'cannot write a database role Secret; the secrets pass will', database: database.id, error: written.error });
            }
        }
        const response: DatabaseProxy = {
            access,
            user: role.value.name,
            password: role.value.password,
            database: databaseConnection(database).database,
            ...(access === 'owner' ? { owner: databaseConnection(database).user } : {}),
            tunnelUrl: `wss://${tunnelHostname(database.projectId, deps.customerDomain)}${tunnelPath(database.id, tunnelTargetOf(access))}`,
        };
        return c.json(response, role.value.created ? 201 : 200);
    });

    // Traefik's ForwardAuth asks this before it opens a database tunnel
    // (decision 126): the caller's token, the tunnel host and path it asked
    // for. Any answer but a 2xx goes back to the caller instead, so nothing
    // reaches the Project's namespace without a Member of its Account, or a
    // key of one that may write. The role's password guards the login.
    // Every refusal is a 403, never a 404: Traefik answers 404 itself while
    // a new Project's tunnel route does not exist yet, which `oup` waits
    // out, and a refusal must end its wait.
    app.get('/v1/database-tunnel', async (c) => {
        if (!mayCall(c.get('identity'), 'POST')) {
            return c.json({ error: `this API key lacks the scope ${API_KEY_SCOPES.write}` }, 403);
        }
        const projectId = tunnelProjectOf(c.req.header('x-forwarded-host') ?? '', deps.customerDomain);
        const path = TUNNEL_PATH.exec((c.req.header('x-forwarded-uri') ?? '').split('?')[0] ?? '');
        const refused = { error: 'no such Database tunnel for this caller' };
        if (projectId === undefined || path?.[1] === undefined || (c.req.header('x-forwarded-method') ?? 'GET') !== 'GET') {
            return c.json(refused, 403);
        }
        // The primary only for a role or an `owner` grant (decision 140).
        const usable = await usableDatabaseOf(c, projectId, path[1]);
        return usable === undefined || (path[2] === 'primary' && usable.access !== 'owner') ? c.json(refused, 403) : c.body(null, 204);
    });

    /** The Bucket without its Garage ids, which are ours. */
    const publicBucket = ({ id, projectId, name, createdAt }: BucketRecord): Bucket => ({ id, projectId, name, createdAt });
    /**
     * The Bucket with its key. The secret only for a caller that may write,
     * since the key may write too; Garage keeps it, so it is asked each time.
     */
    const detailsOf = async (bucket: BucketRecord, identity: Caller): Promise<Result<BucketDetails, string>> => {
        const access = {
            endpoint: `https://${bucket.name}.s3.${deps.customerDomain}`,
            region: GARAGE_REGION,
            accessKeyId: bucket.accessKeyId,
        };
        if (!mayCall(identity, 'POST')) {
            return ok({ ...publicBucket(bucket), access });
        }
        const secret = await storage.secretOf(bucket.accessKeyId);
        return secret.ok ? ok({ ...publicBucket(bucket), access: { ...access, secretAccessKey: secret.value } }) : secret;
    };
    const unavailable = (c: Context<Env>, reason: string) => {
        deps.log?.({ msg: 'object storage unavailable', error: reason });
        return c.json({ error: 'object storage is unavailable now' }, 503);
    };

    app.get('/v1/projects/:projectId/buckets', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        return c.json((await listBuckets(pool, project.id)).map(publicBucket));
    });

    app.post('/v1/projects/:projectId/buckets', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = bucketInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        // Checked first so a held Account makes no Garage calls; the schema checks again.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const created = await createBucket(pool, storage, project.id, input.data.name);
        if (!created.ok) {
            switch (created.error.kind) {
                case 'held':
                    return held(c, await holdsOf(pool, project.accountId));
                case 'name-taken':
                    return c.json({ error: `the Bucket name ${created.error.name} is taken` }, 409);
                case 'project-deleted':
                    return c.json(notFound, 404);
                case 'unavailable':
                    return unavailable(c, created.error.reason);
            }
        }
        const details = await detailsOf(created.value, c.get('identity'));
        if (!details.ok) {
            return unavailable(c, details.error);
        }
        c.header('location', `/v1/projects/${project.id}/buckets/${created.value.id}`);
        return c.json(details.value, 201);
    });

    const bucketOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getBucket(pool, project.id, id);
    };

    app.get('/v1/projects/:projectId/buckets/:bucketId', async (c) => {
        const bucket = await bucketOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('bucketId'));
        if (bucket === undefined) {
            return c.json(notFound, 404);
        }
        const details = await detailsOf(bucket, c.get('identity'));
        return details.ok ? c.json(details.value) : unavailable(c, details.error);
    });

    app.delete('/v1/projects/:projectId/buckets/:bucketId', async (c) => {
        const bucket = await bucketOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('bucketId'));
        const deleted = bucket === undefined ? 'not-found' : await deleteBucket(pool, bucket.projectId, bucket.id);
        if (bucket === undefined || deleted === 'not-found') {
            return c.json(notFound, 404);
        }
        if (deleted === 'routed') {
            return c.json({ error: 'a Route serves this Bucket; delete the Route first' }, 409);
        }
        if (deleted === 'origin') {
            return namedAsOrigin(c, 'this Bucket', await functionsNaming(pool, { bucketId: bucket.id }));
        }
        // Its objects go with the next cleanup pass; nothing written from now on would survive it.
        const revoked = await storage.deleteKey(bucket.accessKeyId);
        if (!revoked.ok) {
            deps.log?.({ msg: 'cannot delete a deleted Bucket\'s key now; the cleanup will', bucket: bucket.id, error: revoked.error });
        }
        return c.body(null, 202);
    });

    app.get('/v1/projects/:projectId/domains', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        return project === undefined ? c.json(notFound, 404) : c.json(await listDomains(pool, deps.dns?.hosting, project.id));
    });

    app.post('/v1/projects/:projectId/domains', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = domainInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const { hostname } = input.data;
        if (isReserved(hostname, [deps.customerDomain, deps.platformDomain])) {
            return c.json({ error: `hostnames under ${deps.customerDomain} and ${deps.platformDomain} are the platform's` }, 400);
        }
        const created = await createCustomDomain(pool, deps.dns?.hosting, project.id, hostname);
        if (!created.ok) {
            return created.error.kind === 'claimed'
                ? c.json({ error: `this Project has claimed ${hostname} already` }, 409)
                : c.json({ error: `${hostname} is verified for another Project` }, 409);
        }
        c.header('location', `/v1/projects/${project.id}/domains/${created.value.id}`);
        return c.json(created.value, 201);
    });

    const domainOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getDomain(pool, deps.dns?.hosting, project.id, id);
    };

    app.post('/v1/projects/:projectId/domains/:domainId/verify', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        if (domain === undefined) {
            return c.json(notFound, 404);
        }
        const verified = await verifyDomain(pool, deps.dns?.hosting, deps.lookupTxt, domain.projectId, domain.id);
        if (!verified.ok) {
            switch (verified.error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'not-published': {
                    const { txtRecord, found } = verified.error;
                    // In a zone of ours that is in use nobody is asked for the TXT record.
                    const waiting = {
                        elsewhere: `${domain.hostname} has other records in this Project's DNS zone: point it here first`,
                        starting: `the nameservers do not have the platform record of ${domain.hostname} yet; the Domain is verified by itself once they do`,
                    };
                    const dns = domain.kind === 'custom' ? domain.dns : undefined;
                    const error = dns?.delegated ? waiting[dns.pointsHere ? 'starting' : 'elsewhere'] : `no TXT record ${txtRecord.name} with the value ${txtRecord.value} yet`;
                    return c.json({ error, txtRecord, found }, 409);
                }
                case 'in-use':
                    return c.json({ error: 'this hostname is verified for another Project' }, 409);
                case 'unavailable':
                    deps.log?.({ msg: 'TXT lookup failed', domain: domain.id, error: verified.error.reason });
                    return c.json({ error: 'cannot look up the TXT record now' }, 503);
            }
        }
        return c.json(verified.value);
    });

    app.post('/v1/projects/:projectId/domains/:domainId/point', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        if (domain === undefined) {
            return c.json(notFound, 404);
        }
        const pointed = await pointDomain(pool, deps.dns?.hosting, domain.projectId, domain.id);
        if (pointed.ok) {
            return c.json(pointed.value);
        }
        switch (pointed.error.kind) {
            case 'not-found':
                return c.json(notFound, 404);
            case 'default':
                return c.json({ error: 'the default Domain points here always' }, 409);
            case 'no-zone':
                return c.json({ error: `this Project has no verified DNS zone with ${domain.hostname}; set its records at its DNS provider` }, 409);
            case 'limit':
                return c.json({ error: `a DNS zone holds at most ${pointed.error.limit} records` }, 409);
            case 'blocked': {
                const names = pointed.error.records.map(({ name, type }) => `${type} at ${name}`);
                return c.json({ error: `delete these records of the DNS zone ${pointed.error.zone} first, a platform record cannot stand beside them: ${[...new Set(names)].join(', ')}` }, 409);
            }
        }
    });

    app.delete('/v1/projects/:projectId/domains/:domainId', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        if (domain === undefined) {
            return c.json(notFound, 404);
        }
        const deleted = await deleteDomain(pool, storage, domain.projectId, domain.id);
        if (!deleted.ok) {
            return deleted.error.kind === 'not-found'
                ? c.json(notFound, 404)
                : c.json({ error: 'the default Domain is deleted with its Project only' }, 409);
        }
        for (const error of deleted.value.websiteErrors) {
            deps.log?.({ msg: 'cannot stop serving a Bucket that has no Route left', domain: domain.id, error });
        }
        return c.body(null, 204);
    });

    // Mail domains (decisions 241, 253 and 255): Members with a role and Account tokens with one, as for Domains.
    const mailOff = { error: 'this installation has no Mail' };

    app.get('/v1/projects/:projectId/mail/domains', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        return deps.mail === undefined ? c.json(mailOff, 503) : c.json(await listMailDomains(pool, deps.mail.hostDomain, project.id));
    });

    app.post('/v1/projects/:projectId/mail/domains', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        if (deps.mail === undefined) {
            return c.json(mailOff, 503);
        }
        const input = mailDomainInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const { domain, bounceLabel = DEFAULT_BOUNCE_LABEL } = input.data;
        const { hostDomain } = deps.mail;
        if (isReserved(domain, [deps.customerDomain, deps.platformDomain, hostDomain])) {
            return c.json({ error: `names under ${deps.customerDomain}, ${deps.platformDomain} and ${hostDomain} are the platform's` }, 400);
        }
        const created = await createMailDomain(pool, hostDomain, project.id, { domain, bounceLabel });
        if (!created.ok) {
            switch (created.error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'claimed':
                    return c.json({ error: `this Project has the Mail domain ${domain} already` }, 409);
                case 'too-many':
                    return c.json({ error: `a Project has at most ${created.error.limit} Mail domains` }, 409);
                case 'held':
                    return held(c, await holdsOf(pool, project.accountId));
            }
        }
        c.header('location', `/v1/projects/${project.id}/mail/domains/${created.value.id}`);
        return c.json(created.value, 201);
    });

    app.get('/v1/projects/:projectId/mail/domains/:mailDomainId', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const id = c.req.param('mailDomainId');
        if (project !== undefined && deps.mail === undefined) {
            return c.json(mailOff, 503);
        }
        const mail = project === undefined || deps.mail === undefined || !UUID.test(id) ? undefined : await getMailDomain(pool, deps.mail.hostDomain, project.id, id);
        return mail === undefined ? c.json(notFound, 404) : c.json(mail);
    });

    /** Looks the records up now: 200 with the Mail domain as it is then, whether they were found or not. */
    app.post('/v1/projects/:projectId/mail/domains/:mailDomainId/verify', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const id = c.req.param('mailDomainId');
        if (project !== undefined && deps.mail === undefined) {
            return c.json(mailOff, 503);
        }
        const claim = project === undefined || !UUID.test(id) ? undefined : await mailDomainForCheck(pool, project.id, id);
        if (project === undefined || deps.mail === undefined || claim === undefined) {
            return c.json(notFound, 404);
        }
        const { hostDomain, dns } = deps.mail;
        const found = await lookUpRecords(dns, hostDomain, claim);
        if (!found.ok) {
            deps.log?.({ msg: 'cannot look up a Mail domain\'s records', mailDomain: claim.id, error: found.error });
            return c.json({ error: 'cannot look up the DNS records now' }, 503);
        }
        await recordCheck(pool, claim.id, found.value);
        const mail = await getMailDomain(pool, hostDomain, project.id, claim.id);
        return mail === undefined ? c.json(notFound, 404) : c.json(mail);
    });

    /** Also on an installation that has turned Mail off: what is there can go. */
    app.delete('/v1/projects/:projectId/mail/domains/:mailDomainId', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const id = c.req.param('mailDomainId');
        const deleted = project !== undefined && UUID.test(id) && (await deleteMailDomain(pool, project.id, id));
        return deleted ? c.body(null, 204) : c.json(notFound, 404);
    });

    /** The caller's Mail domain a grant is on; undefined for anything else. */
    const mailDomainOf = async (c: Context<Env>, projectId: string, id: string) => {
        const project = await projectOf(c.get('accountIds'), projectId);
        return project === undefined || deps.mail === undefined || !UUID.test(id) ? undefined : getMailDomain(pool, deps.mail.hostDomain, project.id, id);
    };

    // Delivery events, the Suppression list and the webhook (decisions 250 and 265). They are read and removed also where Mail is off.
    /** Its Account's send limit and pause (decision 266). */
    app.get('/v1/projects/:projectId/mail/sending', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        return deps.mail === undefined ? c.json(mailOff, 503) : c.json(await mailSending(pool, project.accountId));
    });

    app.get('/v1/projects/:projectId/mail/events', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const query = mailEventsQuery.safeParse(c.req.query());
        if (!query.success) {
            return c.json(invalid(query.error.issues), 400);
        }
        const { message, limit = MAIL_LIMITS.defaultListed, ...rest } = query.data;
        return c.json(await listMailEvents(pool, project.id, { ...rest, limit, messageId: message }));
    });

    app.get('/v1/projects/:projectId/mail/suppressions', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const query = mailSuppressionsQuery.safeParse(c.req.query());
        if (!query.success) {
            return c.json(invalid(query.error.issues), 400);
        }
        return c.json(await listMailSuppressions(pool, project.id, { ...query.data, limit: query.data.limit ?? MAIL_LIMITS.defaultListed }));
    });

    app.delete('/v1/projects/:projectId/mail/suppressions/:address', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const deleted = project !== undefined && (await deleteMailSuppression(pool, project.id, c.req.param('address')));
        return deleted ? c.body(null, 204) : c.json(notFound, 404);
    });

    app.get('/v1/projects/:projectId/mail/webhook', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const webhook = project === undefined ? undefined : await getMailWebhook(pool, project.id);
        return webhook === undefined ? c.json(notFound, 404) : c.json(webhook);
    });

    app.put('/v1/projects/:projectId/mail/webhook', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        if (deps.mail === undefined) {
            return c.json(mailOff, 503);
        }
        const input = mailWebhookInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const put = await putMailWebhook(pool, deps.kek, project.id, input.data.url);
        if (!put.ok) {
            throw new Error(`cannot seal a webhook secret: ${put.error.kind}`);
        }
        return put.value === undefined ? c.json(notFound, 404) : c.json(put.value, put.value.secret === undefined ? 200 : 201);
    });

    /** Replaces the secret; the old one signs beside the new for a day. */
    app.post('/v1/projects/:projectId/mail/webhook/secret', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const rotated = await rotateMailWebhookSecret(pool, deps.kek, project.id);
        if (!rotated.ok) {
            throw new Error(`cannot seal a webhook secret: ${rotated.error.kind}`);
        }
        return rotated.value === undefined ? c.json(notFound, 404) : c.json(rotated.value);
    });

    app.delete('/v1/projects/:projectId/mail/webhook', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const deleted = project !== undefined && (await deleteMailWebhook(pool, project.id));
        return deleted ? c.body(null, 204) : c.json(notFound, 404);
    });

    // Grants on a Mail domain (decisions 242 and 262): which Services and Jobs of the Project send from it.
    app.put('/v1/projects/:projectId/mail/domains/:mailDomainId/grants/:holderId', async (c) => {
        const mail = await mailDomainOf(c, c.req.param('projectId'), c.req.param('mailDomainId'));
        const holderId = c.req.param('holderId');
        if (mail === undefined) {
            return c.json(notFound, 404);
        }
        const granted = UUID.test(holderId) && (await putMailGrant(pool, mail.projectId, mail.id, holderId));
        const after = granted ? await mailDomainOf(c, mail.projectId, mail.id) : undefined;
        return after === undefined ? c.json({ error: 'no Service or Job with that id in the Project' }, 404) : c.json(after);
    });

    app.delete('/v1/projects/:projectId/mail/domains/:mailDomainId/grants/:holderId', async (c) => {
        const mail = await mailDomainOf(c, c.req.param('projectId'), c.req.param('mailDomainId'));
        const holderId = c.req.param('holderId');
        const deleted = mail !== undefined && UUID.test(holderId) && (await deleteMailGrant(pool, mail.projectId, mail.id, holderId));
        return deleted ? c.body(null, 204) : c.json(notFound, 404);
    });

    // Sending (decision 242). A body is read only once the caller's Project is known and there is room for it.
    const messageBudget = deps.mail?.budget ?? mailBudget();
    const messageTooLarge = { error: `a request has at most ${MAIL_LIMITS.maxRequestBytes} bytes (12 MiB)` };
    app.post(
        '/v1/projects/:projectId/mail/messages',
        async (c, next) => {
            const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
            if (project === undefined) {
                return c.json(notFound, 404);
            }
            if (deps.mail === undefined) {
                return c.json(mailOff, 503);
            }
            const bytes = declaredBytes(c.req.header('content-length'));
            if (bytes > MAIL_LIMITS.maxRequestBytes) {
                return c.json(messageTooLarge, 413);
            }
            const release = messageBudget.reserve(project.id, bytes);
            if (release === undefined) {
                c.header('retry-after', '1');
                return c.json({ error: 'too many large Messages at once; try again in a moment' }, 503);
            }
            return next().finally(release);
        },
        async (c) => {
            if (deps.mail === undefined) {
                return c.json(mailOff, 503);
            }
            const read = await readWithin(c.req.raw.body, MAIL_LIMITS.maxRequestBytes);
            if (!read.ok) {
                return read.error === 'too-large' ? c.json(messageTooLarge, 413) : c.json({ error: 'the request took too long to arrive' }, 408);
            }
            const sent = await sendMessage({ pool, kek: deps.kek, hostDomain: deps.mail.hostDomain }, c.req.param('projectId'), undefined, read.value);
            return c.json(sent.body, sent.status);
        },
    );

    // DNS zones (decisions 246 and 254): what the Accounts want; nothing serves them yet.
    const dns = deps.dns;
    if (dns === undefined) {
        for (const path of ['/v1/projects/:projectId/dns-zones/*', '/v1/admin/dns-zones/*']) {
            app.all(path, (c) => c.json({ error: 'DNS hosting is not set up on this installation' }, 503));
        }
    } else {
        const { hosting } = dns;
        const zoneOf = async (c: Context<Env>, projectId: string, id: string) => {
            const project = await projectOf(c.get('accountIds'), projectId);
            return project === undefined || !UUID.test(id) ? undefined : getZone(pool, hosting, project.id, id);
        };
        const full = (c: Context<Env>, limit: number) => c.json({ error: `a DNS zone holds at most ${limit} records` }, 409);
        const recordRefused = (c: Context<Env>, error: RecordError) => {
            switch (error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'invalid':
                    return c.json({ error: error.reason }, 400);
                case 'conflict':
                    return c.json({ error: error.reason }, 409);
                case 'limit':
                    return full(c, error.limit);
            }
        };

        /** Takes a domain's zone from the Project that holds it, e.g. for the domain's owner (ADR-0026). */
        app.post('/v1/admin/dns-zones/release', async (c) => {
            const refused = notAdmin(c, 'take a DNS zone from its Project');
            if (refused !== undefined) {
                return refused;
            }
            const input = dnsZoneInput.safeParse(await body(c));
            if (!input.success) {
                return c.json(invalid(input.error.issues), 400);
            }
            const released = await releaseZone(pool, input.data.domain);
            deps.log?.({ msg: 'DNS zone released by an admin', domain: input.data.domain, found: released !== undefined });
            return released === undefined ? c.json(notFound, 404) : c.json(released);
        });

        app.get('/v1/projects/:projectId/dns-zones', async (c) => {
            const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
            return project === undefined ? c.json(notFound, 404) : c.json(await listZones(pool, hosting, project.id));
        });

        app.post('/v1/projects/:projectId/dns-zones', async (c) => {
            const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
            if (project === undefined) {
                return c.json(notFound, 404);
            }
            const input = dnsZoneInput.safeParse(await body(c));
            if (!input.success) {
                return c.json(invalid(input.error.issues), 400);
            }
            const { domain } = input.data;
            // Below one of ours, or above it: a zone there would answer for our names too.
            const ours = [deps.customerDomain, deps.platformDomain, ...hosting.nameservers];
            if (isReserved(domain, ours) || ours.some((name) => name.endsWith(`.${domain}`))) {
                return c.json({ error: `${domain} is the platform's` }, 400);
            }
            const created = await createZone(pool, hosting, project.id, domain);
            if (!created.ok) {
                switch (created.error.kind) {
                    case 'project-deleted':
                        return c.json(notFound, 404);
                    case 'held':
                        return held(c, await holdsOf(pool, project.accountId));
                    case 'exists':
                        return c.json({ error: `this Project has a DNS zone for ${domain} already` }, 409);
                    case 'covered':
                        return c.json({ error: `this Project has the DNS zone ${created.error.by}; add the records of ${domain} there` }, 409);
                    case 'limit':
                        return c.json({ error: `this Account may have ${created.error.limit} DNS zones; ask us for more` }, 409);
                }
            }
            c.header('location', `/v1/projects/${project.id}/dns-zones/${created.value.id}`);
            return c.json(created.value, 201);
        });

        app.get('/v1/projects/:projectId/dns-zones/:zoneId', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            return zone === undefined ? c.json(notFound, 404) : c.json(zone);
        });

        app.post('/v1/projects/:projectId/dns-zones/:zoneId/verify', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            if (zone === undefined) {
                return c.json(notFound, 404);
            }
            const verified = await verifyZone(pool, hosting, { lookupTxt: deps.lookupTxt, lookupDelegation: dns.lookupDelegation, lookupDs: dns.lookupDs }, zone.projectId, zone.id);
            if (!verified.ok) {
                const { error } = verified;
                switch (error.kind) {
                    case 'not-found':
                        return c.json(notFound, 404);
                    case 'not-proven': {
                        const { txtRecord, found, nameservers, delegatedTo } = error;
                        return c.json(
                            {
                                error: `no TXT record ${txtRecord.name} with the value ${txtRecord.value} yet, and ${zone.domain} is not delegated to ${nameservers.join(' and ')}`,
                                txtRecord,
                                found,
                                nameservers,
                                delegatedTo,
                            },
                            409,
                        );
                    }
                    case 'in-use':
                        return c.json({ error: `${zone.domain} is delegated to the DNS zone of another Project; prove it by delegation, or have that zone deleted` }, 409);
                    case 'overlaps':
                        return c.json(
                            {
                                error: error.ownProject
                                    ? `this Project has the DNS zone ${error.domain}; add the records of ${zone.domain} there and delete this zone`
                                    : `another Project has the DNS zone ${error.domain}, and one cannot be above or below another; have it deleted, or ask us`,
                            },
                            409,
                        );
                    case 'too-many-records':
                        return c.json({ error: `with the records of ${error.merged.join(', ')}, which move into it, ${zone.domain} would have ${error.records}; a DNS zone holds at most ${error.limit}` }, 409);
                    case 'delegated-away':
                        return c.json(
                            { error: `the NS records of ${error.name} hand it to other nameservers, and the records of this Project's DNS zone ${error.child} below it would no longer be answered; delete those NS records or that zone first` },
                            409,
                        );
                    case 'platform-beside':
                        return c.json(
                            {
                                error: `${error.child} would move into ${zone.domain}, where its platform record cannot stand beside its ${error.types.join(', ')} records; delete those or the platform record first`,
                            },
                            409,
                        );
                    case 'child-signed':
                        return c.json({ error: `the records of ${error.child} would move into ${zone.domain}, but ${error.child} is signed: ${dsInUse(error.child, error.until)}` }, 409);
                    case 'unavailable':
                        deps.log?.({ msg: 'DNS zone proof lookup failed', zone: zone.id, error: error.reason });
                        return c.json({ error: 'cannot look up the proofs now' }, 503);
                }
            }
            return c.json(verified.value);
        });

        const signingRefused = (c: Context<Env>, zone: DnsZone, error: SigningError) => {
            switch (error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'not-in-use':
                    return c.json({ error: `${zone.domain} is not delegated to ${zone.nameservers.join(' and ')} alone yet; a zone is signed after that` }, 409);
                case 'ds-in-use':
                    return c.json({ error: `signing ${zone.domain} cannot stop now: ${dsInUse(zone.domain, error.until)}`, until: error.until?.toISOString() ?? null }, 409);
                case 'unavailable':
                    deps.log?.({ msg: 'DS record lookup failed', zone: zone.id, error: error.reason });
                    return c.json({ error: 'cannot look up the DS record now' }, 503);
            }
        };

        app.post('/v1/projects/:projectId/dns-zones/:zoneId/dnssec', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            if (zone === undefined) {
                return c.json(notFound, 404);
            }
            const started = await startSigning(pool, hosting, zone.projectId, zone.id);
            return started.ok ? c.json(started.value) : signingRefused(c, zone, started.error);
        });

        app.delete('/v1/projects/:projectId/dns-zones/:zoneId/dnssec', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            if (zone === undefined) {
                return c.json(notFound, 404);
            }
            const stopped = await stopSigning(pool, hosting, dns.lookupDs, zone.projectId, zone.id);
            return stopped.ok ? c.json(stopped.value) : signingRefused(c, zone, stopped.error);
        });

        app.delete('/v1/projects/:projectId/dns-zones/:zoneId', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            const deleted = zone === undefined ? 'not-found' : await deleteZone(pool, zone.projectId, zone.id, c.req.query('confirm'));
            return deleted === 'deleted'
                ? c.body(null, 204)
                : deleted === 'not-found' || zone === undefined
                  ? c.json(notFound, 404)
                  : c.json({ error: `every answer for ${zone.domain} stops, e-mail included; confirm with ?confirm=${zone.domain}` }, 409);
        });

        app.get('/v1/projects/:projectId/dns-zones/:zoneId/records', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            return zone === undefined ? c.json(notFound, 404) : c.json(await listRecords(pool, zone.id));
        });

        app.post('/v1/projects/:projectId/dns-zones/:zoneId/records', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            if (zone === undefined) {
                return c.json(notFound, 404);
            }
            const input = dnsRecordInput.safeParse(await body(c));
            if (!input.success) {
                return c.json(invalid(input.error.issues), 400);
            }
            const created = await createRecord(pool, hosting, zone.id, recordOf(input.data));
            return created.ok ? c.json(created.value, 201) : recordRefused(c, created.error);
        });

        app.put('/v1/projects/:projectId/dns-zones/:zoneId/records/:recordId', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            const recordId = c.req.param('recordId');
            if (zone === undefined || !UUID.test(recordId)) {
                return c.json(notFound, 404);
            }
            const input = dnsRecordInput.safeParse(await body(c));
            if (!input.success) {
                return c.json(invalid(input.error.issues), 400);
            }
            const updated = await updateRecord(pool, hosting, zone.id, recordId, recordOf(input.data));
            return updated.ok ? c.json(updated.value) : recordRefused(c, updated.error);
        });

        app.delete('/v1/projects/:projectId/dns-zones/:zoneId/records/:recordId', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            const recordId = c.req.param('recordId');
            return zone !== undefined && UUID.test(recordId) && (await deleteRecord(pool, zone.id, recordId)) ? c.body(null, 204) : c.json(notFound, 404);
        });

        app.get('/v1/projects/:projectId/dns-zones/:zoneId/zone-file', async (c) => {
            const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
            return zone === undefined ? c.json(notFound, 404) : c.json({ zoneFile: await exportZone(pool, zone) });
        });

        app.post(
            '/v1/projects/:projectId/dns-zones/:zoneId/import',
            // JSON escapes can double the file's length.
            bodyLimit({ maxSize: 2 * MAX_ZONE_FILE_LENGTH, onError: (c) => c.json({ error: `a zone file has at most ${MAX_ZONE_FILE_LENGTH} characters` }, 413) }),
            async (c) => {
                const zone = await zoneOf(c, c.req.param('projectId'), c.req.param('zoneId'));
                if (zone === undefined) {
                    return c.json(notFound, 404);
                }
                const input = dnsZoneFileInput.safeParse(await body(c));
                if (!input.success) {
                    return c.json(invalid(input.error.issues), 400);
                }
                const imported = await importZone(pool, hosting, zone.id, input.data.zoneFile);
                if (imported.ok) {
                    return c.json(imported.value);
                }
                switch (imported.error.kind) {
                    case 'not-found':
                        return c.json(notFound, 404);
                    case 'limit':
                        return full(c, imported.error.limit);
                    case 'refused': {
                        const { problems } = imported.error;
                        return c.json(
                            {
                                error: `nothing imported: ${problems.length === 1 ? 'a line is' : `${problems.length} lines are`} refused, first line ${problems[0]?.line}: ${problems[0]?.reason}`,
                                problems: problems.slice(0, MAX_LISTED_PROBLEMS),
                            },
                            400,
                        );
                    }
                }
            },
        );
    }

    app.get('/v1/projects/:projectId/domains/:domainId/routes', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        return domain === undefined ? c.json(notFound, 404) : c.json(await listRoutes(pool, domain.id));
    });

    app.post('/v1/projects/:projectId/domains/:domainId/routes', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        if (domain === undefined) {
            return c.json(notFound, 404);
        }
        const input = routeInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const data = input.data;
        const route: RouteInput =
            'serviceId' in data || 'functionId' in data
                ? data
                : { pathPrefix: data.pathPrefix, bucketId: data.bucketId, ...(data.spaFallback === undefined ? {} : { spaFallback: data.spaFallback }) };
        const created = await createRoute(pool, storage, domain.projectId, domain.id, route);
        if (!created.ok) {
            switch (created.error.kind) {
                case 'domain-not-found':
                    return c.json(notFound, 404);
                case 'bucket-not-found':
                    return c.json({ error: 'no such Bucket in this Project' }, 400);
                case 'service-not-found':
                    return c.json({ error: 'no such Service in this Project' }, 400);
                case 'service-without-port':
                    return c.json({ error: 'the Service has no port: it serves no HTTP, so no Route can send to it' }, 409);
                case 'function-not-found':
                    return c.json({ error: 'no such Function in this Project' }, 400);
                case 'prefix-taken':
                    return c.json({ error: `the Domain has a Route at ${created.error.pathPrefix}` }, 409);
                case 'spa-conflict':
                    return c.json(
                        { error: `the Bucket's other Routes have spaFallback ${created.error.spaFallback}; every Route to a Bucket has the same` },
                        409,
                    );
                case 'unavailable':
                    return unavailable(c, created.error.reason);
            }
        }
        c.header('location', `/v1/projects/${domain.projectId}/domains/${domain.id}/routes/${created.value.id}`);
        return c.json(created.value, 201);
    });

    app.delete('/v1/projects/:projectId/domains/:domainId/routes/:routeId', async (c) => {
        const domain = await domainOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('domainId'));
        const routeId = c.req.param('routeId');
        if (domain === undefined || !UUID.test(routeId)) {
            return c.json(notFound, 404);
        }
        const deleted = await deleteRoute(pool, storage, domain.id, routeId);
        if (deleted.kind === 'not-found') {
            return c.json(notFound, 404);
        }
        if (deleted.websiteError !== undefined) {
            deps.log?.({ msg: 'cannot stop serving a Bucket that has no Route left', route: routeId, error: deleted.websiteError });
        }
        return c.body(null, 204);
    });

    /** Each Project's last queued Secrets write, which the next one waits for. */
    const secretWrites = new Map<string, Promise<void>>();
    /** Projects with a queued write that has not started yet; it will read any later change too. */
    const waitingWrites = new Set<string>();

    /**
     * Writes the Project's Kubernetes Secret now, so a change reaches its
     * Services at once, without making the caller wait for Kubernetes: the
     * change is stored, and the secrets pass writes it again within one
     * interval if this fails. A Project's writes run one after another, each
     * reading the values when it starts, so an earlier write that reads
     * before a change cannot land after the write that follows it. At most
     * one write waits: it reads every change made before it starts.
     */
    const syncSecrets = (projectId: string): void => {
        if (waitingWrites.has(projectId)) {
            return;
        }
        waitingWrites.add(projectId);
        const write = (secretWrites.get(projectId) ?? Promise.resolve())
            .then(() => {
                waitingWrites.delete(projectId);
                return syncProjectSecrets({ pool, kube, kek: deps.kek }, projectId);
            })
            .then(
                (synced) => {
                    if (!synced.ok) {
                        deps.log?.({ msg: 'cannot write the Secrets of a Project', projectId, error: synced.error });
                    }
                },
                (error: unknown) =>
                    deps.log?.({ msg: 'cannot write the Secrets of a Project', projectId, error: error instanceof Error ? error.message : String(error) }),
            );
        secretWrites.set(projectId, write);
        void write.then(() => {
            if (secretWrites.get(projectId) === write) {
                secretWrites.delete(projectId);
            }
        });
    };

    app.get('/v1/projects/:projectId/secrets', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        return project === undefined ? c.json(notFound, 404) : c.json(await listSecrets(pool, project.id));
    });

    app.put('/v1/projects/:projectId/secrets/:name', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const name = c.req.param('name');
        if (!SECRET_NAME.test(name)) {
            return c.json({ error: 'a Secret name is an environment variable name: letters, digits and _, not starting with a digit' }, 400);
        }
        const input = secretValueInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const stored = await putSecret(pool, deps.kek, project.id, { name, value: input.data.value });
        if (!stored.ok) {
            switch (stored.error.kind) {
                case 'too-large':
                    return c.json(
                        { error: `the Secrets of a Service or Job that names this one would take ${stored.error.bytes} bytes together, more than ${ENVIRONMENT_LIMITS.maxNamedSecretsTotalBytes}` },
                        400,
                    );
                case 'too-many':
                    return c.json({ error: `a Project has at most ${SECRETS_MAX_PER_PROJECT} Secrets` }, 409);
                case 'project-not-found':
                    return c.json(notFound, 404);
                case 'invalid-name':
                case 'envelope':
                    throw new Error(`cannot store the Secret: ${stored.error.kind}`);
            }
        }
        syncSecrets(project.id);
        const created = stored.value.createdAt === stored.value.updatedAt;
        if (created) {
            c.header('location', `/v1/projects/${project.id}/secrets/${name}`);
        }
        return c.json(stored.value, created ? 201 : 200);
    });

    app.delete('/v1/projects/:projectId/secrets/:name', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const deleted = project === undefined ? ({ kind: 'not-found' } as const) : await deleteSecret(pool, project.id, c.req.param('name'));
        if (deleted.kind === 'not-found' || project === undefined) {
            return c.json(notFound, 404);
        }
        if (deleted.kind === 'in-use') {
            // Its containers would start without a value their definition says they read (decision 170).
            const users = deleted.usedBy.map((user) => `${DEFINITION_NOUN[user.kind]} ${user.name}`);
            return c.json({ error: `${users.join(', ')} ${users.length === 1 ? 'names' : 'name'} this Secret; take it out of ${users.length === 1 ? 'its' : 'their'} secrets first`, usedBy: deleted.usedBy }, 409);
        }
        syncSecrets(project.id);
        return c.body(null, 204);
    });

    /**
     * Why what a definition is given for its containers' environment
     * (decision 170) is refused, as the response, or undefined: the lists'
     * own rules, a named Secret the Project has not (found now, not when a
     * container starts), and the named values' size together. `kept` is
     * what the definition keeps of the list a change leaves out.
     */
    /**
     * The Databases a definition is given to name (decision 173), by id, or
     * the response that refuses them: a name twice (400), a Database the
     * Project has not (409, naming it), and a role of its own where there
     * cannot be one: in a Database from before the group roles (409), or
     * for a definition whose name is too long for a Postgres role (400).
     * Undefined when none are given: the list stays as it is.
     */
    const databasesFor = async (
        c: Context<Env>,
        projectId: string,
        definition: Pick<Definition, 'kind' | 'name'>,
        given: readonly { readonly name: string; readonly access?: DefinitionDatabaseAccess | undefined }[] | undefined,
    ): Promise<Result<readonly StoredDatabase[] | undefined, Response>> => {
        if (given === undefined) {
            return ok(undefined);
        }
        const names = given.map((database) => database.name);
        const twice = names.find((name, at) => names.indexOf(name) !== at);
        if (twice !== undefined) {
            return err(c.json({ error: `the Database ${twice} is named twice` }, 400));
        }
        const found = await pool.query<{ id: string; name: string; group_roles: boolean }>(
            'select id, name, group_roles from databases where project_id = $1 and deleted_at is null and name = any ($2)',
            [projectId, names],
        );
        const unknown = names.filter((name) => !found.rows.some((row) => row.name === name));
        if (unknown.length > 0) {
            return err(c.json({ error: `the Project has no Database ${unknown.join(', ')}`, unknown }, 409));
        }
        const wanted = given.map((database) => ({ row: found.rows.find((row) => row.name === database.name) as { id: string; name: string; group_roles: boolean }, access: database.access ?? 'own' }));
        const own = wanted.filter((database) => database.access === 'own');
        const noun = definition.kind === 'service' ? 'Service' : 'Job';
        if (own.length > 0 && definition.name.length > MAX_NAME_WITH_OWN_ROLE) {
            return err(c.json({ error: `a ${noun} with a name longer than ${MAX_NAME_WITH_OWN_ROLE} characters cannot have a role of its own in a Database; name it with access owner, or give the ${noun} a shorter name` }, 400));
        }
        const before = own.find((database) => !database.row.group_roles);
        if (before !== undefined) {
            return err(
                c.json({ error: `the Database ${before.row.name} was created before a ${noun} could have a role of its own in it; name it with access owner, or create the Database again` }, 409),
            );
        }
        return ok(wanted.map((database) => ({ id: database.row.id, access: database.access })));
    };
    /**
     * Gives a definition its roles in the Databases it now names with a role
     * of its own, takes the login from the others it has, and writes their
     * Secrets. Until then the operators leave the definition as it is.
     */
    const syncRoles = async (projectId: string, definition: Definition, stored: readonly StoredDatabase[] | undefined): Promise<void> => {
        if (stored === undefined) {
            return;
        }
        const synced = await syncDefinitionRoles(pool, deps.kek, projectId, definition, stored.filter((database) => database.access === 'own').map((database) => database.id));
        if (!synced.ok) {
            return Promise.reject(new Error(`cannot store the Database roles of ${definition.kind} ${definition.id}: ${synced.error.kind}`));
        }
        syncSecrets(projectId);
    };

    const unknownRefusal = (c: Context<Env>, unknown: readonly string[]) =>
        c.json({ error: `the Project has no Secret ${unknown.join(', ')}; set ${unknown.length === 1 ? 'it' : 'them'} first (oup secret set)`, unknown }, 409);

    const environmentRefusal = async (c: Context<Env>, projectId: string, given: EnvironmentInput, kept: EnvironmentInput = {}) => {
        const problem = environmentProblem(given, kept);
        if (problem !== undefined) {
            return c.json({ error: problem }, 400);
        }
        const names = given.secrets ?? [];
        const unknown = await unknownSecrets(pool, projectId, names);
        if (unknown.length > 0) {
            return unknownRefusal(c, unknown);
        }
        const bytes = names.length === 0 ? 0 : await namedSecretsBytes(pool, projectId, names);
        return bytes > ENVIRONMENT_LIMITS.maxNamedSecretsTotalBytes
            ? c.json({ error: `the named Secrets take ${bytes} bytes together, more than ${ENVIRONMENT_LIMITS.maxNamedSecretsTotalBytes}` }, 400)
            : undefined;
    };

    // Keys (decision 167, docs/adr/0012-keys.md): managed here by owners and
    // developers; their material is never returned. Encrypting and
    // decrypting are the key API's, not this one's.
    app.get('/v1/projects/:projectId/keys', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        return project === undefined ? c.json(notFound, 404) : c.json(await listKeys(pool, project.id));
    });

    app.post('/v1/projects/:projectId/keys', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = keyInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const created = await createKey(pool, deps.kek, project.id, input.data.name);
        if (!created.ok) {
            switch (created.error.kind) {
                case 'name-taken':
                    return c.json({ error: `the Project has a Key ${created.error.name} already; one pending deletion keeps its name until it is erased or restored` }, 409);
                case 'too-many':
                    return c.json({ error: `a Project has at most ${created.error.limit} Keys, those pending deletion included` }, 409);
                case 'held':
                    return held(c, await holdsOf(pool, project.accountId));
                case 'not-found':
                    return c.json(notFound, 404);
                case 'pending-deletion':
                case 'not-pending-deletion':
                case 'too-many-versions':
                case 'holder-not-found':
                case 'sealing':
                    throw new Error(`cannot create the Key: ${created.error.kind}`);
            }
        }
        c.header('location', `/v1/projects/${project.id}/keys/${created.value.id}`);
        return c.json(created.value, 201);
    });

    /** The caller's live Project, if it has a role there, and the id if it can be a Key's. */
    const keyProjectOf = async (c: Context<Env>) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId') ?? '');
        const id = c.req.param('keyId') ?? '';
        return project === undefined || !UUID.test(id) ? undefined : { project, id };
    };

    app.get('/v1/projects/:projectId/keys/:keyId', async (c) => {
        const found = await keyProjectOf(c);
        const key = found === undefined ? undefined : await getKey(pool, found.project.id, found.id);
        return key === undefined ? c.json(notFound, 404) : c.json(key);
    });

    app.post('/v1/projects/:projectId/keys/:keyId/rotate', async (c) => {
        const found = await keyProjectOf(c);
        if (found === undefined) {
            return c.json(notFound, 404);
        }
        const rotated = await rotateKey(pool, deps.kek, found.project.id, found.id);
        if (!rotated.ok) {
            switch (rotated.error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'pending-deletion':
                    return c.json({ error: 'the Key is pending deletion; restore it first' }, 409);
                case 'too-many-versions':
                    return c.json({ error: `a Key has at most ${rotated.error.limit} versions` }, 409);
                case 'name-taken':
                case 'too-many':
                case 'held':
                case 'holder-not-found':
                case 'not-pending-deletion':
                case 'sealing':
                    throw new Error(`cannot rotate the Key: ${rotated.error.kind}`);
            }
        }
        return c.json(rotated.value);
    });

    /** Not deleted at once: pending deletion for KEY_LIMITS.deletionDays days, then erased by the cleanup. */
    app.delete('/v1/projects/:projectId/keys/:keyId', async (c) => {
        const found = await keyProjectOf(c);
        const key = found === undefined ? undefined : await scheduleKeyDeletion(pool, found.project.id, found.id);
        return key === undefined ? c.json(notFound, 404) : c.json(key);
    });

    app.post('/v1/projects/:projectId/keys/:keyId/restore', async (c) => {
        const found = await keyProjectOf(c);
        if (found === undefined) {
            return c.json(notFound, 404);
        }
        const restored = await restoreKey(pool, found.project.id, found.id);
        if (!restored.ok) {
            switch (restored.error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'not-pending-deletion':
                    return c.json({ error: 'the Key is not pending deletion' }, 409);
                case 'name-taken':
                case 'too-many':
                case 'too-many-versions':
                case 'held':
                case 'holder-not-found':
                case 'pending-deletion':
                case 'sealing':
                    throw new Error(`cannot restore the Key: ${restored.error.kind}`);
            }
        }
        return c.json(restored.value);
    });

    /** The record of a Key's calls (decision 169), newest first. */
    app.get('/v1/projects/:projectId/keys/:keyId/calls', async (c) => {
        const found = await keyProjectOf(c);
        const query = keyCallsQuery.safeParse({ limit: c.req.query('limit'), before: c.req.query('before') });
        if (!query.success) {
            return c.json(invalid(query.error.issues), 400);
        }
        const calls = found === undefined ? undefined : await listKeyCalls(pool, found.project.id, found.id, query.data.limit ?? KEY_CALL_LIMITS.defaultListed, query.data.before);
        return calls === undefined ? c.json(notFound, 404) : c.json(calls);
    });

    // Grants on a Key (decision 168): which Services and Jobs of the Project
    // may encrypt or decrypt with it through the key API. Members cannot.
    app.put('/v1/projects/:projectId/keys/:keyId/grants/:holderId', async (c) => {
        const found = await keyProjectOf(c);
        const holderId = c.req.param('holderId');
        if (found === undefined) {
            return c.json(notFound, 404);
        }
        const input = keyGrantInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const granted = UUID.test(holderId)
            ? await putKeyGrant(pool, found.project.id, found.id, holderId, input.data.access)
            : ({ ok: false, error: { kind: 'holder-not-found' } } as const);
        if (!granted.ok) {
            switch (granted.error.kind) {
                case 'not-found':
                    return c.json(notFound, 404);
                case 'holder-not-found':
                    return c.json({ error: 'no Service or Job with that id in the Project' }, 404);
                case 'pending-deletion':
                    return c.json({ error: 'the Key is pending deletion; restore it first' }, 409);
                case 'name-taken':
                case 'too-many':
                case 'too-many-versions':
                case 'held':
                case 'not-pending-deletion':
                case 'sealing':
                    throw new Error(`cannot grant the Key: ${granted.error.kind}`);
            }
        }
        return c.json(granted.value);
    });

    app.delete('/v1/projects/:projectId/keys/:keyId/grants/:holderId', async (c) => {
        const found = await keyProjectOf(c);
        const holderId = c.req.param('holderId');
        const deleted = found !== undefined && UUID.test(holderId) && (await deleteKeyGrant(pool, found.project.id, found.id, holderId));
        return deleted ? c.body(null, 204) : c.json(notFound, 404);
    });

    /**
     * The state from the Deployment, compared with the spec the row asks for
     * now (`wanted`, from listServiceRows); `unknown` when Kubernetes cannot be
     * asked, rather than failing the request.
     */
    const serviceStateFor = async (service: Service, wanted: ServiceRow | undefined): Promise<ServiceState> => {
        const deployment = await kube.readDeployment(projectNamespace(service.projectId), serviceObjectName(service));
        if (!deployment.ok) {
            deps.log?.({ msg: 'cannot read Deployment', service: service.id, error: deployment.error });
            return 'unknown';
        }
        return serviceStateOf(deployment.value, wanted === undefined ? '' : serviceSpecVersion(wanted));
    };
    /** The Services with their state; the rows they are compared with are read once for all of them. */
    /** Which of a definition's Secrets and Variables the platform's variables for the Project's Databases override. */
    const overriddenOf = (definition: { readonly secrets: readonly string[]; readonly variables: Readonly<Record<string, string>> }, databases: readonly { readonly name: string }[]): string[] => {
        const platform = new Set(databaseEnvNames(databases));
        return [...definition.secrets, ...Object.keys(definition.variables)].filter((name) => platform.has(name));
    };

    /** The state of a Service whose rollout waits for its pre-deploy Job (decision 173), or undefined. */
    const preDeployStateOf = (service: Service): ServiceState | undefined =>
        service.preDeploy?.state === 'pending' || service.preDeploy?.state === 'running' ? 'pre-deploy' : service.preDeploy?.state === 'failed' ? 'pre-deploy-failed' : undefined;
    /** Starts the pre-deploy run of a Service right after its deploy, without waiting for the pass. */
    const startPreDeploy = (service: Service): void => {
        if (service.preDeploy?.state === 'pending') {
            void preDeployPass({ pool, kube, defaultSite, log: (entry) => deps.log?.(entry) }, service.id).catch((error: unknown) =>
                deps.log?.({ msg: 'pre-deploy: cannot start', service: service.id, error: error instanceof Error ? error.message : String(error) }),
            );
        }
    };
    /** Why a pre-deploy Job cannot be this one, as the response, or undefined: it is a Job of the Service's Project. */
    const preDeployRefusal = async (c: Context<Env>, projectId: string, jobId: string | null | undefined) =>
        typeof jobId === 'string' && (await getJob(pool, projectId, jobId)) === undefined ? c.json({ error: `the Project has no Job ${jobId}` }, 409) : undefined;

    const servicesDetails = async (services: readonly Service[]): Promise<ServiceDetails[]> => {
        const projectIds = [...new Set(services.map((service) => service.projectId))];
        const site = await defaultSite();
        if (site === undefined) {
            return services.map((service) => ({ ...service, state: 'unknown', overridden: [] }));
        }
        const rows = (await Promise.all(projectIds.map((projectId) => listServiceRows(pool, site, projectId)))).flat();
        return Promise.all(
            services.map(async (service) => {
                const row = rows.find((candidate) => candidate.service.id === service.id);
                return { ...service, state: preDeployStateOf(service) ?? (await serviceStateFor(service, row)), overridden: overriddenOf(service, row?.databases ?? []) };
            }),
        );
    };
    const serviceDetails = async (service: Service): Promise<ServiceDetails> => (await servicesDetails([service]))[0] as ServiceDetails;

    /** The digest the image points at now, as the registry answers it with the Service's credentials. */
    const resolve = async (image: string, auth: RegistryAuth | undefined): Promise<Result<string, ResolveError>> => {
        const reference = parseImageReference(image);
        return reference.ok ? resolveDigest(deps.registry, reference.value, auth) : { ok: false, error: { kind: 'invalid', reason: reference.error } };
    };
    const unresolved = (c: Context<Env>, image: string, error: ResolveError) => {
        switch (error.kind) {
            case 'invalid':
                return c.json({ error: `invalid image ${image}: ${error.reason}` }, 400);
            case 'not-found':
                return c.json({ error: `the registry has no image ${image}` }, 400);
            case 'unauthorized':
                return c.json({ error: `the registry refused to serve ${image}; check registryAuth` }, 400);
            case 'forbidden-address':
                return c.json({ error: `${error.host} is not a public registry` }, 400);
            case 'unavailable':
                deps.log?.({ msg: 'registry unavailable', image, error: error.reason });
                return c.json({ error: `the registry of ${image} cannot be reached now` }, 503);
        }
    };
    const registryOf = (image: string) => {
        const reference = parseImageReference(image);
        return reference.ok ? reference.value.registry : undefined;
    };
    const sameRegistry = (a: string, b: string) => registryOf(a) !== undefined && registryOf(a) === registryOf(b);
    /** Seals credentials bound to `boundTo`, a Service's or Job's registryAuthName. */
    const sealAuthAs = (projectId: string, boundTo: string, auth: RegistryAuth) =>
        sealProjectValue(pool, deps.kek, projectId, boundTo, JSON.stringify(auth));
    /** Credentials sealed bound to `boundTo`, opened; undefined when there are none. */
    const openAuth = async (projectId: string, boundTo: string, sealed: Buffer | undefined): Promise<RegistryAuth | undefined> => {
        if (sealed === undefined) {
            return undefined;
        }
        const opened = await openProjectValue(pool, deps.kek, projectId, boundTo, sealed);
        if (!opened.ok) {
            throw new Error(`cannot open the registry credentials ${boundTo}: ${opened.error.kind}`);
        }
        return JSON.parse(opened.value) as RegistryAuth;
    };
    /** The Service's stored credentials, opened; undefined when it has none. */
    const storedAuth = async (service: Service): Promise<RegistryAuth | undefined> =>
        openAuth(service.projectId, registryAuthName(service.id), await sealedRegistryAuth(pool, service.projectId, service.id));
    /**
     * Stored credentials belong to the old image's registry: a new image
     * elsewhere drops them (null), so they never reach another registry;
     * otherwise what the request gave.
     */
    const authAfterChange = (
        current: { readonly image: string; readonly registryAuth: boolean },
        image: string | undefined,
        given: RegistryAuth | null | undefined,
    ): RegistryAuth | null | undefined =>
        given === undefined && image !== undefined && current.registryAuth && !sameRegistry(current.image, image) ? null : given;
    /**
     * The columns a PATCH of a Service or Job writes for its image: with a new
     * image or new credentials, the tag resolved again with the credentials it
     * will be pulled with, and those sealed bound to `boundTo`; nothing else.
     */
    const imageChange = async (
        current: { readonly projectId: string; readonly image: string; readonly registryAuth: boolean },
        image: string | undefined,
        givenAuth: RegistryAuth | null | undefined,
        boundTo: string,
        stored: () => Promise<RegistryAuth | undefined>,
    ): Promise<
        Result<
            { readonly image?: string; readonly imageDigest?: string; readonly registryAuth?: Buffer | null },
            { readonly image: string; readonly error: ResolveError }
        >
    > => {
        const registryAuth = authAfterChange(current, image, givenAuth);
        if (image === undefined && registryAuth === undefined) {
            return ok({});
        }
        const pulled = image ?? current.image;
        const digest = await resolve(pulled, registryAuth === undefined ? await stored() : (registryAuth ?? undefined));
        if (!digest.ok) {
            return { ok: false, error: { image: pulled, error: digest.error } };
        }
        const sealed = registryAuth === undefined || registryAuth === null ? undefined : await sealAuthAs(current.projectId, boundTo, registryAuth);
        if (sealed !== undefined && !sealed.ok) {
            throw new Error(`cannot seal: ${sealed.error.kind}`);
        }
        return ok({
            ...(image === undefined ? {} : { image }),
            imageDigest: digest.value,
            ...(registryAuth === undefined ? {} : { registryAuth: sealed?.value ?? null }),
        });
    };

    app.get('/v1/projects/:projectId/services', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        return c.json(await servicesDetails(await listServices(pool, project.id)));
    });

    app.post('/v1/projects/:projectId/services', async (c) => {
        // A deploy's time starts here, before the registry is asked (decision 177).
        const requestedAt = new Date();
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = serviceInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        // Checked first so a held Account makes no registry calls; the schema checks again.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const { registryAuth, homeSite, replicas, databases: namedDatabases, public: isPublic, ...rest } = input.data;
        if (isPublic === true && rest.port === undefined) {
            return c.json(PUBLIC_NEEDS_PORT, 400);
        }
        const tooLong = commandError({ command: rest.command ?? null, args: rest.args ?? null });
        if (tooLong !== undefined) {
            return c.json({ error: tooLong }, 400);
        }
        const refused = (await environmentRefusal(c, project.id, rest)) ?? (await preDeployRefusal(c, project.id, rest.preDeployJobId));
        if (refused !== undefined) {
            return refused;
        }
        const databases = await databasesFor(c, project.id, { kind: 'service', name: rest.name }, namedDatabases);
        if (!databases.ok) {
            return databases.error;
        }
        const site = await givenSite(c, homeSite);
        if (!site.ok) {
            return site.error;
        }
        const digest = await resolve(rest.image, registryAuth);
        if (!digest.ok) {
            return unresolved(c, rest.image, digest.error);
        }
        const id = randomUUID();
        const sealed = registryAuth === undefined ? undefined : await sealAuthAs(project.id, registryAuthName(id), registryAuth);
        if (sealed !== undefined && !sealed.ok) {
            return sealed.error.kind === 'project-not-found' ? c.json(notFound, 404) : Promise.reject(new Error(`cannot seal: ${sealed.error.kind}`));
        }
        // Checked again with the write, which a Secret's delete cannot cross (environment/lock.ts).
        const named = await whileNaming(pool, project.id, rest.secrets, () =>
            createService(pool, project.id, {
                ...rest,
                databases: databases.value,
                id,
                imageDigest: digest.value,
                port: rest.port ?? null,
                replicas: replicas ?? 1,
                cpuBurst: rest.cpuBurst ?? DEFAULT_CPU_BURST,
                rollout: rest.rollout ?? DEFAULT_SERVICE_ROLLOUT,
                homeSite: homeSite ?? null,
                registryAuth: sealed?.value ?? null,
                publicHostname: isPublic === true ? defaultHostname(rest.name, deps.customerDomain) : undefined,
            }, requestedAt),
        );
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const created = named.value;
        if (!created.ok) {
            switch (created.error.kind) {
                case 'held':
                    return held(c, await holdsOf(pool, project.accountId));
                case 'name-taken':
                    return c.json({ error: `a Service named ${created.error.name} exists` }, 409);
                case 'project-deleted':
                    return c.json(notFound, 404);
            }
        }
        if (registryAuth !== undefined || created.value.secrets.length > 0) {
            syncSecrets(project.id);
        }
        await syncRoles(project.id, { kind: 'service', id: created.value.id, name: created.value.name }, databases.value);
        startPreDeploy(created.value);
        c.header('location', `/v1/projects/${project.id}/services/${created.value.id}`);
        // The Services operator creates the Deployment within one pass.
        return c.json({ ...(await serviceDetails(created.value)), state: preDeployStateOf(created.value) ?? 'deploying' } satisfies ServiceDetails, 201);
    });

    const serviceOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getService(pool, project.id, id);
    };

    app.get('/v1/projects/:projectId/services/:serviceId', async (c) => {
        const service = await serviceOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('serviceId'));
        return service === undefined ? c.json(notFound, 404) : c.json(await serviceDetails(service));
    });

    app.patch('/v1/projects/:projectId/services/:serviceId', async (c) => {
        const requestedAt = new Date();
        const service = await serviceOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('serviceId'));
        if (service === undefined) {
            return c.json(notFound, 404);
        }
        const input = servicePatch.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const site = await givenSite(c, input.data.homeSite);
        if (!site.ok) {
            return site.error;
        }
        const { image, registryAuth, databases: namedDatabases, public: isPublic, ...rest } = input.data;
        const portAfter = rest.port === undefined ? service.port : rest.port;
        if ((isPublic ?? service.publicHostname !== null) && portAfter === null) {
            return c.json(PUBLIC_NEEDS_PORT, 400);
        }
        const tooLong = commandError({
            command: rest.command === undefined ? service.command : rest.command,
            args: rest.args === undefined ? service.args : rest.args,
        });
        if (tooLong !== undefined) {
            return c.json({ error: tooLong }, 400);
        }
        const refused = (await environmentRefusal(c, service.projectId, rest, service)) ?? (await preDeployRefusal(c, service.projectId, rest.preDeployJobId));
        if (refused !== undefined) {
            return refused;
        }
        const databases = await databasesFor(c, service.projectId, { kind: 'service', name: service.name }, namedDatabases);
        if (!databases.ok) {
            return databases.error;
        }
        const change = await imageChange(service, image, registryAuth, registryAuthName(service.id), () => storedAuth(service));
        if (!change.ok) {
            return unresolved(c, change.error.image, change.error.error);
        }
        const changes: ServiceChanges = {
            ...rest,
            ...change.value,
            ...(databases.value === undefined ? {} : { databases: databases.value }),
            ...(isPublic === undefined ? {} : { publicHostname: isPublic ? defaultHostname(service.name, deps.customerDomain) : null }),
        };
        const named = await whileNaming(pool, service.projectId, rest.secrets, () => updateService(pool, service.projectId, service.id, changes, requestedAt));
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const updated = named.value;
        if (!updated.ok) {
            switch (updated.error) {
                case 'routed':
                    return c.json({ error: 'a Route serves this Service, so it keeps a port; delete the Route first' }, 409);
                case 'origin':
                    return namedAsOrigin(c, 'this Service, so it keeps a port', await functionsNaming(pool, { serviceId: service.id }));
                case 'no-port':
                    return c.json(PUBLIC_NEEDS_PORT, 400);
                case 'not-found':
                    return c.json(notFound, 404);
            }
        }
        if (change.value.registryAuth !== undefined || rest.secrets !== undefined) {
            syncSecrets(service.projectId);
        }
        await syncRoles(service.projectId, { kind: 'service', id: service.id, name: service.name }, databases.value);
        startPreDeploy(updated.value);
        return c.json(await serviceDetails(updated.value));
    });

    app.post('/v1/projects/:projectId/services/:serviceId/deploy', async (c) => {
        const requestedAt = new Date();
        const service = await serviceOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('serviceId'));
        if (service === undefined) {
            return c.json(notFound, 404);
        }
        const digest = await resolve(service.image, await storedAuth(service));
        if (!digest.ok) {
            return unresolved(c, service.image, digest.error);
        }
        const updated = await updateService(pool, service.projectId, service.id, { imageDigest: digest.value }, requestedAt);
        if (!updated.ok) {
            return c.json(notFound, 404);
        }
        startPreDeploy(updated.value);
        return c.json(await serviceDetails(updated.value));
    });

    /**
     * The log stream of the pods `selector` picks in the Project's namespace,
     * as NDJSON, one LogEntry per line (decision 21). 503 when Kubernetes
     * cannot be asked before it starts. `shared`: the pods are another
     * namespace's, whose lines the filter picks (a Function's, decision 219).
     */
    const logs = async (c: Context<Env>, projectId: string, selector: string, shared?: { namespace: string; filter: LogFilter }) => {
        const query = logQuery.safeParse(c.req.query());
        if (!query.success) {
            return c.json(invalid(query.error.issues), 400);
        }
        const follow = query.data.follow === 'true';
        const project = await projectOf(c.get('accountIds'), projectId);
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const following = follows.get(project.accountId) ?? 0;
        if (follow && following >= LOG_LIMITS.maxFollowsPerAccount) {
            return c.json({ error: `at most ${LOG_LIMITS.maxFollowsPerAccount} followed log streams at once; end one first` }, 429);
        }
        // The request's own signal: a client that goes before the stream starts is seen too.
        const stop = new AbortController();
        const request = c.req.raw.signal;
        if (request.aborted) {
            stop.abort();
        } else {
            request.addEventListener('abort', () => stop.abort(), { once: true });
        }
        const opened = await openLogStream(
            kube,
            {
                namespace: shared?.namespace ?? projectNamespace(projectId),
                selector,
                filter: shared?.filter,
                tail: query.data.tail ?? LOG_LIMITS.defaultTailLines,
                follow,
                pollMs: deps.logStream?.pollMs ?? LOG_POLL_MS,
                maxMs: deps.logStream?.maxMs ?? LOG_LIMITS.maxFollowSeconds * 1000,
                log: deps.log,
            },
            stop.signal,
        );
        if (!opened.ok) {
            deps.log?.({ msg: 'cannot list pods', selector, error: opened.error });
            return kubernetesDown(c);
        }
        c.header('content-type', 'application/x-ndjson; charset=utf-8');
        c.header('cache-control', 'no-store');
        if (follow) {
            follows.set(project.accountId, (follows.get(project.accountId) ?? 0) + 1);
        }
        return stream(c, async (body) => {
            body.onAbort(() => stop.abort());
            const heartbeat = follow ? setInterval(() => void body.write('\n'), LOG_LIMITS.heartbeatSeconds * 1000) : undefined;
            try {
                for await (const entry of opened.value) {
                    // Hono drops write errors: a client that went is seen here.
                    if (body.aborted) {
                        stop.abort();
                        break;
                    }
                    await body.write(`${JSON.stringify(entry)}\n`);
                }
            } finally {
                clearInterval(heartbeat);
                stop.abort();
                if (follow) {
                    follows.set(project.accountId, (follows.get(project.accountId) ?? 1) - 1);
                }
            }
        });
    };
    /** Followed log streams open now, per Account, on this replica. */
    const follows = new Map<string, number>();
    const kubernetesDown = (c: Context<Env>) => c.json({ error: 'cannot reach Kubernetes now' }, 503);

    app.get('/v1/projects/:projectId/services/:serviceId/logs', async (c) => {
        const service = await serviceOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('serviceId'));
        return service === undefined ? c.json(notFound, 404) : logs(c, service.projectId, `${SERVICE_ID_LABEL}=${service.id}`);
    });

    app.delete('/v1/projects/:projectId/services/:serviceId', async (c) => {
        const service = await serviceOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('serviceId'));
        if (service === undefined) {
            return c.json(notFound, 404);
        }
        const deleted = await deleteService(pool, service.projectId, service.id);
        switch (deleted) {
            case 'routed':
                return c.json({ error: 'a Route still serves this Service; delete the Route first' }, 409);
            case 'origin':
                return namedAsOrigin(c, 'this Service', await functionsNaming(pool, { serviceId: service.id }));
            case 'not-found':
                return c.json(notFound, 404);
            case 'deleted':
                // Its registry credentials and its Kubernetes Secret go (decision 170).
                if (service.registryAuth || service.secrets.length > 0) {
                    syncSecrets(service.projectId);
                }
                return c.body(null, 202);
        }
    });

    // Functions (decisions 159 and 216; docs/adr/0010-functions.md), which customers know as Front Functions:
    // a component is uploaded first, by its bytes, and a Function names it by its digest. The Functions
    // operator turns the rows into the runner's configuration.
    app.post(
        '/v1/projects/:projectId/function-components',
        bodyLimit({
            maxSize: FUNCTION_LIMITS.maxComponentBytes,
            onError: (c) => c.json({ error: `a component has at most ${FUNCTION_LIMITS.maxComponentBytes} bytes (32 MiB)` }, 413),
        }),
        async (c) => {
            const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
            if (project === undefined) {
                return c.json(notFound, 404);
            }
            if ((c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/wasm') {
                return c.json({ error: 'send the component itself as the body, with Content-Type: application/wasm' }, 415);
            }
            const bytes = Buffer.from(await c.req.arrayBuffer());
            const kind = wasmKind(bytes);
            if (kind !== 'component') {
                return c.json(
                    {
                        error:
                            kind === 'core-module'
                                ? 'this is a WebAssembly core module; a Function needs a component of the wasi:http/proxy world, e.g. built for wasm32-wasip2'
                                : 'this is no WebAssembly component; a Function needs one of the wasi:http/proxy world, e.g. built for wasm32-wasip2',
                    },
                    400,
                );
            }
            const stored = await storeComponent(pool, project.id, bytes);
            if (!stored.ok) {
                return stored.error.kind === 'held' ? held(c, await holdsOf(pool, project.accountId)) : c.json(notFound, 404);
            }
            return c.json(stored.value, 201);
        },
    );

    /** The 400 for origins that cannot be named. */
    const originRefusal = (c: Context<Env>, error: OriginError) => {
        switch (error.kind) {
            case 'origin-unknown':
                return c.json({ error: `the Project has no Bucket or Service ${error.names.join(', ')}`, unknown: error.names }, 400);
            case 'origin-ambiguous':
                return c.json({ error: `${error.name} is the name of a Bucket and of a Service of this Project; rename one to name it as an origin` }, 400);
            case 'origin-without-port':
                return c.json({ error: `the Service ${error.name} has no port: it serves no HTTP, so a Function cannot reach it` }, 400);
        }
    };
    /** The response for what creating or changing a Function refused, other than a Hold. */
    const functionRefusal = (c: Context<Env>, error: Exclude<CreateFunctionError | UpdateFunctionError, { kind: 'held' }>) => {
        switch (error.kind) {
            case 'name-taken':
                return c.json({ error: `a Function named ${error.name} exists` }, 409);
            case 'component-unknown':
                return c.json({ error: `the Project has no component ${error.digest}; upload it first (POST …/function-components)` }, 400);
            case 'project-deleted':
            case 'not-found':
                return c.json(notFound, 404);
            case 'unavailable':
                return unavailable(c, error.reason);
            default:
                return originRefusal(c, error);
        }
    };

    app.get('/v1/projects/:projectId/functions', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        return project === undefined ? c.json(notFound, 404) : c.json(await listFunctions(pool, project.id));
    });

    app.post('/v1/projects/:projectId/functions', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = functionInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        // Checked first so a held Account makes no Garage calls; the schema checks again.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const refused = await environmentRefusal(c, project.id, input.data);
        if (refused !== undefined) {
            return refused;
        }
        const { data } = input;
        // Checked again with the write, which a Secret's delete cannot cross (environment/lock.ts).
        const named = await whileNaming(pool, project.id, data.secrets, () =>
            createFunction(pool, storage, project.id, {
                name: data.name,
                component: data.component,
                memoryMb: data.memoryMb ?? FUNCTION_LIMITS.defaultMemoryMb,
                cpuMs: data.cpuMs ?? FUNCTION_LIMITS.defaultCpuMs,
                timeoutMs: data.timeoutMs ?? FUNCTION_LIMITS.defaultTimeoutMs,
                concurrency: data.concurrency ?? FUNCTION_LIMITS.defaultConcurrency,
                origins: data.origins ?? [],
                secrets: data.secrets ?? [],
                variables: data.variables ?? {},
            }),
        );
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const created = named.value;
        if (!created.ok) {
            return created.error.kind === 'held' ? held(c, await holdsOf(pool, project.accountId)) : functionRefusal(c, created.error);
        }
        if (created.value.secrets.length > 0) {
            syncSecrets(project.id);
        }
        c.header('location', `/v1/projects/${project.id}/functions/${created.value.id}`);
        // The Functions operator gives it to the runner within one pass.
        return c.json(created.value, 201);
    });

    const functionOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getFunction(pool, project.id, id);
    };

    app.get('/v1/projects/:projectId/functions/:functionId', async (c) => {
        const fn = await functionOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('functionId'));
        return fn === undefined ? c.json(notFound, 404) : c.json(fn);
    });

    app.patch('/v1/projects/:projectId/functions/:functionId', async (c) => {
        const fn = await functionOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('functionId'));
        if (fn === undefined) {
            return c.json(notFound, 404);
        }
        const input = functionPatch.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const refused = await environmentRefusal(c, fn.projectId, input.data, fn);
        if (refused !== undefined) {
            return refused;
        }
        const changes: FunctionChanges = input.data;
        const named = await whileNaming(pool, fn.projectId, input.data.secrets, () => updateFunction(pool, storage, fn.projectId, fn.id, changes));
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const updated = named.value;
        if (!updated.ok) {
            return functionRefusal(c, updated.error);
        }
        for (const error of updated.value.websiteErrors) {
            deps.log?.({ msg: 'cannot stop serving a Bucket nothing uses any more', function: fn.id, error });
        }
        if (input.data.secrets !== undefined) {
            syncSecrets(fn.projectId);
        }
        return c.json(updated.value.value);
    });

    // A Function's lines of the shared runner's log (decision 219): only those that carry its id.
    app.get('/v1/projects/:projectId/functions/:functionId/logs', async (c) => {
        const fn = await functionOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('functionId'));
        return fn === undefined
            ? c.json(notFound, 404)
            : logs(c, fn.projectId, FUNCTION_RUNNER_SELECTOR, { namespace: FUNCTION_RUNNER_NAMESPACE, filter: functionLogFilter(fn.id) });
    });

    app.delete('/v1/projects/:projectId/functions/:functionId', async (c) => {
        const fn = await functionOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('functionId'));
        if (fn === undefined) {
            return c.json(notFound, 404);
        }
        const deleted = await deleteFunction(pool, storage, fn.projectId, fn.id);
        switch (deleted.kind) {
            case 'not-found':
                return c.json(notFound, 404);
            case 'routed':
                return c.json({ error: 'a Route serves this Function; delete the Route first' }, 409);
            case 'deleted':
                for (const error of deleted.websiteErrors) {
                    deps.log?.({ msg: 'cannot stop serving a Bucket nothing uses any more', function: fn.id, error });
                }
                // Its Kubernetes Secret goes (decision 170); the Functions operator takes it from the runner within one pass.
                if (fn.secrets.length > 0) {
                    syncSecrets(fn.projectId);
                }
                return c.body(null, 202);
        }
    });

    /**
     * The state from the CronJob, compared with the spec the row asks for now
     * (`wanted`, from listJobRows); `unknown` when Kubernetes cannot be asked.
     */
    const jobStateFor = async (job: Job, wanted: JobRow | undefined): Promise<JobState> => {
        const cronJob = await kube.readCronJob(projectNamespace(job.projectId), jobObjectName(job));
        if (!cronJob.ok) {
            deps.log?.({ msg: 'cannot read CronJob', job: job.id, error: cronJob.error });
            return 'unknown';
        }
        return jobStateOf(cronJob.value, wantedJobVersion(wanted));
    };
    /** The Jobs with their state; the rows they are compared with are read once for all of them. */
    const jobsDetails = async (jobs: readonly Job[]): Promise<JobDetails[]> => {
        const projectIds = [...new Set(jobs.map((job) => job.projectId))];
        const site = await defaultSite();
        if (site === undefined) {
            return jobs.map((job) => ({ ...job, state: 'unknown', overridden: [] }));
        }
        const rows = (await Promise.all(projectIds.map((projectId) => listJobRows(pool, site, projectId)))).flat();
        return Promise.all(
            jobs.map(async (job) => {
                const row = rows.find((candidate) => candidate.job.id === job.id);
                return { ...job, state: await jobStateFor(job, row), overridden: overriddenOf(job, row?.databases ?? []) };
            }),
        );
    };
    const jobDetails = async (job: Job): Promise<JobDetails> => (await jobsDetails([job]))[0] as JobDetails;
    /** The Job's stored credentials, opened; undefined when it has none. */
    const storedJobAuth = async (job: Job): Promise<RegistryAuth | undefined> =>
        openAuth(job.projectId, jobRegistryAuthName(job.id), await sealedJobRegistryAuth(pool, job.projectId, job.id));

    app.get('/v1/projects/:projectId/usage', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const [listed, names, services, jobs, buckets, functions, pods] = await Promise.all([
            listServers(pool, project.id),
            postgresNames(pool, project.id),
            listServices(pool, project.id),
            listJobs(pool, project.id),
            listBuckets(pool, project.id),
            listFunctions(pool, project.id),
            kube.listPods(projectNamespace(project.id), projectPods(project.id)),
        ]);
        // A Database deleted or added between the two reads is left out rather than measured under a wrong name.
        const servers = listed.map((server) => ({
            ...server,
            databases: server.databases.flatMap((database) => (names.has(database.id) ? [{ ...database, postgresName: names.get(database.id) ?? null }] : [])),
        }));
        if (!pods.ok) {
            deps.log?.({ msg: 'usage: cannot list the pods', projectId: project.id, error: pods.error });
            return c.json({ error: 'cannot read the instances now' }, 503);
        }
        const nodes = [...new Set(pods.value.flatMap((pod) => (pod.nodeName === undefined ? [] : [pod.nodeName])))];
        const [nodeSites, measurements, sizes] = await Promise.all([
            Promise.all(nodes.map(async (node) => [node, await kube.nodeSite(node)] as const)),
            deps.prometheus === undefined ? undefined : measure(deps.prometheus, project.id, deps.databaseVolumes ?? 'dedicated'),
            Promise.all(buckets.map(async (bucket) => [bucket.id, await storage.bucketBytes(bucket.bucketId)] as const)),
        ]);
        if (measurements !== undefined && !measurements.ok) {
            deps.log?.({ msg: 'usage: cannot ask Prometheus', projectId: project.id, error: measurements.error });
        }
        const siteOfNode = new Map(nodeSites.map(([node, site]) => [node, site.ok ? siteOf(site.value) : null]));
        const sites = new Map(pods.value.map((pod) => [pod.name, pod.nodeName === undefined ? null : (siteOfNode.get(pod.nodeName) ?? null)]));
        const bucketBytes = new Map(sizes.flatMap(([id, size]) => (size.ok ? [[id, size.value] as const] : [])));
        const measured = measurements?.ok === true ? measurements.value : undefined;
        return c.json(projectUsage(new Date(), measured !== undefined, usageOf({ servers, services, jobs, buckets, functions }, pods.value, sites, measured, bucketBytes)));
    });

    app.get('/v1/projects/:projectId/events', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const query = eventsQuery.safeParse({ limit: c.req.query('limit'), resource: c.req.query('resource') });
        if (!query.success) {
            return c.json(invalid(query.error.issues), 400);
        }
        const [events, services, jobs] = await Promise.all([listEvents(pool, project.id, query.data.limit ?? 100, query.data.resource), listServices(pool, project.id), listJobs(pool, project.id)]);
        const names = new Map([...services.map((service) => [`service/${service.id}`, service.name] as const), ...jobs.map((job) => [`job/${job.id}`, job.name] as const)]);
        return c.json(
            events.map(
                (event): ResourceEvent => ({
                    id: event.id,
                    happenedAt: event.happenedAt.toISOString(),
                    resource: { kind: event.resourceKind, id: event.resourceId, name: names.get(`${event.resourceKind}/${event.resourceId}`) ?? null },
                    instance: event.instance,
                    kind: event.kind,
                    exitCode: event.exitCode,
                    summary: eventSummary(event),
                    message: event.message,
                }),
            ),
        );
    });

    app.get('/v1/projects/:projectId/alerts', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const checkedAt = new Date().toISOString();
        if (deps.prometheusAlerts === undefined) {
            return c.json({ checkedAt, available: false, alerts: [] } satisfies ProjectAlerts);
        }
        const [alerts, servers, services, jobs] = await Promise.all([deps.prometheusAlerts(), listServers(pool, project.id), listServices(pool, project.id), listJobs(pool, project.id)]);
        if (!alerts.ok) {
            deps.log?.({ msg: 'alerts: cannot ask Prometheus', projectId: project.id, error: alerts.error });
            return c.json({ checkedAt, available: false, alerts: [] } satisfies ProjectAlerts);
        }
        const names = new Map([
            ...servers.map((server) => [resourceKey('postgres_server', server.id), server.name] as const),
            ...services.map((service) => [resourceKey('service', service.id), service.name] as const),
            ...jobs.map((job) => [resourceKey('job', job.id), job.name] as const),
        ]);
        return c.json({ checkedAt, available: true, alerts: customerAlerts(alerts.value, project.id, names) } satisfies ProjectAlerts);
    });

    app.get('/v1/projects/:projectId/jobs', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        return c.json(await jobsDetails(await listJobs(pool, project.id)));
    });

    app.post('/v1/projects/:projectId/jobs', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        if (project === undefined) {
            return c.json(notFound, 404);
        }
        const input = jobInput.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const { registryAuth, homeSite, command, args, timeoutSeconds, schedule, timeZone, databases: namedDatabases, ...rest } = input.data;
        const refused = await environmentRefusal(c, project.id, rest);
        if (refused !== undefined) {
            return refused;
        }
        const databases = await databasesFor(c, project.id, { kind: 'job', name: rest.name }, namedDatabases);
        if (!databases.ok) {
            return databases.error;
        }
        const site = await givenSite(c, homeSite);
        if (!site.ok) {
            return site.error;
        }
        const shape = { command: command ?? null, args: args ?? null, schedule: schedule ?? null, timeZone: timeZone ?? null };
        const shapeError = jobShapeError(shape);
        if (shapeError !== undefined) {
            return c.json({ error: shapeError }, 400);
        }
        // Checked first so a held Account makes no registry calls; the schema checks again.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return held(c, holds);
        }
        const digest = await resolve(rest.image, registryAuth);
        if (!digest.ok) {
            return unresolved(c, rest.image, digest.error);
        }
        const id = randomUUID();
        const sealed = registryAuth === undefined ? undefined : await sealAuthAs(project.id, jobRegistryAuthName(id), registryAuth);
        if (sealed !== undefined && !sealed.ok) {
            return sealed.error.kind === 'project-not-found' ? c.json(notFound, 404) : Promise.reject(new Error(`cannot seal: ${sealed.error.kind}`));
        }
        const named = await whileNaming(pool, project.id, rest.secrets, () =>
            createJob(pool, project.id, {
                ...rest,
                ...shape,
                databases: databases.value,
                id,
                imageDigest: digest.value,
                timeoutSeconds: timeoutSeconds ?? JOB_LIMITS.defaultTimeoutSeconds,
                cpuBurst: rest.cpuBurst ?? DEFAULT_CPU_BURST,
                homeSite: homeSite ?? null,
                registryAuth: sealed?.value ?? null,
            }),
        );
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const created = named.value;
        if (!created.ok) {
            switch (created.error.kind) {
                case 'held':
                    return held(c, await holdsOf(pool, project.accountId));
                case 'name-taken':
                    return c.json({ error: `a Job named ${created.error.name} exists` }, 409);
                case 'project-deleted':
                    return c.json(notFound, 404);
            }
        }
        if (registryAuth !== undefined || created.value.secrets.length > 0) {
            syncSecrets(project.id);
        }
        await syncRoles(project.id, { kind: 'job', id: created.value.id, name: created.value.name }, databases.value);
        c.header('location', `/v1/projects/${project.id}/jobs/${created.value.id}`);
        // The Jobs operator creates the CronJob within one pass.
        return c.json({ ...(await jobDetails(created.value)), state: 'deploying' } satisfies JobDetails, 201);
    });

    const jobOf = async (accountIds: string[], projectId: string, id: string) => {
        const project = await projectOf(accountIds, projectId);
        return project === undefined || !UUID.test(id) ? undefined : getJob(pool, project.id, id);
    };

    app.get('/v1/projects/:projectId/jobs/:jobId', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        return job === undefined ? c.json(notFound, 404) : c.json(await jobDetails(job));
    });

    app.patch('/v1/projects/:projectId/jobs/:jobId', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        if (job === undefined) {
            return c.json(notFound, 404);
        }
        const input = jobPatch.safeParse(await body(c));
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const site = await givenSite(c, input.data.homeSite);
        if (!site.ok) {
            return site.error;
        }
        const { image, registryAuth: givenAuth, databases: namedDatabases, ...rest } = input.data;
        const refusedEnvironment = await environmentRefusal(c, job.projectId, rest, job);
        if (refusedEnvironment !== undefined) {
            return refusedEnvironment;
        }
        const databases = await databasesFor(c, job.projectId, { kind: 'job', name: job.name }, namedDatabases);
        if (!databases.ok) {
            return databases.error;
        }
        // Without a schedule the time zone means nothing: removing the schedule removes it too, unless it is given.
        const timeZone = rest.schedule === null && rest.timeZone === undefined ? null : rest.timeZone;
        const shapeError = jobShapeError({
            command: rest.command === undefined ? job.command : rest.command,
            args: rest.args === undefined ? job.args : rest.args,
            schedule: rest.schedule === undefined ? job.schedule : rest.schedule,
            timeZone: timeZone === undefined ? job.timeZone : timeZone,
        });
        if (shapeError !== undefined) {
            return c.json({ error: shapeError }, 400);
        }
        const change = await imageChange(job, image, givenAuth, jobRegistryAuthName(job.id), () => storedJobAuth(job));
        if (!change.ok) {
            return unresolved(c, change.error.image, change.error.error);
        }
        const changes: JobChanges = { ...rest, timeZone, ...change.value, ...(databases.value === undefined ? {} : { databases: databases.value }) };
        const named = await whileNaming(pool, job.projectId, rest.secrets, () => updateJob(pool, job.projectId, job.id, changes));
        if (!named.ok) {
            return unknownRefusal(c, named.error.unknown);
        }
        const updated = named.value;
        if (updated === undefined) {
            return c.json(notFound, 404);
        }
        if (change.value.registryAuth !== undefined || rest.secrets !== undefined) {
            syncSecrets(job.projectId);
        }
        await syncRoles(job.projectId, { kind: 'job', id: job.id, name: job.name }, databases.value);
        return c.json(await jobDetails(updated));
    });

    app.post('/v1/projects/:projectId/jobs/:jobId/deploy', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        if (job === undefined) {
            return c.json(notFound, 404);
        }
        const digest = await resolve(job.image, await storedJobAuth(job));
        if (!digest.ok) {
            return unresolved(c, job.image, digest.error);
        }
        const updated = await updateJob(pool, job.projectId, job.id, { imageDigest: digest.value });
        return updated === undefined ? c.json(notFound, 404) : c.json(await jobDetails(updated));
    });

    app.delete('/v1/projects/:projectId/jobs/:jobId', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        const deleted = job === undefined ? ({ kind: 'not-found' } as const) : await deleteJob(pool, job.projectId, job.id);
        if (job === undefined || deleted.kind === 'not-found') {
            return c.json(notFound, 404);
        }
        if (deleted.kind === 'pre-deploy') {
            const names = deleted.services.join(', ');
            return c.json({ error: `the ${deleted.services.length === 1 ? 'Service' : 'Services'} ${names} ${deleted.services.length === 1 ? 'runs' : 'run'} this Job before each deploy; take it off first (oup service deploy … --no-pre-deploy)`, services: deleted.services }, 409);
        }
        if (job.registryAuth || job.secrets.length > 0) {
            syncSecrets(job.projectId);
        }
        // The Jobs operator removes the CronJob, and with it its runs, within one pass.
        return c.body(null, 202);
    });

    /** The Job's runs, scheduled and started, newest first; undefined when Kubernetes cannot be asked. */
    const runsOf = async (job: Job): Promise<JobRun[] | undefined> => {
        const listed = await kube.listJobs(projectNamespace(job.projectId), `${JOB_ID_LABEL}=${job.id}`);
        if (!listed.ok) {
            deps.log?.({ msg: 'cannot list runs', job: job.id, error: listed.error });
            return undefined;
        }
        return listed.value.map(runOf).sort(byNewest);
    };

    app.post('/v1/projects/:projectId/jobs/:jobId/runs', async (c) => {
        const project = await projectOf(c.get('accountIds'), c.req.param('projectId'));
        const job = project === undefined || !UUID.test(c.req.param('jobId')) ? undefined : await getJob(pool, project.id, c.req.param('jobId'));
        if (project === undefined || job === undefined) {
            return c.json(notFound, 404);
        }
        // No body starts the run as the Job is; a body that is not JSON is refused, not taken for none.
        const text = await c.req.text();
        const parsed: unknown = text.trim() === '' ? {} : await Promise.resolve(text).then(JSON.parse).catch(() => undefined);
        const input = runInput.safeParse(parsed);
        if (!input.success) {
            return c.json(invalid(input.error.issues), 400);
        }
        const { args, env } = input.data;
        const bytes = bytesOf([...(job.command ?? []), ...(args ?? job.args ?? []), ...Object.entries(env ?? {}).flat()]);
        if (bytes > JOB_LIMITS.maxArgsTotalBytes) {
            return c.json({ error: `command, args and env take ${bytes} bytes, more than ${JOB_LIMITS.maxArgsTotalBytes}` }, 400);
        }
        // A run costs like a Resource: a held Account starts none. Its Cron jobs go on, like its other Resources.
        const holds = await holdsOf(pool, project.accountId);
        if (holds.length > 0) {
            return c.json({ error: `this Account may not start runs now: ${holds.join(', ')}`, holds }, 402);
        }
        const cronJob = await kube.readCronJob(projectNamespace(job.projectId), jobObjectName(job));
        if (!cronJob.ok) {
            deps.log?.({ msg: 'cannot read CronJob', job: job.id, error: cronJob.error });
            return kubernetesDown(c);
        }
        const site = await defaultSite();
        if (site === undefined) {
            return sitesDown(c);
        }
        const wanted = (await listJobRows(pool, site, job.projectId)).find((row) => row.job.id === job.id);
        // Started from an older template, the run would not be what the Job says now.
        if (cronJob.value === undefined || wanted === undefined || jobStateOf(cronJob.value, wantedJobVersion(wanted)) !== 'ready') {
            return c.json({ error: 'the Job is still deploying; start the run once it is ready' }, 409);
        }
        const manifest = runManifest(job.projectId, job.id, cronJob.value, { args, env });
        if (manifest === undefined) {
            throw new Error(`the CronJob of Job ${job.id} has no container to copy`);
        }
        const created = await kube.createJob(manifest);
        if (!created.ok) {
            deps.log?.({ msg: 'cannot start a run', job: job.id, error: created.error });
            return kubernetesDown(c);
        }
        if (created.value === 'exists') {
            // A random name taken already: as unlikely as it is harmless to ask again.
            return c.json({ error: 'a run of that name exists; start it again' }, 409);
        }
        c.header('location', `/v1/projects/${job.projectId}/jobs/${job.id}/runs/${manifest.metadata.name}`);
        return c.json(runOf(created.value), 201);
    });

    app.get('/v1/projects/:projectId/jobs/:jobId/runs', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        if (job === undefined) {
            return c.json(notFound, 404);
        }
        const runs = await runsOf(job);
        return runs === undefined ? kubernetesDown(c) : c.json(runs);
    });

    app.get('/v1/projects/:projectId/jobs/:jobId/runs/:runId', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        const runId = c.req.param('runId');
        if (job === undefined || !isRunOf(job.id, runId)) {
            return c.json(notFound, 404);
        }
        const runs = await runsOf(job);
        if (runs === undefined) {
            return kubernetesDown(c);
        }
        const run = runs.find((candidate) => candidate.id === runId);
        return run === undefined ? c.json(notFound, 404) : c.json(run);
    });

    app.get('/v1/projects/:projectId/jobs/:jobId/runs/:runId/logs', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        const runId = c.req.param('runId');
        // The Job controller labels a run's pods with the run's name.
        return job === undefined || !isRunOf(job.id, runId) ? c.json(notFound, 404) : logs(c, job.projectId, `${RUN_POD_LABEL}=${runId}`);
    });

    app.delete('/v1/projects/:projectId/jobs/:jobId/runs/:runId', async (c) => {
        const job = await jobOf(c.get('accountIds'), c.req.param('projectId'), c.req.param('jobId'));
        const runId = c.req.param('runId');
        if (job === undefined || !isRunOf(job.id, runId)) {
            return c.json(notFound, 404);
        }
        const deleted = await kube.deleteJob(projectNamespace(job.projectId), runId);
        if (!deleted.ok) {
            deps.log?.({ msg: 'cannot delete a run', job: job.id, run: runId, error: deleted.error });
            return kubernetesDown(c);
        }
        return deleted.value === 'not-found' ? c.json(notFound, 404) : c.body(null, 204);
    });

    app.notFound((c) => c.json(notFound, 404));
    app.onError((error, c) => {
        deps.log?.({ msg: 'request failed', path: c.req.path, error: error.message });
        return c.json({ error: 'internal error' }, 500);
    });
    return app;
}
