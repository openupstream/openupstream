/**
 * @openupstream/sdk
 *
 * Typed client for the openupstream control plane API. Used by the CLI and
 * the dashboard; published to npm for customers who want to automate their
 * own account.
 *
 * The API surface is defined here first and implemented in control-plane/.
 */

export const SDK_VERSION = '0.24.0';

export * from './model.js';
export * from './internal.js';
import type {
    Account,
    AccountInput,
    Bucket,
    BucketDetails,
    BucketInput,
    CapacityReport,
    CliLogin,
    LegalPages,
    CustomDomainInput,
    DatabaseDetails,
    DatabaseInput,
    DatabaseOnServerInput,
    DatabasePatch,
    PostgresServer,
    PostgresServerDetails,
    PostgresServerPatch,
    PostgresServerRestoreInput,
    DatabaseProxy,
    DatabaseProxyInput,
    DnsRecord,
    DnsRecordInput,
    DnsZone,
    DnsZoneFile,
    DnsZoneImport,
    DnsZoneInput,
    Domain,
    FunctionComponent,
    FunctionInput,
    FunctionPatch,
    FunctionResource,
    Id,
    JobDetails,
    JobInput,
    JobPatch,
    JobRun,
    JobRunInput,
    LogEntry,
    MailDomain,
    MailDomainInput,
    MailMessage,
    MailMessageInput,
    MailEvent,
    MailEventType,
    MailSuppression,
    MailWebhook,
    MailWebhookInput,
    MailHostReport,
    MailAccount,
    MailAccountInput,
    MailSending,
    LogQuery,
    NodesReport,
    KeyEncryptionKeyCopy,
    KeyEncryptionKeyTask,
    PlatformReport,
    AccountToken,
    AccountTokenInput,
    AccountTokenPatch,
    AccountTokenRoll,
    AccountTokenWithSecret,
    CiTokenExchange,
    CreatedAccountToken,
    ExchangedSecret,
    Grant,
    GrantInput,
    Invitation,
    InvitationInput,
    InvitationView,
    Member,
    MemberPatch,
    Project,
    ProjectInput,
    ProjectAlerts,
    ResourceEvent,
    ProjectUsage,
    Route,
    RouteInput,
    Key,
    KeyCall,
    KeyGrantInput,
    KeyInput,
    Secret,
    SecretInput,
    ServiceDetails,
    ServiceInput,
    ServicePatch,
    SiteDescriptionInput,
    SiteDetails,
    SiteInfo,
    VerifiedDnsZone,
} from './model.js';

/** The API is under `/api` of the platform's host (ARCHITECTURE.md, decision 120). */
export const DEFAULT_API_URL = 'https://console.openupstream.com/api';

export interface ClientOptions {
    baseUrl?: string;
    /** A madAuth session token, an access token of `oup`, one of the user's madAuth API keys (`madauth_…`) or an Account token (`oup_tok_…`). */
    token: string;
}

/**
 * In a browser on the dashboard's origin, which is the API's too: no token,
 * the browser sends madAuth's session cookie along. `baseUrl` can be a path
 * there, e.g. `/api`. To another origin the browser sends no cookie, and
 * the API answers 401.
 */
export interface CookieSessionOptions {
    baseUrl?: string;
    session: 'cookie';
}

/** Where the CLI signs in; asked before there is a token. 404 when the platform has no CLI client. */
export async function cliLogin(baseUrl: string = DEFAULT_API_URL): Promise<ApiResult<CliLogin>> {
    return new OpenUpstreamClient({ baseUrl, token: '' }).cliLogin();
}

/** What went wrong, as the API said it: the HTTP status and its message. 0: the API was not reached. */
export interface ApiError {
    readonly status: number;
    readonly message: string;
}

export type ApiResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ApiError };

/** `?a=1&b=2` of what is given, or nothing. */
const searchOf = (query: Readonly<Record<string, string | number | undefined>>): string => {
    const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)]]))).toString();
    return search === '' ? '' : `?${search}`;
};

export class OpenUpstreamClient {
    readonly baseUrl: string;
    /** The credential of every request: the token as a header, or the browser's cookie. */
    readonly #auth: { readonly headers: Record<string, string>; readonly credentials?: 'same-origin' };

    constructor(options: ClientOptions | CookieSessionOptions) {
        this.baseUrl = options.baseUrl ?? DEFAULT_API_URL;
        this.#auth = 'token' in options ? { headers: { authorization: `Bearer ${options.token}` } } : { headers: {}, credentials: 'same-origin' };
    }

    async health(): Promise<{ ok: boolean }> {
        const res = await fetch(`${this.baseUrl}/v1/health`);
        return { ok: res.ok };
    }

    cliLogin(): Promise<ApiResult<CliLogin>> {
        return this.#call('GET', '/v1/login');
    }

    /** The installation's privacy notice and Impressum; 404 when it names no website. */
    legalPages(): Promise<ApiResult<LegalPages>> {
        return this.#call('GET', '/v1/legal');
    }

    /** The Accounts the caller is a Member of. */
    listAccounts(): Promise<ApiResult<Account[]>> {
        return this.#call('GET', '/v1/accounts');
    }

