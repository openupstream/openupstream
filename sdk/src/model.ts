/**
 * The objects of the openupstream API. Terms follow GLOSSARY.md; the control
 * plane's schema (control-plane/migrations) stores exactly these.
 *
 * Ids are UUIDs, timestamps RFC 3339 strings.
 */

export type Id = string;
export type Timestamp = string;

/**
 * A Site's id: its nodes' `topology.kubernetes.io/zone` label, so a
 * Kubernetes label value (ADR-0007). Which Sites exist is the
 * installation's: `GET /v1/sites` lists the compute Sites, where Databases,
 * Services and Jobs run.
 */
export type Site = string;
export const SITE_ID = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/** A compute Site (`GET /v1/sites`). */
export interface SiteInfo {
    id: Site;
    /** What the installation's admins call it (e.g. `Falkenstein (Hetzner)`); null until they name it. */
    description: string | null;
    /** Whether it is the Home site of what is created without one. */
    default: boolean;
}

/**
 * What can be wrong with the nodes' Site labels (ADR-0008): the rules the
 * install checks, which the control plane checks again while the cluster
 * runs. Each has an alert of its own.
 */
export const SITE_PROBLEMS = [
    'node-without-site',
    'node-neither-compute-nor-quorum',
    'node-compute-and-quorum',
    'site-mixed-compute',
    'site-mixed-default',
    'default-site-missing',
    'default-site-not-unique',
    'default-site-not-compute',
    'compute-sites-below-two',
    'sites-below-three',
] as const;
export type SiteProblemKind = (typeof SITE_PROBLEMS)[number];

/** One thing wrong with the Site labels, and the command that fixes it. */
export interface SiteProblem {
    kind: SiteProblemKind;
    /** The node it is about; null when it is about a Site or the whole cluster. */
    node: string | null;
    /** The Site it is about; null when it is about the whole cluster or a node without one. */
    site: Site | null;
    /** What is wrong, in a sentence. */
    message: string;
    /** The `kubectl` command that fixes it; `<…>` marks what the operator chooses. */
    fix: string;
}

/** A node of the cluster as its labels place it (`GET /v1/admin/nodes`). */
export interface NodeInfo {
    name: string;
    /** Its Site (its zone label); null when it has none. */
    site: Site | null;
    /** Labelled a node of a compute Site. */
    compute: boolean;
    /** Labelled a node of the default Site. */
    default: boolean;
    /** Tainted quorum-only: only etcd, Garage, Loki and the node agents run there. */
    quorumOnly: boolean;
    /** Kubernetes reports it Ready. */
    ready: boolean;
    createdAt: Timestamp;
}

/** A Site as the installation's admins see it: compute or not, with its description (`GET /v1/admin/nodes`). */
export interface SiteDetails extends SiteInfo {
    /** Its nodes are labelled compute: Databases, Services and Jobs run there. */
    compute: boolean;
}

/** A Site's description, set by an admin; null removes it, so the id is shown alone (ADR-0009). */
export interface SiteDescriptionInput {
    description: string | null;
}

/** Every Site and node and what is wrong with the Site labels, for the installation's admins. */
export interface NodesReport {
    /** Every Site that has a node, by id. */
    sites: SiteDetails[];
    nodes: NodeInfo[];
    problems: SiteProblem[];
}

/**
 * One pod of a platform Database or component (`GET /v1/admin/platform`):
 * where it runs and whether it runs.
 */
export interface PlatformInstance {
    /** The pod's name. */
    name: string;
    /** Its node's Site; null before it is scheduled, or on a node without one. */
    site: Site | null;
    /** Running with every container started, and not being deleted. */
    running: boolean;
}

/** An instance of a platform Database: its primary, or the standby. */
export interface PlatformDatabaseInstance extends PlatformInstance {
    /** CloudNativePG's current primary; false for the standby, and for every instance while the Cluster cannot be read. */
    primary: boolean;
}

/** One of the platform's own Databases, read live like a customer's (`GET /v1/admin/platform`). */
export interface PlatformDatabase {
    id: Id;
    name: string;
    /** Where the primary runs when nothing has failed. */
    homeSite: Site;
    memoryMb: number;
    storageGb: number;
    state: DatabaseState;
    /** The primary runs outside the Home site: a failover moved it, and it stays there until a switchover moves it back. */
    failedOver: boolean;
    instances: PlatformDatabaseInstance[];
}

/**
 * - `running`: every replica available
 * - `deploying`: a rollout is under way
 * - `degraded`: some replicas available, not all
 * - `down`: none available
 * - `absent`: no Deployment of that name (e.g. an installation without the dashboard)
 * - `unknown`: the platform could not check just now
 */
export type PlatformComponentState = 'running' | 'deploying' | 'degraded' | 'down' | 'absent' | 'unknown';

/** A component of the platform: a Deployment in the platform Project's namespace. */
export interface PlatformComponent {
    /** The Deployment's name: `control-plane`, `madauth` or `dashboard`. */
    name: string;
    state: PlatformComponentState;
    /** The replicas it asks for, and those available; 0 and 0 when absent or unknown. */
    replicas: number;
    availableReplicas: number;
    instances: PlatformInstance[];
}

/**
 * The platform's own Account and Project, read-only, for the installation's
 * admins, who are never Members of it (decision 164): its Databases and the
 * platform's components, where each runs and how it is.
 */
export interface PlatformReport {
    account: { id: Id; name: string };
    project: { id: Id; name: string };
    databases: PlatformDatabase[];
    components: PlatformComponent[];
    /** The compute Sites with their descriptions, to name the Sites above. */
    sites: SiteInfo[];
}

/**
 * A node's CPU (millicores) or memory (bytes) as the installation's admins
 * see it (`GET /v1/admin/capacity`, decision 183).
 */
export interface NodeAmount {
    /** What Kubernetes may place on the node (its allocatable). */
    allocatable: number;
    /** What the pods on it request: what the scheduler counts as taken. */
    requested: number;
    /** What the whole machine uses now, its system and k3s included; null when not measured. */
    used: number | null;
}

/** A node with its CPU and memory: given, requested, used. */
export interface NodeCapacity {
    name: string;
    /** Its Site; null when it has none. */
    site: Site | null;
    /** Labelled a node of a compute Site: Databases, Services and Jobs run there. */
    compute: boolean;
    /** Kubernetes reports it Ready; one that is not adds no room for a new Database. */
    ready: boolean;
    cpuMillicores: NodeAmount;
    memoryBytes: NodeAmount;
}

/** CPU (millicores) or memory (bytes) of a namespace's pods. */
export interface PodsAmount {
    /** What its pods request. */
    requested: number;
    /** What its pods use now; null when not measured. */
    used: number | null;
}

/**
 * One namespace with what its running pods request and use: a customer's
 * Project, the platform's own Project, or a namespace of the platform
 * (monitoring, Garage, Kubernetes' own).
 */
export interface NamespaceCapacity {
    namespace: string;
    /**
     * The Project the namespace belongs to, with its Account; null for a
     * namespace of the platform, or of a Project whose row is gone.
     * `deletedAt` is set for a deleted Project, listed while it still has
     * pods: the cleanup removes its namespace a few minutes after the
     * delete (decision 188).
     */
    project: { id: Id; name: string; accountId: Id; accountName: string; deletedAt: Timestamp | null } | null;
    /** The platform's: its own Project or one of its namespaces. */
    platform: boolean;
    /** Its pods that are scheduled or waiting to be, not those that ended. */
    pods: number;
    cpuMillicores: PodsAmount;
    memoryBytes: PodsAmount;
}

/**
 * How full the installation's nodes are and who fills them, for its admins
 * (`GET /v1/admin/capacity`, decision 183). Requests from Kubernetes, use
 * from the platform's Prometheus. Not what is billed.
 */
export interface CapacityReport {
    measuredAt: Timestamp;
    /** Prometheus answered: the `used` figures are filled where it has them. */
    measured: boolean;
    nodes: NodeCapacity[];
    /** Every live Project, with or without pods, each deleted Project with pods, then every other namespace that has pods. */
    namespaces: NamespaceCapacity[];
    /**
     * Per compute Site as the Home site: the most memory a new Database
     * could get now, its standby in another compute Site included, by what
     * the Ready nodes have left to request (decision 151). Disk is not counted.
     */
    largestDatabase: { site: Site; memoryBytes: number }[];
    /** The compute Sites with their descriptions, to name the Sites above. */
    sites: SiteInfo[];
}

/**
 * The task "save the key-encryption key" of an installation's admins
 * (decision 180). The key makes the control plane's Database readable and
 * is in no backup.
 */
export interface KeyEncryptionKeyTask {
    /** The id of the key the control plane runs with, e.g. `kek-20261128`. */
    id: string;
    /** Who confirmed having saved this key and when; null while the task is open. */
    saved: { by: string; at: Timestamp } | null;
}

/** The key itself, returned only while its task is open. */
export interface KeyEncryptionKeyCopy {
    id: string;
    /** Base64 of the 32 bytes: the value of `SECRETS_KEK`. */
    key: string;
    /** SHA-256 of `key` in hex, which confirms the copy. */
    sha256: string;
}

/** The customer: pays, receives one invoice, owns Projects. */
export interface Account {
    id: Id;
    name: string;
    createdAt: Timestamp;
    /**
     * Why the Account may not create Resources now, e.g. `payment-method`;
     * empty when it may. Existing Resources keep running.
     */
    holds: string[];
    /** The caller's role in the Account (`GET /v1/accounts`); null without one. */
    role?: MemberRole | null;
}

/**
 * What a Member may do in the whole Account (decision 138): `owner`
 * everything, the Account's Members included; `developer` every Project and
 * everything in it.
 */