    /** A new Account, with the caller as its first Member. */
    createAccount(input: AccountInput): Promise<ApiResult<Account>> {
        return this.#call('POST', '/v1/accounts', input);
    }

    /** The Account's Members with their roles and grants; owners and developers see all, a Member without a role themselves. */
    listMembers(accountId: Id): Promise<ApiResult<Member[]>> {
        return this.#call('GET', `/v1/accounts/${encodeURIComponent(accountId)}/members`);
    }

    /** Gives a Member another role; owners only, never with an API key. An Account always keeps an owner (409). */
    updateMember(accountId: Id, memberId: Id, patch: MemberPatch): Promise<ApiResult<Member>> {
        return this.#call('PATCH', `/v1/accounts/${encodeURIComponent(accountId)}/members/${encodeURIComponent(memberId)}`, patch);
    }

    /**
     * Gives a Member access to one Database at a level, or another level
     * (decision 139); owners only, never with an API key. A lower level drops
     * the Member's Postgres roles above it while they have no role.
     */
    setGrant(accountId: Id, memberId: Id, databaseId: Id, input: GrantInput): Promise<ApiResult<Grant>> {
        return this.#call('PUT', grantPath(accountId, memberId, databaseId), input);
    }

    /** Takes a Member's grant on a Database away, and with it their Postgres roles there while they have no role. */
    removeGrant(accountId: Id, memberId: Id, databaseId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', grantPath(accountId, memberId, databaseId));
    }

    /**
     * Removes a Member, `me` for the caller (leaving the Account); others
     * only by an owner, never with an API key. Their Postgres roles in the
     * Account's Databases are dropped. An Account always keeps an owner (409).
     */
    removeMember(accountId: Id, memberId: Id | 'me'): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/accounts/${encodeURIComponent(accountId)}/members/${encodeURIComponent(memberId)}`);
    }

    /** The Account's pending invitations (decision 142); owners only, never with an API key. */
    listInvitations(accountId: Id): Promise<ApiResult<Invitation[]>> {
        return this.#call('GET', invitationPath(accountId));
    }

    /** Invites an address and sends it the e-mail; owners only. Inviting it again replaces the pending one. */
    createInvitation(accountId: Id, input: InvitationInput): Promise<ApiResult<Invitation>> {
        return this.#call('POST', invitationPath(accountId), input);
    }

    /** Sends a pending invitation again with a new link and 7 new days; the old link stops working. */
    resendInvitation(accountId: Id, invitationId: Id): Promise<ApiResult<Invitation>> {
        return this.#call('POST', `${invitationPath(accountId, invitationId)}/resend`);
    }

    /** Revokes a pending invitation: its link stops working. */
    revokeInvitation(accountId: Id, invitationId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', invitationPath(accountId, invitationId));
    }

    /** What an invitation's link shows; needs no sign-in, the token is the secret. 404 when unknown, revoked or used, 410 when expired. */
    lookupInvitation(token: string): Promise<ApiResult<InvitationView>> {
        return this.#call('POST', '/v1/invitations/lookup', { token });
    }

    /** Accepts an invitation as the signed-in user, whose address must be the invited one; makes them a Member. */
    acceptInvitation(token: string): Promise<ApiResult<Member>> {
        return this.#call('POST', '/v1/invitations/accept', { token });
    }

    /** Declines an invitation as the signed-in user, whose address must be the invited one. */
    declineInvitation(token: string): Promise<ApiResult<void>> {
        return this.#call('POST', '/v1/invitations/decline', { token });
    }

    /** The Account's tokens, without their secrets; owners and developers see them, never with an Account token. */
    listAccountTokens(accountId: Id): Promise<ApiResult<AccountToken[]>> {
        return this.#call('GET', accountTokenPath(accountId));
    }

    /**
     * A new Account token and its secret, shown only now (decision 144), or
     * one with trust rules and no secret (decision 234); owners only, never
     * with an API key.
     */
    createAccountToken(accountId: Id, input: AccountTokenInput): Promise<ApiResult<CreatedAccountToken>> {
        return this.#call('POST', accountTokenPath(accountId), input);
    }

    /**
     * A CI run's OIDC ID token for a secret of the Account token whose trust
     * rules name the run, valid 15 minutes (decision 234). Needs no
     * credential: the ID token is the proof.
     */
    exchangeCiToken(input: CiTokenExchange): Promise<ApiResult<ExchangedSecret>> {
        return this.#call('POST', '/v1/account-tokens/exchange', input);
    }

    /** Renames an Account token or changes its role; owners only, never with an API key. */
    updateAccountToken(accountId: Id, tokenId: Id, patch: AccountTokenPatch): Promise<ApiResult<AccountToken>> {
        return this.#call('PATCH', accountTokenPath(accountId, tokenId), patch);
    }

    /** A new secret and expiry for an Account token; the previous secret works 24 hours more. Owners only. */
    rollAccountToken(accountId: Id, tokenId: Id, input: AccountTokenRoll): Promise<ApiResult<AccountTokenWithSecret>> {
        return this.#call('POST', `${accountTokenPath(accountId, tokenId)}/roll`, input);
    }

    /** Revokes an Account token at once and drops its Postgres roles; owners only, never with an API key. */
    deleteAccountToken(accountId: Id, tokenId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', accountTokenPath(accountId, tokenId));
    }

    /** Gives an Account token access to one Database at a level, or another level; as setGrant for a Member. */
    setAccountTokenGrant(accountId: Id, tokenId: Id, databaseId: Id, input: GrantInput): Promise<ApiResult<Grant>> {
        return this.#call('PUT', `${accountTokenPath(accountId, tokenId)}/grants/${encodeURIComponent(databaseId)}`, input);
    }

    /** Takes an Account token's grant on a Database away, and with it its Postgres roles there while it has no role. */
    removeAccountTokenGrant(accountId: Id, tokenId: Id, databaseId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `${accountTokenPath(accountId, tokenId)}/grants/${encodeURIComponent(databaseId)}`);
    }

    /** The compute Sites, where Databases, Services and Jobs can run; one is the default. */
    listSites(): Promise<ApiResult<SiteInfo[]>> {
        return this.#call('GET', '/v1/sites');
    }

    /** Every node and what is wrong with the Site labels; only for madAuth's `admin` role, signed in (ADR-0008). */
    listNodes(): Promise<ApiResult<NodesReport>> {
        return this.#call('GET', '/v1/admin/nodes');
    }

    /** How full the nodes are and which Project fills them how much; only for madAuth's `admin` role, signed in (decision 183). */
    getCapacity(): Promise<ApiResult<CapacityReport>> {
        return this.#call('GET', '/v1/admin/capacity');
    }

    /** Names a Site, or removes its name with null; only for madAuth's `admin` role, signed in (ADR-0009). */
    setSiteDescription(site: string, input: SiteDescriptionInput): Promise<ApiResult<SiteDetails>> {
        return this.#call('PUT', `/v1/admin/sites/${encodeURIComponent(site)}`, input);
    }

    /** The platform's own Project, read-only: its Databases and components; only for madAuth's `admin` role, signed in (decision 164). */
    getPlatform(): Promise<ApiResult<PlatformReport>> {
        return this.#call('GET', '/v1/admin/platform');
    }

    /** The DNS records the installation needs for Mail; only for madAuth's `admin` role, signed in (decision 253). 503 without Mail. */
    getMailHost(): Promise<ApiResult<MailHostReport>> {
        return this.#call('GET', '/v1/admin/mail');
    }

    /** The Accounts that have sent, the paused first, 500 at most; only for madAuth's `admin` role, signed in (decision 266). */
    listMailAccounts(): Promise<ApiResult<MailAccount[]>> {
        return this.#call('GET', '/v1/admin/mail/accounts');
    }

    /** Pauses an Account's sending or lifts the pause, sets its limit or moves it to a pool; admins only, as above. */
    changeMailAccount(accountId: Id, input: MailAccountInput): Promise<ApiResult<MailAccount>> {
        return this.#call('PUT', `/v1/admin/accounts/${encodeURIComponent(accountId)}/mail`, input);
    }

    /** Whether an admin has saved the key-encryption key; only for madAuth's `admin` role, signed in (decision 180). */
    getKeyEncryptionKeyTask(): Promise<ApiResult<KeyEncryptionKeyTask>> {
        return this.#call('GET', '/v1/admin/key-encryption-key');
    }

    /** The key-encryption key to copy, while nobody has confirmed saving it (409 afterwards). */
    copyKeyEncryptionKey(): Promise<ApiResult<KeyEncryptionKeyCopy>> {
        return this.#call('POST', '/v1/admin/key-encryption-key/copy');
    }

    /** Confirms the copy with its SHA-256 and closes the task. */
    confirmKeyEncryptionKeySaved(sha256: string): Promise<ApiResult<KeyEncryptionKeyTask>> {
        return this.#call('POST', '/v1/admin/key-encryption-key/confirm', { sha256 });
    }

    listProjects(): Promise<ApiResult<Project[]>> {
        return this.#call('GET', '/v1/projects');
    }

    createProject(input: ProjectInput): Promise<ApiResult<Project>> {
        return this.#call('POST', '/v1/projects', input);
    }

    getProject(projectId: Id): Promise<ApiResult<Project>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}`);
    }

    /** Deletes the Project and everything in it; backups are kept for the retention window. */
    deleteProject(projectId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}`);
    }

    /** What every Resource of the Project uses now, with its instances. */
    getUsage(projectId: Id): Promise<ApiResult<ProjectUsage>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/usage`);
    }

    /** What happened to the Project's Services and Jobs in the last 30 days, newest first (decision 203); `resourceId` for one of them. */
    listEvents(projectId: Id, options: { readonly limit?: number; readonly resourceId?: Id } = {}): Promise<ApiResult<ResourceEvent[]>> {
        const query = new URLSearchParams({
            ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
            ...(options.resourceId === undefined ? {} : { resource: options.resourceId }),
        }).toString();
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/events${query === '' ? '' : `?${query}`}`);
    }

    /** The Project's customer alerts firing now (decision 199). */
    listAlerts(projectId: Id): Promise<ApiResult<ProjectAlerts>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/alerts`);
    }

    listDatabases(projectId: Id): Promise<ApiResult<DatabaseDetails[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/databases`);
    }

    createDatabase(projectId: Id, input: DatabaseInput | DatabaseOnServerInput): Promise<ApiResult<DatabaseDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/databases`, input);
    }

    /**
     * The caller's own Postgres role for the Database at a level, created on
     * the first ask, and the tunnel to reach it with (decision 126). An API
     * key gets roles of its own and needs `openupstream:write`.
     */
    openDatabaseProxy(projectId: Id, databaseId: Id, input: DatabaseProxyInput = {}): Promise<ApiResult<DatabaseProxy>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/proxy`, input);
    }

    getDatabase(projectId: Id, databaseId: Id): Promise<ApiResult<DatabaseDetails>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}`);
    }

    /** Resizes the Database; the operator applies it within one pass (`resizing` until then). */
    updateDatabase(projectId: Id, databaseId: Id, patch: DatabasePatch): Promise<ApiResult<DatabaseDetails>> {
        return this.#call('PATCH', `/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}`, patch);
    }

    /** The Project's Postgres servers (decision 189): what holds its Databases, is sized and billed. */
    listPostgresServers(projectId: Id): Promise<ApiResult<PostgresServer[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/postgres-servers`);
    }

    getPostgresServer(projectId: Id, serverId: Id): Promise<ApiResult<PostgresServerDetails>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/postgres-servers/${encodeURIComponent(serverId)}`);
    }

    /** Restores a server into a new one with every Database it held at the target time (decision 189). */
    restorePostgresServer(projectId: Id, input: PostgresServerRestoreInput): Promise<ApiResult<PostgresServerDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/postgres-servers`, input);
    }

    /** Resizes the server: storage only grows; more memory without a restart. */
    updatePostgresServer(projectId: Id, serverId: Id, patch: PostgresServerPatch): Promise<ApiResult<PostgresServerDetails>> {
        return this.#call('PATCH', `/v1/projects/${encodeURIComponent(projectId)}/postgres-servers/${encodeURIComponent(serverId)}`, patch);
    }

    /** Deletes the server and every Database on it at once; their backups are kept for the retention window. */
    deletePostgresServer(projectId: Id, serverId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/postgres-servers/${encodeURIComponent(serverId)}`);
    }

    /** Deletes the Database at once, and its server with its last Database; the backups are kept for the retention window. */
    deleteDatabase(projectId: Id, databaseId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}`);
    }

    listBuckets(projectId: Id): Promise<ApiResult<Bucket[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/buckets`);
    }

    /** A new Bucket with its own key; usable as soon as this returns. */
    createBucket(projectId: Id, input: BucketInput): Promise<ApiResult<BucketDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/buckets`, input);
    }

    getBucket(projectId: Id, bucketId: Id): Promise<ApiResult<BucketDetails>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/buckets/${encodeURIComponent(bucketId)}`);
    }

    /** Deletes the Bucket and every object in it; there is no retention window. */
    deleteBucket(projectId: Id, bucketId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/buckets/${encodeURIComponent(bucketId)}`);
    }

    /** The Project's Domains; every Project has its default Domain. */
    listDomains(projectId: Id): Promise<ApiResult<Domain[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/domains`);
    }

    /** Claims a custom domain; publish its TXT record, then call verifyDomain. */
    createDomain(projectId: Id, input: CustomDomainInput): Promise<ApiResult<Domain>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/domains`, input);
    }

    /** Looks up the custom domain's TXT record now; once found, the Domain is verified and its Routes are served. */
    verifyDomain(projectId: Id, domainId: Id): Promise<ApiResult<Domain>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/verify`);
    }

    /** Gives the hostname its platform record in the Project's DNS zone, in place of its A, AAAA and CNAME records (`dns.replaced`). */
    pointDomain(projectId: Id, domainId: Id): Promise<ApiResult<Domain>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/point`);
    }

    /** The Project's Mail domains; 503 on an installation without Mail. */
    listMailDomains(projectId: Id): Promise<ApiResult<MailDomain[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains`);
    }

    /** A pending Mail domain with the DNS records to set; it is verified by itself once they are found. */
    createMailDomain(projectId: Id, input: MailDomainInput): Promise<ApiResult<MailDomain>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains`, input);
    }

    getMailDomain(projectId: Id, mailDomainId: Id): Promise<ApiResult<MailDomain>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains/${encodeURIComponent(mailDomainId)}`);
    }

    /** Looks the Mail domain's records up now and returns it as it is then, verified or not. */
    verifyMailDomain(projectId: Id, mailDomainId: Id): Promise<ApiResult<MailDomain>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains/${encodeURIComponent(mailDomainId)}/verify`);
    }

    deleteMailDomain(projectId: Id, mailDomainId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains/${encodeURIComponent(mailDomainId)}`);
    }

    /**
     * Lets a Service or a Job of the Project (its id) send from the Mail
     * domain; its pods then get their identity towards the mail API, which
     * restarts a Service once.
     */
    putMailGrant(projectId: Id, mailDomainId: Id, holderId: Id): Promise<ApiResult<MailDomain>> {
        return this.#call('PUT', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains/${encodeURIComponent(mailDomainId)}/grants/${encodeURIComponent(holderId)}`);
    }

    /** Takes the grant away; the Service's or Job's next call is refused. */
    deleteMailGrant(projectId: Id, mailDomainId: Id, holderId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/mail/domains/${encodeURIComponent(mailDomainId)}/grants/${encodeURIComponent(holderId)}`);
    }

    /** Whether and how much the Project's Account may send now. */
    getMailSending(projectId: Id): Promise<ApiResult<MailSending>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/sending`);
    }

    /** Queues a Message for its recipients. A Service or Job sends with `@openupstream/sdk/mail` instead, without a credential. */
    sendMail(projectId: Id, input: MailMessageInput): Promise<ApiResult<MailMessage>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/mail/messages`, input);
    }

    /**
     * The Project's Delivery events, newest first (kept 30 days): at most
     * `limit` (100 by default, 1000 at most), those before the event
     * `before` when given, of one Message, recipient or type if wanted.
     */
    listMailEvents(
        projectId: Id,
        query: { limit?: number; before?: string; messageId?: Id; recipient?: string; type?: MailEventType } = {},
    ): Promise<ApiResult<MailEvent[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/events${searchOf({ limit: query.limit, before: query.before, message: query.messageId, recipient: query.recipient, type: query.type })}`);
    }

    /** The addresses the Project's Messages are no longer sent to, newest first; `before` a MailSuppression's id, `address` for one of them. */
    listMailSuppressions(projectId: Id, query: { limit?: number; before?: string; address?: string } = {}): Promise<ApiResult<MailSuppression[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/suppressions${searchOf(query)}`);
    }

    /** Takes an address off the Suppression list: Messages are sent to it again. */
    deleteMailSuppression(projectId: Id, address: string): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/mail/suppressions/${encodeURIComponent(address)}`);
    }

    /** Where the Project's Delivery events are sent; 404 without one. */
    getMailWebhook(projectId: Id): Promise<ApiResult<MailWebhook>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/mail/webhook`);
    }

    /** Sets the Project's webhook or changes its URL. A new one answers its `secret`, this once. */
    putMailWebhook(projectId: Id, input: MailWebhookInput): Promise<ApiResult<MailWebhook>> {
        return this.#call('PUT', `/v1/projects/${encodeURIComponent(projectId)}/mail/webhook`, input);
    }

    /** Replaces the webhook's secret and answers the new one, this once; the old one signs beside it for 24 hours. */
    rotateMailWebhookSecret(projectId: Id): Promise<ApiResult<MailWebhook>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/mail/webhook/secret`);
    }

    deleteMailWebhook(projectId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/mail/webhook`);
    }

    /** The Project's DNS zones (decision 246); 503 on an installation without DNS hosting. */
    listDnsZones(projectId: Id): Promise<ApiResult<DnsZone[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones`);
    }

    /** A pending DNS zone: add its records, prove the domain as `verification` says, then call verifyDnsZone. */
    createDnsZone(projectId: Id, input: DnsZoneInput): Promise<ApiResult<DnsZone>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones`, input);
    }

    getDnsZone(projectId: Id, zoneId: Id): Promise<ApiResult<DnsZone>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}`);
    }

    /** Looks both proofs up now. The Project's verified zones below the domain move into it. */
    verifyDnsZone(projectId: Id, zoneId: Id): Promise<ApiResult<VerifiedDnsZone>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/verify`);
    }

    /** Deletes a DNS zone with its records; a verified one only with its domain as `confirm`. */
    deleteDnsZone(projectId: Id, zoneId: Id, confirm?: string): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}${confirm === undefined ? '' : `?confirm=${encodeURIComponent(confirm)}`}`);
    }

    /** Has the zone signed (DNSSEC); its `dnssec.dsRecord` is there within a minute. Only one whose domain is delegated to the platform. */
    startDnssec(projectId: Id, zoneId: Id): Promise<ApiResult<DnsZone>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/dnssec`);
    }

    /** Has signing stopped; refused while the DS record is at the registrar or may be in resolvers' caches. */
    stopDnssec(projectId: Id, zoneId: Id): Promise<ApiResult<DnsZone>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/dnssec`);
    }

    listDnsRecords(projectId: Id, zoneId: Id): Promise<ApiResult<DnsRecord[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/records`);
    }

    createDnsRecord(projectId: Id, zoneId: Id, input: DnsRecordInput): Promise<ApiResult<DnsRecord>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/records`, input);
    }

    /** Replaces the whole record; a TTL not given is the default again. */
    updateDnsRecord(projectId: Id, zoneId: Id, recordId: Id, input: DnsRecordInput): Promise<ApiResult<DnsRecord>> {
        return this.#call('PUT', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/records/${encodeURIComponent(recordId)}`, input);
    }

    deleteDnsRecord(projectId: Id, zoneId: Id, recordId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/records/${encodeURIComponent(recordId)}`);
    }

    /** The zone's records in BIND format. */
    exportDnsZone(projectId: Id, zoneId: Id): Promise<ApiResult<DnsZoneFile>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/zone-file`);
    }

    /** Adds a zone file's records, all or none (400 with the lines refused). */
    importDnsZone(projectId: Id, zoneId: Id, input: DnsZoneFile): Promise<ApiResult<DnsZoneImport>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/dns-zones/${encodeURIComponent(zoneId)}/import`, input);
    }

    /** Deletes a custom domain and its Routes; the default Domain cannot be deleted. */
    deleteDomain(projectId: Id, domainId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}`);
    }

    listRoutes(projectId: Id, domainId: Id): Promise<ApiResult<Route[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/routes`);
    }

    /** Serves a Bucket, a Service or a Function below a path prefix of the Domain, within one operator pass. */
    createRoute(projectId: Id, domainId: Id, input: RouteInput): Promise<ApiResult<Route>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/routes`, input);
    }

    deleteRoute(projectId: Id, domainId: Id, routeId: Id): Promise<ApiResult<void>> {
        return this.#call(
            'DELETE',
            `/v1/projects/${encodeURIComponent(projectId)}/domains/${encodeURIComponent(domainId)}/routes/${encodeURIComponent(routeId)}`,
        );
    }

    listServices(projectId: Id): Promise<ApiResult<ServiceDetails[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/services`);
    }

    /** Resolves the image's tag to a digest now and deploys it pinned; running within one operator pass. */
    createService(projectId: Id, input: ServiceInput): Promise<ApiResult<ServiceDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/services`, input);
    }

    getService(projectId: Id, serviceId: Id): Promise<ApiResult<ServiceDetails>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`);
    }

    /** Changes the Service; a new image or new registry credentials resolve the tag again. */
    updateService(projectId: Id, serviceId: Id, patch: ServicePatch): Promise<ApiResult<ServiceDetails>> {
        return this.#call('PATCH', `/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`, patch);
    }

    /** Resolves the Service's tag again and deploys what it points at now. */
    deployService(projectId: Id, serviceId: Id): Promise<ApiResult<ServiceDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/deploy`);
    }

    /** Deletes the Service; refused while a Route serves it. */
    deleteService(projectId: Id, serviceId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}`);
    }

    listJobs(projectId: Id): Promise<ApiResult<JobDetails[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/jobs`);
    }

    /** Resolves the image's tag to a digest now; the Job is ready to run within one operator pass. */
    createJob(projectId: Id, input: JobInput): Promise<ApiResult<JobDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/jobs`, input);
    }

    getJob(projectId: Id, jobId: Id): Promise<ApiResult<JobDetails>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}`);
    }

    /** Changes the Job; a new image or new registry credentials resolve the tag again. */
    updateJob(projectId: Id, jobId: Id, patch: JobPatch): Promise<ApiResult<JobDetails>> {
        return this.#call('PATCH', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}`, patch);
    }

    /** Resolves the Job's tag again; later runs start what it points at now. */
    deployJob(projectId: Id, jobId: Id): Promise<ApiResult<JobDetails>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/deploy`);
    }

    /** Deletes the Job; its runs, running ones included, are stopped and removed. */
    deleteJob(projectId: Id, jobId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}`);
    }

    /** Starts a One-off job from the Job's current template; 409 while the Job is still deploying. */
    startJobRun(projectId: Id, jobId: Id, input: JobRunInput = {}): Promise<ApiResult<JobRun>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/runs`, input);
    }

    /** The Job's runs, newest first, scheduled and started alike. */
    listJobRuns(projectId: Id, jobId: Id): Promise<ApiResult<JobRun[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/runs`);
    }

    getJobRun(projectId: Id, jobId: Id, runId: string): Promise<ApiResult<JobRun>> {
        return this.#call(
            'GET',
            `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}`,
        );
    }

    /** Stops the run if it is still going, and removes it. */
    deleteJobRun(projectId: Id, jobId: Id, runId: string): Promise<ApiResult<void>> {
        return this.#call(
            'DELETE',
            `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}`,
        );
    }

    /** The Service's output from all its replicas, as a stream of entries; `signal` ends it early. */
    serviceLogs(projectId: Id, serviceId: Id, query: LogQuery = {}, signal?: AbortSignal): Promise<ApiResult<AsyncIterable<LogEntry>>> {
        return this.#stream(
            `/v1/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/logs${logSearch(query)}`,
            signal,
        );
    }

    /** A run's output, as a stream of entries; `signal` ends it early. */
    jobRunLogs(projectId: Id, jobId: Id, runId: string, query: LogQuery = {}, signal?: AbortSignal): Promise<ApiResult<AsyncIterable<LogEntry>>> {
        return this.#stream(
            `/v1/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}/logs${logSearch(query)}`,
            signal,
        );
    }

    /**
     * Uploads a Function's component, the bytes of a WebAssembly component of
     * the `wasi:http/proxy` world (at most FUNCTION_LIMITS.maxComponentBytes),
     * and answers its digest, which a Function names. The same bytes again
     * answer the same digest.
     */
    uploadFunctionComponent(projectId: Id, bytes: Uint8Array): Promise<ApiResult<FunctionComponent>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/function-components`, undefined, { bytes, contentType: 'application/wasm' });
    }

    /** The Project's Functions (Front Functions to customers). */
    listFunctions(projectId: Id): Promise<ApiResult<FunctionResource[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/functions`);
    }

    getFunction(projectId: Id, functionId: Id): Promise<ApiResult<FunctionResource>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(functionId)}`);
    }

    /** Creates a Function running a component uploaded before; the runner serves it within one operator pass. */
    createFunction(projectId: Id, input: FunctionInput): Promise<ApiResult<FunctionResource>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/functions`, input);
    }

    /** Changes a Function: another component, limits, origins, Secrets or Variables; each list or map replaces the whole one. */
    updateFunction(projectId: Id, functionId: Id, patch: FunctionPatch): Promise<ApiResult<FunctionResource>> {
        return this.#call('PATCH', `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(functionId)}`, patch);
    }

    /** Deletes the Function; refused while a Route targets it. */
    deleteFunction(projectId: Id, functionId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(functionId)}`);
    }

    /**
     * The Function's log, as a stream of entries; `signal` ends it early:
     * a line per request (HTTP status, outcome, wall and CPU time) and each line it wrote
     * on stdout or stderr. `tail` counts the Function's own lines.
     */
    functionLogs(projectId: Id, functionId: Id, query: LogQuery = {}, signal?: AbortSignal): Promise<ApiResult<AsyncIterable<LogEntry>>> {
        return this.#stream(
            `/v1/projects/${encodeURIComponent(projectId)}/functions/${encodeURIComponent(functionId)}/logs${logSearch(query)}`,
            signal,
        );
    }

    /** The Project's Secrets, names only: a value is never returned. */
    listSecrets(projectId: Id): Promise<ApiResult<Secret[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/secrets`);
    }

    /** Creates the Secret or replaces its value; the Project's Services get it in their environment. */
    putSecret(projectId: Id, input: SecretInput): Promise<ApiResult<Secret>> {
        return this.#call('PUT', `/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(input.name)}`, {
            value: input.value,
        });
    }

    deleteSecret(projectId: Id, name: string): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`);
    }

    /** The Project's Keys, those pending deletion included; never their material. */
    listKeys(projectId: Id): Promise<ApiResult<Key[]>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/keys`);
    }

    /** Creates a Key with its first version. */
    createKey(projectId: Id, input: KeyInput): Promise<ApiResult<Key>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/keys`, input);
    }

    getKey(projectId: Id, keyId: Id): Promise<ApiResult<Key>> {
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}`);
    }

    /** Adds a version, which encrypting uses from now on; what older versions encrypted still decrypts. */
    rotateKey(projectId: Id, keyId: Id): Promise<ApiResult<Key>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/rotate`);
    }

    /**
     * Marks the Key pending deletion: it refuses every call from now on and
     * is erased after KEY_LIMITS.deletionDays days, with everything it
     * encrypted then unreadable for good. Returns the Key with `deletesAt`.
     */
    deleteKey(projectId: Id, keyId: Id): Promise<ApiResult<Key>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}`);
    }

    /**
     * Lets a Service or a Job of the Project (its id) encrypt, decrypt or
     * both with the Key, or changes what it may; its pods then get their
     * identity towards the key API, which restarts a Service once.
     */
    putKeyGrant(projectId: Id, keyId: Id, holderId: Id, input: KeyGrantInput): Promise<ApiResult<Key>> {
        return this.#call('PUT', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/grants/${encodeURIComponent(holderId)}`, input);
    }

    /** Takes the grant away; the Service's or Job's next call is refused. */
    deleteKeyGrant(projectId: Id, keyId: Id, holderId: Id): Promise<ApiResult<void>> {
        return this.#call('DELETE', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/grants/${encodeURIComponent(holderId)}`);
    }

    /**
     * The record of a Key's calls, newest first (kept 30 days): at most
     * `limit` (100 by default, 1000 at most), those before the call
     * `before` when given.
     */
    listKeyCalls(projectId: Id, keyId: Id, query: { limit?: number; before?: string } = {}): Promise<ApiResult<KeyCall[]>> {
        const search = new URLSearchParams({
            ...(query.limit === undefined ? {} : { limit: String(query.limit) }),
            ...(query.before === undefined ? {} : { before: query.before }),
        }).toString();
        return this.#call('GET', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/calls${search === '' ? '' : `?${search}`}`);
    }

    /** Takes a Key out of pending deletion, before it is erased. */
    restoreKey(projectId: Id, keyId: Id): Promise<ApiResult<Key>> {
        return this.#call('POST', `/v1/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/restore`);
    }

    /** A GET whose answer is NDJSON, one entry per line, read as it arrives. */
    async #stream<T>(path: string, signal?: AbortSignal): Promise<ApiResult<AsyncIterable<T>>> {
        const response = await fetch(`${this.baseUrl}${path}`, {
            ...this.#auth,
            ...(signal === undefined ? {} : { signal }),
        }).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error: { status: 0, message: error instanceof Error ? error.message : String(error) } }),
        );
        if (!response.ok) {
            return response;
        }
        const isNdjson = response.value.headers.get('content-type')?.includes('application/x-ndjson') ?? false;
        if (response.value.ok && isNdjson && response.value.body !== null) {
            return { ok: true, value: ndjsonLines<T>(response.value.body) };
        }
        const parsed: unknown = await response.value.json().catch(() => undefined);
        const message =
            typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string'
                ? parsed.error
                : response.value.ok
                  ? 'the API did not answer with a log stream'
                  : response.value.statusText;
        return { ok: false, error: { status: response.value.ok ? 0 : response.value.status, message } };
    }

    /** `body` is sent as JSON; `raw` as it is, with its own content type (a component's bytes). */
    async #call<T>(method: string, path: string, body?: unknown, raw?: { readonly bytes: Uint8Array; readonly contentType: string }): Promise<ApiResult<T>> {
        const sent =
            raw !== undefined
                ? // A copy on its own ArrayBuffer, which fetch's BodyInit takes (a Buffer's may be shared).
                  { contentType: raw.contentType, body: new Uint8Array(raw.bytes) }
                : body === undefined
                  ? undefined
                  : { contentType: 'application/json', body: JSON.stringify(body) };
        const response = await fetch(`${this.baseUrl}${path}`, {
            method,
            ...this.#auth,
            headers: {
                ...this.#auth.headers,
                ...(sent === undefined ? {} : { 'content-type': sent.contentType }),
            },
            ...(sent === undefined ? {} : { body: sent.body }),
        }).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error: { status: 0, message: error instanceof Error ? error.message : String(error) } }),
        );
        if (!response.ok) {
            return response;
        }
        // A proxy in front may answer with HTML; only the API's own answers are JSON.
        const isJson = response.value.headers.get('content-type')?.includes('application/json') ?? false;
        const parsed: unknown = isJson ? await response.value.json().catch(() => undefined) : undefined;
        if (response.value.ok) {
            return { ok: true, value: parsed as T };
        }
        return { ok: false, error: { status: response.value.status, message: errorMessage(parsed, response.value.statusText) } };
    }
}