export const MEMBER_ROLES = ['owner', 'developer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

/** A person who can sign in to an Account. Sign-in is madAuth's. */
export interface Member {
    id: Id;
    accountId: Id;
    /** The madAuth subject this Member signs in as. */
    authSubject: string;
    email: string;
    /** null: the Member reaches only what their grants give them. */
    role: MemberRole | null;
    /** Their grants, oldest first; they count only while the Member has no role (decision 139). */
    grants: Grant[];
    createdAt: Timestamp;
}

/**
 * Changes a Member's role; only an owner may, with a session or `oup login`,
 * never an API key. null leaves them only their grants: their Postgres roles
 * above what the grants allow are dropped (decision 143).
 */
export interface MemberPatch {
    role: MemberRole | null;
}

/**
 * Access for one Member to one Database at a level (decision 139): they see
 * the Database and its Project's name and open `oup pg proxy` at that level
 * or below (decision 140), nothing else of the Project. A Member with a role
 * needs none.
 */
export interface Grant {
    databaseId: Id;
    databaseName: string;
    projectId: Id;
    projectName: string;
    access: DatabaseAccess;
    createdAt: Timestamp;
}

/** Gives a Member or an Account token a grant, or another level; owners only, never with an API key. */
export interface GrantInput {
    access: DatabaseAccess;
}

/** How long an invitation can be accepted, from its sending (decision 142). */
export const INVITATION_DAYS = 7;
/** An Account sends at most this many invitation e-mails a day; an address gets at most one an hour. */
export const INVITATION_LIMITS = { mailsPerAccountPerDay: 20, mailsPerAddressPerHour: 1 } as const;

/** A Database an invitation grants access to, at a level (decision 142). */
export interface InvitationGrant {
    databaseId: Id;
    databaseName: string;
    projectId: Id;
    projectName: string;
    access: DatabaseAccess;
}

/**
 * A pending invitation into an Account (decision 142): the invited address
 * becomes a Member with `role`, or with `grants` when it has none, once
 * someone signed in with that address accepts it. Owners see and revoke
 * the pending ones.
 */
export interface Invitation {
    id: Id;
    accountId: Id;
    /** The invited address, as the owner typed it. */
    email: string;
    role: MemberRole | null;
    /** What the Member gets without a role; a Database deleted before acceptance is left out. */
    grants: InvitationGrant[];
    /** The address of the owner who invited, as the e-mail names it. */
    invitedBy: string;
    createdAt: Timestamp;
    /** When its link stops working; resending starts 7 new days. */
    expiresAt: Timestamp;
}

/**
 * Invites an address into the Account: owners only, with a session or `oup
 * login`, never an API key. A role, or grants on Databases of the Account;
 * inviting the address again replaces its pending invitation.
 */
export interface InvitationInput {
    email: string;
    role?: MemberRole | null;
    grants?: { databaseId: Id; access: DatabaseAccess }[];
}

/** What the invitation's link shows before anyone signs in: whom it is for, from whom, into which Account. */
export interface InvitationView {
    accountName: string;
    invitedBy: string;
    email: string;
    role: MemberRole | null;
    grants: Omit<InvitationGrant, 'databaseId' | 'projectId'>[];
    expiresAt: Timestamp;
}

/** The token from an invitation's link (the part after `#`): sent in the body, so it reaches no server log. */
export interface InvitationToken {
    token: string;
}

/**
 * What an Account token may do in the whole Account (decision 144):
 * `developer`, as a Member with that role; never `owner`, so a token
 * cannot manage the Account.
 */
export const ACCOUNT_TOKEN_ROLES = ['developer'] as const;
export type AccountTokenRole = (typeof ACCOUNT_TOKEN_ROLES)[number];

/** How an Account token's secret starts; `oup` and the SDK send it like an API key (`OUP_API_KEY`). */
export const ACCOUNT_TOKEN_PREFIX = 'oup_tok_';

/** An Account token expires at most this many days after it is created or rolled. */
export const ACCOUNT_TOKEN_MAX_DAYS = 365;

/** At most this many source ranges per Account token (decision 214). */
export const ACCOUNT_TOKEN_MAX_SOURCE_RANGES = 20;

/** The owners are e-mailed this many days before an Account token expires, once per expiry (decision 214). */
export const ACCOUNT_TOKEN_WARNING_DAYS = 14;

/** The CI systems whose runs an Account token may trust (decision 234): GitHub Actions and GitLab.com. */
export const CI_ISSUERS = ['github', 'gitlab'] as const;
export type CiIssuer = (typeof CI_ISSUERS)[number];

/** At most this many trust rules per Account token (decision 234). */
export const ACCOUNT_TOKEN_MAX_TRUST_RULES = 10;

/** How long the secret a CI run gets for its ID token works (decision 234). */
export const EXCHANGED_SECRET_MINUTES = 15;

/**
 * A CI run an Account token trusts (decision 234): one whose OIDC ID token
 * names this repository, and this branch and environment when given.
 */
export interface TrustRule {
    issuer: CiIssuer;
    /** `owner/repo` on GitHub, the project's path on GitLab.com; lowercase. */
    repository: string;
    /**
     * null: any branch, tags and pull requests included, and every workflow
     * of the repository, `pull_request_target` ones too; name a branch or an
     * environment unless every workflow there may deploy.
     */
    branch: string | null;
    /** null: with or without an environment. */
    environment: string | null;
    /**
     * GitHub's numeric id of the repository's owner, looked up when the rule
     * was made and checked on every exchange, so the name taken over by
     * someone else matches nothing; null on GitLab.
     */
    ownerId: string | null;
}

/** A trust rule as an owner gives it; the owner's id is looked up by the API. */
export interface TrustRuleInput {
    issuer: CiIssuer;
    repository: string;
    branch?: string | null;
    environment?: string | null;
}

/**
 * A named secret that belongs to the Account, not to a person, for CI, BI
 * tools and scripts outside the platform (decision 144). It has the
 * developer role or grants, and keeps working when the Member who made it
 * leaves. The secret is shown once, when it is created or rolled.
 */
export interface AccountToken {
    id: Id;
    accountId: Id;
    /** DNS label, unique within the Account. */
    name: string;
    /** null: the token reaches only what its grants give. */
    role: AccountTokenRole | null;
    /** Its grants, oldest first; they count only while the token has no role. */
    grants: Grant[];
    /** null for a token with trust rules, which has no secret and does not expire (decision 234). */
    expiresAt: Timestamp | null;
    /**
     * The CI runs that may exchange their ID token for a secret of this
     * token, valid EXCHANGED_SECRET_MINUTES (decision 234); empty for a
     * token with a secret of its own.
     */
    trustRules: TrustRule[];
    /** The last request made with it, to the minute; null if none yet. */
    lastUsedAt: Timestamp | null;
    /**
     * The addresses it may be used from, as CIDR ranges (`203.0.113.0/24`,
     * `2001:db8::/32`); empty: from anywhere. A request from elsewhere, the
     * tunnel of `oup pg proxy` included, is refused (403).
     */
    sourceRanges: string[];
    createdAt: Timestamp;
}

/** A new Account token; owners only, with a session or `oup login`. */
export interface AccountTokenInput {
    name: string;
    /** Default null: only its grants, given afterwards. */
    role?: AccountTokenRole | null;
    /**
     * In the future, at most ACCOUNT_TOKEN_MAX_DAYS away: a token with a
     * secret. Either this or `trustRules`.
     */
    expiresAt?: Timestamp;
    /** A token without a secret, for the CI runs these rules name (decision 234); either this or `expiresAt`. */
    trustRules?: TrustRuleInput[];
    /** CIDR ranges or single addresses; default none: from anywhere. */
    sourceRanges?: string[];
}

/**
 * Renames an Account token, changes its role or its source ranges; a lost
 * role drops its Postgres roles its grants do not allow. `sourceRanges`
 * replaces the whole list; empty allows every address.
 */
export interface AccountTokenPatch {
    name?: string;
    role?: AccountTokenRole | null;
    sourceRanges?: string[];
    /** Replaces the trust rules of a token that has them; at least one. */
    trustRules?: TrustRuleInput[];
}

/** A new secret for an Account token, with a new expiry; its name, rights and Postgres roles stay. */
export interface AccountTokenRoll {
    /** In the future, at most ACCOUNT_TOKEN_MAX_DAYS away. */
    expiresAt: Timestamp;
}

/** The answer to creating or rolling an Account token: the only time its secret is shown. */
export interface AccountTokenWithSecret extends AccountToken {
    /** `oup_tok_…`. */
    secret: string;
    /** After a roll: until when the previous secret still works (24 hours at most); absent when none does. */
    previousSecretValidUntil?: Timestamp;
}

/** The answer to creating an Account token: its secret, unless it has trust rules instead. */
export type CreatedAccountToken = AccountToken & { secret?: string };

/** A CI run's ID token for a secret of the Account token whose trust rules name the run (decision 234). */
export interface CiTokenExchange {
    accountTokenId: Id;
    /** The run's OIDC ID token, with the API's origin (`https://console.openupstream.com`) as its audience. */
    idToken: string;
}

/** A secret of the Account token, valid EXCHANGED_SECRET_MINUTES, used like any other (`OUP_API_KEY`). */
export interface ExchangedSecret {
    secret: string;
    expiresAt: Timestamp;
}

/** The unit of isolation and lifecycle; deleting it deletes everything in it. */
export interface Project {
    id: Id;
    accountId: Id;
    /** DNS label, unique within the Account. */
    name: string;
    createdAt: Timestamp;
    /**
     * How many Resources of each kind the Project holds (`GET /v1/projects`
     * only); left out for a caller who reaches the Project through a grant
     * alone, who sees nothing else of it (decision 139).
     */
    resources?: ProjectResources;
}

/** A Project's Resources counted per kind; deleted ones do not count. */
export interface ProjectResources {
    databases: number;
    services: number;
    jobs: number;
    buckets: number;
}

/** Postgres always runs with at least this much memory. */
export const DATABASE_MIN_MEMORY_MB = 256;

/**
 * What a Postgres server is for (decision 201): `production` runs a
 * primary and a standby in two Sites, a PgBouncer in each and continuous
 * backups with point-in-time restore; `development` (tests, staging) runs
 * one instance and one PgBouncer in its Home site and has no backups: it
 * is down while its Site is, and its data is lost with its server. Each is
 * billed in units of its own.
 */
export const POSTGRES_TIERS = ['production', 'development'] as const;
export type PostgresTier = (typeof POSTGRES_TIERS)[number];
export const DEFAULT_POSTGRES_TIER: PostgresTier = 'production';

/**
 * The Postgres major versions a new server can be created with, oldest
 * first (decision 220). A server keeps its major until its customer
 * upgrades it to a newer one; minor versions come with the platform's
 * image. A major leaves this list before its end of life, and servers
 * still on it are upgraded after notice (decision 162).
 */
export const POSTGRES_VERSIONS = [17, 18, 19] as const;
export type PostgresVersion = (typeof POSTGRES_VERSIONS)[number];

/**
 * A new server's major when the request names none: the newest one that
 * has had its first minor release (x.1), so not a major in its first
 * weeks (decision 220).
 */
export const DEFAULT_POSTGRES_VERSION: PostgresVersion = 18;


/** Whether `version` is one a new server can be created with or upgraded to. */
export const isPostgresVersion = (version: number): version is PostgresVersion => (POSTGRES_VERSIONS as readonly number[]).includes(version);

export interface Database {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project. */
    name: string;
    /** Where the primary runs when nothing has failed. */
    homeSite: Site;
    memoryMb: number;
    storageGb: number;
    /**
     * Whether storage grows by itself (decision 111): by half once a volume
     * is 90% used, up to maxStorageGb. False: only resizing grows it.
     */
    autoGrow: boolean;
    /** How far auto-grow may take storageGb; null: no limit but the nodes' free space. */
    maxStorageGb: number | null;
    /** Its server's tier (decision 201). */
    tier: PostgresTier;
    /** Its server's Postgres major version (decision 220). */
    postgresVersion: number;
    createdAt: Timestamp;
    /** Set when the Database started as a copy of another one. */
    restoredFrom?: DatabaseRestore;
    /**
     * The Postgres database's name inside its server, and the stem of its
     * owner and group roles (`oup_owner_<postgresName>`, decision 189): the
     * Database's name with `-` as `_` when it was created, and its source's
     * in a restore. Absent for a Database from before, whose database and
     * owner are both `app`.
     */
    postgresName?: string;
    /** The Postgres server it is in (decision 189), which has its sizes, Home site and backups. */
    serverId: Id;
}

/**
 * The running Postgres of a Project (decision 189, ADR-0015): what is
 * sized, placed, fails over, is backed up and billed. It holds one or more
 * Databases, is created with its first and deleted with its last.
 */
export interface PostgresServer {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project; its first Database's name. */
    name: string;
    /** Where the primary runs when nothing has failed. */
    homeSite: Site;
    memoryMb: number;
    storageGb: number;
    /** Whether storage grows by itself (decision 111). */
    autoGrow: boolean;
    maxStorageGb: number | null;
    /** Production or development (decision 201). */
    tier: PostgresTier;
    /**
     * The Postgres major version it runs, or is being upgraded to (decision
     * 220): one of POSTGRES_VERSIONS, or an older one it was created with.
     */
    postgresVersion: number;
    /**
     * Its latest upgrade, when `pg_upgrade` failed: the server was given its
     * previous major back, unchanged. Cleared by the next upgrade.
     */
    failedUpgrade?: { postgresVersion: number; at: Timestamp };
    createdAt: Timestamp;
    /** Its live Databases, oldest first. */
    databases: { id: Id; name: string }[];
}

/** A Postgres server with what its Cluster says now. */
export interface PostgresServerDetails extends PostgresServer {
    state: DatabaseState;
}

/**
 * A new Postgres server as a copy of another of the Project at a target
 * time (or the latest point its archive reaches): with every Database the
 * source held then, each named `<its name>-<name>` (decision 189). Sizes
 * and Site default to the source's.
 */
export interface PostgresServerRestoreInput {
    name: string;
    restoreFrom: { serverId: Id; targetTime?: Timestamp };
    homeSite?: Site;
    memoryMb?: number;
    storageGb?: number;
    autoGrow?: boolean;
    maxStorageGb?: number | null;
    /** Default: the source's. */
    tier?: PostgresTier;
}

/** A resize of a Postgres server: what DatabasePatch sets, now said of the server. */
export type PostgresServerPatch = DatabasePatch;

/**
 * The longest name a new Database may have: its owner and group roles
 * (`oup_connect_<name>`) must fit Postgres's 63 characters (decision 189).
 */
export const DATABASE_NAME_MAX_LENGTH = 51;

/**
 * Where a restored Database's data comes from (decision 108): another
 * Database of the same Project, live or deleted within the backup retention
 * window, at `targetTime`; without it, the latest point its backups reach.
 */
export interface DatabaseRestore {
    databaseId: Id;
    targetTime?: Timestamp;
}

/** Creates an Account; the caller becomes its first Member. */
export interface AccountInput {
    name: string;
}

/**
 * What an API key may do (madAuth API keys, created by the Member): `read`
 * allows every GET, `write` everything. A Member's own session may do
 * everything.
 */
export const API_KEY_SCOPES = {
    read: 'openupstream:read',
    write: 'openupstream:write',
} as const;

/** Creates a Project in one of the caller's Accounts. */
export interface ProjectInput {
    accountId: Id;
    name: string;
}

/**
 * Creates a Database; homeSite defaults to the default Site (`GET /v1/sites`). With
 * `restoreFrom`, it starts as a copy of that Database instead of empty.
 */
export interface DatabaseInput {
    name: string;
    homeSite?: Site;
    memoryMb: number;
    storageGb: number;
    /** Default true. */
    autoGrow?: boolean;
    /** Default null: no limit. At least storageGb. */
    maxStorageGb?: number | null;
    restoreFrom?: DatabaseRestore;
    /** Its server's tier (decision 201); default `production`. */
    tier?: PostgresTier;
    /**
     * Its server's Postgres major version (decision 220); default
     * DEFAULT_POSTGRES_VERSION. A restore takes its source's and refuses
     * another.
     */
    postgresVersion?: PostgresVersion;
    /**
     * The name of the Postgres server created with it (decision 189);
     * default: the Database's name.
     */
    serverName?: string;
}

/**
 * A new Database on an existing Postgres server of the Project (decision
 * 189): it takes no sizes or Site, which are the server's. The server must
 * have the per-Database layout (any created since decision 189).
 */
export interface DatabaseOnServerInput {
    name: string;
    /** The server's name. */
    server: string;
}

/**
 * Resizes a Database (decision 110). Storage only grows: a volume cannot
 * shrink. A new memory size restarts the instances one after the other,
 * the standby first, then a switchover (writes pause for seconds).
 */
export interface DatabasePatch {
    memoryMb?: number;
    storageGb?: number;
    autoGrow?: boolean;
    /** null removes the limit. */
    maxStorageGb?: number | null;
    /**
     * A new tier (decision 201): to `production` adds a standby and starts
     * backups (needs room in another Site); to `development` removes the
     * standby and stops backups, keeping the existing ones.
     */
    tier?: PostgresTier;
    /**
     * Upgrades the server to this newer major (decision 220), with
     * CloudNativePG's offline `pg_upgrade`: every Database on it is down for
     * minutes, the server reads `upgrading` meanwhile. No way back: a
     * downgrade is refused. Point-in-time restore reaches back only to the
     * upgrade. Not together with another change.
     */
    postgresVersion?: PostgresVersion;
}

/**
 * - `provisioning`: being created, or not yet seen by the operator
 * - `resizing`: its Cluster does not have the size or tier (decision 201) the Database asks for yet
 * - `upgrading`: its server is being upgraded to a newer Postgres major (decision 220); down meanwhile
 * - `ready`: both instances healthy
 * - `degraded`: running, but not every instance is healthy (e.g. during a
 *   failover)
 * - `unknown`: the platform could not check just now
 */
export type DatabaseState = 'provisioning' | 'resizing' | 'upgrading' | 'ready' | 'degraded' | 'unknown';

/**
 * Where the Project's Services and Jobs reach the Database: through its
 * PgBouncer (transaction pooling), inside the cluster only. The password is
 * never returned; every Service and Job of the Project gets the whole URL as
 * `DATABASE_URL_<NAME>` (the name upper-cased, `-` as `_`), and the oldest
 * Database's also as `DATABASE_URL` (decision 97).
 */
export interface DatabaseConnection {
    host: string;
    port: number;
    database: string;
    user: string;
}

/** A Database as the API returns it. */
export interface DatabaseDetails extends Database {
    state: DatabaseState;
    connection: DatabaseConnection;
    /**
     * Where the Project's Services and Jobs reach the Database's standby,
     * read-only (decision 157): for queries that must not load the primary
     * and may read data a moment old. They get it as
     * `DATABASE_READ_URL_<NAME>`, the oldest Database's also as
     * `DATABASE_READ_URL`. Connections fail while no standby is ready (a
     * restart of the standby; after a failover until the other Site is
     * back), and always on an installation with a single node.
     */
    readConnection: DatabaseConnection;
}

/**
 * How much a caller's own Postgres role may do through `oup pg proxy`
 * (decision 126, ADR-0005): read every table; also write rows; or act as
 * `app`, the role the Project's Services connect as, so migrations work.
 */
export const DATABASE_ACCESS_LEVELS = ['read', 'write', 'owner'] as const;
export type DatabaseAccess = (typeof DATABASE_ACCESS_LEVELS)[number];

/** Asks for the caller's role at a level; `read` when none is given. */
export interface DatabaseProxyInput {
    access?: DatabaseAccess;
}

/**
 * The caller's own role for a Database at one level, and the tunnel that
 * reaches it: `oup pg proxy` carries local connections through `tunnelUrl`
 * (a WebSocket, with the caller's token) and the client logs in as `user`
 * with `password`. The same role and password every time it is asked.
 */
export interface DatabaseProxy {
    access: DatabaseAccess;
    user: string;
    password: string;
    database: string;
    /**
     * At `owner`: the Database's owner, which the role acts as, so what it
     * creates belongs to the owner (`app` in a Database from before,
     * `oup_owner_<postgresName>` since decision 189).
     */
    owner?: string;
    tunnelUrl: string;
}

/**
 * A Bucket's name: a hostname label of 3 to 63 lowercase letters, digits
 * and hyphens, neither starting nor ending with a hyphen.
 */
export const BUCKET_NAME = /^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$/;

export interface Bucket {
    id: Id;
    projectId: Id;
    /** Globally unique: it is the hostname `<name>.s3.<customer domain>`. */
    name: string;
    createdAt: Timestamp;
}

/** Creates a Bucket; the name must not be taken in any Project. */
export interface BucketInput {
    name: string;
}

/**
 * How to reach a Bucket with any S3 client: virtual-hosted style only, at
 * `endpoint` (the Bucket's own hostname), with the Bucket's key. The key
 * reads and writes this Bucket and no other, and sets its CORS rules
 * (`PutBucketCors`).
 */
export interface BucketAccess {
    /** `https://<name>.s3.<customer domain>`. */
    endpoint: string;
    /** What S3 clients sign requests with; Garage accepts only this one. */
    region: string;
    accessKeyId: string;
    /** Left out for an API key with only `openupstream:read`: the key itself may write. */
    secretAccessKey?: string;
}

/** A Bucket as the API returns it. The list leaves out `access`. */
export interface BucketDetails extends Bucket {
    access: BucketAccess;
}

/**
 * A container image from any registry, as given: `nginx:1.27`,
 * `ghcr.io/acme/api:v3`, `registry.example.com:5000/team/app@sha256:…`.
 * A reference without a tag means `latest`.
 */
export const IMAGE_REFERENCE_MAX_LENGTH = 512;

/**
 * Credentials for a private registry: write-only, stored encrypted with the
 * Project's Secrets and never returned. The registry is the image's.
 */
export interface RegistryAuth {
    username: string;
    password: string;
}

/** Limits of a Service, checked by the API. */
export const SERVICE_LIMITS = {
    maxReplicas: 10,
    minMemoryMb: 64,
    maxMemoryMb: 16384,
    minCpuMillicores: 50,
    maxCpuMillicores: 8000,
} as const;

/**
 * How far a Service's or Job's containers may use idle CPU beyond their
 * configured CPU (decision 198): 1, never; 2 or 4, up to that many times
 * it. The configured CPU is guaranteed whatever the choice; the rest is
 * used only while the node has idle cores. Each choice has its own price
 * per core-hour (`cpu_hours_1x`, `cpu_hours_2x`, `cpu_hours_4x`).
 */
export const CPU_BURSTS = [1, 2, 4] as const;
export type CpuBurst = (typeof CPU_BURSTS)[number];
export const DEFAULT_CPU_BURST: CpuBurst = 2;

/**
 * How a Service replaces its pods on a rollout (decision 161): `overlap`
 * starts a new pod before an old one stops, so a deploy costs no downtime;
 * `stopFirst` stops every old pod before a new one starts, seconds of
 * downtime per deploy, for an app that must never run twice at once, such
 * as a bot polling one chat or a scheduler without a lock.
 */
export const SERVICE_ROLLOUTS = ['overlap', 'stopFirst'] as const;
export type ServiceRollout = (typeof SERVICE_ROLLOUTS)[number];
export const DEFAULT_SERVICE_ROLLOUT: ServiceRollout = 'overlap';

/**
 * A container, always on, 1..N replicas (ARCHITECTURE.md, "Containers"):
 * an HTTP server, or a worker without a port. Its image is pinned to a
 * digest whenever it is deployed.
 */
export interface Service {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project. */
    name: string;
    /** The image reference as given, from any registry. */
    image: string;
    /** `sha256:…`, the digest the tag resolved to when the Service was last deployed. */
    imageDigest: string;
    /** When the tag was last resolved: at creation, on a change of image, and on every deploy. */
    deployedAt: Timestamp;
    replicas: number;
    memoryMb: number;
    cpuMillicores: number;
    /** How far it may use idle CPU beyond `cpuMillicores` (CPU_BURSTS). */
    cpuBurst: CpuBurst;
    /** How its pods are replaced on a rollout (SERVICE_ROLLOUTS). */
    rollout: ServiceRollout;
    /** Replaces the image's entrypoint, as a Job's (decision 239); null: the image's. */
    command: string[] | null;
    /** Replaces the image's command (its CMD); null: the image's. */
    args: string[] | null;
    /**
     * The HTTP port the container listens on; null: a worker, which no Route
     * can serve, gets no in-cluster address and counts as ready once it runs
     * (decision 98).
     */
    port: number | null;
    /**
     * Where a single replica runs; null: the Home site of the Project's oldest
     * Database, or the default Site. Two or more replicas spread over the compute Sites.
     */
    homeSite: Site | null;
    /** Whether the image is pulled with registry credentials. */
    registryAuth: boolean;
    /** The Project's Secrets its containers read, by name: each is an environment variable of that name (decision 170). */
    secrets: string[];
    /** Its plain settings, environment variables anyone who may read the Project can see; not for credentials. */
    variables: Record<string, string>;
    /**
     * The Databases of its Project that its containers reach, in its order
     * (decision 173): each as a Postgres role of its own, or as the
     * Database's owner. One that names none gets no `DATABASE_URL` and
     * holds no database password. The first one's URL is also
     * `DATABASE_URL`.
     */
    databases: NamedDatabase[];
    /**
     * Its pre-deploy Job (decision 173): a Job of its Project that is run,
     * and waited for, before each of its rollouts; null when it has none.
     */
    preDeployJobId: Id | null;
    /**
     * The pre-deploy run of its latest deploy: `pending` until it is
     * started (it waits for the Job to be ready), `running`, then
     * `succeeded` or `failed`. Unless it succeeded, the Service runs what
     * it ran before. Null when its latest deploy had no pre-deploy Job.
     */
    preDeploy: { state: PreDeployState; runId: string | null } | null;
    /**
     * Its own hostname under the customer domain, `<name>-<random>`, when it
     * is public (decision 182): every path there goes to this Service. Null
     * when it is not; it is then served only by Routes of the Project's
     * Domains.
     */
    publicHostname: string | null;
    /**
     * Where the Project's other Services and its Jobs reach it without it
     * being public (decision 233): `http://<name>:<port>`, a name that
     * resolves inside the Project only. Plain HTTP, not through the
     * ingress. Null for a worker (no port), and for a Service whose name
     * the platform uses itself.
     */
    privateUrl: string | null;
    createdAt: Timestamp;
}

/**
 * Limits of what a Service's or Job's definition names for its containers'
 * environment (decision 170). The values of the Secrets a definition names
 * share one Kubernetes Secret, hence their total.
 */
export const ENVIRONMENT_LIMITS = {
    maxSecrets: 256,
    maxVariables: 256,
    maxVariableValueBytes: 32 * 1024,
    maxVariablesTotalBytes: 256 * 1024,
    maxNamedSecretsTotalBytes: 512 * 1024,
} as const;

/** Names starting with this are the platform's own variables and cannot be a Secret's or a Variable's in a definition. */
export const RESERVED_ENVIRONMENT_PREFIX = 'OUP_';

/** Creates a Service; the tag is resolved to a digest while the request waits. */
export interface ServiceInput {
    name: string;
    image: string;
    /** Left out: a worker without a port. */
    port?: number;
    /** Default 1. */
    replicas?: number;
    memoryMb: number;
    cpuMillicores: number;
    /** Default DEFAULT_CPU_BURST. */
    cpuBurst?: CpuBurst;
    /** Default DEFAULT_SERVICE_ROLLOUT. */
    rollout?: ServiceRollout;
    /** Instead of the image's entrypoint; with `args`, within JOB_LIMITS.maxArgs and maxArgsTotalBytes. */
    command?: string[];
    /** Instead of the image's command (its CMD). */
    args?: string[];
    homeSite?: Site;
    registryAuth?: RegistryAuth;
    /** Names of Secrets of the Project; default none. An unknown name is refused. */
    secrets?: string[];
    /** Default none. */
    variables?: Record<string, string>;
    /** The Databases it reaches; default none. An unknown name is refused. */
    databases?: NamedDatabaseInput[];
    /** A Job of the Project to run before each rollout; default none. */
    preDeployJobId?: Id;
    /** Gives it a hostname of its own (`publicHostname`); needs a port. Default false. */
    public?: boolean;
}

/**
 * Changes a Service. A new `image` or `registryAuth` resolves the tag again;
 * `registryAuth: null` removes the credentials, `homeSite: null` the choice,
 * `command: null` and `args: null` go back to the image's,
 * `port: null` removes the port (refused while a Route serves the Service, or
 * while it is public). `public: false` takes its hostname away; `true`
 * again gives it a new one.
 */
export interface ServicePatch {
    image?: string;
    port?: number | null;
    replicas?: number;
    memoryMb?: number;
    cpuMillicores?: number;
    cpuBurst?: CpuBurst;
    rollout?: ServiceRollout;
    command?: string[] | null;
    args?: string[] | null;
    homeSite?: Site | null;
    registryAuth?: RegistryAuth | null;
    /** Replaces the whole list. */
    secrets?: string[];
    /** Replaces the whole map. */
    variables?: Record<string, string>;
    /** Replaces the whole list. */
    databases?: NamedDatabaseInput[];
    /** Another pre-deploy Job, or null for none. */
    preDeployJobId?: Id | null;
    public?: boolean;
}

/**
 * Read live from its Deployment: `deploying` until the first replica is
 * up and while a new version rolls out, `running` with every replica
 * available, `degraded` with some, `unknown` when Kubernetes cannot be asked.
 * Before a rollout of a Service with a pre-deploy Job: `pre-deploy` while
 * that Job's run is waited for, `pre-deploy-failed` when it failed, and
 * the Service then keeps running what it ran before.
 */
/**
 * How a Service or Job reaches a Database it names (decision 173): `own`,
 * as a Postgres role of its own (`svc_<name>`, `job_<name>`) that can
 * connect and nothing else until the Database's owner grants it rights in
 * SQL; `owner`, as the role that owns the Database, for what changes the
 * schema and gives those rights.
 */
export const DEFINITION_DATABASE_ACCESS = ['own', 'owner'] as const;
export type DefinitionDatabaseAccess = (typeof DEFINITION_DATABASE_ACCESS)[number];

/** A Database a Service or Job names, by its name. */
export interface NamedDatabase {
    name: string;
    access: DefinitionDatabaseAccess;
}

/** A Database to name: `access` is `own` when left out. */
export interface NamedDatabaseInput {
    name: string;
    access?: DefinitionDatabaseAccess;
}

/** A Service or Job names at most this many Databases. */
export const MAX_NAMED_DATABASES = 16;

/** The longest name of a Service or Job that can have a role of its own: Postgres's names end at 63, and the role's has a prefix of 4. */
export const MAX_NAME_WITH_OWN_ROLE = 59;

export type ServiceState = 'pre-deploy' | 'pre-deploy-failed' | 'deploying' | 'running' | 'degraded' | 'unknown';

/** How the pre-deploy run of a Service's deploy stands. */
export type PreDeployState = 'pending' | 'running' | 'succeeded' | 'failed';

/** A Service as the API returns it. */
export interface ServiceDetails extends Service {
    state: ServiceState;
    /**
     * Those of its `secrets` and `variables` whose value its containers do
     * not get, because the platform sets a variable of that name for the
     * Project's Databases (`DATABASE_URL…`, decision 97) and its value wins.
     */
    overridden: string[];
}

/**
 * Limits of a Function (decisions 159, 211, 216 and 227), the runner's
 * (`function-runner/src/config.rs`), and of its component: a
 * WebAssembly component of at most `maxComponentBytes`.
 */
export const FUNCTION_LIMITS = {
    minMemoryMb: 1,
    maxMemoryMb: 512,
    defaultMemoryMb: 64,
    minCpuMs: 1,
    maxCpuMs: 60_000,
    defaultCpuMs: 50,
    minTimeoutMs: 1,
    maxTimeoutMs: 60_000,
    defaultTimeoutMs: 30_000,
    minConcurrency: 1,
    maxConcurrency: 100,
    defaultConcurrency: 10,
    maxComponentBytes: 32 * 1024 * 1024,
    maxOrigins: 64,
} as const;

/** A component's digest: `sha256:` and the hex SHA-256 of its bytes. */
export const FUNCTION_COMPONENT_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * A component uploaded to a Project (`POST …/function-components`, the
 * raw bytes as `application/wasm`): what a Function names by its digest.
 * The same bytes uploaded again are the same component. One that no
 * Function names is deleted a day after its upload.
 */
export interface FunctionComponent {
    digest: string;
    sizeBytes: number;
}

/** A Bucket or Service of its Project that a Function reaches at `http://<name>/`. */
export interface FunctionOrigin {
    /** The Bucket's or Service's name. */
    name: string;
    kind: 'bucket' | 'service';
    id: Id;
}

/**
 * A Function, which customers know as a Front Function (decisions 159 and
 * 212): a WebAssembly component of the `wasi:http/proxy` world that
 * answers the requests of the Routes that target it, run by the shared
 * runner with a fresh instance per request.
 */
export interface FunctionResource {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project. */
    name: string;
    /** The digest of the component it runs. */
    component: string;
    /** That component's size in bytes. */
    sizeBytes: number;
    /** The memory one request's instance may use. */
    memoryMb: number;
    /** The CPU one request may use, in 1 ms ticks its guest runs through. */
    cpuMs: number;
    /** The deadline of one whole response. */
    timeoutMs: number;
    /**
     * How many of its requests run at once in each compute Site (decision
     * 227); one more is answered 429 Too Many Requests with `Retry-After: 1`.
     */
    concurrency: number;
    /** The Buckets and Services it reaches by name, by name. */
    origins: FunctionOrigin[];
    /** The Project's Secrets it reads, by name, each an environment variable (decision 170). */
    secrets: string[];
    /** Its plain settings, environment variables anyone who may read the Project can see. */
    variables: Record<string, string>;
    createdAt: Timestamp;
    updatedAt: Timestamp;
}

/** Creates a Function running a component uploaded to the Project before. */
export interface FunctionInput {
    name: string;
    /** The digest `POST …/function-components` answered. */
    component: string;
    /** Default FUNCTION_LIMITS.defaultMemoryMb. */
    memoryMb?: number;
    /** Default FUNCTION_LIMITS.defaultCpuMs. */
    cpuMs?: number;
    /** Default FUNCTION_LIMITS.defaultTimeoutMs. */
    timeoutMs?: number;
    /** Requests that run at once in each compute Site; default FUNCTION_LIMITS.defaultConcurrency. */
    concurrency?: number;
    /** Names of the Project's Buckets and Services (one with a port); default none. */
    origins?: string[];
    /** Names of Secrets of the Project; default none. An unknown name is refused. */
    secrets?: string[];
    /** Default none. */
    variables?: Record<string, string>;
}

/** Changes a Function; its name stays. Each list or map replaces the whole one. */
export type FunctionPatch = Partial<Omit<FunctionInput, 'name'>>;

/** Limits of a Job, checked by the API; memory and CPU as for a Service. */
export const JOB_LIMITS = {
    minMemoryMb: SERVICE_LIMITS.minMemoryMb,
    maxMemoryMb: SERVICE_LIMITS.maxMemoryMb,
    minCpuMillicores: SERVICE_LIMITS.minCpuMillicores,
    maxCpuMillicores: SERVICE_LIMITS.maxCpuMillicores,
    defaultTimeoutSeconds: 3600,
    maxTimeoutSeconds: 86400,
    /** Entries of `command` and of `args`, and their bytes (UTF-8) together, which go into a Kubernetes annotation. */
    maxArgs: 256,
    maxArgsTotalBytes: 16 * 1024,
} as const;

/**
 * A container image run to completion (ARCHITECTURE.md, "Containers"): a
 * Cron job when it has a `schedule`, and started as a One-off job through
 * the API whether or not it has one. Its image is pinned to a digest
 * whenever it is deployed; every run starts that digest.
 */
export interface Job {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project. */
    name: string;
    /** The image reference as given, from any registry. */
    image: string;
    /** `sha256:…`, the digest the tag resolved to when the Job was last deployed. */
    imageDigest: string;
    /** When the tag was last resolved: at creation, on a change of image, and on every deploy. */
    deployedAt: Timestamp;
    /** Replaces the image's entrypoint; null: the image's. */
    command: string[] | null;
    /** Replaces the image's command (its CMD); null: the image's. A run may replace it again. */
    args: string[] | null;
    memoryMb: number;
    cpuMillicores: number;
    /** How far its runs may use idle CPU beyond `cpuMillicores`, as a Service's. */
    cpuBurst: CpuBurst;
    /** A run still going after this long is stopped and failed. */
    timeoutSeconds: number;
    /**
     * Five-field cron expression (`*\/15 * * * *`) or `@hourly`, `@daily`,
     * `@weekly`, `@monthly`, `@yearly`; null: started only through the API.
     * A run that is due while the previous one still runs is skipped.
     */
    schedule: string | null;
    /** IANA time zone the schedule is read in, e.g. `Europe/Berlin`; null: UTC. */
    timeZone: string | null;
    /** Where its runs go; null: the Home site of the Project's oldest Database, or the default Site. */
    homeSite: Site | null;
    /** Whether the image is pulled with registry credentials. */
    registryAuth: boolean;
    /** The Project's Secrets its runs read, by name, as a Service's. */
    secrets: string[];
    /** Its plain settings, as a Service's. A run's own `env` wins over both. */
    variables: Record<string, string>;
    /** The Databases its runs reach, as a Service's. */
    databases: NamedDatabase[];
    createdAt: Timestamp;
}

/** Creates a Job; the tag is resolved to a digest while the request waits. */
export interface JobInput {
    name: string;
    image: string;
    command?: string[];
    args?: string[];
    memoryMb: number;
    cpuMillicores: number;
    /** Default DEFAULT_CPU_BURST. */
    cpuBurst?: CpuBurst;
    /** Default JOB_LIMITS.defaultTimeoutSeconds. */
    timeoutSeconds?: number;
    schedule?: string;
    timeZone?: string;
    homeSite?: Site;
    registryAuth?: RegistryAuth;
    /** Names of Secrets of the Project; default none. */
    secrets?: string[];
    /** Default none. */
    variables?: Record<string, string>;
    /** The Databases its runs reach; default none. */
    databases?: NamedDatabaseInput[];
}

/**
 * Changes a Job. A new `image` or `registryAuth` resolves the tag again;
 * null removes a `command`, `args`, `schedule`, `timeZone`, `homeSite` or
 * the registry credentials.
 */
export interface JobPatch {
    image?: string;
    command?: string[] | null;
    args?: string[] | null;
    memoryMb?: number;
    cpuMillicores?: number;
    cpuBurst?: CpuBurst;
    timeoutSeconds?: number;
    schedule?: string | null;
    timeZone?: string | null;
    homeSite?: Site | null;
    registryAuth?: RegistryAuth | null;
    /** Replaces the whole list. */
    secrets?: string[];
    /** Replaces the whole map. */
    variables?: Record<string, string>;
    /** Replaces the whole list. */
    databases?: NamedDatabaseInput[];
}

/**
 * Read live from its CronJob: `deploying` until the Jobs operator has
 * applied the Job as it is now, `ready` once it has (runs can start),
 * `unknown` when Kubernetes cannot be asked.
 */
export type JobState = 'deploying' | 'ready' | 'unknown';

/** A Job as the API returns it. */
export interface JobDetails extends Job {
    state: JobState;
    /** Those of its `secrets` and `variables` that the platform's own variables override, as a Service's. */
    overridden: string[];
}

/**
 * Read live from its Kubernetes Job: `pending` until its container runs
 * (e.g. while the image is pulled), `running`, then `succeeded` (exit 0) or
 * `failed` (another exit code, or stopped at the timeout).
 */
export type JobRunState = 'pending' | 'running' | 'succeeded' | 'failed';

/**
 * One run of a Job, scheduled or started through the API. Kept for 24 hours
 * after it finished; a Cron job keeps at most its last 3 successful and 3
 * failed scheduled runs.
 */
export interface JobRun {
    /** Unique within the Project; the name of its Kubernetes Job. */
    id: string;
    jobId: Id;
    /** `schedule` for a Cron job's run, `api` for a One-off job. */
    trigger: 'schedule' | 'api';
    state: JobRunState;
    /**
     * Why it failed, as Kubernetes says: `BackoffLimitExceeded` (it exited
     * with an error), `DeadlineExceeded` (stopped at the timeout); null
     * otherwise.
     */
    reason: string | null;
    createdAt: Timestamp;
    startedAt: Timestamp | null;
    finishedAt: Timestamp | null;
}

/**
 * Starts a One-off job. `args` replaces the Job's args for this run; `env`
 * adds variables to it, over Secrets of the same name. Together with the
 * Job's command and args at most JOB_LIMITS.maxArgsTotalBytes.
 */
export interface JobRunInput {
    args?: string[];
    env?: Record<string, string>;
}

/**
 * One line of a Service's or a run's output, as the log stream sends it
 * (ARCHITECTURE.md, "Observability and customer logs"): a live tail only,
 * nothing is retained (decision 21).
 */
export interface LogEntry {
    /** The pod (replica or run) it came from. */
    pod: string;
    /** The Site the pod runs in; null when Kubernetes does not say. */
    site: Site | null;
    /** When the container wrote it, as Kubernetes recorded it (RFC 3339, nanoseconds). */
    time: string;
    /** The line, without its line break. */
    line: string;
    /** From the container before its last restart (a crash): what it wrote before it died. */
    previous: boolean;
}

/** Limits of the log stream, checked by the API. */
export const LOG_LIMITS = {
    /** Lines per container sent first, when `tail` is not given. */
    defaultTailLines: 100,
    maxTailLines: 10_000,
    /** A followed stream ends after this long; the client asks again to go on. */
    maxFollowSeconds: 3600,
    /** Followed streams open at once per Account, on one control-plane replica; more answer 429. */
    maxFollowsPerAccount: 10,
    /** A followed stream sends an empty line this often, so a client and the proxies between see it is alive. */
    heartbeatSeconds: 30,
} as const;

/**
 * What to read: `tail` lines per container first; with `follow`, then new
 * lines as they are written, also from replicas that start while it runs,
 * until LOG_LIMITS.maxFollowSeconds have passed or every pod is gone.
 * `tail` 0 sends only what is written from now on. Empty lines in the
 * stream are heartbeats, not entries.
 */
export interface LogQuery {
    tail?: number;
    follow?: boolean;
}

/** A Secret's name is an environment variable name (the schema checks the same). */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;

/**
 * At most this many bytes (UTF-8) per value. The values one Service or Job
 * names together are limited by ENVIRONMENT_LIMITS.maxNamedSecretsTotalBytes.
 */
export const SECRET_VALUE_MAX_BYTES = 64 * 1024;
/** At most this many Secrets per Project: what bounds a Project's Secrets, since no limit is on their size together. */
export const SECRETS_MAX_PER_PROJECT = 1000;

/**
 * A Secret's value is write-only: the API accepts it and hands it to the
 * Project's Services and jobs as an environment variable, but never returns it.
 */
export interface Secret {
    id: Id;
    projectId: Id;
    /** Environment variable name, unique within the Project. */
    name: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    /** The Services, Jobs and Functions that name it: only they get it, and a change restarts those Services. Empty: unused. */
    usedBy: { kind: 'service' | 'job' | 'function'; id: Id; name: string }[];
}

export interface SecretInput {
    name: string;
    value: string;
}

/** Limits of Keys (ARCHITECTURE.md, decision 167). */
export const KEY_LIMITS = {
    /** Keys per Project, those pending deletion included. */
    maxPerProject: 20,
    /** How long a deleted Key refuses every call and can still be restored, before it is erased. */
    deletionDays: 7,
    /** Versions of one Key: every one is kept for the Key's life, so `rotate` is refused above this. */
    maxVersions: 1000,
} as const;

/** Limits of one call of the key API (decision 167). */
export const KEY_CALL_LIMITS = {
    /** A plaintext, decoded: larger data is encrypted with a key of the customer's own, which is encrypted with the Key. */
    maxPlaintextBytes: 4096,
    maxContextEntries: 16,
    /** A context's names and values together, as UTF-8. */
    maxContextBytes: 1024,
    /** A request's body. */
    maxBodyBytes: 16 * 1024,
    /** How long a call's record is kept (decision 169). */
    retentionDays: 30,
    /** Records one listing returns at most, and by default. */
    maxListed: 1000,
    defaultListed: 100,
} as const;

/**
 * One call of the key API as its record has it (decision 169): who used the
 * Key, for what and how it ended. Never a plaintext or a ciphertext.
 */
export interface KeyCall {
    /** Grows with time; the `before` of the next page. */
    id: string;
    /** When the call was made; the first of them when the record stands for several. */
    at: Timestamp;
    holder: 'service' | 'job';
    holderId: Id;
    /** The Service's or Job's name when it called; null if it could not be read. */
    holderName: string | null;
    operation: 'encrypt' | 'decrypt';
    /**
     * `ok`; `forbidden` (no grant for the operation); `pending-deletion`;
     * `invalid` (a body that is no such request); `cannot-decrypt` (another
     * context, another Key or a changed ciphertext); `rate-limited` (calls
     * above the limit, one record per minute with their number in `calls`).
     */
    outcome: 'ok' | 'forbidden' | 'pending-deletion' | 'invalid' | 'cannot-decrypt' | 'rate-limited';
    /** The Key's version that encrypted or was asked to decrypt; null when the call did not get that far. */
    version: number | null;
    /**
     * How many calls the record stands for: equal calls within a minute (the
     * same Service or Job, operation, outcome, version and context) are one
     * record.
     */
    calls: number;
    /** The context as sent, which is not secret and is stored; null when none could be read. */
    context: Record<string, string> | null;
}

/** What a grant on a Key allows. Not ordered: `encrypt` does not include `decrypt`, nor the reverse. */
export const KEY_ACCESS = ['encrypt', 'decrypt', 'both'] as const;
export type KeyAccess = (typeof KEY_ACCESS)[number];

/** A Service's or a Job's grant on a Key (decision 168): its pods may call the key API for that Key. */
export interface KeyGrant {
    holder: 'service' | 'job';
    /** The Service's or Job's id. */
    id: Id;
    name: string;
    access: KeyAccess;
    createdAt: Timestamp;
}

export interface KeyGrantInput {
    access: KeyAccess;
}

/** `active`, or `pending-deletion` from its delete until it is erased or restored. */
export type KeyState = 'active' | 'pending-deletion';

/**
 * An encryption key of a Project that never leaves the platform
 * (ARCHITECTURE.md, "Keys"): the API creates, rotates and deletes it and
 * never returns its material.
 */
export interface Key {
    id: Id;
    projectId: Id;
    /** DNS label, unique within the Project, also while the Key is pending deletion. */
    name: string;
    /** The newest version, which encrypting uses; `rotate` adds one, and older ones keep decrypting. */
    version: number;
    state: KeyState;
    /** When a Key pending deletion is erased, and what it encrypted becomes unreadable; null while it is active. */
    deletesAt: Timestamp | null;
    createdAt: Timestamp;
    /** When the newest version was added: at creation, then at each rotation. */
    rotatedAt: Timestamp;
    /** The Services and Jobs of the Project that may use it, by name. */
    grants: KeyGrant[];
}

export interface KeyInput {
    name: string;
}

/**
 * Where `oup login` signs in (`GET /v1/login`, no token needed): madAuth's
 * issuer and the CLI's client ID there, for the device authorization grant.
 */
export interface CliLogin {
    issuer: string;
    clientId: string;
}

/**
 * Where the installation's privacy notice and Impressum are (`GET /v1/legal`,
 * no token needed; 404 when it names no website), for the dashboard's links.
 */
export interface LegalPages {
    privacyUrl: string;
    imprintUrl: string;
}

/** The TXT record that proves an Account owns a custom domain. */
export interface TxtRecord {
    name: string;
    value: string;
}

export type DomainVerification =
    | { state: 'pending'; txtRecord: TxtRecord }
    | { state: 'verified'; verifiedAt: Timestamp };

interface DomainBase {
    id: Id;
    projectId: Id;
    /** Lowercase hostname. Only one verified Domain per hostname exists. */
    hostname: string;
    createdAt: Timestamp;
}

/** The Project's hostname under the platform's customer domain; always routed. */
export interface DefaultDomain extends DomainBase {
    kind: 'default';
}

/**
 * A hostname the Account claims. Routed only once verified; any number of
 * Projects can hold a pending claim, the first proof wins.
 */
export interface CustomDomain extends DomainBase {
    kind: 'custom';
    verification: DomainVerification;
    /** Only when a verified DNS zone of the Project holds the hostname. */
    dns?: DomainDns;
}

/**
 * What the Project's own DNS zone says about a custom domain's hostname
 * (decision 259). With its platform record served, in a zone that public
 * DNS delegates to the platform alone, the Domain is verified by itself.
 */
export interface DomainDns {
    zoneId: Id;
    /** The zone's domain: the hostname or one above it. */
    zone: string;
    /** Whether public DNS delegates that domain to the platform's nameservers and no others. */
    delegated: boolean;
    /** Whether the hostname has its platform record. */
    pointsHere: boolean;
    /** While it has not: the A, AAAA and CNAME records that answer instead, which pointing it here replaces. */
    replaced: DomainDnsRecord[];
    /** While it has no record of its own: the wildcard's A, AAAA and CNAME records that answer for it. Pointing it here leaves them, for the other names. */
    wildcard: DomainDnsRecord[];
    /** Records that must be deleted before it can be pointed here: others at the hostname, or NS records that hand it to other nameservers. */
    blockedBy: DomainDnsRecord[];
    /** The zone's CAA records that keep Let's Encrypt from issuing the hostname's certificate; HTTPS fails at the first request or renewal while there are any. */
    certificateBlockedBy: DomainDnsRecord[];
}

/** A record of the DNS zone, its name as there: relative, `@` for the domain itself. */
export type DomainDnsRecord = Pick<DnsRecord, 'id' | 'name' | 'type' | 'value'>;

/**
 * How far a custom domain in a DNS zone of its Project is: `elsewhere`,
 * other records answer for it; `nameservers`, its zone is not in use yet;
 * `starting`, verified within a minute or two; `here`. Undefined without
 * such a zone.
 */
export function hostedDomainState(domain: Domain): 'elsewhere' | 'nameservers' | 'starting' | 'here' | undefined {
    return domain.kind === 'default' || domain.dns === undefined
        ? undefined
        : !domain.dns.pointsHere
          ? 'elsewhere'
          : domain.verification.state === 'verified'
            ? 'here'
            : domain.dns.delegated
              ? 'starting'
              : 'nameservers';
}

export type Domain = DefaultDomain | CustomDomain;

/** Where the TXT ownership proof for `hostname` has to be published. */
export function txtRecordName(hostname: string): string {
    return `_openupstream.${hostname}`;
}

/**
 * A custom domain's hostname: lowercase labels of letters, digits and
 * hyphens, at least two of them, at most 253 characters (the schema checks
 * the same).
 */
export const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Claims a custom domain for a Project. It is routed once its TXT record
 * (`verification.txtRecord`) is published and verified; point the hostname
 * at `ingress.<customer domain>` with a CNAME for traffic and its
 * certificate, before adding the first Route: its certificate is requested
 * then, and a failed attempt is retried only after an hour. In a DNS zone
 * of the Project neither is needed (`DomainDns`).
 */
export interface CustomDomainInput {
    hostname: string;
}

export const MAIL_LIMITS = {
    /** Mail domains per Project. */
    maxDomainsPerProject: 20,
    /** A Mail domain's length: with `oup1._domainkey.` in front it is still a DNS name. */
    maxDomainLength: 237,
    /** How long a verified Mail domain whose DKIM records are gone stays verified. */
    graceHours: 72,
    /** Addresses in `to`, `cc` and `bcc` together. */
    maxRecipients: 50,
    /** The finished Message, in which an attachment is a third larger than its file. */
    maxMessageBytes: 10 * 1024 * 1024,
    /** The JSON body of a call that sends one. */
    maxRequestBytes: 12 * 1024 * 1024,
    maxAttachments: 50,
    maxSubjectLength: 900,
    /** Headers of the customer's own. */
    maxHeaders: 50,
    maxHeaderValueLength: 900,
    maxIdempotencyKeyLength: 255,
    /** How long a repeated idempotency key answers the first Message. */
    idempotencyHours: 24,
    /** Recipients an Account sends to in any 24 hours (decision 251), unless it has a limit of its own. */
    sendLimit: 10_000,
    /** An Account's first time (decision 243): its lower limit, and what it takes to leave it. */
    probation: { sendLimit: 200, days: 14, delivered: 1000 },
    /**
     * What pauses an Account (decision 266), of the last `days` days: at
     * least so many, and at least that share, of bounces for a missing
     * address among all that ended, or of complaints among the delivered.
     */
    pause: { days: 7, bounces: 10, bounceRate: 0.05, complaints: 3, complaintRate: 0.001 },
    /** A delivery not made by then is a bounce. */
    giveUpHours: 72,
    /** How long Delivery events are kept. */
    eventDays: 30,
    /** Delivery events or suppressed addresses one list answers. */
    maxListed: 1000,
    defaultListed: 100,
    maxWebhookUrlLength: 2000,
    /** How long an event waits for a webhook that cannot be reached; it stays readable for `eventDays`. */
    webhookHoldHours: 72,
    /** How long a replaced webhook secret still signs beside the new one. */
    webhookSecretOverlapHours: 24,
} as const;

/** The label of a Mail domain's bounce subdomain unless another is given. */
export const DEFAULT_BOUNCE_LABEL = 'bounce';

/** What the last check found for a DNS record; `unchecked` before the first. */
export type MailDomainRecordState = 'unchecked' | 'found' | 'missing' | 'different';

/** A DNS record to set for a Mail domain. */
export interface MailDomainRecord {
    /** `dkim` proves the domain and signs its mail; `bounce` aligns SPF; `dmarc` tells recipients what to do with forged mail. */
    purpose: 'dkim' | 'bounce' | 'dmarc';
    /** Only the DKIM records are needed to send. */
    required: boolean;
    type: 'CNAME' | 'TXT';
    name: string;
    value: string;
    state: MailDomainRecordState;
}

export type MailDomainVerification =
    /** `lostAt`: when it stopped being verified, if it ever was. */
    | { state: 'pending'; lostAt: Timestamp | null }
    /** `failingSince`: since when its DKIM records are not found; it is pending again after MAIL_LIMITS.graceHours. */
    | { state: 'verified'; verifiedAt: Timestamp; failingSince: Timestamp | null };

/**
 * A domain a Project sends e-mail from (ARCHITECTURE.md, "Mail"). No Domain
 * of the routing table: the same name may be both.
 */
export interface MailDomain {
    id: Id;
    projectId: Id;
    /** Lowercase. Only one verified Mail domain per name exists. */
    domain: string;
    verification: MailDomainVerification;
    records: MailDomainRecord[];
    /** When the records were last looked up; null before the first check. */
    checkedAt: Timestamp | null;
    createdAt: Timestamp;
    /** The Services and Jobs of the Project that may send from it, by name; absent from a control plane before grants. */
    grants?: MailGrant[];
}

/** A Service's or a Job's grant on a Mail domain (decision 242): its pods may send from any address at it. */
export interface MailGrant {
    holder: 'service' | 'job';
    /** The Service's or Job's id. */
    id: Id;
    name: string;
    createdAt: Timestamp;
}

export interface MailAttachment {
    filename: string;
    /** Standard base64. */
    content: string;
    /** Told from the file name when not given. */
    contentType?: string;
    /** For an image the HTML shows: `<img src="cid:logo">` for the id `logo`. */
    contentId?: string;
}

/**
 * A Message to send (`POST …/mail/messages`). An address is
 * `ada@example.com` or `Ada Lovelace <ada@example.com>`.
 */
export interface MailMessageInput {
    /** At a verified Mail domain of the Project. */
    from: string;
    to: string | string[];
    cc?: string | string[];
    /** Get the Message and are not named in it. */
    bcc?: string | string[];
    replyTo?: string | string[];
    subject: string;
    /** `text`, `html` or both. */
    text?: string;
    html?: string;
    attachments?: MailAttachment[];
    /** Headers of your own, such as `List-Unsubscribe` or `In-Reply-To`; not those Mail sets itself. */
    headers?: Record<string, string>;
    /** The same key again within 24 hours sends nothing and answers the first Message, so a call may be repeated. */
    idempotencyKey?: string;
}

/** A Message that is queued for its recipients. */
export interface MailMessage {
    id: Id;
    /** Recipients it is not sent to, since they are on the Project's Suppression list; absent when there are none, and when an idempotency key was repeated. */
    suppressed?: string[];
}

export const MAIL_EVENT_TYPES = ['accepted', 'delivered', 'deferred', 'bounced', 'complained'] as const;
/**
 * `accepted`: queued by the API. `delivered`: the recipient's server took
 * it. `deferred`: that server cannot take it now, and it is tried again.
 * `bounced`: given up; it may follow `delivered`, when a server finds out
 * later. `complained`: the recipient reported it as spam.
 */
export type MailEventType = (typeof MAIL_EVENT_TYPES)[number];

/**
 * Why a Message bounced. `address`: it does not exist or is disabled, and
 * is now on the Suppression list. `undeliverable`: the mailbox is full, the
 * Message too large, or a reason that could not be told. `refused`: for its
 * content or the sender's reputation. `expired`: nobody took it in time.
 */
export type MailBounceKind = 'address' | 'undeliverable' | 'refused' | 'expired';

/** A Delivery event: what happened to a Message for one recipient (`GET …/mail/events`, kept MAIL_LIMITS.eventDays days). */
export interface MailEvent {
    id: string;
    at: Timestamp;
    messageId: Id;
    type: MailEventType;
    /** The Message's sender address. */
    from: string;
    /** Null for a complaint that does not say whose it is, about a Message with several recipients. */
    recipient: string | null;
    /** Of a `bounced` event; null for any other. */
    bounce: MailBounceKind | null;
    /** What the recipient's server answered, or what went wrong; null where nothing was answered. */
    response: string | null;
    /** Its SMTP code, e.g. 550. */
    code: number | null;
    /** Its enhanced status code (RFC 3463), e.g. `5.1.1`. */
    status: string | null;
    /** The mail server that answered. */
    host: string | null;
    /** Whether the connection to it was encrypted; null when unknown. */
    encrypted: boolean | null;
}

/** An address on a Project's Suppression list: its Messages are no longer sent there. */
export interface MailSuppression {
    id: string;
    /** Lowercase. */
    address: string;
    reason: 'bounced' | 'complained';
    createdAt: Timestamp;
}

export interface MailWebhookInput {
    /** `https://…`, reachable from the internet, without a user name or password. */
    url: string;
}

/**
 * Where a Project's Delivery events are sent, as Standard Webhooks
 * (standardwebhooks.com): a POST of a MailWebhookCall with the headers
 * `webhook-id`, `webhook-timestamp` and `webhook-signature`.
 */
export interface MailWebhook {
    url: string;
    createdAt: Timestamp;
    /** The last call it answered with a 2xx. */
    lastSuccessAt: Timestamp | null;
    /** Since when calls fail; its events wait and one call at a time tests it. Null while they succeed. */
    failingSince: Timestamp | null;
    /** What went wrong last, while it fails. */
    lastError: string | null;
    /** Events not sent yet. */
    waiting: number;
    /** `whsec_…`, which calls are signed with. Only in the answer that made it: when the webhook is new and when its secret is replaced. */
    secret?: string;
}

/** The body of a webhook call. A call may come twice and out of order: `data.id`, also in `webhook-id`, tells one event from another. */
export interface MailWebhookCall {
    type: `mail.${MailEventType}`;
    timestamp: Timestamp;
    data: MailEvent;
}

export interface MailDomainInput {
    domain: string;
    /** The label of the optional bounce subdomain; DEFAULT_BOUNCE_LABEL when not given. */
    bounceLabel?: string;
}

/** Why an Account's sending is paused: over a threshold (MAIL_LIMITS.pause), or by an admin. */
export type MailPauseReason = 'bounces' | 'complaints' | 'admin';

/** Whether and how much a Project's Account may send (`GET …/mail/sending`, decisions 243, 251 and 266). */
export interface MailSending {
    /** On probation: a new Account's lower limit, until its history is clean for long enough (MAIL_LIMITS.probation). */
    probation: boolean;
    /** Recipients in any 24 hours, all of the Account's Projects together. */
    sendLimit: number;
    /** Counted by the hour, so up to an hour longer. */
    acceptedLast24h: number;
    /** While paused, Messages are refused and those accepted wait. */
    paused: { at: Timestamp; reason: MailPauseReason } | null;
}

/** An Account that has sent, as the installation's admins see it (`GET /v1/admin/mail/accounts`). */
export interface MailAccount {
    accountId: Id;
    accountName: string;
    pool: 'main' | 'probation';
    sendLimit: number;
    /** A limit set for this Account; null: its pool's. */
    ownLimit: number | null;
    acceptedLast24h: number;
    paused: MailSending['paused'];
    /** Its first Message, or when its last pause was lifted, and what was delivered since. */
    cleanSince: Timestamp;
    deliveredSince: number;
    /** What its Messages came to in the last MAIL_LIMITS.pause.days days, or since a pause was lifted; `bounced` without `noAddress`. */
    week: { delivered: number; noAddress: number; bounced: number; complained: number };
}

/** An admin's change to an Account's sending (`PUT /v1/admin/accounts/{id}/mail`); what is absent stays. */
export interface MailAccountInput {
    /** Null: its pool's again. */
    sendLimit?: number | null;
    paused?: boolean;
    pool?: 'main' | 'probation';
}

/**
 * The DNS records the installation itself needs for Mail, once per
 * installation, for its admins (`GET /v1/admin/mail`, decision 253).
 */
export interface MailHostReport {
    /** The domain the mail hosts live under, e.g. `oupmail.net`. */
    hostDomain: string;
    /** `state` is `unknown` when the record could not be looked up now. */
    records: { type: 'TXT'; name: string; value: string; state: 'found' | 'missing' | 'different' | 'unknown' }[];
}

/** A Route's path prefix: `/` or `/segment[/segment…]`, no trailing slash (the schema checks the same). */
export const PATH_PREFIX = /^(\/|(\/[A-Za-z0-9._~-]+)+)$/;

export type RouteTarget =
    | { kind: 'bucket'; bucketId: Id; spaFallback: boolean }
    | { kind: 'service'; serviceId: Id }
    | { kind: 'function'; functionId: Id };

/**
 * One entry under a Domain: everything below `pathPrefix` goes to a Bucket,
 * a Service or a Function of the Domain's Project.
 */
export interface Route {
    id: Id;
    domainId: Id;
    /** `/` or `/segment[/segment…]`, no trailing slash. Unique per Domain. */
    pathPrefix: string;
    target: RouteTarget;
    createdAt: Timestamp;
}

/**
 * Creates a Route to a Bucket or a Service of the same Project. For a
 * Bucket the prefix is stripped: `/docs/a.html` on the Route `/docs` serves
 * the object `a.html`. With `spaFallback`, a path with no object serves
 * `index.html` with status 200; every Route to one Bucket has the same
 * `spaFallback`. A Service and a Function get the path unchanged.
 */
export type RouteInput =
    | {
          pathPrefix: string;
          bucketId: Id;
          spaFallback?: boolean;
      }
    | {
          pathPrefix: string;
          /** The Service gets the request with its path as it came, prefix included. */
          serviceId: Id;
      }
    | {
          pathPrefix: string;
          /** The Function gets the request with its path as it came, prefix included. */
          functionId: Id;
      };

/** `database` for usage before decision 189; a Postgres server's since. `function`: a Function (decision 216). */
export const RESOURCE_KINDS = ['database', 'postgres_server', 'bucket', 'service', 'job', 'function', 'mail_domain'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * One running copy of a Resource: an instance or a PgBouncer of a Database,
 * a replica of a Service, a run of a Job.
 */
export type InstanceRole = 'database' | 'pooler' | 'replica' | 'run';

/**
 * - `starting`: scheduled or being scheduled, not all containers up yet
 * - `running`: up
 * - `restarting`: a container exited and is being started again
 * - `stopping`: being removed
 * - `succeeded`, `failed`: a Job run that ended
 */
export type InstanceState = 'starting' | 'running' | 'restarting' | 'stopping' | 'succeeded' | 'failed';

export interface Instance {
    /** Unique within its Resource: `1`, `pooler-…`, a replica's suffix, a run's id. */
    name: string;
    role: InstanceRole;
    /** null: not placed yet. */
    site: Site | null;
    state: InstanceState;
    /** How often its containers were started again. */
    restarts: number;
    startedAt: Timestamp | null;
    /** The last two minutes' average; null: not measured. */
    cpuMillicores: number | null;
    /** Memory in use now; null: not measured. */
    memoryBytes: number | null;
    /** A Database instance's disk in use; null: not measured or not a Database instance. */
    storageBytes: number | null;
}

/** What a Resource uses now of what it was given; null: not measured, or nothing was set. */
export interface Measured {
    used: number | null;
    allocated: number | null;
}

/**
 * One Database's own data on its Postgres server (decision 206): its size
 * as Postgres counts it (`pg_database_size`), on the server's fullest
 * instance. The server's storage holds more than its Databases' sum: the
 * WAL, Postgres's own databases and free space.
 */
export interface DatabaseStorage {
    id: Id;
    name: string;
    /** null: not measured. */
    storageBytes: number | null;
}

/**
 * A Resource's current use (ARCHITECTURE.md, decision 124): the sum over
 * its instances for CPU and memory (a Database's memory: its Postgres
 * instances only, as only they have its size); for a Database's storage
 * its fullest instance, since each holds the same data; for a Bucket its
 * objects' bytes.
 * Not what is billed: usage events are (`UsageEvent`).
 */
export interface ResourceUsage {
    kind: ResourceKind;
    id: Id;
    name: string;
    cpuMillicores: Measured;
    memoryBytes: Measured;
    storageBytes: Measured;
    instances: Instance[];
    /** A Postgres server's Databases, oldest first, each with its own size (decision 206; SDK 0.17.0). Absent for other kinds. */
    databases?: DatabaseStorage[];
    /**
     * A Postgres server's write-ahead log (`pg_wal`) on its fullest
     * instance; null: not measured (decision 207; SDK 0.18.0). What is left
     * of its storage beyond its Databases and the WAL holds Postgres's own
     * databases, temporary files and the filesystem. Absent for other kinds.
     */
    walBytes?: number | null;
    /**
     * A Function's requests (whatever their outcome) and the CPU
     * milliseconds they ran through over the last hour, what it is billed
     * by (decision 218); null: not measured. A Function has no instances,
     * CPU, memory or storage of its own here. Absent for other kinds.
     */
    lastHour?: { requests: number; cpuMs: number } | null;
}

export interface ProjectUsage {
    measuredAt: Timestamp;
    /** false: the installation has no Prometheus, or it did not answer; then only Buckets have `used`. */
    measured: boolean;
    resources: ResourceUsage[];
}

/**
 * A customer alert (ARCHITECTURE.md, decision 199, ADR-0017): a condition on
 * one of the Project's Resources that only the customer can fix, firing now.
 * The set is fixed (`ServiceOutOfMemory`, `ServiceMemoryNearLimit`,
 * `ServiceRestarting`, `ServiceDiskNearLimit`, `JobRunOutOfMemory`,
 * `JobRunDiskNearLimit`, `PostgresServerStorageAtMaximum`);
 * a newer API may send others, so `name` is a string.
 */
export interface CustomerAlert {
    name: string;
    /** `name` null: the Resource is gone, the alert has not cleared yet. */
    resource: { kind: ResourceKind; id: Id; name: string | null };
    /** The instance it fired on, as `Instance.name` in the usage; null: the whole Resource. */
    instance: string | null;
    severity: 'warning' | 'critical';
    /** What happened, in a sentence. */
    summary: string;
    /** What to change to fix it. */
    fix: string;
    /** Since when its condition holds. */
    since: Timestamp;
}

/**
 * What happened to a Service or a Job (decision 203, ADR-0019): a stop of
 * one of its containers or an eviction, kept 30 days.
 * - `out_of_memory`: stopped at its memory limit
 * - `crashed`: exited with a code other than 0 (a Service restarted, a run failed)
 * - `exited`: a Service's process exited with 0, and was restarted
 * - `evicted`: removed, e.g. above its 2 GiB of disk; `message` says why
 * A newer API may send other kinds, so `kind` is a string.
 */
export interface ResourceEvent {
    id: string;
    happenedAt: Timestamp;
    /** `name` null: the Resource is deleted. */
    resource: { kind: 'service' | 'job'; id: Id; name: string | null };
    /** The instance, as `Instance.name` in the usage: a replica, or a run. */
    instance: string;
    kind: string;
    exitCode: number | null;
    /** What happened, in a sentence. */
    summary: string;
    /** Kubernetes' own words, e.g. the kubelet's for an eviction; null when it gave none. */
    message: string | null;
}

export interface ProjectAlerts {
    checkedAt: Timestamp;
    /** false: the installation has no Prometheus, or it did not answer; then `alerts` is empty without meaning all is well. */
    available: boolean;
    alerts: CustomerAlert[];
}

/**
 * `cpu_seconds`: measured CPU, billed until decision 195; `cpu_hours`:
 * configured CPU × hours of pods that burst 2×, until decision 198;
 * `cpu_hours_1x`, `_2x`, `_4x`: configured CPU × hours since, one unit per
 * CPU burst, each with its own price. `memory_gb_hours` and
 * `storage_gb_hours` are Services', Jobs' and Buckets'; a Postgres server's
 * memory and storage are `postgres_memory_gb_hours` and
 * `postgres_storage_gb_hours` (production, decision 200) or
 * `postgres_dev_memory_gb_hours` and `postgres_dev_storage_gb_hours`
 * (development, decision 201), and were `memory_gb_hours` and
 * `storage_gb_hours` before. Events are never rewritten, so the older
 * units stay for the events from before. A Function's are
 * `function_requests` (requests, whatever their outcome) and
 * `function_cpu_ms` (the 1 ms ticks its instances ran through), decision
 * 211; its response bytes are `egress_gb` like any Route's. A Mail domain's
 * are `mail_recipients`, the recipients its Messages were accepted for, and
 * `egress_gb`, each Message's bytes times its recipients (decision 244).
 */
export const USAGE_UNITS = [
    'cpu_seconds',
    'cpu_hours',
    'cpu_hours_1x',
    'cpu_hours_2x',
    'cpu_hours_4x',
    'memory_gb_hours',
    'storage_gb_hours',
    'postgres_memory_gb_hours',
    'postgres_storage_gb_hours',
    'postgres_dev_memory_gb_hours',
    'postgres_dev_storage_gb_hours',
    'egress_gb',
    'function_requests',
    'function_cpu_ms',
    'mail_recipients',
] as const;
export type UsageUnit = (typeof USAGE_UNITS)[number];

/** A Resource consumed `quantity` of `unit` between `intervalStart` and `intervalEnd`. */
export interface UsageEvent {
    id: string;
    accountId: Id;
    projectId: Id;
    resource: { kind: ResourceKind; id: Id };
    unit: UsageUnit;
    quantity: number;
    intervalStart: Timestamp;
    intervalEnd: Timestamp;
    recordedAt: Timestamp;
}

/**
 * The record types a DNS zone holds (ARCHITECTURE.md, decision 246).
 * `PLATFORM` is the platform record: it points its name, the domain itself
 * included, at the platform (decision 259).
 */
export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'CAA', 'SRV', 'NS', 'PLATFORM'] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

/** Bounds of a DNS record's TTL, in seconds, and what it is when not given. */
export const DNS_TTL = { min: 60, max: 604_800, default: 300 } as const;

/** Every platform record's TTL, whatever is asked for: a failed Site's addresses must not be kept for long. */
export const DNS_PLATFORM_TTL = 60;

/** The longest zone file an import takes, in characters. */
export const MAX_ZONE_FILE_LENGTH = 1_000_000;

/** One record of a DNS zone, as the Account wants it. */
export interface DnsRecordInput {
    /** Relative to the zone's domain: `@` for the domain itself, `www`, `*.dev`; or in full with a trailing dot. */
    name: string;
    type: DnsRecordType;
    /** Seconds; DNS_TTL.default when not given. */
    ttl?: number;
    /**
     * As in a zone file, with names in full: `203.0.113.7`, `10
     * mail.example.com`, `0 issue "letsencrypt.org"`, `1 2 5060
     * sip.example.com`. A TXT record's is its text, without quotes. Left
     * out for a `PLATFORM` record only, which has no other than the
     * platform's ingress name; a CNAME to that name becomes one.
     */
    value?: string;
}

export interface DnsRecord extends DnsRecordInput {
    id: Id;
    /** Always relative, `@` for the domain itself. */
    name: string;
    value: string;
    /** One for all records of a name and type, and for a name's A and AAAA records together: setting one sets all. */
    ttl: number;
    /** Whether the nameservers have it: a change is saved before it is served. */
    state: DnsRecordState;
    /** The DNS provider's, when `refused`. */
    reason: string | null;
    createdAt: Timestamp;
}

export type DnsRecordState = 'waiting' | 'applied' | 'refused';
export type DnsPublicationState = 'waiting' | 'published' | 'refused';

/** Whether the domain is delegated to the zone's nameservers, as public DNS says: `partly` when others answer beside them. */
export interface DnsDelegation {
    state: 'active' | 'partly' | 'elsewhere' | 'none';
    /** Those the domain is delegated to now. */
    nameservers: string[];
    checkedAt: Timestamp;
}

/**
 * How the Account proves that the domain is its own (ADR-0026): the TXT
 * record at the domain's present DNS provider, or, with nowhere to put
 * one, setting `nameservers` for the domain at its registrar (for a
 * subdomain: as NS records at the domain's DNS provider).
 */
export type DnsZoneVerification =
    | { state: 'pending'; txtRecord: TxtRecord; nameservers: string[] }
    | { state: 'verified'; verifiedAt: Timestamp; by: 'txt' | 'delegation' };

/** What to enter at the domain's registrar once its zone is signed: most ask for the DS record, some for the key. */
export interface DnssecDsRecord {
    keyTag: number;
    algorithm: number;
    digestType: number;
    /** Hexadecimal, uppercase. */
    digest: string;
    flags: number;
    /** Base64. */
    publicKey: string;
    /**
     * Not before then: resolvers may still ask the nameservers the domain
     * had before, whose answers this key did not sign. Null while the
     * domain is not delegated to the platform's nameservers alone.
     */
    enterFrom: Timestamp | null;
}

/** A DNS zone's signing (DNSSEC, decision 260). */
export interface Dnssec {
    signing: 'off' | 'starting' | 'on' | 'stopping';
    /** Null while the zone is not signed. */
    dsRecord: DnssecDsRecord | null;
    /**
     * The DS records of the zone above, as public DNS says; null until it
     * was asked. `other`: only of keys that are not this zone's. The domain
     * does not resolve for validating resolvers then, once it is delegated
     * to the platform's nameservers: delete them at the registrar first.
     */
    parent: { state: 'none' | 'ours' | 'other'; records: string[]; checkedAt: Timestamp } | null;
    /** Our DS record is gone from the zone above, but resolvers may keep it until then: signing cannot be switched off before. */
    cachedUntil: Timestamp | null;
}

/** A domain whose DNS records the platform holds for a Project (decision 246). */
export interface DnsZone {
    id: Id;
    projectId: Id;
    /** Lowercase, a whole domain (`example.com`) or a subdomain (`app.example.com`). */
    domain: string;
    verification: DnsZoneVerification;
    /**
     * Once verified: the nameservers to set for the domain. The zone's own
     * names when it was verified by delegation, which are set already.
     */
    nameservers: string[];
    /** Whether the nameservers answer for the zone; null while it is pending. */
    publication: { state: DnsPublicationState; reason: string | null } | null;
    /** Null while the zone is pending or public DNS was not asked yet. */
    delegation: DnsDelegation | null;
    /** Null while the zone is pending. */
    dnssec: Dnssec | null;
    recordCount: number;
    createdAt: Timestamp;
}

/**
 * How far a DNS zone is on its way into use: `pending`, the domain is not
 * proven; `publishing`, the nameservers get it within a minute; `refused`
 * by the DNS provider; `nameservers`, it is ready and the domain still
 * delegated elsewhere; `partly`, others answer beside ours; `active`.
 */
export type DnsZoneState = 'pending' | 'publishing' | 'refused' | 'nameservers' | 'partly' | 'active';

export function dnsZoneState(zone: Pick<DnsZone, 'verification' | 'publication' | 'delegation'>): DnsZoneState {
    return zone.verification.state === 'pending'
        ? 'pending'
        : zone.publication?.state === 'refused'
          ? 'refused'
          : zone.publication?.state !== 'published'
            ? 'publishing'
            : zone.delegation?.state === 'active' || zone.delegation?.state === 'partly'
              ? zone.delegation.state
              : 'nameservers';
}

/**
 * The text of a TXT record as typed or pasted. `dig` and most DNS providers
 * show it in quotes, a long one as several quoted strings that belong
 * together without a space; anything not wholly in quotes is the text itself.
 */
export function txtText(typed: string): string {
    return /^\s*"(?:[^"\\]|\\.)*"(?:\s*"(?:[^"\\]|\\.)*")*\s*$/.test(typed)
        ? [...typed.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
              .map(([, text = '']) => text.replace(/\\(\d{3}|.)/g, (_, escaped: string) => (escaped.length === 3 ? String.fromCharCode(Number(escaped)) : escaped)))
              .join('')
        : typed;
}

export interface DnsZoneInput {
    domain: string;
}

/** A verified zone, and the Project's subdomain zones whose records moved into it (decision 254). */
export interface VerifiedDnsZone extends DnsZone {
    merged: string[];
}

/** A zone an admin took from its Project (ADR-0026): it is pending again. */
export interface ReleasedDnsZone {
    domain: string;
    projectId: Id;
    accountId: Id;
}

export interface DnsZoneFile {
    /** BIND format. */
    zoneFile: string;
}

/** What an import did: all of the file, or nothing when a record in it is refused. */
export interface DnsZoneImport {
    added: number;
    /** Already in the zone. */
    unchanged: number;
    /** Lines left out on purpose: the SOA, the domain's own NS records and types a zone does not hold. */
    skipped: { line: number; reason: string }[];
}