/**
 * The API's `error`, followed by what its `issues` say about each field
 * (a 400's `{error: 'invalid request', issues: [{path, message}]}`), so
 * the caller learns what to change; the HTTP status text without either.
 */
export function errorMessage(body: unknown, statusText: string): string {
    if (typeof body !== 'object' || body === null || !('error' in body) || typeof body.error !== 'string') {
        return statusText;
    }
    const issues = 'issues' in body && Array.isArray(body.issues) ? body.issues : [];
    const details = issues.flatMap((issue: unknown) =>
        typeof issue === 'object' && issue !== null && 'message' in issue && typeof issue.message === 'string'
            ? ['path' in issue && typeof issue.path === 'string' && issue.path !== '' ? `${issue.path}: ${issue.message}` : issue.message]
            : [],
    );
    return details.length === 0 ? body.error : `${body.error} (${details.join('; ')})`;
}

const accountTokenPath = (accountId: Id, tokenId?: Id): string =>
    `/v1/accounts/${encodeURIComponent(accountId)}/account-tokens${tokenId === undefined ? '' : `/${encodeURIComponent(tokenId)}`}`;

const invitationPath = (accountId: Id, invitationId?: Id): string =>
    `/v1/accounts/${encodeURIComponent(accountId)}/invitations${invitationId === undefined ? '' : `/${encodeURIComponent(invitationId)}`}`;

const grantPath = (accountId: Id, memberId: Id, databaseId: Id): string =>
    `/v1/accounts/${encodeURIComponent(accountId)}/members/${encodeURIComponent(memberId)}/grants/${encodeURIComponent(databaseId)}`;

const logSearch = (query: LogQuery): string => {
    const params = new URLSearchParams({
        ...(query.tail === undefined ? {} : { tail: String(query.tail) }),
        ...(query.follow === true ? { follow: 'true' } : {}),
    }).toString();
    return params === '' ? '' : `?${params}`;
};

/**
 * The JSON values of a body of NDJSON, one per non-empty line. Read with a
 * reader, not `for await` over the body, which Safari does not have; a
 * consumer that stops early cancels the body, which ends the request.
 */
export async function* ndjsonLines<T>(body: ReadableStream<Uint8Array>): AsyncIterable<T> {
    const decoder = new TextDecoder();
    const reader = body.getReader();
    let pending = '';
    try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            pending += decoder.decode(chunk.value, { stream: true });
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines.filter((candidate) => candidate.trim() !== '')) {
                yield JSON.parse(line) as T;
            }
        }
        const last = pending + decoder.decode();
        if (last.trim() !== '') {
            yield JSON.parse(last) as T;
        }
    } finally {
        // Also after an error or an abort, where cancelling again changes nothing.
        await reader.cancel().catch(() => undefined);
    }
}
