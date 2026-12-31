import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { type CryptoKey, SignJWT, createLocalJWKSet, createRemoteJWKSet, exportJWK, generateKeyPair } from 'jose';
import {
    API_KEY_SCOPES,
    type Account,
    type AccountToken,
    type AccountTokenWithSecret,
    type Bucket,
    type BucketDetails,
    type DatabaseDetails,
    type DatabaseProxy,
    type FunctionComponent,
    type FunctionResource,
    FUNCTION_LIMITS,
    functionEnvSecret,
    isFunctionRows,
    type PostgresServer,
    type PostgresServerDetails,
    DEFAULT_POSTGRES_VERSION,
    type Domain,
    type Grant,
    type JobDetails,
    type JobRun,
    type LogEntry,
    type MailDomain,
    type MailEvent,
    type MailHostReport,
    type MailAccount,
    type MailSending,
    type MailSuppression,
    type MailWebhook,
    type Member,
    type Invitation,
    type CapacityReport,
    type NodesReport,
    type KeyEncryptionKeyTask,
    type PlatformReport,
    type Project,
    type ProjectAlerts,
    type ResourceEvent,
    type ProjectUsage,
    type Route,
    type Key,
    type KeyCall,
    type Secret,
    type ServiceDetails,
    type ServiceRow,
    type SiteInfo,
    PLATFORM,
    jobSpecVersion,
    serviceSpecVersion,
} from '@openupstream/sdk';
import { getAccountRecord, liftHold, placeHold } from '../accounts/store.js';
import { listDatabaseRows } from '../databases/rows.js';
import { roleReadinessPass } from '../databases/readiness.js';
import { removeUser } from '../accounts/members.js';
import { deleteOldInvitations, emailSha256Hex, isInvited } from '../accounts/invitations.js';
import { dropExpiredTokenRoles } from '../accounts/tokens.js';
import { LAST_OWNER } from '../db/errors.js';
import { forgetDroppedRoles, revokeApiKey, roleFor } from '../databases/roles.js';
import { syncProjectSecrets } from '../secrets/render.js';
import { ensureDefaultDomains } from '../domains/store.js';
import { listDomainRoutings } from '../routes/store.js';
import { listFunctionRows, purgeUnusedComponents, readComponent } from '../functions/store.js';
import { createComponentsApp } from '../functions/components.js';
import { type Allocation, type ClusterStatus, type ControlPlaneKube, type CronJobStatus, type DeploymentStatus, type KubeJob, type NodeFree, type PodInfo, type RecoveryWindow, type SecretManifest } from '../kube.js';
import type { RegistryDeps } from '../registry.js';
import { listServiceRows } from '../services/store.js';
import { ensureDkimKeys } from '../mail/keys.js';
import { seedPlatform } from '../platform.js';
import { listJobRows } from '../jobs/store.js';
import { parseKeyEncryptionKey } from '../secrets/envelope.js';
import { kekTask } from '../secrets/kek-task.js';
import type { PrometheusAlerts, PrometheusQuery } from '../prometheus.js';
import { err, ok } from '../result.js';
import { cpuQuery, databaseSizeQuery, diskQuery, functionQuery, memoryQuery, walQuery } from '../usage/live.js';
import { type TestDatabase, createTestDatabase } from '../testing/postgres.js';
import { fakeStorage } from '../testing/storage.js';
import { type NodeLabels, sitesOf } from '../sites.js';
import { clientAddressOf, createApi, tunnelProjectOf } from './app.js';
import { type Authenticate, SESSION_TOKEN_TYPE, madauthAuthenticator, sessionVerifier } from './auth.js';
import { insertDatabase } from '../testing/databases.js';
import { projectAppCredentials } from '../databases/credentials.js';
import { openProjectValue } from '../secrets/store.js';

const ISSUER = 'https://openupstream.test';

/** API keys as madAuth would verify them: `madauth_<subject>_<read|write|none>[_<key id>]`. */
const apiKeys: Authenticate = async (key) => {
    const [, subject, scope, keyId] = key.split('_');
    if (subject === undefined || scope === undefined) {
        return err({ kind: 'invalid', reason: 'unknown key' });
    }
    const scopes = scope === 'read' ? [API_KEY_SCOPES.read] : scope === 'write' ? [API_KEY_SCOPES.write] : [];
    return ok({ subject, email: `${subject}@keys.test`, scopes, ...(keyId === undefined ? {} : { apiKeyId: keyId }) });
};

let db: TestDatabase;
const storage = fakeStorage();
let privateKey: CryptoKey;
let otherKey: CryptoKey;
let api: ReturnType<typeof createApi>;
/** What `api` was made from, for a test that needs another setting. */
let apiDeps: Parameters<typeof createApi>[0];
let accountA: string;
let accountB: string;
/** The CI issuers' signing keys (decision 234), and the GitHub owners the fake lookup knows, by login. */
const ciKeys: Partial<Record<'github' | 'gitlab', CryptoKey>> = {};
const githubOwners = new Map([['acme', '1001'], ['evil', '666']]);
let githubDown = false;
/** Published TXT records by name, as the fake resolver answers them; `dnsDown` makes it fail. */
const txt = new Map<string, string[]>();
let dnsDown = false;
/** What the fake Prometheus answers, per query. */
let prometheusAnswers: PrometheusQuery = async () => ok([]);
/** What the fake Prometheus's alerts API answers. */
let prometheusAlerts: PrometheusAlerts = async () => ok([]);
/** Published CNAMEs by name, as the fake resolver answers them for Mail domains. */
const cnames = new Map<string, string[]>();
const domainDeps = {
    mail: {
        hostDomain: 'mailhost.test',
        dns: {
            cname: async (name: string) => (dnsDown ? err('ETIMEOUT') : ok(cnames.get(name) ?? [])),
            txt: async (name: string) => (dnsDown ? err('ETIMEOUT') : ok(txt.get(name) ?? [])),
        },
    },
    customerDomain: 'openupstream.test',
    platformDomain: 'platform.test',
    lookupTxt: async (name: string) => (dnsDown ? err('ETIMEOUT') : ok(txt.get(name) ?? [])),
    registry: fakeRegistry(),
    kek: (() => {
        const kek = parseKeyEncryptionKey('test-kek', Buffer.alloc(32, 1).toString('base64'));
        assert.ok(kek.ok);
        return kek.value;
    })(),
};
/**
 * The images the fake registry has, by `repository:tag`, and whether it is up.
 * `acme/private` answers only with Basic credentials `ci:token`.
 */
const images = new Map<string, string>();
let registryDown = false;
function fakeRegistry(): RegistryDeps {
    return {
        lookup: async () => ['140.82.112.33'],
        fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
            if (registryDown) {
                throw new Error('connect ECONNREFUSED');
            }
            const match = /^\/v2\/(.+)\/manifests\/(.+)$/.exec(new URL(String(input)).pathname);
            const [, repository = '', reference = ''] = match ?? [];
            const authorization = new Headers(init?.headers).get('authorization');
            if (repository === 'acme/private' && authorization !== `Basic ${Buffer.from('ci:token').toString('base64')}`) {
                return new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="registry"' } });
            }
            const digest = images.get(`${repository}:${reference}`);
            return digest === undefined
                ? new Response(null, { status: 404 })
                : new Response(null, { status: 200, headers: { 'docker-content-digest': digest } });
        }) as typeof fetch,
    };
}
/** What the fake Kubernetes reports per Deployment name. */
const deployments = new Map<string, DeploymentStatus>();

/** What the fake Kubernetes reports per CronJob name. */
const cronJobs = new Map<string, CronJobStatus>();

/** The Kubernetes Jobs (runs) the fake Kubernetes holds, by name; `kubeDown` makes run calls fail. */
const runs = new Map<string, KubeJob>();
let kubeDown = false;

/** The pods the fake Kubernetes lists, by namespace and label selector, and their log lines (`pod/container`). */
const pods = new Map<string, PodInfo[]>();
const podLogs = new Map<string, string[]>();

/** What the fake Kubernetes reports per Cluster name; a string is an error. */
const clusters = new Map<string, ClusterStatus | string>();
/** Pods still waiting for their in-place resize, by Cluster; a string is an error. */
const podsResizing = new Map<string, number | string>();

/** TopoLVM's free bytes per node in the fake Kubernetes (undefined: no TopoLVM), the nodes' Sites, and each Cluster's volume nodes. */
let storageCapacity: Map<string, number> | undefined;
const nodeSites = new Map([
    ['node-fsn', 'hetzner-fsn1'],
    ['node-lim', 'ovh-lim'],
]);
/** The nodes' Site labels (ADR-0007): both compute nodes, the first the default Site; `nodesDown` makes listing them fail. */
const nodeLabels: NodeLabels[] = [
    { name: 'node-fsn', site: 'hetzner-fsn1', compute: true, default: true, createdAt: '2026-10-01T00:00:00Z', quorumOnly: false, ready: true },
    { name: 'node-lim', site: 'ovh-lim', compute: true, default: false, createdAt: '2026-10-01T00:00:00Z', quorumOnly: false, ready: true },
    { name: 'node-nbg', site: 'netcup-nbg', compute: false, default: false, createdAt: '2026-10-01T00:00:00Z', quorumOnly: true, ready: true },
];
let nodesDown = false;
const volumeNodes = new Map<string, string[]>();
/** What a new pod could still request per node, in bytes. */
const nodeFree = new Map<string, NodeFree>();
/** Every node's allocatable and every pod's requests, for the admins' capacity; a string is an error. */
let allocation: Allocation | string = { nodes: [], pods: [] };

/** The recovery windows of the fake Kubernetes' ObjectStores, by name; a string is an error. */
const recoveryWindows = new Map<string, RecoveryWindow | string>();

/** The Secrets the fake Kubernetes received, latest last; namespaces in `missingNamespaces` do not exist. */
const appliedSecrets: SecretManifest[] = [];
/** What the fake Kubernetes was asked to delete through `remove`. */
const removedObjects: { kind: string; namespace?: string; name: string }[] = [];
const missingNamespaces = new Set<string>();
/** When set, the next Secret write into `namespace` calls `reached` and waits for `released` before it lands. */
let secretHold: { readonly namespace: string; readonly reached: () => void; readonly released: Promise<void> } | undefined;

/** What the control plane's pass does once every role stored so far is there in its Database (databases/readiness.ts). */
const confirmRoles = async (): Promise<void> => {
    const { rows } = await db.pool.query<{ name: string }>('select name from definition_roles');
    await roleReadinessPass({
        pool: db.pool,
        kek: domainDeps.kek,
        kube: { readCluster: async () => ok({ instances: 1, readyInstances: 1, ready: true, rolesWithPassword: rows.map((row) => row.name) }) },
        readLogins: async (asked) => ok(asked.roles),
        log: () => undefined,
    });
};

const kube: ControlPlaneKube = {
    readCluster: async (_namespace, name) => {
        const status = clusters.get(name);
        return typeof status === 'string' ? err(status) : ok(status);
    },
    storageCapacity: async () => ok(storageCapacity),
    volumeNodes: async (_namespace, name) => ok(volumeNodes.get(name) ?? []),
    nodeFree: async (node) => ok(nodeFree.get(node)),
    readAllocation: async () => (typeof allocation === 'string' ? err(allocation) : ok(allocation)),
    podsResizing: async (_namespace, name) => {
        const resizing = podsResizing.get(name) ?? 0;
        return typeof resizing === 'string' ? err(resizing) : ok(resizing);
    },
    growVolumes: async () => ok([]),
    readRecoveryWindow: async (_namespace, name, serverName = name) => {
        const window = recoveryWindows.get(serverName);
        return typeof window === 'string' ? err(window) : ok(window);
    },
    readDeployment: async (_namespace, name) => ok(deployments.get(name)),
    readCronJob: async (_namespace, name) => ok(cronJobs.get(name)),
    createJob: async (manifest) => {
        if (kubeDown) {
            return err('connection refused');
        }
        if (runs.has(manifest.metadata.name)) {
            return ok('exists');
        }
        const created = { ...manifest, metadata: { ...manifest.metadata, creationTimestamp: new Date() } };
        runs.set(manifest.metadata.name, created);
        return ok(created);
    },
    listJobs: async (namespace, selector) => {
        if (kubeDown) {
            return err('connection refused');
        }
        const [key = '', value] = selector.split('=');
        return ok([...runs.values()].filter((run) => run.metadata.namespace === namespace && run.metadata.labels?.[key] === value));
    },
    deleteJob: async (_namespace, name) => ok(runs.delete(name) ? 'deleted' : 'not-found'),
    listPods: async (namespace, selector) => (kubeDown ? err('connection refused') : ok(pods.get(`${namespace} ${selector}`) ?? [])),
    listPodTimes: async () => ok([]),
    listPodEvents: async () => ok([]),
    nodeSite: async (node) => ok(nodeSites.get(node) ?? 'hetzner-fsn1'),
    listNodes: async () => (nodesDown ? err('connection refused') : ok([...nodeLabels])),
    podLog: async (_namespace, pod, container, options) => {
        const lines = podLogs.get(`${pod}/${container}`) ?? [];
        const tail = options.tailLines === undefined ? lines : lines.slice(-options.tailLines);
        return ok((async function* () {
            yield* tail;
        })());
    },
    remove: async (ref) => {
        removedObjects.push({ kind: ref.kind, name: ref.name, ...(ref.namespace === undefined ? {} : { namespace: ref.namespace }) });
        return ok(undefined);
    },
    applySecret: async (secret) => {
        const hold = secretHold?.namespace === secret.metadata.namespace ? secretHold : undefined;
        if (hold !== undefined) {
            secretHold = undefined;
            hold.reached();
            await hold.released;
        }
        if (missingNamespaces.has(secret.metadata.namespace)) {
            return ok('no-namespace');
        }
        appliedSecrets.push(secret);
        return ok('applied');
    },
};

/** A session token as madAuth issues it. */
const token = (
    subject: string,
    overrides: { key?: CryptoKey; issuer?: string; typ?: string; expires?: string; email?: string; roles?: string[] } = {},
) =>
    new SignJWT({ email: overrides.email ?? `${subject}@example.test`, ...(overrides.roles === undefined ? {} : { claims: { roles: overrides.roles } }) })
        .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? SESSION_TOKEN_TYPE })
        .setSubject(subject)
        .setIssuer(overrides.issuer ?? ISSUER)
        .setIssuedAt()
        .setExpirationTime(overrides.expires ?? '5m')
        .sign(overrides.key ?? privateKey);

before(async () => {
    db = await createTestDatabase();
    const pair = await generateKeyPair('ES256');
    privateKey = pair.privateKey;
    otherKey = (await generateKeyPair('ES256')).privateKey;
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'ES256' }] });
    apiDeps = {
        pool: db.pool,
        kube,
        storage,
        ...domainDeps,
        authenticate: madauthAuthenticator(sessionVerifier({ issuer: ISSUER, keys: jwks }), apiKeys),
        cookieSessions: sessionVerifier({ issuer: ISSUER, keys: jwks }),
        logStream: { pollMs: 20, maxMs: 2_000 },
        prometheus: (query) => prometheusAnswers(query),
        prometheusAlerts: () => prometheusAlerts(),
        databaseVolumes: 'shared',
        // Read on every request, so a test can change the nodes.
        sites: async () => (nodesDown ? err('connection refused') : ok(sitesOf(nodeLabels))),
        ciTokens: await (async () => {
            const github = await generateKeyPair('RS256');
            const gitlab = await generateKeyPair('RS256');
            ciKeys.github = github.privateKey;
            ciKeys.gitlab = gitlab.privateKey;
            return {
                keys: {
                    github: createLocalJWKSet({ keys: [{ ...(await exportJWK(github.publicKey)), alg: 'RS256' }] }),
                    gitlab: createLocalJWKSet({ keys: [{ ...(await exportJWK(gitlab.publicKey)), alg: 'RS256' }] }),
                },
                githubOwnerId: async (owner: string) => (githubDown ? err('unavailable' as const) : githubOwners.has(owner) ? ok(githubOwners.get(owner) ?? '') : err('not-found' as const)),
            };
        })(),
    };
    api = createApi(apiDeps);
    const accounts = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('A'), ('B') returning id`);
    [accountA, accountB] = accounts.rows.map((row) => row.id) as [string, string];
    // alice is in A; bob in B; carol in both.
    await db.pool.query(
        `insert into members (account_id, auth_subject, email, role) values
         ($1, 'alice', 'alice@a.test', 'owner'), ($2, 'bob', 'bob@b.test', 'owner'),
         ($1, 'carol', 'carol@a.test', 'owner'), ($2, 'carol', 'carol@b.test', 'owner')`,
        [accountA, accountB],
    );
});

after(async () => {
    await db.close();
});

const call = async (method: string, path: string, subject?: string, body?: unknown) =>
    api.request(path, {
        method,
        headers: {
            ...(subject === undefined ? {} : { authorization: `Bearer ${await token(subject)}` }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

/** What `GET /v1/projects` says a Project holds, for alice (decision 175). */
const heldBy = async (projectId: string) =>
    ((await (await call('GET', '/v1/projects', 'alice')).json()) as Project[]).find((project) => project.id === projectId)?.resources;

describe('the dashboard: the session cookie from a page of the same origin', () => {
    const withCookie = async (method: string, site: string | undefined, value?: string) =>
        api.request('/v1/projects', {
            method,
            headers: {
                cookie: `other=1; madauth_session=${value ?? (await token('alice'))}`,
                ...(site === undefined ? {} : { 'sec-fetch-site': site }),
                ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
            },
            ...(method === 'POST' ? { body: JSON.stringify({ accountId: accountA, name: 'from-the-dashboard' }) } : {}),
        });

    test('counts as the credential', async () => {
        assert.equal((await withCookie('GET', 'same-origin')).status, 200);
        const created = await withCookie('POST', 'same-origin');
        assert.equal(created.status, 201);
        const { id } = (await created.json()) as { id: string };
        assert.equal((await call('DELETE', `/v1/projects/${id}`, 'alice')).status, 202);
    });

    test('from another site, a subdomain, a navigation or a client that says nothing (CSRF): 401', async () => {
        for (const site of ['cross-site', 'same-site', 'none', undefined]) {
            for (const method of ['GET', 'POST']) {
                assert.equal((await withCookie(method, site)).status, 401, `${method} ${site}`);
            }
        }
    });

    test('must be a session: an API key or a forged token in the cookie is 401', async () => {
        assert.equal((await withCookie('GET', 'same-origin', 'madauth_key')).status, 401);
        assert.equal((await withCookie('GET', 'same-origin', await token('alice', { key: otherKey }))).status, 401);
    });

    test('no other origin is answered with CORS headers; without the setting no cookie is read', async () => {
        const preflight = await api.request('/v1/projects', {
            method: 'OPTIONS',
            headers: { origin: 'https://evil.test', 'access-control-request-method': 'POST' },
        });
        assert.equal(preflight.headers.get('access-control-allow-origin'), null);
        const plain = createApi({ pool: db.pool, kube, storage, ...domainDeps, authenticate: async () => err({ kind: 'invalid', reason: 'none' }) });
        const response = await plain.request('/v1/projects', { headers: { 'sec-fetch-site': 'same-origin', cookie: `madauth_session=${await token('alice')}` } });
        assert.equal(response.status, 401);
    });
});

describe('authentication', () => {
    test('health needs no token', async () => {
        assert.equal((await api.request('/v1/health')).status, 200);
    });

    test("whether sign-up is open, without a token and to any origin: the website's waitlist asks it (decision 215)", async () => {
        const open = await api.request('/v1/signup', { headers: { origin: 'https://openupstream.test' } });
        assert.equal(open.status, 200);
        assert.equal(open.headers.get('access-control-allow-origin'), '*');
        assert.deepEqual(await open.json(), { signup: 'open' });
        const closed = createApi({ pool: db.pool, kube, storage, ...domainDeps, signup: 'closed', authenticate: async () => err({ kind: 'invalid', reason: 'none' }) });
        assert.deepEqual(await (await closed.request('/v1/signup')).json(), { signup: 'closed' });
    });

    test("the privacy notice and the Impressum without a token, from WEBSITE_URL; 404 without a website (decision 226)", async () => {
        assert.equal((await api.request('/v1/legal')).status, 404);
        const withWebsite = createApi({ pool: db.pool, kube, storage, ...domainDeps, websiteUrl: 'https://openupstream.test', authenticate: async () => err({ kind: 'invalid', reason: 'none' }) });
        const legal = await withWebsite.request('/v1/legal');
        assert.equal(legal.status, 200);
        assert.deepEqual(await legal.json(), { privacyUrl: 'https://openupstream.test/privacy/', imprintUrl: 'https://openupstream.test/imprint/' });
    });

    test("the CLI asks where to sign in without a token; 404 when no CLI client is registered", async () => {
        assert.equal((await api.request('/v1/login')).status, 404);
        const withCli = createApi({
            pool: db.pool,
            kube,
            storage,
            ...domainDeps,
            cliLogin: { issuer: ISSUER, clientId: 'mc_cli' },
            authenticate: async () => err({ kind: 'invalid', reason: 'none' }),
        });
        const response = await withCli.request('/v1/login');
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { issuer: ISSUER, clientId: 'mc_cli' });
    });

    test('no token, a forged token, another issuer, another token type or an expired token: 401', async () => {
        assert.equal((await call('GET', '/v1/projects')).status, 401);
        const bad = [
            await token('alice', { key: otherKey }),
            await token('alice', { issuer: 'https://elsewhere.test' }),
            // e.g. madAuth's renewal token, which must never pass for a session
            await token('alice', { typ: 'madauth-renewal+jwt' }),
            await token('alice', { expires: '-1m' }),
            'madauth_unknown',
        ];
        for (const jwt of bad) {
            const response = await api.request('/v1/projects', { headers: { authorization: `Bearer ${jwt}` } });
            assert.equal(response.status, 401);
        }
    });

    test('when the keys cannot be fetched (madAuth down): 503, not 401', async () => {
        const down = createApi({
            pool: db.pool,
            kube,
            storage,
            ...domainDeps,
            authenticate: sessionVerifier({ issuer: ISSUER, keys: createRemoteJWKSet(new URL('http://127.0.0.1:9/jwks')) }),
        });
        const response = await down.request('/v1/projects', { headers: { authorization: `Bearer ${await token('alice')}` } });
        assert.equal(response.status, 503);
    });

    test('a malformed token: 401', async () => {
        const response = await api.request('/v1/projects', { headers: { authorization: 'Bearer not.a.jwt' } });
        assert.equal(response.status, 401);
    });

    test('a signed-in user who is no Member yet sees no Accounts and no Projects', async () => {
        const accounts = await call('GET', '/v1/accounts', 'newbie');
        assert.equal(accounts.status, 200);
        assert.deepEqual(await accounts.json(), []);
        assert.deepEqual(await (await call('GET', '/v1/projects', 'newbie')).json(), []);
    });
});

describe('API keys', () => {
    const withKey = (key: string, method: string, path: string, body?: unknown) =>
        api.request(path, {
            method,
            headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    test('openupstream:read may read, not write', async () => {
        assert.equal((await withKey('madauth_alice_read', 'GET', '/v1/projects')).status, 200);
        const write = await withKey('madauth_alice_read', 'POST', '/v1/projects', { accountId: accountA, name: 'by-key' });
        assert.equal(write.status, 403);
        assert.deepEqual(await write.json(), { error: 'this API key lacks the scope openupstream:write' });
    });

    test('openupstream:write may do both', async () => {
        assert.equal((await withKey('madauth_alice_write', 'GET', '/v1/projects')).status, 200);
        const write = await withKey('madauth_alice_write', 'POST', '/v1/projects', { accountId: accountA, name: 'by-key' });
        assert.equal(write.status, 201);
        const { id } = (await write.json()) as Project;
        assert.equal((await withKey('madauth_alice_write', 'DELETE', `/v1/projects/${id}`)).status, 202);
    });

    test('a key with neither scope may do nothing', async () => {
        assert.equal((await withKey('madauth_alice_none', 'GET', '/v1/projects')).status, 403);
    });
});

describe('Accounts', () => {
    test('a signed-in user creates an Account and is its first Member', async () => {
        const response = await call('POST', '/v1/accounts', 'dora', { name: 'Dora GmbH' });
        assert.equal(response.status, 201);
        const account = (await response.json()) as Account;
        assert.equal(account.name, 'Dora GmbH');
        assert.equal(account.role, 'owner');
        assert.equal(response.headers.get('location'), `/v1/accounts/${account.id}`);
        assert.deepEqual(
            ((await (await call('GET', '/v1/accounts', 'dora')).json()) as Account[]).map((a) => a.id),
            [account.id],
        );
        const member = await db.pool.query('select email from members where account_id = $1 and auth_subject = $2', [
            account.id,
            'dora',
        ]);
        assert.deepEqual(member.rows, [{ email: 'dora@example.test' }]);
        // and can work in it at once
        assert.equal((await call('POST', '/v1/projects', 'dora', { accountId: account.id, name: 'web' })).status, 201);
    });

    test('a second Account is a second Account; others see neither', async () => {
        assert.equal((await call('POST', '/v1/accounts', 'dora', { name: 'Dora Labs' })).status, 201);
        assert.equal(((await (await call('GET', '/v1/accounts', 'dora')).json()) as Account[]).length, 2);
        assert.ok(!((await (await call('GET', '/v1/accounts', 'alice')).json()) as Account[]).some((a) => a.name.startsWith('Dora')));
    });

    test("a Member's e-mail follows the address the user has in madAuth now", async () => {
        const jwt = await token('dora', { email: 'dora@new.test' });
        assert.equal((await api.request('/v1/accounts', { headers: { authorization: `Bearer ${jwt}` } })).status, 200);
        const emails = await db.pool.query('select distinct email from members where auth_subject = $1', ['dora']);
        assert.deepEqual(emails.rows, [{ email: 'dora@new.test' }]);
    });

    test('names are 1 to 200 characters', async () => {
        assert.equal((await call('POST', '/v1/accounts', 'dora', { name: '   ' })).status, 400);
        assert.equal((await call('POST', '/v1/accounts', 'dora', { name: 'x'.repeat(201) })).status, 400);
        assert.equal((await call('POST', '/v1/accounts', 'dora', {})).status, 400);
    });
});

describe('Members and their roles', () => {
    let accountId: string;
    let projectId: string;
    const members = (subject: string) => call('GET', `/v1/accounts/${accountId}/members`, subject);
    const memberId = async (subject: string) =>
        (await db.pool.query<{ id: string }>('select id from members where account_id = $1 and auth_subject = $2', [accountId, subject])).rows[0]
            ?.id ?? 'none';
    const withKey = (key: string, method: string, path: string, body?: unknown) =>
        api.request(path, {
            method,
            headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

    before(async () => {
        // No invitations yet: the other Members are inserted as an invitation will.
        accountId = ((await (await call('POST', '/v1/accounts', 'olga', { name: 'Olga AG' })).json()) as Account).id;
        await db.pool.query(
            `insert into members (account_id, auth_subject, email, role, created_at) values
             ($1, 'dev', 'dev@olga.test', 'developer', now() + interval '1 second'),
             ($1, 'nobody', 'nobody@olga.test', null, now() + interval '2 seconds')`,
            [accountId],
        );
        projectId = ((await (await call('POST', '/v1/projects', 'olga', { accountId, name: 'shop' })).json()) as Project).id;
    });

    test('owners and developers see the Members with their roles; a Member without one themselves; others get 404', async () => {
        const listed = (await (await members('dev')).json()) as Member[];
        assert.deepEqual(
            listed.map((member) => [member.email, member.role]),
            [
                ['olga@example.test', 'owner'],
                // each address as the Member's last request brought it from madAuth
                ['dev@example.test', 'developer'],
                ['nobody@olga.test', null],
            ],
        );
        assert.equal((await members('olga')).status, 200);
        assert.deepEqual(((await (await members('nobody')).json()) as Member[]).map((member) => member.email), ['nobody@example.test'], 'without a role, themselves');
        assert.equal((await members('bob')).status, 404);
        assert.equal((await call('GET', '/v1/accounts/not-a-uuid/members', 'olga')).status, 404);
        const accounts = (await (await call('GET', '/v1/accounts', 'dev')).json()) as Account[];
        assert.deepEqual(accounts.map((account) => [account.name, account.role]), [['Olga AG', 'developer']]);
    });

    test('a developer works in every Project but changes and removes no Member', async () => {
        assert.equal((await call('GET', `/v1/projects/${projectId}`, 'dev')).status, 200);
        assert.equal((await call('POST', '/v1/projects', 'dev', { accountId, name: 'dev-made' })).status, 201);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${await memberId('olga')}`, 'dev', { role: 'developer' })).status, 403);
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${await memberId('olga')}`, 'dev')).status, 403);
    });

    test('a Member without a role or grants reaches no Project', async () => {
        assert.equal((await call('GET', `/v1/projects/${projectId}`, 'nobody')).status, 404);
        assert.deepEqual(await (await call('GET', '/v1/projects', 'nobody')).json(), []);
        assert.equal((await call('POST', '/v1/projects', 'nobody', { accountId, name: 'sneaky' })).status, 403);
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${await memberId('dev')}`, 'nobody')).status, 404);
    });

    test('an owner changes roles; a bad role is 400, an unknown Member 404', async () => {
        const path = `/v1/accounts/${accountId}/members/${await memberId('nobody')}`;
        const changed = await call('PATCH', path, 'olga', { role: 'developer' });
        assert.equal(changed.status, 200);
        assert.equal(((await changed.json()) as Member).role, 'developer');
        assert.equal((await call('GET', `/v1/projects/${projectId}`, 'nobody')).status, 200);
        assert.equal((await call('PATCH', path, 'olga', { role: 'admin' })).status, 400);
        assert.equal((await call('PATCH', path, 'olga', {})).status, 400);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/00000000-0000-4000-8000-000000000000`, 'olga', { role: 'owner' })).status, 404);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${await memberId('bob')}`, 'olga', { role: 'owner' })).status, 404);
    });

    test('an API key reads the Members but never changes them, its owner\'s write key neither', async () => {
        assert.equal((await withKey('madauth_olga_read', 'GET', `/v1/accounts/${accountId}/members`)).status, 200);
        const path = `/v1/accounts/${accountId}/members/${await memberId('dev')}`;
        assert.equal((await withKey('madauth_olga_write', 'PATCH', path, { role: 'owner' })).status, 403);
        assert.equal((await withKey('madauth_olga_write', 'DELETE', path)).status, 403);
        assert.equal((await withKey('madauth_dev_write', 'DELETE', `/v1/accounts/${accountId}/members/me`)).status, 403);
    });

    test('the last owner can neither leave nor lose the role; with a second owner they can', async () => {
        const olga = await memberId('olga');
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/me`, 'olga')).status, 409);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${olga}`, 'olga', { role: 'developer' })).status, 409);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${await memberId('dev')}`, 'olga', { role: 'owner' })).status, 200);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${olga}`, 'olga', { role: 'developer' })).status, 200);
        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${olga}`, 'dev', { role: 'owner' })).status, 200);
    });

    test("removing a Member drops their and their keys' Postgres roles; a role given back is a new one", async () => {
        const database = (await (await call('POST', `/v1/projects/${projectId}/databases`, 'olga', { name: 'main', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        const proxyPath = `/v1/projects/${projectId}/databases/${database.id}/proxy`;
        const before = (await (await call('POST', proxyPath, 'nobody', { access: 'write' })).json()) as DatabaseProxy;
        assert.equal((await withKey('madauth_nobody_write_k9', 'POST', proxyPath, { access: 'read' })).status, 201);
        assert.equal((await call('POST', proxyPath, 'olga', { access: 'read' })).status, 201);

        removedObjects.length = 0;
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${await memberId('nobody')}`, 'olga')).status, 204);
        assert.deepEqual(removedObjects.filter((object) => object.kind === 'Pod'), [], 'read and write sessions end with their role: the tunnels stay');
        assert.equal((await call('GET', `/v1/projects/${projectId}`, 'nobody')).status, 404);
        const roles = (await listDatabaseRows(db.pool)).find((row) => row.database.id === database.id)?.roles ?? [];
        assert.equal(roles.filter((role) => 'dropped' in role && role.dropped === true).length, 2);
        assert.equal(roles.filter((role) => !('dropped' in role && role.dropped === true)).length, 1, "olga's role stays");
        assert.equal(removedObjects.filter((object) => object.kind === 'Secret' && object.namespace === `project-${projectId}`).length, 2);
        assert.equal((await withKey('madauth_nobody_write_k9', 'POST', proxyPath, { access: 'read' })).status, 404);
        // A request that passed its Account check before the removal creates no role afterwards.
        const late = await roleFor(db.pool, domainDeps.kek, database, { subject: 'nobody' }, 'owner');
        assert.deepEqual(late.ok ? 'created' : late.error.kind, 'project-not-found');
        // The secrets pass deletes the dropped roles' Secrets again, in case the first delete failed.
        removedObjects.length = 0;
        assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek: domainDeps.kek }, projectId)).ok);
        assert.equal(removedObjects.filter((object) => object.kind === 'Secret' && object.name.startsWith('pg-role-')).length, 2);

        await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'nobody', 'nobody@olga.test', 'developer')`, [accountId]);
        const after = await call('POST', proxyPath, 'nobody', { access: 'write' });
        assert.equal(after.status, 201);
        assert.notEqual(((await after.json()) as DatabaseProxy).user, before.user);

        // An open `owner` session acts as `app` and outlives its role: the Project's tunnel pods go.
        assert.equal((await call('POST', proxyPath, 'nobody', { access: 'owner' })).status, 201);
        const tunnelPods = `project-${projectId} openupstream.io/component=database-tunnel`;
        pods.set(tunnelPods, [{ name: 'database-tunnel-abc', nodeName: 'n1', containers: [] }]);
        removedObjects.length = 0;
        kubeDown = true; // the first attempt fails; the secrets pass makes it again
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${await memberId('nobody')}`, 'olga')).status, 204);
        kubeDown = false;
        assert.deepEqual(removedObjects.filter((object) => object.kind === 'Pod'), []);
        assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek: domainDeps.kek }, projectId)).ok);
        assert.deepEqual(removedObjects.filter((object) => object.kind === 'Pod'), [{ kind: 'Pod', name: 'database-tunnel-abc', namespace: `project-${projectId}` }]);
        removedObjects.length = 0;
        assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek: domainDeps.kek }, projectId)).ok);
        assert.deepEqual(removedObjects.filter((object) => object.kind === 'Pod'), [], 'once ended, never again');
        pods.delete(tunnelPods);
        await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'nobody', 'nobody@olga.test', 'developer')`, [accountId]);
    });

    test('anyone may leave; another Member is removed by an owner only, and only once', async () => {
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/me`, 'nobody')).status, 204);
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/me`, 'nobody')).status, 404);
        const dev = await memberId('dev');
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${dev}`, 'olga')).status, 204);
        assert.equal((await call('DELETE', `/v1/accounts/${accountId}/members/${dev}`, 'olga')).status, 404);
        assert.deepEqual(await (await call('GET', '/v1/accounts', 'dev')).json(), []);
    });
});

describe('Grants on Databases', () => {
    let accountId: string;
    let shop: string;
    let other: string;
    let orders: DatabaseDetails;
    let events: DatabaseDetails;
    const memberId = async (subject: string) =>
        (await db.pool.query<{ id: string }>('select id from members where account_id = $1 and auth_subject = $2', [accountId, subject])).rows[0]
            ?.id ?? 'none';
    const grant = async (by: string, subject: string, databaseId: string, access?: string) =>
        call(
            access === undefined ? 'DELETE' : 'PUT',
            `/v1/accounts/${accountId}/members/${await memberId(subject)}/grants/${databaseId}`,
            by,
            access === undefined ? undefined : { access },
        );
    const proxy = (subject: string, database: DatabaseDetails, access: string) =>
        call('POST', `/v1/projects/${shop}/databases/${database.id}/proxy`, subject, { access });
    const tunnel = async (subject: string, database: DatabaseDetails, target: string) =>
        api.request('/v1/database-tunnel', {
            headers: {
                authorization: `Bearer ${await token(subject)}`,
                'x-forwarded-host': `pg-${shop}.openupstream.test`,
                'x-forwarded-uri': `/databases/${database.id}/${target}`,
                'x-forwarded-method': 'GET',
            },
        });
    const liveRoles = async (database: DatabaseDetails, subject: string) =>
        (
            await db.pool.query<{ access: string }>(
                'select access from database_roles where database_id = $1 and auth_subject = $2 and dropped_at is null order by access',
                [database.id, subject],
            )
        ).rows.map((row) => row.access);
    const newDatabase = async (projectId: string, name: string) =>
        (await (await call('POST', `/v1/projects/${projectId}/databases`, 'gina', { name, memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;

    before(async () => {
        accountId = ((await (await call('POST', '/v1/accounts', 'gina', { name: 'Gina KG' })).json()) as Account).id;
        await db.pool.query(
            `insert into members (account_id, auth_subject, email, role) values
             ($1, 'gus', 'gus@gina.test', null), ($1, 'dex', 'dex@gina.test', 'developer')`,
            [accountId],
        );
        shop = ((await (await call('POST', '/v1/projects', 'gina', { accountId, name: 'shop' })).json()) as Project).id;
        other = ((await (await call('POST', '/v1/projects', 'gina', { accountId, name: 'other' })).json()) as Project).id;
        orders = await newDatabase(shop, 'orders');
        events = await newDatabase(shop, 'events');
    });

    test('an owner gives and changes a grant; developers, API keys and bad input are refused', async () => {
        const created = await grant('gina', 'gus', orders.id, 'write');
        assert.equal(created.status, 201);
        const body = (await created.json()) as Grant;
        assert.deepEqual([body.databaseId, body.databaseName, body.projectId, body.projectName, body.access], [orders.id, 'orders', shop, 'shop', 'write']);
        assert.equal((await grant('gina', 'gus', orders.id, 'write')).status, 200, 'again: the same grant');
        assert.equal((await grant('dex', 'gus', events.id, 'read')).status, 403);
        assert.equal((await grant('gus', 'gus', events.id, 'owner')).status, 404, 'a Member without a role is not told the route exists');
        const keyed = await api.request(`/v1/accounts/${accountId}/members/${await memberId('gus')}/grants/${events.id}`, {
            method: 'PUT',
            headers: { authorization: 'Bearer madauth_gina_write', 'content-type': 'application/json' },
            body: JSON.stringify({ access: 'read' }),
        });
        assert.equal(keyed.status, 403);
        assert.equal((await grant('gina', 'gus', events.id, 'admin')).status, 400);
        assert.equal((await grant('gina', 'gus', '00000000-0000-4000-8000-000000000000', 'read')).status, 404);
        const hanks = ((await (await call('POST', '/v1/accounts', 'hank', { name: 'Hank OHG' })).json()) as Account).id;
        const elsewhere = ((await (await call('POST', '/v1/projects', 'hank', { accountId: hanks, name: 'not-gina' })).json()) as Project).id;
        const foreign = (await (await call('POST', `/v1/projects/${elsewhere}/databases`, 'hank', { name: 'foreign', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        assert.equal((await grant('gina', 'gus', foreign.id, 'read')).status, 404, "another Account's Database");
    });

    test('a grant shows its Database and the Project name, and nothing else of the Account', async () => {
        const reached = (await (await call('GET', '/v1/projects', 'gus')).json()) as Project[];
        assert.deepEqual(reached.map((project) => project.name), ['shop']);
        assert.equal(reached[0]?.resources, undefined, 'not how many Resources the Project holds');
        assert.equal((await call('GET', `/v1/projects/${shop}`, 'gus')).status, 200);
        assert.equal((await call('GET', `/v1/projects/${other}`, 'gus')).status, 404);
        const listed = (await (await call('GET', `/v1/projects/${shop}/databases`, 'gus')).json()) as DatabaseDetails[];
        assert.deepEqual(listed.map((database) => database.name), ['orders']);
        assert.equal((await call('GET', `/v1/projects/${shop}/databases/${orders.id}`, 'gus')).status, 200);
        assert.equal((await call('GET', `/v1/projects/${shop}/databases/${events.id}`, 'gus')).status, 404);
        // Using is not managing: no resize, delete, Secrets, other Resources or new ones.
        assert.equal((await call('PATCH', `/v1/projects/${shop}/databases/${orders.id}`, 'gus', { memoryMb: 512 })).status, 404);
        assert.equal((await call('DELETE', `/v1/projects/${shop}/databases/${orders.id}`, 'gus')).status, 404);
        assert.equal((await call('GET', `/v1/projects/${shop}/secrets`, 'gus')).status, 404);
        assert.equal((await call('GET', `/v1/projects/${shop}/services`, 'gus')).status, 404);
        assert.equal((await call('POST', `/v1/projects/${shop}/databases`, 'gus', { name: 'mine', memoryMb: 256, storageGb: 1 })).status, 404);
        assert.equal((await call('DELETE', `/v1/projects/${shop}`, 'gus')).status, 404);
        const members = (await (await call('GET', `/v1/accounts/${accountId}/members`, 'gus')).json()) as Member[];
        assert.deepEqual(
            members.map((member) => [member.email, member.role, member.grants.map((g) => `${g.projectName}/${g.databaseName}:${g.access}`)]),
            [['gus@example.test', null, ['shop/orders:write']]],
            'themselves only',
        );
        const all = (await (await call('GET', `/v1/accounts/${accountId}/members`, 'dex')).json()) as Member[];
        assert.equal(all.length, 3);
    });

    test('the proxy and the tunnel allow the granted level and those below; the primary needs owner', async () => {
        assert.equal((await proxy('gus', orders, 'read')).status, 201);
        assert.equal((await proxy('gus', orders, 'write')).status, 201);
        const above = await proxy('gus', orders, 'owner');
        assert.equal(above.status, 403);
        assert.match(((await above.json()) as { error: string }).error, /allows write at most/);
        assert.equal((await proxy('gus', events, 'read')).status, 404);
        assert.equal((await tunnel('gus', orders, 'pooler')).status, 204);
        assert.equal((await tunnel('gus', orders, 'primary')).status, 403);
        assert.equal((await tunnel('gus', events, 'pooler')).status, 403);
        assert.equal((await tunnel('dex', orders, 'primary')).status, 204, 'a role reaches the primary');
        assert.equal((await grant('gina', 'gus', events.id, 'owner')).status, 201);
        assert.equal((await tunnel('gus', events, 'primary')).status, 204, 'so does an owner grant');
        // A role creation that passed the check before the grant was lowered creates nothing afterwards.
        assert.equal((await grant('gina', 'gus', events.id, 'read')).status, 200);
        const late = await roleFor(db.pool, domainDeps.kek, { id: events.id, projectId: shop }, { subject: 'gus' }, 'owner');
        assert.equal(late.ok ? 'created' : late.error.kind, 'project-not-found');
        assert.equal((await grant('gina', 'gus', events.id)).status, 204);
    });

    test('a lower grant drops the roles above it; no grant drops them all, and the Project goes from view', async () => {
        assert.deepEqual(await liveRoles(orders, 'gus'), ['read', 'write']);
        removedObjects.length = 0;
        assert.equal((await grant('gina', 'gus', orders.id, 'read')).status, 200);
        assert.deepEqual(await liveRoles(orders, 'gus'), ['read']);
        assert.equal(removedObjects.filter((object) => object.kind === 'Secret').length, 1, "the write role's Secret goes");
        assert.equal((await grant('gina', 'gus', orders.id)).status, 204);
        assert.equal((await grant('gina', 'gus', orders.id)).status, 404, 'only once');
        assert.deepEqual(await liveRoles(orders, 'gus'), []);
        assert.deepEqual(await (await call('GET', '/v1/projects', 'gus')).json(), []);
        assert.equal((await proxy('gus', orders, 'read')).status, 404);
    });

    test("losing the role keeps what the grants allow and drops the rest; a role makes grants irrelevant", async () => {
        assert.equal((await proxy('dex', orders, 'read')).status, 201);
        assert.equal((await proxy('dex', orders, 'owner')).status, 201);
        assert.equal((await proxy('dex', events, 'write')).status, 201);
        assert.equal((await grant('gina', 'dex', orders.id, 'read')).status, 201);
        assert.deepEqual(await liveRoles(orders, 'dex'), ['owner', 'read'], 'a grant takes nothing from a Member with a role');

        const tunnelPods = `project-${shop} openupstream.io/component=database-tunnel`;
        pods.set(tunnelPods, [{ name: 'database-tunnel-dex', nodeName: 'n1', containers: [] }]);
        removedObjects.length = 0;
        const demoted = await call('PATCH', `/v1/accounts/${accountId}/members/${await memberId('dex')}`, 'gina', { role: null });
        assert.equal(demoted.status, 200);
        assert.equal(((await demoted.json()) as Member).role, null);
        assert.deepEqual(await liveRoles(orders, 'dex'), ['read']);
        assert.deepEqual(await liveRoles(events, 'dex'), []);
        assert.deepEqual(
            removedObjects.filter((object) => object.kind === 'Pod'),
            [{ kind: 'Pod', name: 'database-tunnel-dex', namespace: `project-${shop}` }],
            'the open owner session ends with its role',
        );
        pods.delete(tunnelPods);
        assert.deepEqual(((await (await call('GET', '/v1/projects', 'dex')).json()) as Project[]).map((project) => project.name), ['shop']);
        assert.equal((await call('POST', '/v1/projects', 'dex', { accountId, name: 'not-anymore' })).status, 403);

        assert.equal((await call('PATCH', `/v1/accounts/${accountId}/members/${await memberId('dex')}`, 'gina', { role: 'developer' })).status, 200);
        assert.equal((await proxy('dex', events, 'owner')).status, 201, 'with the role back, every level again');
    });

    test('a deleted Database takes its grants with it', async () => {
        const doomed = await newDatabase(other, 'doomed');
        assert.equal((await grant('gina', 'gus', doomed.id, 'read')).status, 201);
        assert.equal((await call('DELETE', `/v1/projects/${other}/databases/${doomed.id}`, 'gina')).status, 202);
        assert.deepEqual(await (await call('GET', '/v1/projects', 'gus')).json(), []);
        assert.deepEqual(((await (await call('GET', `/v1/accounts/${accountId}/members`, 'gus')).json()) as Member[])[0]?.grants, []);
    });
});

describe('Invitations (decision 142)', () => {
    let accountId: string;
    let projectId: string;
    let orders: DatabaseDetails;
    const mails: { to: string; subject: string; text: string }[] = [];
    let mailFails = false;
    let invitingApi: ReturnType<typeof createApi>;
    const send = async (method: string, path: string, subject?: string, body?: unknown, app = invitingApi) =>
        app.request(path, {
            method,
            headers: {
                ...(subject === undefined ? {} : { authorization: `Bearer ${await token(subject)}` }),
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const invitations = (path = '') => `/v1/accounts/${accountId}/invitations${path}`;
    const invite = (email: string, extra: Record<string, unknown> = { role: 'developer' }, by = 'ines') => send('POST', invitations(), by, { email, ...extra });
    /** The token of the newest e-mail to `to`, read from its link. */
    const tokenFor = (to: string) => {
        const mail = [...mails].reverse().find((each) => each.to === to);
        return /\/invitations#([A-Za-z0-9_-]{43})/.exec(mail?.text ?? '')?.[1] ?? 'none';
    };
    const forgetMails = () => db.pool.query('delete from invitation_mails where account_id = $1', [accountId]);

    before(async () => {
        invitingApi = createApi({
            ...apiDeps,
            sendMail: async (to, message) => {
                if (mailFails) {
                    return err('SES: throttled');
                }
                mails.push({ to, ...message });
                return ok(undefined);
            },
        });
        accountId = ((await (await send('POST', '/v1/accounts', 'ines', { name: 'Ines GmbH' })).json()) as Account).id;
        await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'ivo', 'ivo@ines.test', 'developer')`, [accountId]);
        projectId = ((await (await send('POST', '/v1/projects', 'ines', { accountId, name: 'shop' })).json()) as Project).id;
        orders = (await (await send('POST', `/v1/projects/${projectId}/databases`, 'ines', { name: 'orders', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
    });

    test('an owner invites with a role: the e-mail names the Account and links to the dashboard with the token in the fragment', async () => {
        const response = await invite('Newbie@Example.test');
        assert.equal(response.status, 201);
        const invitation = (await response.json()) as Invitation;
        assert.equal(invitation.email, 'Newbie@Example.test');
        assert.equal(invitation.role, 'developer');
        assert.equal(invitation.invitedBy, 'ines@example.test');
        assert.ok(Math.abs(new Date(invitation.expiresAt).getTime() - Date.now() - 7 * 86_400_000) < 60_000, '7 days');
        const mail = mails.at(-1);
        assert.equal(mail?.to, 'Newbie@Example.test');
        assert.match(mail?.subject ?? '', /ines@example\.test invited you to Ines GmbH/);
        assert.match(mail?.text ?? '', /https:\/\/platform\.test\/invitations#[A-Za-z0-9_-]{43}\n/);
        const stored = await db.pool.query<{ token_hash: Buffer }>('select token_hash from invitations where id = $1', [invitation.id]);
        assert.deepEqual(stored.rows[0]?.token_hash, createHash('sha256').update(tokenFor('Newbie@Example.test')).digest(), 'only the hash is kept');
        const listed = (await (await send('GET', invitations(), 'ines')).json()) as Invitation[];
        assert.deepEqual(listed.map((each) => each.email), ['Newbie@Example.test']);
    });

    test('only owners invite and see invitations; a Member address, nothing or both role and grants are refused', async () => {
        assert.equal((await invite('x@example.test', { role: 'developer' }, 'ivo')).status, 403);
        assert.equal((await send('GET', invitations(), 'ivo')).status, 403);
        assert.equal((await send('GET', invitations(), 'bob')).status, 404);
        assert.equal((await invite('IVO@example.test')).status, 409, "a Member has the address, in any case (madAuth's, since ivo's last request)");
        assert.equal((await invite('y@example.test', {})).status, 400);
        assert.equal((await invite('y@example.test', { role: 'owner', grants: [{ databaseId: orders.id, access: 'read' }] })).status, 400);
        assert.equal((await invite('not-an-address')).status, 400);
        const otherAccountsDatabase = (await db.pool.query<{ id: string }>(`select id from databases where project_id <> $1 limit 1`, [projectId])).rows[0]?.id;
        if (otherAccountsDatabase !== undefined) {
            assert.equal((await invite('y@example.test', { role: null, grants: [{ databaseId: otherAccountsDatabase, access: 'read' }] })).status, 400);
        }
    });

    test('the link shows the invitation without a sign-in; only the invited address accepts it, once', async () => {
        await forgetMails();
        await invite('dana@example.test', { role: 'owner' });
        const token = tokenFor('dana@example.test');
        const view = await send('POST', '/v1/invitations/lookup', undefined, { token });
        assert.equal(view.status, 200);
        assert.deepEqual(await view.json(), {
            accountName: 'Ines GmbH',
            invitedBy: 'ines@example.test',
            email: 'dana@example.test',
            role: 'owner',
            grants: [],
            expiresAt: ((await (await send('GET', invitations(), 'ines')).json()) as Invitation[]).find((each) => each.email === 'dana@example.test')?.expiresAt,
        });
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token: 'x'.repeat(43) })).status, 404);
        assert.equal((await send('POST', '/v1/invitations/accept', undefined, { token })).status, 401);
        assert.equal((await send('POST', '/v1/invitations/accept', 'eve', { token })).status, 403, "eve@example.test is not dana's address");
        const accepted = await send('POST', '/v1/invitations/accept', 'dana', { token });
        assert.equal(accepted.status, 201);
        const member = (await accepted.json()) as Member;
        assert.deepEqual([member.accountId, member.email, member.role], [accountId, 'dana@example.test', 'owner']);
        assert.equal((await send('POST', '/v1/invitations/accept', 'dana', { token })).status, 404, 'used');
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token })).status, 404);
        assert.equal((await send('GET', invitations(), 'dana')).status, 200, 'an owner now');
    });

    test('an invitation with grants makes a Member with those grants and no role', async () => {
        await forgetMails();
        assert.equal((await invite('gus@example.test', { role: null, grants: [{ databaseId: orders.id, access: 'write' }] })).status, 201);
        assert.match(mails.at(-1)?.text ?? '', /the Database orders \(shop, write\)/);
        const member = (await (await send('POST', '/v1/invitations/accept', 'gus', { token: tokenFor('gus@example.test') })).json()) as Member;
        assert.equal(member.role, null);
        assert.deepEqual(member.grants.map((grant) => [grant.databaseName, grant.access]), [['orders', 'write']]);
    });

    test('resending ends the old link and starts 7 new days; revoking ends it; declining too', async () => {
        await forgetMails();
        const invitation = (await (await invite('rita@example.test')).json()) as Invitation;
        const first = tokenFor('rita@example.test');
        assert.equal((await send('POST', invitations(`/${invitation.id}/resend`), 'ines')).status, 429, 'one e-mail an hour per address');
        await forgetMails();
        assert.equal((await send('POST', invitations(`/${invitation.id}/resend`), 'ines')).status, 200);
        const second = tokenFor('rita@example.test');
        assert.notEqual(second, first);
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token: first })).status, 404);
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token: second })).status, 200);
        assert.equal((await send('DELETE', invitations(`/${invitation.id}`), 'ivo')).status, 403);
        assert.equal((await send('DELETE', invitations(`/${invitation.id}`), 'ines')).status, 204);
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token: second })).status, 404);
        assert.equal((await send('DELETE', invitations(`/${invitation.id}`), 'ines')).status, 404);
        await forgetMails();
        await invite('rita@example.test');
        const third = tokenFor('rita@example.test');
        assert.equal((await send('POST', '/v1/invitations/decline', 'eve', { token: third })).status, 403);
        assert.equal((await send('POST', '/v1/invitations/decline', 'rita', { token: third })).status, 204);
        assert.equal((await send('POST', '/v1/invitations/accept', 'rita', { token: third })).status, 404);
    });

    test('inviting an address again replaces its pending invitation', async () => {
        await forgetMails();
        await invite('tom@example.test');
        const old = tokenFor('tom@example.test');
        await forgetMails();
        await invite('TOM@example.test', { role: 'owner' });
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token: old })).status, 404);
        const pending = ((await (await send('GET', invitations(), 'ines')).json()) as Invitation[]).filter((each) => each.email.toLowerCase() === 'tom@example.test');
        assert.deepEqual(pending.map((each) => each.role), ['owner']);
    });

    test('an expired invitation is shown as expired and cannot be accepted', async () => {
        await forgetMails();
        const invitation = (await (await invite('old@example.test')).json()) as Invitation;
        await db.pool.query(`update invitations set expires_at = now() - interval '1 minute' where id = $1`, [invitation.id]);
        const token = tokenFor('old@example.test');
        assert.equal((await send('POST', '/v1/invitations/lookup', undefined, { token })).status, 410);
        assert.equal((await send('POST', '/v1/invitations/accept', 'old', { token })).status, 410);
    });

    test('at most 20 e-mails a day per Account; without a mail sender or when it fails, nothing is stored', async () => {
        await forgetMails();
        await db.pool.query(`insert into invitation_mails (account_id, email) select $1, 'filler' || n || '@example.test' from generate_series(1, 20) n`, [accountId]);
        assert.equal((await invite('late@example.test')).status, 429);
        await forgetMails();
        mailFails = true;
        assert.equal((await invite('unlucky@example.test')).status, 503);
        mailFails = false;
        const left = await db.pool.query('select 1 from invitations where email = $1', ['unlucky@example.test']);
        assert.equal(left.rowCount, 0);
        assert.equal((await db.pool.query('select 1 from invitation_mails where account_id = $1', [accountId])).rowCount, 0, 'not counted');
        assert.equal((await send('POST', invitations(), 'ines', { email: 'x@example.test', role: 'developer' }, api)).status, 503, 'no sender');
    });

    test('the sidecar learns whether an address is invited, by its hash; the cleanup deletes old invitations', async () => {
        await forgetMails();
        await invite('Signup@Example.test');
        assert.equal(await isInvited(db.pool, emailSha256Hex('signup@example.test ')), true);
        assert.equal(await isInvited(db.pool, emailSha256Hex('nobody@example.test')), false);
        await db.pool.query(`update invitations set state = 'revoked', ended_at = now() - interval '31 days' where account_id = $1 and email = 'Signup@Example.test'`, [accountId]);
        assert.equal(await isInvited(db.pool, emailSha256Hex('signup@example.test')), false);
        assert.ok((await deleteOldInvitations(db.pool)) >= 1);
        assert.equal((await db.pool.query(`select 1 from invitations where email = 'Signup@Example.test'`)).rowCount, 0);
    });
});

describe('Trust rules for CI (decision 234)', () => {
    let accountId: string;
    const tokensPath = () => `/v1/accounts/${accountId}/account-tokens`;
    /** An ID token as GitHub Actions or GitLab.com signs it, for this API's audience by default. */
    const idToken = (issuer: 'github' | 'gitlab', claims: Record<string, unknown>, overrides: { audience?: string; expires?: string; key?: CryptoKey; iss?: string } = {}) =>
        new SignJWT(claims)
            .setProtectedHeader({ alg: 'RS256' })
            .setIssuer(overrides.iss ?? (issuer === 'github' ? 'https://token.actions.githubusercontent.com' : 'https://gitlab.com'))
            .setAudience(overrides.audience ?? 'https://platform.test')
            .setIssuedAt()
            .setExpirationTime(overrides.expires ?? '5m')
            .sign(overrides.key ?? (ciKeys[issuer] as CryptoKey));
    const githubRun = (extra: Record<string, unknown> = {}) =>
        idToken('github', { repository: 'Acme/Shop', repository_owner_id: '1001', ref: 'refs/heads/main', ...extra });
    const exchange = async (accountTokenId: string, token: string, forwardedFor?: string) =>
        api.request('/v1/account-tokens/exchange', {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }) },
            body: JSON.stringify({ accountTokenId, idToken: token }),
        });
    /** The error, with the schema's messages when the body was refused as malformed. */
    const errorOf = async (response: Response) => {
        const body = (await response.json()) as { error: string; issues?: { message: string; path: string }[] };
        return [body.error, ...(body.issues ?? []).map((issue) => `${issue.path}: ${issue.message}`)].join('; ');
    };

    before(async () => {
        accountId = ((await (await call('POST', '/v1/accounts', 'tess', { name: 'Tess CI' })).json()) as Account).id;
        await call('POST', '/v1/projects', 'tess', { accountId, name: 'shop' });
    });

    test('a token with trust rules has no secret and no expiry; the GitHub owner id is looked up and kept', async () => {
        const created = await call('POST', tokensPath(), 'tess', {
            name: 'deploy',
            role: 'developer',
            trustRules: [{ issuer: 'github', repository: 'Acme/Shop', branch: 'main' }, { issuer: 'gitlab', repository: 'acme/infra/shop' }],
        });
        assert.equal(created.status, 201);
        const token = (await created.json()) as AccountToken & { secret?: string };
        assert.equal(token.secret, undefined);
        assert.equal(token.expiresAt, null);
        assert.deepEqual(token.trustRules, [
            { issuer: 'github', repository: 'acme/shop', branch: 'main', environment: null, ownerId: '1001' },
            { issuer: 'gitlab', repository: 'acme/infra/shop', branch: null, environment: null, ownerId: null },
        ]);
        const listed = (await (await call('GET', tokensPath(), 'tess')).json()) as AccountToken[];
        assert.deepEqual(listed.find((each) => each.id === token.id)?.trustRules, token.trustRules);
        const roll = await call('POST', `${tokensPath()}/${token.id}/roll`, 'tess', { expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
        assert.equal(roll.status, 409);
        assert.match(await errorOf(roll), /no secret to roll/);
    });

    test('creating one refuses both or neither kind, malformed rules and unknown owners, and says when GitHub cannot be asked', async () => {
        const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
        const cases: [unknown, number, RegExp][] = [
            [{ name: 'both', expiresAt, trustRules: [{ issuer: 'github', repository: 'acme/shop' }] }, 400, /not both/],
            [{ name: 'neither' }, 400, /not both/],
            [{ name: 'none', trustRules: [] }, 400, /at least one/],
            [{ name: 'bad', trustRules: [{ issuer: 'github', repository: 'acme' }] }, 400, /not a GitHub repository/],
            [{ name: 'bad', trustRules: [{ issuer: 'gitlab', repository: 'shop' }] }, 400, /not a GitLab project path/],
            [{ name: 'bad', trustRules: [{ issuer: 'github', repository: 'acme/shop', branch: 'a..b' }] }, 400, /not a branch name/],
            [{ name: 'bad', trustRules: [{ issuer: 'bitbucket', repository: 'acme/shop' }] }, 400, /issuer/],
            [{ name: 'ghost', trustRules: [{ issuer: 'github', repository: 'nobody-here/shop' }] }, 400, /GitHub has no user or organization nobody-here/],
        ];
        for (const [body, status, message] of cases) {
            const response = await call('POST', tokensPath(), 'tess', body);
            assert.equal(response.status, status, JSON.stringify(body));
            assert.match(await errorOf(response), message, JSON.stringify(body));
        }
        githubDown = true;
        const down = await call('POST', tokensPath(), 'tess', { name: 'later', trustRules: [{ issuer: 'github', repository: 'acme/shop' }] });
        githubDown = false;
        assert.equal(down.status, 503);
    });

    test('a run its rules name gets a secret valid 15 minutes, which works like the token; others are refused with why', async () => {
        const token = (await (
            await call('POST', tokensPath(), 'tess', { name: 'ci', role: 'developer', trustRules: [{ issuer: 'github', repository: 'acme/shop', branch: 'main', environment: 'production' }] })
        ).json()) as AccountToken;
        const ok = await exchange(token.id, await githubRun({ environment: 'production' }));
        assert.equal(ok.status, 200);
        const secret = (await ok.json()) as { secret: string; expiresAt: string };
        assert.match(secret.secret, /^oup_tok_/);
        const minutes = (new Date(secret.expiresAt).getTime() - Date.now()) / 60_000;
        assert.ok(minutes > 14 && minutes <= 15, String(minutes));
        const projects = await api.request('/v1/projects', { headers: { authorization: `Bearer ${secret.secret}` } });
        assert.equal(projects.status, 200);
        assert.deepEqual(((await projects.json()) as Project[]).map((project) => project.name), ['shop']);
        const lastUsed = ((await (await call('GET', tokensPath(), 'tess')).json()) as AccountToken[]).find((each) => each.id === token.id)?.lastUsedAt;
        assert.notEqual(lastUsed, null);

        const refused: [string, Promise<string>, number, RegExp][] = [
            ['another branch', githubRun({ ref: 'refs/heads/dev', environment: 'production' }), 403, /branch dev/],
            ['no environment', githubRun(), 403, /no environment/],
            ['a pull request', githubRun({ ref: 'refs/pull/7/merge', environment: 'production' }), 403, /no branch/],
            ['another repository', githubRun({ repository: 'acme/other', environment: 'production' }), 403, /acme\/other/],
            ['the name taken over by another owner', githubRun({ repository_owner_id: '666', environment: 'production' }), 403, /no trust rule/],
            ['GitLab with the same path', idToken('gitlab', { project_path: 'acme/shop', ref: 'main', ref_type: 'branch', environment: 'production' }), 403, /gitlab repository/],
            ['another audience', idToken('github', { repository: 'acme/shop', repository_owner_id: '1001', ref: 'refs/heads/main', environment: 'production' }, { audience: 'https://elsewhere.test' }), 401, /audience must be https:\/\/platform\.test/],
            ['expired', idToken('github', { repository: 'acme/shop', repository_owner_id: '1001', ref: 'refs/heads/main', environment: 'production' }, { expires: '-5m' }), 401, /expired/],
            ['signed by someone else', idToken('github', { repository: 'acme/shop', repository_owner_id: '1001', ref: 'refs/heads/main', environment: 'production' }, { key: ciKeys.gitlab as CryptoKey }), 401, /not valid/],
            ['another issuer', idToken('github', { repository: 'acme/shop', repository_owner_id: '1001', environment: 'production' }, { iss: 'https://ci.example.test' }), 401, /not an ID token of/],
        ];
        for (const [what, made, status, message] of refused) {
            const response = await exchange(token.id, await made);
            assert.equal(response.status, status, what);
            assert.match(await errorOf(response), message, what);
        }
        assert.equal((await exchange(token.id, 'not-a-jwt')).status, 401);
        assert.equal((await exchange('not-a-uuid', await githubRun())).status, 400);
    });

    test('a token with a secret, an unknown one and a revoked one exchange nothing; a revoke ends the exchanged secret at once', async () => {
        const run = await githubRun();
        const withSecret = (await (await call('POST', tokensPath(), 'tess', { name: 'static', expiresAt: new Date(Date.now() + 86_400_000).toISOString() })).json()) as AccountToken;
        assert.equal((await exchange(withSecret.id, run)).status, 401);
        assert.equal((await call('PATCH', `${tokensPath()}/${withSecret.id}`, 'tess', { trustRules: [{ issuer: 'github', repository: 'acme/shop' }] })).status, 409);
        assert.equal((await exchange('00000000-0000-4000-8000-00000000abcd', run)).status, 401);

        const token = (await (await call('POST', tokensPath(), 'tess', { name: 'gone', role: 'developer', trustRules: [{ issuer: 'github', repository: 'acme/other' }] })).json()) as AccountToken;
        assert.equal((await exchange(token.id, run)).status, 403);
        const changed = await call('PATCH', `${tokensPath()}/${token.id}`, 'tess', { trustRules: [{ issuer: 'github', repository: 'acme/shop' }] });
        assert.equal(changed.status, 200);
        assert.equal(((await changed.json()) as AccountToken).trustRules[0]?.repository, 'acme/shop');
        const before = ((await (await exchange(token.id, run)).json()) as { secret: string }).secret;
        assert.equal((await api.request('/v1/projects', { headers: { authorization: `Bearer ${before}` } })).status, 200);
        await call('PATCH', `${tokensPath()}/${token.id}`, 'tess', { trustRules: [{ issuer: 'github', repository: 'acme/shop', branch: 'main' }] });
        assert.equal((await api.request('/v1/projects', { headers: { authorization: `Bearer ${before}` } })).status, 401, 'new rules end what was exchanged before');
        const secret = ((await (await exchange(token.id, run)).json()) as { secret: string }).secret;
        assert.equal((await api.request('/v1/projects', { headers: { authorization: `Bearer ${secret}` } })).status, 200);
        assert.equal((await call('DELETE', `${tokensPath()}/${token.id}`, 'tess')).status, 204);
        assert.equal((await api.request('/v1/projects', { headers: { authorization: `Bearer ${secret}` } })).status, 401);
        assert.equal((await exchange(token.id, run)).status, 401);
    });

    test('source ranges hold for the exchange; secrets that ran out go with the next exchange', async () => {
        const token = (await (
            await call('POST', tokensPath(), 'tess', { name: 'ranged', role: 'developer', sourceRanges: ['203.0.113.0/24'], trustRules: [{ issuer: 'github', repository: 'acme/shop' }] })
        ).json()) as AccountToken;
        const run = await githubRun();
        assert.equal((await exchange(token.id, run, '192.0.2.1')).status, 403);
        assert.equal((await exchange(token.id, run, '203.0.113.9')).status, 200);
        await db.pool.query(`update account_token_secrets set valid_until = now() - interval '1 second' where account_token_id = $1`, [token.id]);
        assert.equal((await exchange(token.id, run, '203.0.113.9')).status, 200);
        const { rows } = await db.pool.query<{ live: number; total: number }>(
            'select count(*) filter (where valid_until > now())::int as live, count(*)::int as total from account_token_secrets where account_token_id = $1',
            [token.id],
        );
        assert.deepEqual(rows[0], { live: 1, total: 1 });
    });
});

describe('Account tokens', () => {
    let accountId: string;
    let shop: string;
    let orders: DatabaseDetails;
    let events: DatabaseDetails;
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const tokensPath = () => `/v1/accounts/${accountId}/account-tokens`;
    const create = (by: string, body: unknown) => call('POST', tokensPath(), by, body);
    const withSecret = (secret: string, method: string, path: string, body?: unknown) =>
        api.request(path, {
            method,
            headers: { authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const tunnel = (secret: string, database: DatabaseDetails, target: string) =>
        api.request('/v1/database-tunnel', {
            headers: {
                authorization: `Bearer ${secret}`,
                'x-forwarded-host': `pg-${shop}.openupstream.test`,
                'x-forwarded-uri': `/databases/${database.id}/${target}`,
                'x-forwarded-method': 'GET',
            },
        });
    const liveRoles = async (database: DatabaseDetails, tokenId: string) =>
        (
            await db.pool.query<{ access: string }>(
                'select access from database_roles where database_id = $1 and account_token_id = $2 and dropped_at is null order by access',
                [database.id, tokenId],
            )
        ).rows.map((row) => row.access);
    const newToken = async (name: string, role: string | null = null) => {
        const created = await create('tina', { name, role, expiresAt: inDays(30) });
        assert.equal(created.status, 201);
        return (await created.json()) as AccountTokenWithSecret;
    };

    before(async () => {
        accountId = ((await (await call('POST', '/v1/accounts', 'tina', { name: 'Tina SE' })).json()) as Account).id;
        await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'ted', 'ted@tina.test', 'developer')`, [accountId]);
        shop = ((await (await call('POST', '/v1/projects', 'tina', { accountId, name: 'shop' })).json()) as Project).id;
        orders = (await (await call('POST', `/v1/projects/${shop}/databases`, 'tina', { name: 'orders', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        events = (await (await call('POST', `/v1/projects/${shop}/databases`, 'tina', { name: 'events', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
    });

    test('source ranges: normalized on create and change, refused when malformed; a request from outside them is refused, the tunnel too (decision 214)', async () => {
        const from = (secret: string, path: string, forwardedFor?: string) =>
            api.request(path, { headers: { authorization: `Bearer ${secret}`, ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }) } });
        const created = await create('tina', { name: 'metabase', role: 'developer', expiresAt: inDays(30), sourceRanges: ['203.0.113.0/24', '198.51.100.7', '2001:DB8::/32'] });
        assert.equal(created.status, 201);
        const token = (await created.json()) as AccountTokenWithSecret;
        assert.deepEqual(token.sourceRanges, ['203.0.113.0/24', '198.51.100.7/32', '2001:db8::/32']);
        const projects = '/v1/projects';
        assert.equal((await from(token.secret, projects, '203.0.113.9')).status, 200);
        assert.equal((await from(token.secret, projects, '2001:db8:1::5')).status, 200);
        const outside = await from(token.secret, projects, '192.0.2.1');
        assert.equal(outside.status, 403);
        assert.match(((await outside.json()) as { error: string }).error, /may not be used from 192\.0\.2\.1/);
        assert.equal((await from(token.secret, projects)).status, 403, 'no address: refused');
        assert.equal((await from(token.secret, projects, '203.0.113.9, 192.0.2.1')).status, 403, 'the address Traefik appended counts, not what the client sent');
        assert.equal((await from('oup_tok_' + 'x'.repeat(43), projects, '192.0.2.1')).status, 401, 'an unknown secret learns nothing about ranges');
        assert.equal(
            (await api.request('/v1/database-tunnel', {
                headers: {
                    authorization: `Bearer ${token.secret}`,
                    'x-forwarded-for': '192.0.2.1',
                    'x-forwarded-host': `pg-${shop}.openupstream.test`,
                    'x-forwarded-uri': `/databases/${orders.id}/read`,
                    'x-forwarded-method': 'GET',
                },
            })).status,
            403,
        );
        const opened = await call('PATCH', `${tokensPath()}/${token.id}`, 'tina', { sourceRanges: [] });
        assert.deepEqual(((await opened.json()) as AccountToken).sourceRanges, []);
        assert.equal((await from(token.secret, projects, '192.0.2.1')).status, 200, 'empty: from anywhere');
        assert.equal((await from(token.secret, projects)).status, 200);
        for (const wrong of [['10.0.0.1/24'], ['not-an-ip'], ['fe80::1%eth0'], ['10.0.0.0/33'], ['10.0.0.0/8/1'], Array.from({ length: 21 }, (_, n) => `10.0.${n}.0/24`)]) {
            assert.equal((await call('PATCH', `${tokensPath()}/${token.id}`, 'tina', { sourceRanges: wrong })).status, 400, JSON.stringify(wrong).slice(0, 40));
        }
        const loose = await call('PATCH', `${tokensPath()}/${token.id}`, 'tina', { sourceRanges: ['10.0.0.1/24'] });
        assert.match(((await loose.json()) as { error: string }).error, /did you mean 10\.0\.0\.0\/24/);
        assert.equal((await call('PATCH', `${tokensPath()}/${token.id}`, 'ted', { sourceRanges: [] })).status, 403, 'owners only');
        assert.equal((await call('DELETE', `${tokensPath()}/${token.id}`, 'tina')).status, 204);
    });

    test('the client address is the last X-Forwarded-For entry, an IPv4-mapped one as IPv4', () => {
        assert.equal(clientAddressOf('198.51.100.1, 203.0.113.9'), '203.0.113.9');
        assert.equal(clientAddressOf(' ::ffff:203.0.113.9 '), '203.0.113.9');
        assert.equal(clientAddressOf('2001:db8::1'), '2001:db8::1');
        assert.equal(clientAddressOf('unknown'), undefined);
        assert.equal(clientAddressOf('fe80::1%eth0'), undefined, 'no zone');
        assert.equal(clientAddressOf(undefined), undefined);
    });

    test('an owner creates one and sees its secret once; developers list them; keys, tokens and bad input are refused', async () => {
        const created = await create('tina', { name: 'ci', role: 'developer', expiresAt: inDays(90) });
        assert.equal(created.status, 201);
        const token = (await created.json()) as AccountTokenWithSecret;
        assert.match(token.secret, /^oup_tok_[A-Za-z0-9_-]{43}$/);
        assert.deepEqual([token.name, token.role, token.grants, token.lastUsedAt], ['ci', 'developer', [], null]);
        assert.equal(created.headers.get('location'), `${tokensPath()}/${token.id}`);
        const stored = await db.pool.query('select 1 from account_token_secrets where hash = sha256($1::text::bytea)', [token.secret]);
        assert.equal(stored.rowCount, 1, 'only its hash is kept');

        const listed = (await (await call('GET', tokensPath(), 'ted')).json()) as AccountToken[];
        assert.deepEqual(listed.map((t) => t.name), ['ci']);
        assert.equal('secret' in (listed[0] ?? {}), false, 'never the secret again');
        assert.equal((await create('ted', { name: 'mine', expiresAt: inDays(1) })).status, 403, 'developers only list');
        assert.equal((await create('tina', { name: 'ci', expiresAt: inDays(1) })).status, 409);
        assert.equal((await create('tina', { name: 'Bad_Name', expiresAt: inDays(1) })).status, 400);
        assert.equal((await create('tina', { name: 'old', expiresAt: inDays(-1) })).status, 400, 'in the past');
        assert.equal((await create('tina', { name: 'long', expiresAt: inDays(366) })).status, 400, 'more than a year');
        assert.equal((await create('tina', { name: 'max', expiresAt: new Date(Date.now() + 365 * 86_400_000 + 5_000).toISOString() })).status, 201, 'a clock a little ahead');
        assert.equal((await create('tina', { name: 'nope', role: 'owner', expiresAt: inDays(1) })).status, 400, 'never owner');
        assert.equal((await create('tina', { name: 'nope' })).status, 400, 'expiry is required');
        const keyed = await withSecret('madauth_tina_write', 'POST', tokensPath(), { name: 'keyed', expiresAt: inDays(1) });
        assert.equal(keyed.status, 403);
        assert.match(((await keyed.json()) as { error: string }).error, /API key cannot manage Account tokens/);
        assert.equal((await withSecret(token.secret, 'POST', tokensPath(), { name: 'self', expiresAt: inDays(1) })).status, 403);
        assert.equal((await withSecret(token.secret, 'GET', tokensPath())).status, 403);
        assert.equal((await call('GET', tokensPath(), 'bob')).status, 404, "another Account's");
        assert.equal((await withSecret(token.secret, 'GET', '/v1/admin/platform')).status, 403, 'never the platform report');
    });

    test('a developer token works as a developer in its Account, and never on the Account itself', async () => {
        const token = await newToken('deploy', 'developer');
        const accounts = (await (await withSecret(token.secret, 'GET', '/v1/accounts')).json()) as Account[];
        assert.deepEqual(accounts.map((account) => [account.name, account.role]), [['Tina SE', 'developer']]);
        assert.deepEqual(((await (await withSecret(token.secret, 'GET', '/v1/projects')).json()) as Project[]).map((p) => p.name), ['shop']);
        const created = await withSecret(token.secret, 'POST', '/v1/projects', { accountId, name: 'from-ci' });
        assert.equal(created.status, 201);
        assert.equal((await withSecret(token.secret, 'DELETE', `/v1/projects/${((await created.json()) as Project).id}`)).status, 202);
        assert.equal((await withSecret(token.secret, 'POST', '/v1/projects', { accountId: accountA, name: 'x' })).status, 403, 'only its own Account');
        assert.equal((await withSecret(token.secret, 'POST', `/v1/projects/${shop}/databases/${orders.id}/proxy`, { access: 'owner' })).status, 201);
        assert.equal((await tunnel(token.secret, orders, 'primary')).status, 204);
        assert.equal((await withSecret(token.secret, 'GET', `/v1/accounts/${accountId}/members`)).status, 403);
        const member = (await db.pool.query<{ id: string }>(`select id from members where auth_subject = 'ted'`)).rows[0]?.id;
        assert.equal((await withSecret(token.secret, 'PATCH', `/v1/accounts/${accountId}/members/${member}`, { role: null })).status, 403);
        assert.equal((await withSecret(token.secret, 'POST', '/v1/accounts', { name: 'by a token' })).status, 403);
        assert.equal((await withSecret('oup_tok_unknown', 'GET', '/v1/projects')).status, 401);
        const used = (await (await call('GET', tokensPath(), 'tina')).json()) as AccountToken[];
        assert.notEqual(used.find((t) => t.name === 'deploy')?.lastUsedAt, null, 'its last use is recorded');
    });

    test('a token with grants reaches its Databases up to their level and nothing else', async () => {
        const token = await newToken('metabase');
        assert.deepEqual(await (await withSecret(token.secret, 'GET', '/v1/projects')).json(), [], 'nothing before a grant');
        const grantPath = `${tokensPath()}/${token.id}/grants/${orders.id}`;
        assert.equal((await call('PUT', grantPath, 'ted', { access: 'read' })).status, 403, 'owners only');
        const granted = await call('PUT', grantPath, 'tina', { access: 'write' });
        assert.equal(granted.status, 201);
        assert.equal(((await granted.json()) as Grant).databaseName, 'orders');
        assert.deepEqual(((await (await call('GET', tokensPath(), 'tina')).json()) as AccountToken[]).find((t) => t.id === token.id)?.grants.map((g) => g.access), ['write']);

        assert.deepEqual(((await (await withSecret(token.secret, 'GET', '/v1/projects')).json()) as Project[]).map((p) => p.name), ['shop']);
        const databases = (await (await withSecret(token.secret, 'GET', `/v1/projects/${shop}/databases`)).json()) as DatabaseDetails[];
        assert.deepEqual(databases.map((database) => database.name), ['orders']);
        assert.equal((await withSecret(token.secret, 'GET', `/v1/projects/${shop}/secrets`)).status, 404);
        assert.equal((await withSecret(token.secret, 'POST', '/v1/projects', { accountId, name: 'x' })).status, 403);
        const proxy = (database: DatabaseDetails, access: string) =>
            withSecret(token.secret, 'POST', `/v1/projects/${shop}/databases/${database.id}/proxy`, { access });
        assert.equal((await proxy(orders, 'read')).status, 201);
        assert.equal((await proxy(orders, 'write')).status, 201);
        assert.equal((await proxy(orders, 'read')).status, 200, 'the same role on the next ask');
        assert.equal((await proxy(orders, 'owner')).status, 403);
        assert.equal((await proxy(events, 'read')).status, 404);
        assert.equal((await tunnel(token.secret, orders, 'pooler')).status, 204);
        assert.equal((await tunnel(token.secret, orders, 'primary')).status, 403);
        assert.deepEqual(await liveRoles(orders, token.id), ['read', 'write']);

        removedObjects.length = 0;
        assert.equal((await call('PUT', grantPath, 'tina', { access: 'read' })).status, 200);
        assert.deepEqual(await liveRoles(orders, token.id), ['read'], 'a lower grant drops the roles above it');
        assert.equal(removedObjects.filter((object) => object.kind === 'Secret').length, 1);
        assert.equal((await call('DELETE', grantPath, 'tina')).status, 204);
        assert.equal((await call('DELETE', grantPath, 'tina')).status, 404);
        assert.deepEqual(await liveRoles(orders, token.id), []);
        assert.deepEqual(await (await withSecret(token.secret, 'GET', '/v1/projects')).json(), []);
    });

    test('losing the role keeps what the grants allow', async () => {
        const token = await newToken('etl', 'developer');
        const proxy = (database: DatabaseDetails, access: string) =>
            withSecret(token.secret, 'POST', `/v1/projects/${shop}/databases/${database.id}/proxy`, { access });
        assert.equal((await proxy(orders, 'owner')).status, 201);
        assert.equal((await proxy(events, 'read')).status, 201);
        assert.equal((await call('PUT', `${tokensPath()}/${token.id}/grants/${events.id}`, 'tina', { access: 'read' })).status, 201);
        const changed = await call('PATCH', `${tokensPath()}/${token.id}`, 'tina', { role: null, name: 'etl-reader' });
        assert.equal(changed.status, 200);
        const body = (await changed.json()) as AccountToken;
        assert.deepEqual([body.name, body.role], ['etl-reader', null]);
        assert.deepEqual(await liveRoles(orders, token.id), []);
        assert.deepEqual(await liveRoles(events, token.id), ['read']);
        assert.equal((await call('PATCH', `${tokensPath()}/${token.id}`, 'tina', { name: 'ci' })).status, 409, 'names stay unique');
    });

    test('a roll gives a new secret, keeps the old one for 24 hours, and keeps the roles', async () => {
        const token = await newToken('bi');
        assert.equal((await call('PUT', `${tokensPath()}/${token.id}/grants/${orders.id}`, 'tina', { access: 'read' })).status, 201);
        const before = (await (await withSecret(token.secret, 'POST', `/v1/projects/${shop}/databases/${orders.id}/proxy`, { access: 'read' })).json()) as DatabaseProxy;
        assert.equal((await call('POST', `${tokensPath()}/${token.id}/roll`, 'ted', { expiresAt: inDays(60) })).status, 403);
        const rolled = await call('POST', `${tokensPath()}/${token.id}/roll`, 'tina', { expiresAt: inDays(60) });
        assert.equal(rolled.status, 200);
        const fresh = (await rolled.json()) as AccountTokenWithSecret;
        assert.notEqual(fresh.secret, token.secret);
        assert.equal(fresh.expiresAt?.slice(0, 10), inDays(60).slice(0, 10));
        const overlap = new Date(fresh.previousSecretValidUntil ?? 0).getTime() - Date.now();
        // The Database's clock sets it, not this machine's: a minute of difference between the two is allowed.
        assert.ok(overlap > 23 * 3_600_000 && overlap <= 24 * 3_600_000 + 60_000, 'the old secret has 24 hours left');
        assert.equal((await withSecret(token.secret, 'GET', '/v1/projects')).status, 200, 'the old secret still works');
        const after = (await (await withSecret(fresh.secret, 'POST', `/v1/projects/${shop}/databases/${orders.id}/proxy`, { access: 'read' })).json()) as DatabaseProxy;
        assert.deepEqual([after.user, after.password], [before.user, before.password], 'the same Postgres role');

        await db.pool.query(
            `update account_token_secrets set valid_until = now() - interval '1 second' where account_token_id = $1 and valid_until < now() + interval '2 days'`,
            [token.id],
        );
        assert.equal((await withSecret(token.secret, 'GET', '/v1/projects')).status, 401, 'after 24 hours, the old one ends');
        assert.equal((await withSecret(fresh.secret, 'GET', '/v1/projects')).status, 200);
    });

    test('revoking ends it at once and drops its roles; an expired one is refused and its roles go', async () => {
        const token = await newToken('gone', 'developer');
        assert.equal((await withSecret(token.secret, 'POST', `/v1/projects/${shop}/databases/${orders.id}/proxy`, { access: 'owner' })).status, 201);
        const tunnelPods = `project-${shop} openupstream.io/component=database-tunnel`;
        pods.set(tunnelPods, [{ name: 'database-tunnel-gone', nodeName: 'n1', containers: [] }]);
        removedObjects.length = 0;
        assert.equal((await call('DELETE', `${tokensPath()}/${token.id}`, 'ted')).status, 403);
        assert.equal((await call('DELETE', `${tokensPath()}/${token.id}`, 'tina')).status, 204);
        assert.equal((await withSecret(token.secret, 'GET', '/v1/projects')).status, 401);
        assert.deepEqual(await liveRoles(orders, token.id), []);
        assert.deepEqual(
            removedObjects.map((object) => object.kind),
            ['Secret', 'Pod'],
            'its Secret goes, and its open owner session with the tunnel pod',
        );
        pods.delete(tunnelPods);
        assert.equal((await call('DELETE', `${tokensPath()}/${token.id}`, 'tina')).status, 404);
        assert.equal(((await (await call('GET', tokensPath(), 'tina')).json()) as AccountToken[]).some((t) => t.name === 'gone'), false);
        assert.equal((await newToken('gone')).name, 'gone', 'its name is free again');

        const expiring = await newToken('expiring', 'developer');
        assert.equal((await withSecret(expiring.secret, 'POST', `/v1/projects/${shop}/databases/${events.id}/proxy`, { access: 'read' })).status, 201);
        await db.pool.query(
            `with t as (update account_tokens set expires_at = now() - interval '1 second' where id = $1)
             update account_token_secrets set valid_until = now() - interval '1 second' where account_token_id = $1`,
            [expiring.id],
        );
        const refused = await withSecret(expiring.secret, 'GET', '/v1/projects');
        assert.equal(refused.status, 401);
        assert.match(((await refused.json()) as { error: string }).error, /expired.*oup token roll/);
        assert.equal(await dropExpiredTokenRoles(db.pool), 1);
        assert.deepEqual(await liveRoles(events, expiring.id), []);
        const revived = (await (await call('POST', `${tokensPath()}/${expiring.id}/roll`, 'tina', { expiresAt: inDays(7) })).json()) as AccountTokenWithSecret;
        assert.equal(revived.previousSecretValidUntil, undefined, 'an expired secret is not kept');
        assert.equal((await withSecret(revived.secret, 'GET', '/v1/projects')).status, 200, 'a roll brings an expired token back');
    });
});

describe("madAuth's events: deleted users and revoked API keys", () => {
    const proxy = (projectId: string, databaseId: string) => `/v1/projects/${projectId}/databases/${databaseId}/proxy`;
    const withKey = (key: string, path: string, body: unknown) =>
        api.request(path, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const newDatabase = async (subject: string, accountId: string, name: string) => {
        const project = (await (await call('POST', '/v1/projects', subject, { accountId, name })).json()) as Project;
        const database = (await (await call('POST', `/v1/projects/${project.id}/databases`, subject, { name: 'main', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        return { projectId: project.id, database };
    };
    const rolesOf = async (databaseId: string) => (await listDatabaseRows(db.pool)).find((row) => row.database.id === databaseId)?.roles ?? [];

    test("a revoked key's roles are dropped, and it gets no new one in the minute it may still be accepted", async () => {
        const accountId = ((await (await call('POST', '/v1/accounts', 'kara', { name: 'Kara GmbH' })).json()) as Account).id;
        const { projectId, database } = await newDatabase('kara', accountId, 'revoke');
        assert.equal((await withKey('madauth_kara_write_k7', proxy(projectId, database.id), { access: 'owner' })).status, 201);
        assert.equal((await withKey('madauth_kara_write_k8', proxy(projectId, database.id), { access: 'read' })).status, 201);
        assert.equal((await call('POST', proxy(projectId, database.id), 'kara', { access: 'read' })).status, 201);

        const dropped = await revokeApiKey(db.pool, 'kara', 'k7');
        assert.deepEqual(dropped.map((role) => [role.projectId, role.access]), [[projectId, 'owner']]);
        assert.equal((await rolesOf(database.id)).filter((role) => 'dropped' in role && role.dropped === true).length, 1, "the other key's and kara's own roles stay");
        const tunnelPods = `project-${projectId} openupstream.io/component=database-tunnel`;
        pods.set(tunnelPods, [{ name: 'database-tunnel-k7', nodeName: 'n1', containers: [] }]);
        removedObjects.length = 0;
        await forgetDroppedRoles(db.pool, kube, dropped, () => undefined);
        assert.deepEqual(
            removedObjects.map((object) => object.kind),
            ['Secret', 'Pod'],
            "its Secret goes, and its open `owner` session with the Project's tunnel pod",
        );
        pods.delete(tunnelPods);

        // The control plane may still accept the key for a minute: no role for it again.
        assert.equal((await withKey('madauth_kara_write_k7', proxy(projectId, database.id), { access: 'write' })).status, 404);
        const late = await roleFor(db.pool, domainDeps.kek, database, { subject: 'kara', apiKeyId: 'k7' }, 'read');
        assert.equal(late.ok ? 'created' : late.error.kind, 'project-not-found');
        assert.equal((await withKey('madauth_kara_write_k8', proxy(projectId, database.id), { access: 'write' })).status, 201, 'other keys go on');
        assert.deepEqual(await revokeApiKey(db.pool, 'kara', 'k7'), [], 'passed on twice, it does nothing more');
    });

    test('a deleted user leaves every Account, even as its last owner, and loses all their roles', async () => {
        const own = ((await (await call('POST', '/v1/accounts', 'una', { name: 'Una Solo' })).json()) as Account).id;
        const shared = ((await (await call('POST', '/v1/accounts', 'vera', { name: 'Vera AG' })).json()) as Account).id;
        await db.pool.query(`insert into members (account_id, auth_subject, email, role) values ($1, 'una', 'una@vera.test', 'developer')`, [shared]);
        const mine = await newDatabase('una', own, 'una-own');
        const theirs = await newDatabase('vera', shared, 'vera-shared');
        assert.equal((await call('POST', proxy(mine.projectId, mine.database.id), 'una', { access: 'owner' })).status, 201);
        assert.equal((await withKey('madauth_una_write_k3', proxy(theirs.projectId, theirs.database.id), { access: 'write' })).status, 201);
        assert.equal((await call('POST', proxy(theirs.projectId, theirs.database.id), 'vera', { access: 'read' })).status, 201);

        const removed = await removeUser(db.pool, 'una');
        assert.equal(removed.accounts, 2);
        assert.deepEqual(removed.ownerless, [own]);
        assert.deepEqual(removed.dropped.map((role) => role.access).sort(), ['owner', 'write']);
        assert.deepEqual(await (await call('GET', '/v1/accounts', 'una')).json(), []);
        assert.equal((await rolesOf(theirs.database.id)).filter((role) => !('dropped' in role && role.dropped === true)).length, 1, "vera's role stays");
        assert.deepEqual(await removeUser(db.pool, 'una'), { accounts: 0, dropped: [], ownerless: [] });

        // Only that removal may leave an Account without an owner.
        const vera = (await db.pool.query<{ id: string }>(`select id from members where account_id = $1 and auth_subject = 'vera'`, [shared])).rows[0]?.id;
        assert.equal((await call('DELETE', `/v1/accounts/${shared}/members/${vera}`, 'vera')).status, 409);
        await assert.rejects(db.pool.query(`delete from members where account_id = $1`, [shared]), { code: LAST_OWNER });
    });
});

describe('Projects', () => {
    let project: Project;

    test('a Member creates a Project in their Account', async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'shop-prod' });
        assert.equal(response.status, 201);
        project = (await response.json()) as Project;
        assert.equal(project.accountId, accountA);
        assert.equal(project.name, 'shop-prod');
        assert.equal(response.headers.get('location'), `/v1/projects/${project.id}`);
    });

    test('not in an Account the caller is no Member of', async () => {
        assert.equal((await call('POST', '/v1/projects', 'alice', { accountId: accountB, name: 'x' })).status, 403);
    });

    test('names are DNS labels and unique per Account', async () => {
        const invalid = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'Shop_Prod' });
        assert.equal(invalid.status, 400);
        assert.deepEqual(((await invalid.json()) as { issues: { path: string }[] }).issues.map((i) => i.path), ['name']);
        assert.equal((await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'shop-prod' })).status, 409);
        assert.equal((await call('POST', '/v1/projects', 'bob', { accountId: accountB, name: 'shop-prod' })).status, 201);
        assert.equal((await call('POST', '/v1/projects', 'alice', { accountId: accountA })).status, 400);
        assert.equal((await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'a', extra: 1 })).status, 400);
    });

    test("each caller sees the Projects of their Accounts; another Account's is not found", async () => {
        const names = async (subject: string) =>
            ((await (await call('GET', '/v1/projects', subject)).json()) as Project[]).map((p) => `${p.accountId === accountA ? 'A' : 'B'}/${p.name}`);
        assert.deepEqual(await names('alice'), ['A/shop-prod']);
        assert.deepEqual(await names('bob'), ['B/shop-prod']);
        assert.deepEqual((await names('carol')).sort(), ['A/shop-prod', 'B/shop-prod']);
        assert.equal((await call('GET', `/v1/projects/${project.id}`, 'alice')).status, 200);
        assert.equal((await call('GET', `/v1/projects/${project.id}`, 'bob')).status, 404);
        assert.equal((await call('GET', '/v1/projects/not-a-uuid', 'alice')).status, 404);
    });
});

describe('Databases', () => {
    let projectId: string;
    let database: DatabaseDetails;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'db-tests' });
        projectId = ((await response.json()) as Project).id;
    });

    test('created in a Project, provisioning, with its in-cluster connection', async () => {
        const response = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', {
            name: 'orders',
            memoryMb: 512,
            storageGb: 10,
        });
        assert.equal(response.status, 201);
        database = (await response.json()) as DatabaseDetails;
        assert.equal(database.homeSite, 'hetzner-fsn1');
        assert.equal(database.state, 'provisioning');
        assert.deepEqual(database.connection, {
            host: `db-${database.id}-pooler.project-${projectId}.svc.cluster.local`,
            port: 5432,
            // Named after it (decision 189): its database and owner.
            database: 'orders',
            user: 'oup_owner_orders',
        });
        assert.equal(database.postgresName, 'orders');
        assert.deepEqual(database.readConnection, { ...database.connection, host: `db-${database.id}-pooler-ro.project-${projectId}.svc.cluster.local` }, 'its standby, read-only (decision 157)');
        assert.equal(response.headers.get('location'), `/v1/projects/${projectId}/databases/${database.id}`);
        assert.equal(database.tier, 'production', 'the default tier');
    });

    test('a development server is created, listed and made production, and back; a tier of another name is refused (decision 201)', async () => {
        const refused = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'staging', memoryMb: 256, storageGb: 1, tier: 'staging' });
        assert.equal(refused.status, 400);
        const created = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'e2e', memoryMb: 256, storageGb: 1, tier: 'development' });
        assert.equal(created.status, 201);
        const e2e = (await created.json()) as DatabaseDetails;
        assert.equal(e2e.tier, 'development');
        const servers = (await (await call('GET', `/v1/projects/${projectId}/postgres-servers`, 'alice')).json()) as PostgresServer[];
        assert.equal(servers.find((server) => server.id === e2e.serverId)?.tier, 'development');
        const promoted = await call('PATCH', `/v1/projects/${projectId}/postgres-servers/${e2e.serverId}`, 'alice', { tier: 'production' });
        assert.equal(promoted.status, 200);
        assert.equal(((await promoted.json()) as PostgresServer).tier, 'production');
        const demoted = await call('PATCH', `/v1/projects/${projectId}/databases/${e2e.id}`, 'alice', { tier: 'development' });
        assert.equal(demoted.status, 200);
        assert.equal(((await demoted.json()) as DatabaseDetails).tier, 'development');
        assert.equal((await call('PATCH', `/v1/projects/${projectId}/postgres-servers/${e2e.serverId}`, 'alice', { tier: 'test' })).status, 400);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${e2e.id}`, 'alice')).status, 202);
    });

    test('the Project list counts it, and no longer once it is deleted', async () => {
        const resources = () => heldBy(projectId);
        assert.deepEqual(await resources(), { databases: 1, services: 0, jobs: 0, buckets: 0 });
        const other = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'counted', memoryMb: 512, storageGb: 10 });
        assert.equal(other.status, 201);
        assert.equal((await resources())?.databases, 2);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${((await other.json()) as DatabaseDetails).id}`, 'alice')).status, 202);
        assert.equal((await resources())?.databases, 1);
    });

    test("the operator sees it at once, with the app user's password ours and its Secrets written (decision 156)", async () => {
        const row = (await listDatabaseRows(db.pool)).find((candidate) => candidate.database.id === database.id);
        assert.equal(row?.appCredentials, true);
        const written = () =>
            appliedSecrets.filter((secret) => secret.metadata.namespace === `project-${projectId}`).map((secret) => secret.metadata.name);
        for (let attempt = 0; attempt < 50 && !written().includes(`db-${database.id}-app-scram`); attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(written().includes(`db-${database.id}-app`));
        assert.ok(written().includes(`db-${database.id}-app-scram`));
        const stored = await db.pool.query<{ app_password: Buffer }>('select app_password from databases where id = $1', [database.id]);
        assert.ok(stored.rows[0]?.app_password.length, 'sealed in the row');
    });

    test('input is checked: memory floor, Sites, names, duplicates', async () => {
        const post = (body: unknown) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', body);
        assert.equal((await post({ name: 'small', memoryMb: 128, storageGb: 1 })).status, 400);
        assert.equal((await post({ name: 'third', homeSite: 'netcup-nbg', memoryMb: 256, storageGb: 1 })).status, 400);
        assert.equal((await post({ name: 'half', memoryMb: 256.5, storageGb: 1 })).status, 400);
        assert.equal((await post({ name: 'orders', memoryMb: 256, storageGb: 1 })).status, 409);
        assert.equal((await post({ name: 'lim', homeSite: 'ovh-lim', memoryMb: 256, storageGb: 1 })).status, 201);
        // Its roles are named after it and must fit Postgres's 63 characters (decision 189).
        assert.equal((await post({ name: 'a'.repeat(52), memoryMb: 256, storageGb: 1 })).status, 400);
        const longest = await post({ name: `with-dash-${'a'.repeat(41)}`, memoryMb: 256, storageGb: 1 });
        assert.equal(longest.status, 201);
        const created = (await longest.json()) as DatabaseDetails;
        assert.equal(created.postgresName, `with_dash_${'a'.repeat(41)}`);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${created.id}`, 'alice')).status, 202);
    });

    test('the Sites are the compute nodes\' zones; a Site is checked against them and the default follows its label', async () => {
        const sites = await call('GET', '/v1/sites', 'alice');
        assert.equal(sites.status, 200);
        assert.deepEqual(await sites.json(), [
            { id: 'hetzner-fsn1', description: null, default: true },
            { id: 'ovh-lim', description: null, default: false },
        ]);
        const post = (body: object) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', { memoryMb: 256, storageGb: 1, ...body });
        const unknown = await post({ name: 'elsewhere', homeSite: 'home-a' });
        assert.equal(unknown.status, 400);
        assert.deepEqual(await unknown.json(), { error: 'invalid request', issues: [{ path: 'homeSite', message: 'one of hetzner-fsn1, ovh-lim' }] });
        const [fsn, lim] = nodeLabels;
        assert.ok(fsn !== undefined && lim !== undefined);
        nodeLabels.splice(0, 2, { ...fsn, default: false }, { ...lim, default: true });
        try {
            const moved = await post({ name: 'moved' });
            assert.equal(moved.status, 201);
            const created = (await moved.json()) as DatabaseDetails;
            assert.equal(created.homeSite, 'ovh-lim');
            assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${created.id}`, 'alice')).status, 202);
        } finally {
            nodeLabels.splice(0, 2, fsn, lim);
        }
    });

    test("the nodes and the Site problems are for madAuth's admins only, signed in", async () => {
        const asAdmin = async (roles: string[]) =>
            api.request('/v1/admin/nodes', { headers: { authorization: `Bearer ${await token('alice', { roles })}` } });
        assert.equal((await call('GET', '/v1/admin/nodes', 'alice')).status, 403);
        assert.equal((await asAdmin(['support'])).status, 403);
        const [fsn] = nodeLabels;
        assert.ok(fsn !== undefined);
        nodeLabels.push({ ...fsn, name: 'node-new', site: undefined, compute: false, default: false, ready: false });
        try {
            const response = await asAdmin(['admin']);
            assert.equal(response.status, 200);
            const report = (await response.json()) as NodesReport;
            assert.deepEqual(
                report.nodes.map((node) => [node.name, node.site, node.compute, node.quorumOnly, node.ready]),
                [
                    ['node-new', null, false, false, false],
                    ['node-fsn', 'hetzner-fsn1', true, false, true],
                    ['node-nbg', 'netcup-nbg', false, true, true],
                    ['node-lim', 'ovh-lim', true, false, true],
                ],
            );
            assert.deepEqual(
                report.problems.map((problem) => [problem.kind, problem.node]),
                [
                    ['node-without-site', 'node-new'],
                    ['node-neither-compute-nor-quorum', 'node-new'],
                ],
            );
        } finally {
            nodeLabels.pop();
        }
        nodesDown = true;
        try {
            assert.equal((await asAdmin(['admin'])).status, 503);
        } finally {
            nodesDown = false;
        }
    });

    test("the capacity is for madAuth's admins only: nodes, every Project with its Account, the platform's namespaces", async () => {
        const asAdmin = async (roles: string[]) =>
            api.request('/v1/admin/capacity', { headers: { authorization: `Bearer ${await token('alice', { roles })}` } });
        assert.equal((await call('GET', '/v1/admin/capacity', 'alice')).status, 403);
        assert.equal((await asAdmin(['support'])).status, 403);
        const GiB = 2 ** 30;
        allocation = {
            nodes: [
                { name: 'node-fsn', cpuMillicores: 4000, memoryBytes: 8 * GiB },
                { name: 'node-lim', cpuMillicores: 4000, memoryBytes: 8 * GiB },
            ],
            pods: [
                { namespace: `project-${projectId}`, name: 'db-x-1', nodeName: 'node-fsn', cpuMillicores: 250, memoryBytes: GiB },
                { namespace: 'monitoring', name: 'prometheus-0', nodeName: 'node-lim', cpuMillicores: 100, memoryBytes: 2 * GiB },
            ],
        };
        prometheusAnswers = async (query) =>
            ok(query.includes('node_memory') ? [{ labels: { nodename: 'node-fsn' }, value: 3 * GiB }] : query.includes('working_set') ? [{ labels: { namespace: 'monitoring', pod: 'prometheus-0' }, value: 4 * GiB }] : []);
        try {
            const response = await asAdmin(['admin']);
            assert.equal(response.status, 200);
            const report = (await response.json()) as CapacityReport;
            assert.equal(report.measured, true);
            assert.deepEqual(
                report.nodes.map((node) => [node.name, node.site, node.memoryBytes]),
                [
                    ['node-fsn', 'hetzner-fsn1', { allocatable: 8 * GiB, requested: GiB, used: 3 * GiB }],
                    ['node-lim', 'ovh-lim', { allocatable: 8 * GiB, requested: 2 * GiB, used: null }],
                ],
            );
            const mine = report.namespaces.find((row) => row.namespace === `project-${projectId}`);
            assert.deepEqual(mine?.project, { id: projectId, name: 'db-tests', accountId: accountA, accountName: 'A', deletedAt: null });
            assert.deepEqual(mine?.memoryBytes, { requested: GiB, used: 0 });
            assert.deepEqual(report.namespaces.at(-1), {
                namespace: 'monitoring',
                project: null,
                platform: true,
                pods: 1,
                cpuMillicores: { requested: 100, used: 0 },
                memoryBytes: { requested: 2 * GiB, used: 4 * GiB },
            });
            assert.deepEqual(report.largestDatabase, [
                { site: 'hetzner-fsn1', memoryBytes: 6 * GiB },
                { site: 'ovh-lim', memoryBytes: 6 * GiB },
            ]);
            prometheusAnswers = async () => err('connect ECONNREFUSED');
            const unmeasured = (await (await asAdmin(['admin'])).json()) as CapacityReport;
            assert.equal(unmeasured.measured, false);
            assert.equal(unmeasured.nodes[0]?.memoryBytes.used, null);
            allocation = 'connect ETIMEDOUT';
            assert.equal((await asAdmin(['admin'])).status, 503);
        } finally {
            allocation = { nodes: [], pods: [] };
            prometheusAnswers = async () => ok([]);
        }
    });

    test("madAuth's admins name a Site that has a node, compute or not; every Site list shows the name", async () => {
        const put = async (site: string, body: unknown, roles: string[] = ['admin']) =>
            api.request(`/v1/admin/sites/${site}`, {
                method: 'PUT',
                headers: { authorization: `Bearer ${await token('alice', { roles })}`, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
        assert.equal((await put('hetzner-fsn1', { description: 'Mine' }, [])).status, 403);
        const named = await put('hetzner-fsn1', { description: '  Falkenstein (Hetzner) ' });
        assert.equal(named.status, 200);
        assert.deepEqual(await named.json(), { id: 'hetzner-fsn1', description: 'Falkenstein (Hetzner)', default: true, compute: true });
        assert.equal((await put('netcup-nbg', { description: 'Nuremberg (netcup)' })).status, 200);
        assert.equal((await put('home-z', { description: 'Nowhere' })).status, 404);
        assert.equal((await put('ovh-lim', { description: 'x'.repeat(101) })).status, 400);
        assert.equal((await put('ovh-lim', { description: 'two\nlines' })).status, 400);
        assert.equal((await put('ovh-lim', {})).status, 400);
        assert.deepEqual(((await (await call('GET', '/v1/sites', 'alice')).json()) as SiteInfo[]).map((site) => [site.id, site.description]), [
            ['hetzner-fsn1', 'Falkenstein (Hetzner)'],
            ['ovh-lim', null],
        ]);
        const report = (await (
            await api.request('/v1/admin/nodes', { headers: { authorization: `Bearer ${await token('alice', { roles: ['admin'] })}` } })
        ).json()) as NodesReport;
        assert.deepEqual(
            report.sites.map((site) => [site.id, site.description, site.compute]),
            [
                ['hetzner-fsn1', 'Falkenstein (Hetzner)', true],
                ['netcup-nbg', 'Nuremberg (netcup)', false],
                ['ovh-lim', null, true],
            ],
        );
        for (const site of ['hetzner-fsn1', 'netcup-nbg']) {
            assert.equal((await put(site, { description: '' })).status, 200);
        }
        assert.deepEqual(((await (await call('GET', '/v1/sites', 'alice')).json()) as SiteInfo[])[0]?.description, null);
    });

    test('without the node list a Site cannot be checked: 503, nothing created', async () => {
        nodesDown = true;
        try {
            assert.equal((await call('GET', '/v1/sites', 'alice')).status, 503);
            assert.equal((await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'blind', memoryMb: 256, storageGb: 1 })).status, 503);
        } finally {
            nodesDown = false;
        }
        assert.ok(!(await listDatabaseRows(db.pool)).some((row) => row.database.name === 'blind'));
    });

    test('its state comes from the Cluster, unknown when Kubernetes cannot be asked', async () => {
        const state = async () =>
            ((await (await call('GET', `/v1/projects/${projectId}/databases/${database.id}`, 'alice')).json()) as DatabaseDetails).state;
        clusters.set(`db-${database.id}`, { instances: 2, readyInstances: 2, ready: true });
        assert.equal(await state(), 'ready');
        podsResizing.set(`db-${database.id}`, 1);
        assert.equal(await state(), 'resizing', 'a pod still waits for its in-place resize');
        podsResizing.set(`db-${database.id}`, 'connect ETIMEDOUT');
        assert.equal(await state(), 'unknown');
        podsResizing.delete(`db-${database.id}`);
        clusters.set(`db-${database.id}`, { instances: 2, readyInstances: 1, ready: false });
        assert.equal(await state(), 'degraded');
        clusters.set(`db-${database.id}`, 'connect ETIMEDOUT');
        assert.equal(await state(), 'unknown');
        clusters.delete(`db-${database.id}`);
    });

    test("another Account's Member finds nothing", async () => {
        assert.equal((await call('GET', `/v1/projects/${projectId}/databases`, 'bob')).status, 404);
        assert.equal((await call('GET', `/v1/projects/${projectId}/databases/${database.id}`, 'bob')).status, 404);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${database.id}`, 'bob')).status, 404);
    });

    test('deleted: gone from the API and from the operator at once, and its name is free again', async () => {
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${database.id}`, 'alice')).status, 202);
        assert.equal((await call('GET', `/v1/projects/${projectId}/databases/${database.id}`, 'alice')).status, 404);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${database.id}`, 'alice')).status, 404);
        assert.ok(!(await listDatabaseRows(db.pool)).some((row) => row.database.id === database.id));
        const listed = (await (await call('GET', `/v1/projects/${projectId}/databases`, 'alice')).json()) as DatabaseDetails[];
        assert.deepEqual(listed.map((d) => d.name), ['lim']);
        const again = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'orders', memoryMb: 256, storageGb: 1 });
        assert.equal(again.status, 201);
    });

    test('storage grows by itself by default, without a limit; the customer may set one or turn it off', async () => {
        const post = (body: unknown) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', body);
        const plain = (await (await post({ name: 'grows', memoryMb: 256, storageGb: 2 })).json()) as DatabaseDetails;
        assert.deepEqual([plain.autoGrow, plain.maxStorageGb], [true, null]);
        assert.equal((await post({ name: 'capped', memoryMb: 256, storageGb: 5, maxStorageGb: 4 })).status, 400, 'a maximum below the size');
        const capped = (await (await post({ name: 'capped', memoryMb: 256, storageGb: 5, maxStorageGb: 10, autoGrow: true })).json()) as DatabaseDetails;
        assert.equal(capped.maxStorageGb, 10);

        const patch = (body: unknown) => call('PATCH', `/v1/projects/${projectId}/databases/${capped.id}`, 'alice', body);
        assert.equal((await patch({ maxStorageGb: 4 })).status, 400);
        assert.equal((await patch({ storageGb: 12 })).status, 400, 'storage past the maximum');
        const manual = (await (await patch({ autoGrow: false })).json()) as DatabaseDetails;
        assert.deepEqual([manual.autoGrow, manual.maxStorageGb], [false, 10], 'the maximum stays');
        const unlimited = (await (await patch({ maxStorageGb: null, autoGrow: true })).json()) as DatabaseDetails;
        assert.deepEqual([unlimited.autoGrow, unlimited.maxStorageGb], [true, null]);
        const row = (await listDatabaseRows(db.pool)).find((r) => r.database.id === capped.id);
        assert.deepEqual([row?.database.autoGrow, row?.database.maxStorageGb], [true, null]);
    });

    test('resized: storage only grows, memory either way; resizing until the Cluster has the new sizes', async () => {
        const created = (await (
            await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'sized', memoryMb: 512, storageGb: 5 })
        ).json()) as DatabaseDetails;
        const patch = (body: unknown, who = 'alice') => call('PATCH', `/v1/projects/${projectId}/databases/${created.id}`, who, body);
        clusters.set(`db-${created.id}`, { instances: 2, readyInstances: 2, ready: true, memoryMb: 512, storageGb: 5 });

        assert.equal((await patch({ storageGb: 4 })).status, 400, 'a volume cannot shrink');
        assert.equal((await patch({})).status, 400);
        assert.equal((await patch({ memoryMb: 128 })).status, 400, 'below the floor');
        assert.equal((await patch({ storageGb: 10 }, 'bob')).status, 404);

        const grown = await patch({ storageGb: 10, memoryMb: 1024 });
        assert.equal(grown.status, 200);
        const details = (await grown.json()) as DatabaseDetails;
        assert.deepEqual([details.storageGb, details.memoryMb, details.state], [10, 1024, 'resizing']);
        const row = (await listDatabaseRows(db.pool)).find((r) => r.database.id === created.id);
        assert.deepEqual([row?.database.storageGb, row?.database.memoryMb], [10, 1024], 'the operator renders the new sizes');

        const GiB = 1024 ** 3;
        storageCapacity = new Map([
            ['node-fsn', 30 * GiB],
            ['node-lim', 14.5 * GiB],
        ]);
        volumeNodes.set(`db-${created.id}`, ['node-fsn', 'node-lim']);
        const MiB = 1024 ** 2;
        nodeFree.set('node-fsn', { memoryBytes: 4096 * MiB, cpuMillicores: 4000 }).set('node-lim', { memoryBytes: 1500 * MiB, cpuMillicores: 4000 });
        const tooMuchMemory = await patch({ memoryMb: 2560 });
        assert.equal(tooMuchMemory.status, 507, 'ovh-lim has 1500 MB free, the instance needs 1536 MB more');
        assert.match(((await tooMuchMemory.json()) as { error: string }).error, /at most 1500 MB more/);
        nodeFree.set('node-lim', { memoryBytes: 8192 * MiB, cpuMillicores: 200 });
        const tooLittleCpu = await patch({ memoryMb: 2048 });
        assert.equal(tooLittleCpu.status, 507, "ovh-lim has the memory, but 200m of CPU is the share of 819 MB, not of 1024 MB more");
        assert.match(((await tooLittleCpu.json()) as { error: string }).error, /at most 819 MB more/);
        nodeFree.set('node-lim', { memoryBytes: 1500 * MiB, cpuMillicores: 4000 });
        const tooBig = await patch({ storageGb: 25 });
        assert.equal(tooBig.status, 507, 'ovh-lim has room for 14 GB more, not 15');
        assert.match(((await tooBig.json()) as { error: string }).error, /at most 14 GB more/);
        assert.equal(
            (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'huge', memoryMb: 256, storageGb: 15 })).status,
            507,
            'a new one needs room in both Sites',
        );
        assert.equal(
            (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'hungry', memoryMb: 2048, storageGb: 1 })).status,
            507,
            'and memory in both Sites',
        );
        volumeNodes.delete(`db-${created.id}`);
        assert.equal((await patch({ storageGb: 14 })).status, 200, 'no volumes yet: room in both Sites as for a new one');
        assert.equal((await patch({ storageGb: 15 })).status, 507);
        storageCapacity = undefined;
        nodeFree.clear();

        clusters.set(`db-${created.id}`, { instances: 2, readyInstances: 2, ready: true, memoryMb: 1024, storageGb: 14 });
        const state = async () =>
            ((await (await call('GET', `/v1/projects/${projectId}/databases/${created.id}`, 'alice')).json()) as DatabaseDetails).state;
        assert.equal(await state(), 'ready');

        assert.equal(await placeHold(db.pool, accountA, 'unpaid'), true);
        assert.equal((await patch({ storageGb: 20 })).status, 402, 'growing costs more');
        assert.equal((await patch({ memoryMb: 512 })).status, 200, 'shrinking memory is allowed while held');
        assert.equal(await liftHold(db.pool, accountA, 'unpaid'), true);
        clusters.delete(`db-${created.id}`);
    });

    test('restored from another Database of the Project, live or deleted, within its recovery window', async () => {
        const post = (body: unknown) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', body);
        const source = (await (await post({ name: 'source', memoryMb: 256, storageGb: 2 })).json()) as DatabaseDetails;
        const restore = (name: string, restoreFrom: unknown) => post({ name, memoryMb: 256, storageGb: 2, restoreFrom });
        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

        assert.equal((await restore('early', { databaseId: source.id })).status, 409, 'no ObjectStore yet');
        recoveryWindows.set(`db-${source.id}`, { firstRecoverabilityPoint: undefined, lastSuccessfulBackupTime: undefined });
        assert.equal((await restore('early', { databaseId: source.id })).status, 409, 'no finished base backup yet');

        recoveryWindows.set(`db-${source.id}`, { firstRecoverabilityPoint: minutesAgo(60), lastSuccessfulBackupTime: minutesAgo(60) });
        assert.equal((await restore('r', { databaseId: source.id, targetTime: minutesAgo(90).toISOString() })).status, 400, 'before the first backup');
        assert.equal((await restore('r', { databaseId: source.id, targetTime: minutesAgo(2).toISOString() })).status, 400, 'WAL may not be archived yet');
        assert.equal((await restore('r', { databaseId: source.id, targetTime: '2026-10-17T10:30:00' })).status, 400, 'no offset');
        assert.equal((await restore('r', { databaseId: '00000000-0000-4000-8000-0000000000ff' })).status, 400, 'no such Database');

        const target = minutesAgo(30);
        const atTime = await restore('at-time', { databaseId: source.id, targetTime: target.toISOString().replace('Z', '+00:00') });
        assert.equal(atTime.status, 201);
        const restored = (await atTime.json()) as DatabaseDetails;
        assert.deepEqual(restored.restoredFrom, { databaseId: source.id, targetTime: target.toISOString() });
        // Its roles and grants inside are the source's, so are its names (decision 189).
        assert.equal(restored.postgresName, 'source');
        assert.deepEqual([restored.connection.database, restored.connection.user], ['source', 'oup_owner_source']);
        const row = (await listDatabaseRows(db.pool)).find((r) => r.database.id === restored.id);
        assert.deepEqual(row?.database.restoredFrom, { databaseId: source.id, targetTime: target.toISOString() });
        assert.equal(row?.restoring, true, 'the operator renders its recovery bootstrap');

        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${source.id}`, 'alice')).status, 202);
        const latest = await restore('latest', { databaseId: source.id });
        assert.equal(latest.status, 201, 'a deleted source, to the latest point');
        assert.deepEqual(((await latest.json()) as DatabaseDetails).restoredFrom, { databaseId: source.id });
        assert.equal(
            (await restore('after-delete', { databaseId: source.id, targetTime: minutesAgo(1).toISOString() })).status,
            400,
            'not after the deletion',
        );

        recoveryWindows.set(`db-${source.id}`, 'connect ETIMEDOUT');
        assert.equal((await restore('later', { databaseId: source.id })).status, 503);
        assert.equal(await placeHold(db.pool, accountA, 'unpaid'), true);
        assert.equal((await restore('later', { databaseId: source.id })).status, 402, 'a Hold before the backup checks');
        assert.equal(await liftHold(db.pool, accountA, 'unpaid'), true);
        recoveryWindows.delete(`db-${source.id}`);
    });

    test('created on a Postgres major, upgraded only up and only when ready, restored on the major of the time (decision 220)', async () => {
        const post = (body: object) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', { memoryMb: 256, storageGb: 1, ...body });
        const fresh = (await (await post({ name: 'fresh' })).json()) as DatabaseDetails;
        assert.equal(fresh.postgresVersion, DEFAULT_POSTGRES_VERSION);
        assert.equal((await post({ name: 'ancient', postgresVersion: 16 })).status, 400, 'not offered');
        assert.equal((await post({ name: 'future', postgresVersion: 20 })).status, 400);
        const created = await post({ name: 'old', postgresVersion: 17 });
        assert.equal(created.status, 201);
        const old = (await created.json()) as DatabaseDetails;
        assert.equal(old.postgresVersion, 17);
        const server = `/v1/projects/${projectId}/postgres-servers/${old.serverId}`;
        assert.equal(((await (await call('GET', server, 'alice')).json()) as PostgresServerDetails).postgresVersion, 17);

        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 18 })).status, 409, 'not ready: no Cluster yet');
        const cluster = `db-${old.serverId}`;
        clusters.set(cluster, { instances: 2, readyInstances: 2, ready: true, runningVersion: 17 });
        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 18, memoryMb: 512 })).status, 400, 'on its own');
        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 16 })).status, 400);
        const upgraded = await call('PATCH', `/v1/projects/${projectId}/databases/${old.id}`, 'alice', { postgresVersion: 18 });
        assert.equal(upgraded.status, 200);
        const during = (await upgraded.json()) as DatabaseDetails;
        assert.deepEqual([during.postgresVersion, during.state], [18, 'upgrading'], 'the Cluster still runs 17');
        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 17 })).status, 400, 'no way back');
        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 19 })).status, 409, 'not during another');
        clusters.set(cluster, { instances: 2, readyInstances: 0, ready: false, runningVersion: 17, phase: 'Upgrading Postgres major version' });
        assert.equal(((await (await call('GET', server, 'alice')).json()) as PostgresServerDetails).state, 'upgrading');
        clusters.set(cluster, { instances: 2, readyInstances: 2, ready: true, runningVersion: 18 });
        assert.equal(((await (await call('GET', server, 'alice')).json()) as PostgresServerDetails).state, 'ready');
        assert.equal((await call('PATCH', server, 'alice', { postgresVersion: 18 })).status, 200, 'the same major changes nothing');

        const hourAgo = new Date(Date.now() - 3_600_000);
        await db.pool.query('update postgres_servers set upgraded_at = $2 where id = $1', [old.serverId, new Date(Date.now() - 30 * 60_000)]);
        recoveryWindows.set(cluster, { firstRecoverabilityPoint: hourAgo, lastSuccessfulBackupTime: hourAgo });
        recoveryWindows.set(`${cluster}-pg18`, { firstRecoverabilityPoint: new Date(Date.now() - 20 * 60_000), lastSuccessfulBackupTime: new Date() });
        const before = await post({ name: 'before', restoreFrom: { databaseId: old.id, targetTime: new Date(Date.now() - 45 * 60_000).toISOString() } });
        assert.equal(before.status, 201);
        assert.equal(((await before.json()) as DatabaseDetails).postgresVersion, 17, 'from the archive of 17');
        const beforeRow = (await listDatabaseRows(db.pool)).find((row) => row.database.name === 'before');
        assert.equal(beforeRow?.server?.restoringFrom?.serverName, cluster);
        const crossing = await post({ name: 'crossing', restoreFrom: { databaseId: old.id, targetTime: new Date(Date.now() - 29 * 60_000).toISOString() } });
        assert.equal(crossing.status, 400, 'after the upgrade, before its first backup');
        assert.match(((await crossing.json()) as { error: string }).error, /since its upgrade to Postgres 18/);
        const close = await post({ name: 'close', restoreFrom: { databaseId: old.id, targetTime: new Date(Date.now() - 33 * 60_000).toISOString() } });
        assert.match(((await close.json()) as { error: string }).error, /does not cross a major upgrade/);
        const latest = await post({ name: 'latest-18', restoreFrom: { databaseId: old.id } });
        assert.equal(((await latest.json()) as DatabaseDetails).postgresVersion, 18);
        assert.equal((await post({ name: 'mismatch', postgresVersion: 19, restoreFrom: { databaseId: old.id } })).status, 400, 'a restore keeps the major');
        assert.equal((await listDatabaseRows(db.pool)).find((row) => row.database.name === 'latest-18')?.server?.restoringFrom?.serverName, `${cluster}-pg18`);
        clusters.delete(cluster);
        recoveryWindows.delete(cluster);
        recoveryWindows.delete(`${cluster}-pg18`);
    });

    test("cannot restore another Project's Database", async () => {
        const other = (await (await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'db-tests-other' })).json()) as Project;
        const foreign = (await (
            await call('POST', `/v1/projects/${other.id}/databases`, 'alice', { name: 'foreign', memoryMb: 256, storageGb: 1 })
        ).json()) as DatabaseDetails;
        recoveryWindows.set(`db-${foreign.id}`, { firstRecoverabilityPoint: new Date(0), lastSuccessfulBackupTime: new Date(0) });
        const response = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', {
            name: 'stolen',
            memoryMb: 256,
            storageGb: 1,
            restoreFrom: { databaseId: foreign.id },
        });
        assert.equal(response.status, 400);
        recoveryWindows.delete(`db-${foreign.id}`);
    });

    test('deleting the Project deletes its Databases with it; nothing can be created in it afterwards', async () => {
        assert.equal((await call('DELETE', `/v1/projects/${projectId}`, 'alice')).status, 202);
        assert.equal((await call('GET', `/v1/projects/${projectId}`, 'alice')).status, 404);
        assert.ok(!(await listDatabaseRows(db.pool)).some((row) => row.project.id === projectId));
        const live = await db.pool.query('select 1 from databases where project_id = $1 and deleted_at is null', [projectId]);
        assert.equal(live.rowCount, 0);
        assert.equal(
            (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'late', memoryMb: 256, storageGb: 1 })).status,
            404,
        );
        await assert.rejects(
            insertDatabase(db.pool, { projectId, name: 'sneaky' }),
            /is deleted/,
        );
        assert.equal((await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'db-tests' })).status, 201);
    });
});

describe('Postgres servers (decision 189)', () => {
    let projectId: string;
    let main: DatabaseDetails;
    const servers = (rest = '') => `/v1/projects/${projectId}/postgres-servers${rest}`;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'server-tests' });
        projectId = ((await response.json()) as Project).id;
        main = (await (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 256, storageGb: 2 })).json()) as DatabaseDetails;
    });

    test('a Database comes with a server of its own, under its id and name, which lists it', async () => {
        assert.equal(main.serverId, main.id);
        const listed = (await (await call('GET', servers(), 'alice')).json()) as PostgresServer[];
        assert.deepEqual(listed.map((server) => [server.id, server.name, server.memoryMb, server.storageGb, server.databases]), [
            [main.id, 'main', 256, 2, [{ id: main.id, name: 'main' }]],
        ]);
        const shown = await call('GET', servers(`/${main.serverId}`), 'alice');
        assert.equal(shown.status, 200);
        assert.equal(((await shown.json()) as PostgresServerDetails).state, 'provisioning');
    });

    test('resizing the server resizes its Database, with the checks of a Database resize', async () => {
        assert.equal((await call('PATCH', servers(`/${main.serverId}`), 'alice', { storageGb: 1 })).status, 400, 'storage only grows');
        const resized = await call('PATCH', servers(`/${main.serverId}`), 'alice', { memoryMb: 512, storageGb: 3 });
        assert.equal(resized.status, 200);
        assert.deepEqual([((await resized.json()) as PostgresServerDetails).memoryMb], [512]);
        const database = (await (await call('GET', `/v1/projects/${projectId}/databases/${main.id}`, 'alice')).json()) as DatabaseDetails;
        assert.deepEqual([database.memoryMb, database.storageGb], [512, 3]);
        // And the old way still works: a Database's resize is its server's.
        assert.equal((await call('PATCH', `/v1/projects/${projectId}/databases/${main.id}`, 'alice', { memoryMb: 768 })).status, 200);
        const server = (await (await call('GET', servers(`/${main.serverId}`), 'alice')).json()) as PostgresServerDetails;
        assert.equal(server.memoryMb, 768);
    });

    test('only for a role in the Account; an unknown or malformed server is not found', async () => {
        assert.equal((await call('GET', servers(), 'mallory')).status, 404);
        assert.equal((await call('GET', servers('/00000000-0000-4000-8000-0000000000ff'), 'alice')).status, 404);
        assert.equal((await call('GET', servers('/not-a-uuid'), 'alice')).status, 404);
    });

    test('deleting a server deletes its Databases; refused while a definition names one of them', async () => {
        images.set('acme/servers:v1', `sha256:${'8'.repeat(64)}`);
        const job = await call('POST', `/v1/projects/${projectId}/jobs`, 'alice', {
            name: 'migrate', image: 'ghcr.io/acme/servers:v1', memoryMb: 256, cpuMillicores: 250, databases: [{ name: 'main', access: 'owner' }],
        });
        assert.equal(job.status, 201);
        const refused = await call('DELETE', servers(`/${main.serverId}`), 'alice');
        assert.equal(refused.status, 409);
        assert.match(((await refused.json()) as { error: string }).error, /Job migrate names a Database of this server/);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/jobs/${((await job.json()) as { id: string }).id}`, 'alice')).status, 202);

        assert.equal((await call('DELETE', servers(`/${main.serverId}`), 'alice')).status, 202);
        assert.equal((await call('GET', `/v1/projects/${projectId}/databases/${main.id}`, 'alice')).status, 404);
        assert.deepEqual(await (await call('GET', servers(), 'alice')).json(), []);
        // Its name is free again, for a Database and its server.
        assert.equal((await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 256, storageGb: 1 })).status, 201);
    });
});

describe('Several Databases on one Postgres server (decision 189, step 2)', () => {
    let projectId: string;
    let main: DatabaseDetails;
    const post = (body: unknown) => call('POST', `/v1/projects/${projectId}/databases`, 'alice', body);

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'server-databases' });
        projectId = ((await response.json()) as Project).id;
        main = (await (await post({ name: 'main', memoryMb: 512, storageGb: 2 })).json()) as DatabaseDetails;
    });

    test('a Database is created on an existing server: its sizes and Site, its own names, provisioning until its setup ran', async () => {
        const response = await post({ name: 'auth', server: 'main' });
        assert.equal(response.status, 201);
        const auth = (await response.json()) as DatabaseDetails;
        assert.deepEqual([auth.serverId, auth.memoryMb, auth.storageGb, auth.postgresName, auth.state], [main.serverId, 512, 2, 'auth', 'provisioning']);
        assert.deepEqual([auth.connection.database, auth.connection.user, auth.connection.host], ['auth', 'oup_owner_auth', `db-${auth.id}-pooler.project-${projectId}.svc.cluster.local`]);

        clusters.set(`db-${main.serverId}`, { instances: 2, readyInstances: 2, ready: true });
        const shown = async () => ((await (await call('GET', `/v1/projects/${projectId}/databases/${auth.id}`, 'alice')).json()) as DatabaseDetails).state;
        assert.equal(await shown(), 'provisioning', 'the server runs, its setup has not');
        await db.pool.query('update databases set setup_at = now() where id = $1', [auth.id]);
        assert.notEqual(await shown(), 'provisioning');
        clusters.delete(`db-${main.serverId}`);

        const servers = (await (await call('GET', `/v1/projects/${projectId}/postgres-servers`, 'alice')).json()) as PostgresServer[];
        assert.deepEqual(servers.map((server) => [server.name, server.databases.map((database) => database.name)]), [['main', ['main', 'auth']]]);
    });

    test('refused: sizes or a Site with a server, an unknown server, a long name, a Postgres name the server had, a server from before', async () => {
        assert.equal((await post({ name: 'x', server: 'main', memoryMb: 512 })).status, 400, 'the sizes are the server\'s');
        assert.equal((await post({ name: 'x', server: 'nope' })).status, 400);
        assert.equal((await post({ name: 'a'.repeat(52), server: 'main' })).status, 400);
        assert.equal((await post({ name: 'auth', server: 'main' })).status, 409, 'its name is taken');
        await insertDatabase(db.pool, { projectId, name: 'legacy' });
        const legacy = await post({ name: 'other', server: 'legacy' });
        assert.equal(legacy.status, 409);
        assert.match(((await legacy.json()) as { error: string }).error, /created before Postgres servers could hold several Databases/);
    });

    test('deleting one Database leaves its server and the other; its Postgres name is retired on the server', async () => {
        const extra = (await (await post({ name: 'extra', server: 'main' })).json()) as DatabaseDetails;
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${extra.id}`, 'alice')).status, 202);
        assert.equal((await call('GET', `/v1/projects/${projectId}/databases/${main.id}`, 'alice')).status, 200);
        const again = await post({ name: 'extra', server: 'main' });
        assert.equal(again.status, 409);
        assert.match(((await again.json()) as { error: string }).error, /has, or had, a database named extra/);
    });

    test("a name is free again once the old database is gone; the bootstrap name comes back with the bootstrap owner's password", async () => {
        const project = (await (await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'name-reuse' })).json()) as Project;
        const create = (body: unknown) => call('POST', `/v1/projects/${project.id}/databases`, 'alice', body);
        const first = (await (await create({ name: 'main', memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        const other = (await (await create({ name: 'other', server: 'main' })).json()) as DatabaseDetails;
        assert.ok(other.id);
        assert.equal((await call('DELETE', `/v1/projects/${project.id}/databases/${first.id}`, 'alice')).status, 202);
        const refused = await create({ name: 'main', server: 'main' });
        assert.equal(refused.status, 409, 'not while the old database may still be there');
        // What the retired-names pass does once Postgres has neither the database nor its groups.
        await db.pool.query(`update postgres_servers set retired_postgres_names = array_remove(retired_postgres_names, 'main') where id = $1`, [first.serverId]);
        const again = await create({ name: 'main', server: 'main' });
        assert.equal(again.status, 201);
        const reborn = (await again.json()) as DatabaseDetails;
        assert.deepEqual([reborn.serverId, reborn.postgresName, reborn.connection.user], [first.serverId, 'main', 'oup_owner_main']);
        const credentials = await projectAppCredentials(db.pool, domainDeps.kek, project.id);
        assert.ok(credentials.ok);
        const { rows } = await db.pool.query<{ app_password: Buffer }>('select app_password from databases where id = $1', [first.id]);
        const bootstrap = await openProjectValue(db.pool, domainDeps.kek, project.id, `database-app/${first.id}`, rows[0]?.app_password as Buffer);
        assert.ok(bootstrap.ok);
        assert.equal(credentials.value.find((entry) => entry.databaseId === reborn.id)?.password, bootstrap.value, 'the owner kept its password');

        // On a new server instead: its name would be the Database's, which the server that lives on still has.
        assert.equal((await call('DELETE', `/v1/projects/${project.id}/databases/${reborn.id}`, 'alice')).status, 202);
        const clash = await create({ name: 'main', memoryMb: 256, storageGb: 1 });
        assert.equal(clash.status, 409);
        assert.match(((await clash.json()) as { error: string }).error, /a Postgres server named main exists \(with other\): add the Database to it with server: main, or name the new server with serverName/);
        const named = await create({ name: 'main', memoryMb: 256, storageGb: 1, serverName: 'main-2' });
        assert.equal(named.status, 201);
        const servers = (await (await call('GET', `/v1/projects/${project.id}/postgres-servers`, 'alice')).json()) as PostgresServer[];
        assert.deepEqual(servers.map((server) => [server.name, server.databases.map((database) => database.name)]), [['main', ['other']], ['main-2', ['main']]]);
    });

    test('a server is restored into a new one with every Database it held; a Database of a shared server is not restored alone', async () => {
        const restore = (body: unknown) => call('POST', `/v1/projects/${projectId}/postgres-servers`, 'alice', body);
        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
        assert.equal((await restore({ name: 'copy', restoreFrom: { serverId: main.serverId } })).status, 409, 'no backup yet');
        recoveryWindows.set(`db-${main.serverId}`, { firstRecoverabilityPoint: minutesAgo(60), lastSuccessfulBackupTime: minutesAgo(60) });

        const alone = await post({ name: 'main-alone', memoryMb: 256, storageGb: 2, restoreFrom: { databaseId: main.id } });
        assert.equal(alone.status, 409);
        assert.match(((await alone.json()) as { error: string }).error, /also held auth then; restore the server instead/);

        assert.equal((await restore({ name: 'x'.repeat(60), restoreFrom: { serverId: main.serverId } })).status, 409, 'the copies\' names would be too long');
        const restored = await restore({ name: 'copy', restoreFrom: { serverId: main.serverId } });
        assert.equal(restored.status, 201);
        const server = (await restored.json()) as PostgresServerDetails;
        assert.deepEqual([server.state, server.memoryMb, server.storageGb, server.databases.map((database) => database.name)], ['provisioning', 512, 2, ['main-copy', 'auth-copy']]);
        const copy = (await (await call('GET', `/v1/projects/${projectId}/databases/${server.databases[1]?.id}`, 'alice')).json()) as DatabaseDetails;
        assert.deepEqual([copy.postgresName, copy.connection.user, copy.restoredFrom?.databaseId], ['auth', 'oup_owner_auth', (await (await call('GET', `/v1/projects/${projectId}/databases`, 'alice')).json() as DatabaseDetails[]).find((database) => database.name === 'auth')?.id]);
        assert.equal((await restore({ name: 'copy', restoreFrom: { serverId: main.serverId } })).status, 409, 'its names are taken now');
        recoveryWindows.delete(`db-${main.serverId}`);
    });
});

describe('Database proxy: a caller\'s own role and the tunnel check', () => {
    let projectId: string;
    let database: DatabaseDetails;
    let other: DatabaseDetails;
    const proxy = (subject: string, body?: unknown, databaseId = database.id) =>
        call('POST', `/v1/projects/${projectId}/databases/${databaseId}/proxy`, subject, body);
    const withKey = (key: string, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
        api.request(path, {
            method,
            headers: { authorization: `Bearer ${key}`, ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const tunnel = (headers: Record<string, string>, bearer?: string) =>
        api.request('/v1/database-tunnel', { headers: { ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }), ...headers } });
    const at = (databaseId: string, target = 'pooler', host = `pg-${projectId}.openupstream.test`) => ({
        'x-forwarded-host': host,
        'x-forwarded-uri': `/databases/${databaseId}/${target}`,
        'x-forwarded-method': 'GET',
    });

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'proxy-tests' });
        projectId = ((await response.json()) as Project).id;
        const create = async (name: string) =>
            (await (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name, memoryMb: 256, storageGb: 1 })).json()) as DatabaseDetails;
        database = await create('orders');
        other = await create('quiet');
    });

    test('the first ask creates a read role with its password Secret; later asks return the same', async () => {
        const first = await proxy('alice');
        assert.equal(first.status, 201);
        const role = (await first.json()) as DatabaseProxy;
        assert.equal(role.access, 'read');
        assert.match(role.user, /^oup_read_[0-9a-f]{32}$/);
        assert.match(role.password, /^[A-Za-z0-9_-]{32}$/);
        assert.equal(role.database, 'orders');
        assert.equal(role.owner, undefined, 'only at owner');
        assert.equal(role.tunnelUrl, `wss://pg-${projectId}.openupstream.test/databases/${database.id}/pooler`);
        const secret = appliedSecrets.filter((applied) => applied.type === 'kubernetes.io/basic-auth').at(-1);
        assert.equal(secret?.metadata.namespace, `project-${projectId}`);
        assert.equal(secret?.metadata.labels['cnpg.io/reload'], 'true');
        assert.equal(Buffer.from(secret?.data['username'] ?? '', 'base64').toString(), role.user);
        assert.equal(Buffer.from(secret?.data['password'] ?? '', 'base64').toString(), role.password);
        const again = await proxy('alice', { access: 'read' });
        assert.equal(again.status, 200);
        assert.deepEqual(await again.json(), role);
    });

    test('owner reaches the primary with a role of its own; another Member gets their own roles', async () => {
        const owner = (await (await proxy('alice', { access: 'owner' })).json()) as DatabaseProxy;
        assert.match(owner.user, /^oup_owner_[0-9a-f]{32}$/);
        assert.equal(owner.owner, 'oup_owner_orders', 'the role acts as the Database\'s owner');
        assert.equal(owner.tunnelUrl, `wss://pg-${projectId}.openupstream.test/databases/${database.id}/primary`);
        const write = (await (await proxy('alice', { access: 'write' })).json()) as DatabaseProxy;
        assert.match(write.tunnelUrl, /\/pooler$/);
        const carol = (await (await proxy('carol', { access: 'owner' })).json()) as DatabaseProxy;
        assert.notEqual(carol.user, owner.user);
        assert.notEqual(carol.password, owner.password);
    });

    test('input, other Accounts and unknown Databases', async () => {
        assert.equal((await proxy('alice', { access: 'admin' })).status, 400);
        assert.equal((await proxy('bob')).status, 404);
        assert.equal((await proxy('alice', undefined, '00000000-0000-4000-8000-00000000abcd')).status, 404);
    });

    test('an API key needs openupstream:write and gets roles of its own, apart from its Member', async () => {
        const path = `/v1/projects/${projectId}/databases/${database.id}/proxy`;
        assert.equal((await withKey('madauth_alice_read_k1', 'POST', path)).status, 403);
        const created = await withKey('madauth_alice_write_k1', 'POST', path, {}, { access: 'owner' });
        assert.equal(created.status, 201);
        const key = (await created.json()) as DatabaseProxy;
        const session = (await (await proxy('alice', { access: 'owner' })).json()) as DatabaseProxy;
        assert.notEqual(key.user, session.user);
        const otherKey = (await (await withKey('madauth_alice_write_k2', 'POST', path, {}, { access: 'owner' })).json()) as DatabaseProxy;
        assert.notEqual(otherKey.user, key.user);
        assert.equal((await withKey('madauth_alice_write', 'POST', path)).status, 503);
    });

    test('the operator gets every role per Database and the tunnel host on every row of the Project', async () => {
        const rows = (await listDatabaseRows(db.pool, 'openupstream.test')).filter((row) => row.project.id === projectId);
        const orders = rows.find((row) => row.database.id === database.id);
        const quiet = rows.find((row) => row.database.id === other.id);
        assert.equal(orders?.roles?.length, 6);
        assert.deepEqual(new Set(orders?.roles?.map((role) => ('access' in role ? role.access : role.name))), new Set(['read', 'write', 'owner']));
        assert.equal(quiet?.roles, undefined);
        assert.equal(orders?.tunnelHostname, `pg-${projectId}.openupstream.test`);
        assert.equal(quiet?.tunnelHostname, `pg-${projectId}.openupstream.test`);
        const elsewhere = (await listDatabaseRows(db.pool, 'openupstream.test')).filter(
            (row) => row.project.id !== projectId && row.project.accountId === accountA,
        );
        assert.ok(elsewhere.every((row) => row.tunnelHostname === undefined));
        assert.ok((await listDatabaseRows(db.pool)).every((row) => row.tunnelHostname === undefined));
    });

    test('Traefik may open the tunnel for a Member of the Account and for a key that may write', async () => {
        assert.equal((await tunnel(at(database.id), await token('alice'))).status, 204);
        assert.equal((await tunnel(at(database.id, 'primary'), await token('carol'))).status, 204);
        assert.equal((await tunnel(at(database.id), 'madauth_alice_write_k1')).status, 204);
    });

    test('and for nobody else, nor for a host, path or method that is not a tunnel: always 403, never 404', async () => {
        assert.equal((await tunnel(at(database.id))).status, 401);
        assert.equal((await tunnel(at(database.id), 'not-a-token')).status, 401);
        assert.equal((await tunnel(at(database.id), await token('bob'))).status, 403);
        assert.equal((await tunnel(at(database.id), 'madauth_alice_read_k1')).status, 403);
        assert.equal((await tunnel(at(database.id, 'pooler', `pg-${projectId}.elsewhere.test`), await token('alice'))).status, 403);
        assert.equal((await tunnel(at(database.id, 'replica'), await token('alice'))).status, 403);
        assert.equal((await tunnel({ ...at(database.id), 'x-forwarded-uri': `/databases/${database.id}/pooler/x` }, await token('alice'))).status, 403);
        assert.equal((await tunnel({ ...at(database.id), 'x-forwarded-method': 'POST' }, await token('alice'))).status, 403);
        assert.equal((await tunnel({}, await token('alice'))).status, 403);
    });

    test('a deleted Database has no tunnel and no roles in the rows', async () => {
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${other.id}`, 'alice')).status, 202);
        assert.equal((await tunnel(at(other.id), await token('alice'))).status, 403);
        assert.equal((await proxy('alice', {}, other.id)).status, 404);
    });

    test('the tunnel host names the Project: pg-<id> under the customer domain only', () => {
        const id = '0f3c2b1a-1111-4222-8333-444455556666';
        assert.equal(tunnelProjectOf(`pg-${id}.openupstream.test`, 'openupstream.test'), id);
        assert.equal(tunnelProjectOf(`PG-${id.toUpperCase()}.OpenUpstream.test`, 'openupstream.test'), id);
        assert.equal(tunnelProjectOf(`pg-${id}.x.openupstream.test`, 'openupstream.test'), undefined);
        assert.equal(tunnelProjectOf(`app-${id}.openupstream.test`, 'openupstream.test'), undefined);
        assert.equal(tunnelProjectOf('pg-abc.openupstream.test', 'openupstream.test'), undefined);
        assert.equal(tunnelProjectOf(`pg-${id}.openupstream.testx`, 'openupstream.test'), undefined);
    });
});

describe('Buckets', () => {
    let projectId: string;
    let bucket: BucketDetails;
    const path = (suffix = '') => `/v1/projects/${projectId}/buckets${suffix}`;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'bucket-tests' });
        projectId = ((await response.json()) as Project).id;
    });

    test('created in a Project with its own key, usable at once at its own hostname', async () => {
        const response = await call('POST', path(), 'alice', { name: 'shop-assets' });
        assert.equal(response.status, 201);
        bucket = (await response.json()) as BucketDetails;
        const garage = storage.buckets.get('shop-assets');
        assert.deepEqual(await heldBy(projectId), { databases: 0, services: 0, jobs: 0, buckets: 1 }, 'counted in the Project list');
        assert.ok(garage !== undefined);
        assert.deepEqual(bucket.access, {
            endpoint: 'https://shop-assets.s3.openupstream.test',
            region: 'garage',
            accessKeyId: garage.accessKeyId,
            secretAccessKey: `secret-of-${garage.accessKeyId}`,
        });
        assert.equal(response.headers.get('location'), path(`/${bucket.id}`));
        assert.deepEqual(await (await call('GET', path(`/${bucket.id}`), 'alice')).json(), bucket);
    });

    test('the list leaves out keys and Garage ids', async () => {
        const listed = (await (await call('GET', path(), 'alice')).json()) as Bucket[];
        assert.deepEqual(listed, [{ id: bucket.id, projectId, name: 'shop-assets', createdAt: bucket.createdAt }]);
    });

    test('names are hostname labels and unique across all Projects', async () => {
        const post = (name: string, subject = 'alice') => call('POST', path(), subject, { name });
        for (const name of ['ab', 'Shop', '-shop', 'shop-', 'shop.assets', 'a'.repeat(64)]) {
            assert.equal((await post(name)).status, 400, name);
        }
        assert.equal((await post('shop-assets')).status, 409);
        const theirs = (await (await call('POST', '/v1/projects', 'bob', { accountId: accountB, name: 'theirs' })).json()) as Project;
        const taken = await call('POST', `/v1/projects/${theirs.id}/buckets`, 'bob', { name: 'shop-assets' });
        assert.equal(taken.status, 409);
        assert.deepEqual(await taken.json(), { error: 'the Bucket name shop-assets is taken' });
    });

    test('Garage down: 503 when creating or showing the key, and no row', async () => {
        storage.down = true;
        assert.equal((await call('POST', path(), 'alice', { name: 'offline' })).status, 503);
        assert.equal((await call('GET', path(`/${bucket.id}`), 'alice')).status, 503);
        storage.down = false;
        assert.equal((await db.pool.query(`select 1 from buckets where name = 'offline'`)).rowCount, 0);
    });

    test("another Account's Member finds nothing", async () => {
        assert.equal((await call('GET', path(), 'bob')).status, 404);
        assert.equal((await call('GET', path(`/${bucket.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', path(`/${bucket.id}`), 'bob')).status, 404);
    });

    test('an API key with only openupstream:read sees the key id, not its secret', async () => {
        const read = await api.request(path(`/${bucket.id}`), { headers: { authorization: 'Bearer madauth_alice_read' } });
        assert.equal(read.status, 200);
        assert.deepEqual(((await read.json()) as BucketDetails).access, {
            endpoint: bucket.access.endpoint,
            region: 'garage',
            accessKeyId: bucket.access.accessKeyId,
        });
    });

    test('deleted: gone from the API at once, its key revoked; the name stays taken until the cleanup removed it', async () => {
        assert.equal((await call('DELETE', path(`/${bucket.id}`), 'alice')).status, 202);
        assert.ok(storage.deletedKeys.includes(bucket.access.accessKeyId));
        assert.equal((await call('GET', path(`/${bucket.id}`), 'alice')).status, 404);
        assert.equal((await call('DELETE', path(`/${bucket.id}`), 'alice')).status, 404);
        assert.deepEqual(await (await call('GET', path(), 'alice')).json(), []);
        assert.equal((await heldBy(projectId))?.buckets, 0, 'no longer counted in the Project list');
        assert.equal((await call('POST', path(), 'alice', { name: 'shop-assets' })).status, 409);
    });

    test('deleting the Project deletes its Buckets with it', async () => {
        assert.equal((await call('POST', path(), 'alice', { name: 'shop-media' })).status, 201);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}`, 'alice')).status, 202);
        const live = await db.pool.query('select 1 from buckets where project_id = $1 and deleted_at is null', [projectId]);
        assert.equal(live.rowCount, 0);
        assert.equal((await call('POST', path(), 'alice', { name: 'shop-late' })).status, 404);
        await assert.rejects(
            db.pool.query(`insert into buckets (project_id, name, garage_bucket_id, access_key_id) values ($1, 'sneaky', 'b', 'GK')`, [projectId]),
            /is deleted/,
        );
    });
});

describe('Routing', () => {
    let projectId: string;
    let domain: Domain;
    let site: BucketDetails;
    let docs: BucketDetails;
    const routes = (suffix = '') => `/v1/projects/${projectId}/domains/${domain.id}/routes${suffix}`;
    const newBucket = async (name: string) =>
        (await (await call('POST', `/v1/projects/${projectId}/buckets`, 'alice', { name })).json()) as BucketDetails;
    const garageId = (bucket: BucketDetails) => storage.buckets.get(bucket.name)?.bucketId ?? '';

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'site' });
        projectId = ((await response.json()) as Project).id;
        site = await newBucket('alice-site');
        docs = await newBucket('alice-docs');
    });

    test('a new Project has its default Domain, <name>-<random> under the customer domain', async () => {
        const domains = (await (await call('GET', `/v1/projects/${projectId}/domains`, 'alice')).json()) as Domain[];
        assert.equal(domains.length, 1);
        domain = domains[0] as Domain;
        assert.equal(domain.kind, 'default');
        assert.match(domain.hostname, /^site-[a-z0-9]{8}\.openupstream\.test$/);
        assert.equal((await call('GET', `/v1/projects/${projectId}/domains`, 'bob')).status, 404);
    });

    test('a Route serves a Bucket at a path prefix; Garage serves it as a website, with SPA fallback if asked', async () => {
        const response = await call('POST', routes(), 'alice', { pathPrefix: '/', bucketId: site.id, spaFallback: true });
        assert.equal(response.status, 201);
        const route = (await response.json()) as Route;
        assert.deepEqual(route.target, { kind: 'bucket', bucketId: site.id, spaFallback: true });
        assert.equal(storage.websites.get(garageId(site)), true);
        assert.equal((await call('POST', routes(), 'alice', { pathPrefix: '/docs', bucketId: docs.id })).status, 201);
        assert.equal(storage.websites.get(garageId(docs)), false);
        const listed = (await (await call('GET', routes(), 'alice')).json()) as Route[];
        assert.deepEqual(listed.map((r) => r.pathPrefix), ['/docs', '/']);
    });

    test('the Routes operator sees the Domain with its Routes, longest prefix first', async () => {
        const routing = (await listDomainRoutings(db.pool)).find((d) => d.domainId === domain.id);
        assert.deepEqual(routing, {
            projectId,
            projectName: 'site',
            domainId: domain.id,
            hostname: domain.hostname,
            kind: 'default',
            routes: [
                { id: routing?.routes[0]?.id, pathPrefix: '/docs', kind: 'bucket', bucketId: docs.id, bucketName: 'alice-docs', spaFallback: false },
                { id: routing?.routes[1]?.id, pathPrefix: '/', kind: 'bucket', bucketId: site.id, bucketName: 'alice-site', spaFallback: true },
            ],
        });
    });

    test('input is checked: prefixes, duplicates, the Bucket, SPA fallback per Bucket', async () => {
        const post = (body: unknown) => call('POST', routes(), 'alice', body);
        for (const pathPrefix of ['', 'docs', '/docs/', '/a b', '//x']) {
            assert.equal((await post({ pathPrefix, bucketId: site.id })).status, 400, pathPrefix);
        }
        assert.equal((await post({ pathPrefix: '/docs', bucketId: site.id, spaFallback: true })).status, 409);
        const conflict = await post({ pathPrefix: '/app', bucketId: site.id, spaFallback: false });
        assert.equal(conflict.status, 409);
        assert.match(((await conflict.json()) as { error: string }).error, /spaFallback true/);
        const theirs = (await (await call('POST', '/v1/projects', 'bob', { accountId: accountB, name: 'bobs' })).json()) as Project;
        const theirBucket = (await (await call('POST', `/v1/projects/${theirs.id}/buckets`, 'bob', { name: 'bob-site' })).json()) as BucketDetails;
        assert.equal((await post({ pathPrefix: '/bob', bucketId: theirBucket.id })).status, 400);
        assert.equal((await call('POST', routes(), 'bob', { pathPrefix: '/x', bucketId: site.id })).status, 404);
    });

    test('Garage down: 503 and no Route', async () => {
        storage.down = true;
        assert.equal((await call('POST', routes(), 'alice', { pathPrefix: '/later', bucketId: docs.id })).status, 503);
        storage.down = false;
        const listed = (await (await call('GET', routes(), 'alice')).json()) as Route[];
        assert.ok(!listed.some((r) => r.pathPrefix === '/later'));
    });

    test('a routed Bucket cannot be deleted; deleting its last Route stops Garage serving it', async () => {
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/buckets/${docs.id}`, 'alice')).status, 409);
        const docsRoute = ((await (await call('GET', routes(), 'alice')).json()) as Route[]).find((r) => r.pathPrefix === '/docs');
        assert.equal((await call('DELETE', routes(`/${docsRoute?.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', routes(`/${docsRoute?.id}`), 'alice')).status, 204);
        assert.equal((await call('DELETE', routes(`/${docsRoute?.id}`), 'alice')).status, 404);
        assert.equal(storage.websites.has(garageId(docs)), false);
        assert.equal(storage.websites.get(garageId(site)), true);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/buckets/${docs.id}`, 'alice')).status, 202);
    });

    test('deleting the Project removes its Domains and Routes at once', async () => {
        assert.equal((await call('DELETE', `/v1/projects/${projectId}`, 'alice')).status, 202);
        assert.ok(!(await listDomainRoutings(db.pool)).some((d) => d.domainId === domain.id));
        assert.equal((await db.pool.query('select 1 from domains where project_id = $1', [projectId])).rowCount, 0);
    });

    test('Projects from before default Domains get one at startup', async () => {
        const { rows } = await db.pool.query<{ id: string }>(
            `insert into projects (account_id, name) values ($1, 'older') returning id`,
            [accountA],
        );
        assert.ok((await ensureDefaultDomains(db.pool, 'openupstream.test')) >= 1);
        assert.equal(await ensureDefaultDomains(db.pool, 'openupstream.test'), 0);
        const domains = (await (await call('GET', `/v1/projects/${rows[0]?.id}/domains`, 'alice')).json()) as Domain[];
        assert.match(domains[0]?.hostname ?? '', /^older-[a-z0-9]{8}\.openupstream\.test$/);
    });
});

describe('Custom domains', () => {
    let projectId: string;
    let otherProjectId: string;
    let site: BucketDetails;
    const domains = (pid: string, suffix = '') => `/v1/projects/${pid}/domains${suffix}`;
    const claim = async (pid: string, hostname: string, subject = 'alice') => call('POST', domains(pid), subject, { hostname });
    const pending = (domain: Domain) => {
        assert.ok(domain.kind === 'custom' && domain.verification.state === 'pending');
        return domain.verification.txtRecord;
    };

    before(async () => {
        projectId = ((await (await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'shop' })).json()) as Project).id;
        otherProjectId = ((await (await call('POST', '/v1/projects', 'bob', { accountId: accountB, name: 'squat' })).json()) as Project).id;
        site = (await (await call('POST', `/v1/projects/${projectId}/buckets`, 'alice', { name: 'alice-shop' })).json()) as BucketDetails;
    });

    test('a claim is pending, with the TXT record that proves it; hostnames are normalized and checked', async () => {
        const response = await claim(projectId, 'WWW.Shop.Example.');
        assert.equal(response.status, 201);
        const domain = (await response.json()) as Domain;
        assert.equal(domain.hostname, 'www.shop.example');
        const record = pending(domain);
        assert.equal(record.name, '_openupstream.www.shop.example');
        assert.ok(record.value.length >= 32);
        assert.equal(response.headers.get('location'), domains(projectId, `/${domain.id}`));
        for (const hostname of ['localhost', 'a..example', '-a.example', 'a_b.example', `${'a'.repeat(64)}.example`, 'shop.example/x']) {
            assert.equal((await claim(projectId, hostname)).status, 400, hostname);
        }
        for (const hostname of ['openupstream.test', 'x.openupstream.test', 'api.platform.test']) {
            assert.equal((await claim(projectId, hostname)).status, 400, hostname);
        }
        assert.equal((await claim(projectId, 'www.shop.example')).status, 409);
        assert.equal((await claim(projectId, 'www.shop.example', 'bob')).status, 404);
    });

    test('verifying looks the TXT record up now; the first claim verified gets the hostname', async () => {
        const [mine] = ((await (await call('GET', domains(projectId), 'alice')).json()) as Domain[]).filter((d) => d.kind === 'custom');
        assert.ok(mine !== undefined);
        // Another Account claims it too: a pending claim reserves nothing.
        const theirs = (await (await claim(otherProjectId, 'www.shop.example', 'bob')).json()) as Domain;
        const verify = (pid: string, id: string, subject = 'alice') => call('POST', domains(pid, `/${id}/verify`), subject);

        const missing = await verify(projectId, mine.id);
        assert.equal(missing.status, 409);
        assert.deepEqual(((await missing.json()) as { found: string[] }).found, []);
        dnsDown = true;
        assert.equal((await verify(projectId, mine.id)).status, 503);
        dnsDown = false;

        txt.set(pending(mine).name, ['v=spf1 -all', pending(mine).value]);
        const verified = await verify(projectId, mine.id);
        assert.equal(verified.status, 200);
        const domain = (await verified.json()) as Domain;
        assert.ok(domain.kind === 'custom' && domain.verification.state === 'verified');
        // Once verified it stays so, whatever DNS says later.
        txt.delete(pending(mine).name);
        assert.equal((await verify(projectId, mine.id)).status, 200);

        // Bob cannot verify his claim even with his token published, nor claim the hostname anew.
        txt.set(pending(theirs).name, [pending(theirs).value]);
        assert.equal((await verify(otherProjectId, theirs.id, 'bob')).status, 409);
        assert.equal((await claim(otherProjectId, 'shop.example', 'bob')).status, 201);
        assert.equal((await claim(otherProjectId, 'www.shop.example', 'bob')).status, 409);
        assert.equal((await verify(projectId, theirs.id)).status, 404);
    });

    test('a verified custom domain is routed like the default one, with its own kind', async () => {
        const [mine] = ((await (await call('GET', domains(projectId), 'alice')).json()) as Domain[]).filter((d) => d.kind === 'custom');
        assert.ok(mine !== undefined);
        assert.equal((await call('POST', domains(projectId, `/${mine.id}/routes`), 'alice', { pathPrefix: '/', bucketId: site.id })).status, 201);
        const routing = (await listDomainRoutings(db.pool)).find((d) => d.domainId === mine.id);
        assert.equal(routing?.hostname, 'www.shop.example');
        assert.equal(routing?.kind, 'custom');
        // A pending claim is never routed.
        const [theirs] = ((await (await call('GET', domains(otherProjectId), 'bob')).json()) as Domain[]).filter((d) => d.kind === 'custom');
        assert.ok(!(await listDomainRoutings(db.pool)).some((d) => d.domainId === theirs?.id));
    });

    test('deleting a custom domain deletes its Routes and stops Garage serving a Bucket left without one; the default Domain stays', async () => {
        const all = (await (await call('GET', domains(projectId), 'alice')).json()) as Domain[];
        const mine = all.find((d) => d.kind === 'custom');
        const defaultDomain = all.find((d) => d.kind === 'default');
        assert.ok(mine !== undefined && defaultDomain !== undefined);
        assert.equal(storage.websites.has(storage.buckets.get('alice-shop')?.bucketId ?? ''), true);
        assert.equal((await call('DELETE', domains(projectId, `/${defaultDomain.id}`), 'alice')).status, 409);
        assert.equal((await call('DELETE', domains(projectId, `/${mine.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', domains(projectId, `/${mine.id}`), 'alice')).status, 204);
        assert.equal((await call('DELETE', domains(projectId, `/${mine.id}`), 'alice')).status, 404);
        assert.equal(storage.websites.has(storage.buckets.get('alice-shop')?.bucketId ?? ''), false);
        assert.equal((await db.pool.query('select 1 from routes where domain_id = $1', [mine.id])).rowCount, 0);
        // The hostname is free again: Bob's claim can be verified now.
        const [theirs] = ((await (await call('GET', domains(otherProjectId), 'bob')).json()) as Domain[]).filter(
            (d) => d.hostname === 'www.shop.example',
        );
        assert.equal((await call('POST', domains(otherProjectId, `/${theirs?.id}/verify`), 'bob')).status, 200);
    });
});

describe('Mail domains', () => {
    let projectId: string;
    const path = (rest = '') => `/v1/projects/${projectId}/mail/domains${rest}`;
    const mailDomain = async (response: Response) => (await response.json()) as MailDomain;

    before(async () => {
        projectId = ((await (await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'mail-tests' })).json()) as Project).id;
    });

    test('created pending with the records to set; the domain is normalized and checked', async () => {
        const response = await call('POST', path(), 'alice', { domain: 'Letters.Example.', bounceLabel: 'returns' });
        assert.equal(response.status, 201);
        const mail = await mailDomain(response);
        assert.equal(response.headers.get('location'), path(`/${mail.id}`));
        assert.equal(mail.domain, 'letters.example');
        assert.deepEqual(mail.verification, { state: 'pending', lostAt: null });
        assert.deepEqual(
            mail.records.map((record) => [record.name, record.value, record.state]),
            [
                ['oup1._domainkey.letters.example', `${mail.id}.oup1.dkim.mailhost.test`, 'unchecked'],
                ['oup2._domainkey.letters.example', `${mail.id}.oup2.dkim.mailhost.test`, 'unchecked'],
                ['returns.letters.example', 'bounce.mailhost.test', 'unchecked'],
                ['_dmarc.letters.example', 'v=DMARC1; p=none', 'unchecked'],
            ],
        );
        assert.deepEqual(await (await call('GET', path(), 'alice')).json(), [mail]);
        assert.deepEqual(await (await call('GET', path(`/${mail.id}`), 'alice')).json(), mail);
        for (const domain of ['localhost', 'a_b.example', 'x.openupstream.test', 'platform.test', 'bounce.mailhost.test', `${`${'a'.repeat(60)}.`.repeat(4)}example`]) {
            assert.equal((await call('POST', path(), 'alice', { domain })).status, 400, domain);
        }
        assert.equal((await call('POST', path(), 'alice', { domain: 'b.example', bounceLabel: 'a.b' })).status, 400);
        assert.equal((await call('POST', path(), 'alice', { domain: 'letters.example' })).status, 409);
    });

    test('verify looks the records up now and answers what it found', async () => {
        const [mail] = (await (await call('GET', path(), 'alice')).json()) as [MailDomain];
        const verify = () => call('POST', path(`/${mail.id}/verify`), 'alice');
        const missing = await verify();
        assert.equal(missing.status, 200);
        assert.deepEqual((await mailDomain(missing)).records.map((record) => record.state), ['missing', 'missing', 'missing', 'missing']);
        for (const record of mail.records.filter((candidate) => candidate.required)) {
            cnames.set(record.name, [record.value]);
        }
        dnsDown = true;
        assert.equal((await verify()).status, 503);
        dnsDown = false;
        const verified = await mailDomain(await verify());
        assert.equal(verified.verification.state, 'verified');
        assert.notEqual(verified.checkedAt, null);
    });

    test("only the Project's Account reaches them; deleting is for good", async () => {
        const [mail] = (await (await call('GET', path(), 'alice')).json()) as [MailDomain];
        assert.equal((await call('GET', path(), 'bob')).status, 404);
        assert.equal((await call('POST', path(`/${mail.id}/verify`), 'bob')).status, 404);
        assert.equal((await call('DELETE', path(`/${mail.id}`), 'bob')).status, 404);
        assert.equal((await call('GET', path('/nope'), 'alice')).status, 404);
        assert.equal((await call('DELETE', path(`/${mail.id}`), 'alice')).status, 204);
        assert.equal((await call('DELETE', path(`/${mail.id}`), 'alice')).status, 404);
    });

    test('an installation without Mail answers 503', async () => {
        const { mail: _, ...withoutMail } = apiDeps;
        const plain = createApi(withoutMail);
        const headers = { authorization: `Bearer ${await token('alice')}` };
        assert.equal((await plain.request(path(), { headers })).status, 503);
        assert.equal((await plain.request(path(), { method: 'POST', headers, body: '{"domain":"c.example"}' })).status, 503);
    });

    test('a Message is sent from a verified Mail domain by who may write, within its size', async () => {
        await ensureDkimKeys(db.pool, domainDeps.kek);
        const messages = `/v1/projects/${projectId}/mail/messages`;
        const message = { from: 'hi@sending.example', to: ['ada@a.example'], subject: 'Hi', text: 'Hello' };
        const mail = await mailDomain(await call('POST', path(), 'alice', { domain: 'sending.example' }));
        assert.equal((await call('POST', messages, 'alice', message)).status, 403, 'not verified');
        for (const record of mail.records.filter((candidate) => candidate.required)) {
            cnames.set(record.name, [record.value]);
        }
        await call('POST', path(`/${mail.id}/verify`), 'alice');
        const sent = await call('POST', messages, 'alice', message);
        assert.equal(sent.status, 202);
        assert.match(((await sent.json()) as { id: string }).id, /^[0-9a-f-]{36}$/);
        assert.equal((await call('POST', messages, 'bob', message)).status, 404);
        assert.equal((await call('POST', messages, 'alice', { ...message, to: [] })).status, 400);
        assert.equal((await call('POST', messages, 'alice', { ...message, text: 'x'.repeat(13 * 1024 * 1024) })).status, 413);
        assert.equal((await call('POST', messages, 'alice', message)).status, 202, 'room for the next one');

        const holder = '99999999-9999-4999-8999-999999999999';
        assert.equal((await call('PUT', path(`/${mail.id}/grants/${holder}`), 'alice')).status, 404);
        const service = await db.pool.query<{ id: string }>(
            `insert into services (project_id, name, image, image_digest, replicas, memory_mb, cpu_millicores, port) values ($1, 'mailer', 'nginx:1', $2, 1, 256, 250, 8080) returning id`,
            [projectId, `sha256:${'a'.repeat(64)}`],
        );
        const grant = path(`/${mail.id}/grants/${service.rows[0]?.id}`);
        assert.equal((await call('PUT', grant, 'bob')).status, 404);
        assert.deepEqual((await mailDomain(await call('PUT', grant, 'alice'))).grants?.map((one) => one.name), ['mailer']);
        assert.equal((await call('DELETE', grant, 'bob')).status, 404);
        assert.equal((await call('DELETE', grant, 'alice')).status, 204);
        assert.equal((await call('DELETE', grant, 'alice')).status, 404);
    });

    test('what became of Messages is listed, and a suppressed address is not sent to until it is taken off', async () => {
        const mailPath = (rest: string) => `/v1/projects/${projectId}/mail/${rest}`;
        const message = { from: 'hi@sending.example', to: ['ada@a.example', 'Gone@a.example'], subject: 'Hi', text: 'Hello' };
        await db.pool.query(`insert into mail_suppressions (project_id, address, reason) values ($1, 'gone@a.example', 'bounced')`, [projectId]);
        const sent = await call('POST', mailPath('messages'), 'alice', message);
        const { id, suppressed } = (await sent.json()) as { id: string; suppressed?: string[] };
        assert.deepEqual([sent.status, suppressed], [202, ['Gone@a.example']]);
        const events = (await (await call('GET', mailPath(`events?message=${id}&type=accepted&limit=5`), 'alice')).json()) as MailEvent[];
        assert.deepEqual(events.map((event) => [event.messageId, event.recipient, event.type]), [[id, 'ada@a.example', 'accepted']]);
        assert.deepEqual(await (await call('GET', mailPath(`events?before=${events[0]?.id}&message=${id}`), 'alice')).json(), []);
        for (const query of ['limit=0', 'limit=1001', 'before=x', 'type=lost', 'message=1']) {
            assert.equal((await call('GET', mailPath(`events?${query}`), 'alice')).status, 400, query);
        }
        assert.equal((await call('GET', mailPath('events'), 'bob')).status, 404);

        const onlyGone = { ...message, to: 'gone@a.example' };
        assert.equal((await call('POST', mailPath('messages'), 'alice', onlyGone)).status, 422);
        const listed = (await (await call('GET', mailPath('suppressions?address=GONE@a.example'), 'alice')).json()) as MailSuppression[];
        assert.deepEqual(listed.map((entry) => [entry.address, entry.reason]), [['gone@a.example', 'bounced']]);
        assert.equal((await call('GET', mailPath('suppressions'), 'bob')).status, 404);
        const entry = mailPath(`suppressions/${encodeURIComponent('gone@a.example')}`);
        assert.equal((await call('DELETE', entry, 'bob')).status, 404);
        assert.equal((await call('DELETE', entry, 'alice')).status, 204);
        assert.equal((await call('DELETE', entry, 'alice')).status, 404);
        assert.equal((await call('POST', mailPath('messages'), 'alice', onlyGone)).status, 202);
    });

    test('a webhook shows its secret when it is made or replaced, and never again', async () => {
        const webhook = `/v1/projects/${projectId}/mail/webhook`;
        const url = 'https://shop.example/hooks';
        assert.equal((await call('GET', webhook, 'alice')).status, 404);
        assert.equal((await call('POST', `${webhook}/secret`, 'alice')).status, 404);
        for (const wrong of ['http://shop.example/', 'ftp://shop.example', 'shop.example', 'https://a:b@shop.example/', `https://shop.example/${'x'.repeat(2000)}`]) {
            assert.equal((await call('PUT', webhook, 'alice', { url: wrong })).status, 400, wrong);
        }
        assert.equal((await call('PUT', webhook, 'bob', { url })).status, 404);
        const made = await call('PUT', webhook, 'alice', { url });
        const { secret, ...rest } = (await made.json()) as MailWebhook;
        assert.equal(made.status, 201);
        assert.match(secret ?? '', /^whsec_[A-Za-z0-9+/]{43}=$/);
        assert.deepEqual(await (await call('GET', webhook, 'alice')).json(), rest);
        const moved = await call('PUT', webhook, 'alice', { url: `${url}/2` });
        assert.deepEqual([moved.status, await moved.json()], [200, { ...rest, url: `${url}/2` }]);
        assert.equal((await call('POST', `${webhook}/secret`, 'bob')).status, 404);
        const rotated = (await (await call('POST', `${webhook}/secret`, 'alice')).json()) as MailWebhook;
        assert.ok(rotated.secret !== undefined && rotated.secret !== secret);
        assert.equal((await call('DELETE', webhook, 'bob')).status, 404);
        assert.equal((await call('DELETE', webhook, 'alice')).status, 204);
        assert.equal((await call('GET', webhook, 'alice')).status, 404);
    });

    test("a Project shows its Account's limit and pause, which only an admin changes", async () => {
        const sending = `/v1/projects/${projectId}/mail/sending`;
        const message = { from: 'hi@sending.example', to: 'ada@a.example', subject: 'Hi', text: 'Hello' };
        const admin = await token('alice', { roles: ['admin'] });
        const asAdmin = (method: string, path: string, input?: unknown) =>
            api.request(path, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
        const before = (await (await call('GET', sending, 'alice')).json()) as MailSending;
        assert.deepEqual([before.probation, before.sendLimit, before.paused], [true, 200, null]);
        assert.ok(before.acceptedLast24h > 0);
        assert.equal((await call('GET', sending, 'bob')).status, 404);

        const change = `/v1/admin/accounts/${accountA}/mail`;
        assert.equal((await call('GET', '/v1/admin/mail/accounts', 'alice')).status, 403);
        assert.equal((await call('PUT', change, 'alice', { paused: false })).status, 403);
        for (const wrong of [{}, { sendLimit: -1 }, { paused: 'no' }, { pool: 'other' }, { limit: 5 }]) {
            assert.equal((await asAdmin('PUT', change, wrong)).status, 400, JSON.stringify(wrong));
        }
        assert.equal((await asAdmin('PUT', '/v1/admin/accounts/none/mail', { paused: true })).status, 404);
        assert.equal((await asAdmin('PUT', change, { paused: true })).status, 200);
        assert.equal((await call('POST', `/v1/projects/${projectId}/mail/messages`, 'alice', message)).status, 403);
        const [listed] = (await (await asAdmin('GET', '/v1/admin/mail/accounts')).json()) as MailAccount[];
        assert.deepEqual([listed?.accountId, listed?.paused?.reason], [accountA, 'admin']);
        assert.equal((await asAdmin('PUT', change, { paused: false, sendLimit: before.acceptedLast24h })).status, 200);
        assert.equal((await call('POST', `/v1/projects/${projectId}/mail/messages`, 'alice', message)).status, 429);
        assert.equal((await asAdmin('PUT', change, { sendLimit: null })).status, 200);
        assert.equal((await call('POST', `/v1/projects/${projectId}/mail/messages`, 'alice', message)).status, 202);
    });

    test("the installation's records are the admins'", async () => {
        await ensureDkimKeys(db.pool, domainDeps.kek);
        assert.equal((await call('GET', '/v1/admin/mail', 'alice')).status, 403);
        const response = await api.request('/v1/admin/mail', { headers: { authorization: `Bearer ${await token('alice', { roles: ['admin'] })}` } });
        assert.equal(response.status, 200);
        const report = (await response.json()) as MailHostReport;
        assert.deepEqual(report.records.map((record) => [record.name, record.state]), [
            ['*.oup1.dkim.mailhost.test', 'missing'],
            ['*.oup2.dkim.mailhost.test', 'missing'],
        ]);
        assert.match(report.records[0]?.value ?? '', /^v=DKIM1; k=rsa; p=MIIB[A-Za-z0-9+/=]+$/);
    });
});

describe('Keys', () => {
    let projectId: string;
    const path = (rest = '') => `/v1/projects/${projectId}/keys${rest}`;
    const key = async (response: Response) => (await response.json()) as Key;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'key-tests' });
        projectId = ((await response.json()) as Project).id;
    });

    test('created with POST: 201 with version 1 and no material; listed and read by id', async () => {
        const created = await call('POST', path(), 'alice', { name: 'site-passwords' });
        assert.equal(created.status, 201);
        const made = await key(created);
        assert.equal(created.headers.get('location'), path(`/${made.id}`));
        assert.deepEqual(Object.keys(made).sort(), ['createdAt', 'deletesAt', 'grants', 'id', 'name', 'projectId', 'rotatedAt', 'state', 'version']);
        assert.deepEqual({ name: made.name, version: made.version, state: made.state, deletesAt: made.deletesAt }, { name: 'site-passwords', version: 1, state: 'active', deletesAt: null });
        assert.deepEqual(await (await call('GET', path(), 'alice')).json(), [made]);
        assert.deepEqual(await (await call('GET', path(`/${made.id}`), 'alice')).json(), made);
    });

    test('a name that is no DNS label or missing: 400; a name in use: 409', async () => {
        assert.equal((await call('POST', path(), 'alice', { name: 'Site_Passwords' })).status, 400);
        assert.equal((await call('POST', path(), 'alice', {})).status, 400);
        assert.equal((await call('POST', path(), 'alice', { name: 'x', material: 'AAAA' })).status, 400);
        assert.equal((await call('POST', path(), 'alice', { name: 'site-passwords' })).status, 409);
    });

    test('rotate adds a version; delete marks it pending deletion, which refuses a rotation; restore brings it back', async () => {
        const made = await key(await call('POST', path(), 'alice', { name: 'rotating' }));
        const rotated = await call('POST', path(`/${made.id}/rotate`), 'alice');
        assert.equal(rotated.status, 200);
        assert.equal((await key(rotated)).version, 2);

        const deleted = await call('DELETE', path(`/${made.id}`), 'alice');
        assert.equal(deleted.status, 200);
        const pending = await key(deleted);
        assert.equal(pending.state, 'pending-deletion');
        assert.ok(pending.deletesAt !== null && Date.parse(pending.deletesAt) > Date.now() + 6 * 86_400_000);
        assert.equal((await key(await call('GET', path(`/${made.id}`), 'alice'))).state, 'pending-deletion');
        assert.equal((await call('POST', path(`/${made.id}/rotate`), 'alice')).status, 409);
        assert.equal((await call('POST', path(), 'alice', { name: 'rotating' })).status, 409, 'its name stays taken');

        const restored = await call('POST', path(`/${made.id}/restore`), 'alice');
        assert.equal(restored.status, 200);
        assert.deepEqual({ state: (await key(restored)).state, version: 2 }, { state: 'active', version: 2 });
        assert.equal((await call('POST', path(`/${made.id}/restore`), 'alice')).status, 409);

        // Past its 7 days a Key is gone for the API, also before the cleanup has erased it.
        assert.equal((await call('DELETE', path(`/${made.id}`), 'alice')).status, 200);
        await db.pool.query(`update keys set deleted_at = now() - interval '8 days' where id = $1`, [made.id]);
        assert.equal((await call('POST', path(`/${made.id}/restore`), 'alice')).status, 404);
    });

    test("another Account's Member, an unknown id and an id that is none: 404", async () => {
        const made = await key(await call('POST', path(), 'alice', { name: 'private' }));
        for (const [method, rest] of [['GET', ''], ['POST', '/rotate'], ['DELETE', ''], ['POST', '/restore']] as const) {
            assert.equal((await call(method, path(`/${made.id}${rest}`), 'bob')).status, 404, `${method} ${rest} as bob`);
            assert.equal((await call(method, path(`/00000000-0000-4000-8000-00000000ffff${rest}`), 'alice')).status, 404);
            assert.equal((await call(method, path(`/not-an-id${rest}`), 'alice')).status, 404);
        }
        assert.equal((await call('GET', path(), 'bob')).status, 404);
        assert.equal((await call('POST', path(), 'bob', { name: 'theirs' })).status, 404);
        assert.equal((await key(await call('GET', path(`/${made.id}`), 'alice'))).state, 'active');
    });

    test('a Service of the Project is granted a level, which a second PUT changes; DELETE takes it away', async () => {
        const made = await key(await call('POST', path(), 'alice', { name: 'granted' }));
        const inserted = await db.pool.query<{ id: string }>(
            `insert into services (project_id, name, image, image_digest, memory_mb, cpu_millicores, port)
             values ($1, 'api', 'ghcr.io/acme/api:v1', $2, 256, 250, 8080) returning id`,
            [projectId, `sha256:${'c'.repeat(64)}`],
        );
        const serviceId = inserted.rows[0]?.id ?? '';
        const grant = path(`/${made.id}/grants/${serviceId}`);
        const granted = await call('PUT', grant, 'alice', { access: 'encrypt' });
        assert.equal(granted.status, 200);
        assert.deepEqual((await key(granted)).grants.map(({ holder, name, access }) => ({ holder, name, access })), [{ holder: 'service', name: 'api', access: 'encrypt' }]);
        assert.equal((await key(await call('PUT', grant, 'alice', { access: 'both' }))).grants[0]?.access, 'both');
        assert.equal((await key(await call('GET', path(`/${made.id}`), 'alice'))).grants.length, 1);

        assert.equal((await call('PUT', grant, 'alice', { access: 'owner' })).status, 400);
        assert.equal((await call('PUT', grant, 'alice', {})).status, 400);
        assert.equal((await call('PUT', path(`/${made.id}/grants/00000000-0000-4000-8000-00000000ffff`), 'alice', { access: 'both' })).status, 404);
        assert.equal((await call('PUT', path(`/${made.id}/grants/not-an-id`), 'alice', { access: 'both' })).status, 404);
        assert.equal((await call('PUT', grant, 'bob', { access: 'both' })).status, 404);
        assert.equal((await call('DELETE', grant, 'bob')).status, 404);

        assert.equal((await call('DELETE', grant, 'alice')).status, 204);
        assert.equal((await call('DELETE', grant, 'alice')).status, 404);
        assert.deepEqual((await key(await call('GET', path(`/${made.id}`), 'alice'))).grants, []);

        // Nothing may use a Key pending deletion, so nothing is granted it.
        await call('DELETE', path(`/${made.id}`), 'alice');
        assert.equal((await call('PUT', grant, 'alice', { access: 'both' })).status, 409);
    });

    test("a Key's calls are listed newest first with a limit, for the Project's Members only", async () => {
        const made = await key(await call('POST', path(), 'alice', { name: 'logged' }));
        const holderId = '00000000-0000-4000-8000-0000000000aa';
        for (const user of ['1', '2', '3']) {
            await db.pool.query(
                `insert into key_calls (key_id, key_version, holder, holder_id, holder_name, operation, outcome, context) values ($1, 1, 'service', $2, 'api', 'encrypt', 'ok', $3)`,
                [made.id, holderId, JSON.stringify({ user })],
            );
        }
        const calls = path(`/${made.id}/calls`);
        const listed = (await (await call('GET', calls, 'alice')).json()) as KeyCall[];
        assert.deepEqual(listed.map((entry) => entry.context?.['user']), ['3', '2', '1']);
        assert.deepEqual(
            { holder: listed[0]?.holder, holderId: listed[0]?.holderId, holderName: listed[0]?.holderName, operation: listed[0]?.operation, outcome: listed[0]?.outcome, version: listed[0]?.version, calls: listed[0]?.calls },
            { holder: 'service', holderId, holderName: 'api', operation: 'encrypt', outcome: 'ok', version: 1, calls: 1 },
        );
        const page = (await (await call('GET', `${calls}?limit=1&before=${listed[0]?.id}`, 'alice')).json()) as KeyCall[];
        assert.deepEqual(page.map((entry) => entry.context?.['user']), ['2']);
        assert.equal((await call('GET', `${calls}?limit=0`, 'alice')).status, 400);
        assert.equal((await call('GET', `${calls}?limit=1001`, 'alice')).status, 400);
        assert.equal((await call('GET', `${calls}?before=x`, 'alice')).status, 400);
        assert.equal((await call('GET', calls, 'bob')).status, 404);
        assert.equal((await call('GET', path('/00000000-0000-4000-8000-00000000ffff/calls'), 'alice')).status, 404);
    });

    test('an Account with a Hold creates no Key', async () => {
        await placeHold(db.pool, accountA, 'payment-method');
        const refused = await call('POST', path(), 'alice', { name: 'held' });
        await liftHold(db.pool, accountA, 'payment-method');
        assert.equal(refused.status, 402);
    });
});

describe('Secrets', () => {
    let projectId: string;
    let reader: ServiceDetails;
    const path = (name = '') => `/v1/projects/${projectId}/secrets${name === '' ? '' : `/${name}`}`;
    /** The Kubernetes Secret of the Service that names the Secrets under test: what its containers get. */
    const latest = () => appliedSecrets.filter((secret) => secret.metadata.name === `svc-${reader.id}-env`).at(-1);
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** The API writes the Kubernetes Secret in the background: retries `check` for up to a second. */
    const eventually = async (check: () => void) => {
        for (let attempt = 0; ; attempt++) {
            const failed = (() => {
                try {
                    check();
                    return undefined;
                } catch (error) {
                    return error;
                }
            })();
            if (failed === undefined) {
                return;
            }
            if (attempt >= 50) {
                throw failed;
            }
            await pause(20);
        }
    };
    const decoded = (secret: SecretManifest | undefined) =>
        Object.fromEntries(Object.entries(secret?.data ?? {}).map(([name, value]) => [name, Buffer.from(value, 'base64').toString('utf8')]));
    const naming = async (names: string[]) => assert.equal((await call('PATCH', `/v1/projects/${projectId}/services/${reader.id}`, 'alice', { secrets: names })).status, 200);

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'secret-tests' });
        projectId = ((await response.json()) as Project).id;
        images.set('acme/reader:v1', `sha256:${'8'.repeat(64)}`);
        const created = await call('POST', `/v1/projects/${projectId}/services`, 'alice', { name: 'reader', image: 'ghcr.io/acme/reader:v1', memoryMb: 256, cpuMillicores: 250 });
        reader = (await created.json()) as ServiceDetails;
    });

    test('created with PUT; written into the Kubernetes Secret of a Service once it names it, and into no Secret of the whole Project', async () => {
        const created = await call('PUT', path('API_TOKEN'), 'alice', { value: 's3cr3t ✓' });
        assert.equal(created.status, 201);
        const secret = (await created.json()) as Secret;
        assert.equal(secret.name, 'API_TOKEN');
        assert.ok(!('value' in secret));
        await naming(['API_TOKEN']);
        await eventually(() => assert.deepEqual(decoded(latest()), { API_TOKEN: 's3cr3t ✓' }));
        assert.equal(latest()?.metadata.namespace, `project-${projectId}`);
        assert.ok(appliedSecrets.every((applied) => applied.metadata.name !== 'project-secrets'));
    });

    test('a second PUT replaces the value: 200, written at once; the list has names only', async () => {
        assert.equal((await call('PUT', path('API_TOKEN'), 'alice', { value: 'rotated' })).status, 200);
        assert.equal((await call('PUT', path('DATABASE_URL'), 'alice', { value: 'postgres://x' })).status, 201);
        await eventually(() => assert.deepEqual(decoded(latest()), { API_TOKEN: 'rotated' }));
        await naming(['API_TOKEN', 'DATABASE_URL']);
        await eventually(() => assert.deepEqual(decoded(latest()), { API_TOKEN: 'rotated', DATABASE_URL: 'postgres://x' }));
        const listed = (await (await call('GET', path(), 'alice')).json()) as Secret[];
        assert.deepEqual(listed.map((s) => s.name), ['API_TOKEN', 'DATABASE_URL']);
        assert.ok(listed.every((s) => !('value' in s)));
    });

    test('a name that is no environment variable name, or a value too large: 400', async () => {
        assert.equal((await call('PUT', path('1ABC'), 'alice', { value: 'x' })).status, 400);
        assert.equal((await call('PUT', path('A-B'), 'alice', { value: 'x' })).status, 400);
        assert.equal((await call('PUT', path('BIG'), 'alice', { value: 'x'.repeat(64 * 1024 + 1) })).status, 400);
        assert.equal((await call('PUT', path('NO_VALUE'), 'alice', {})).status, 400);
    });

    test('the values a Service names together are limited; a Project may hold more than one Service can name', async () => {
        const chunk = 'x'.repeat(64 * 1024);
        for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
            assert.equal((await call('PUT', path(`CHUNK_${n}`), 'alice', { value: chunk })).status, 201, 'no limit for the Project');
        }
        const chunks = (count: number) => Array.from({ length: count }, (_, n) => `CHUNK_${n + 1}`);
        const patch = (names: string[]) => call('PATCH', `/v1/projects/${projectId}/services/${reader.id}`, 'alice', { secrets: names });
        assert.equal((await patch(chunks(9))).status, 400, 'more than 512 KiB together');
        assert.equal((await patch(chunks(8))).status, 200);
        // A named value cannot grow past the limit either; one that nothing names can.
        assert.equal((await call('PUT', path('CHUNK_8'), 'alice', { value: `${chunk}x` })).status, 400);
        assert.equal((await call('PUT', path('CHUNK_9'), 'alice', { value: 'small' })).status, 200);
        assert.equal((await call('PUT', path('CHUNK_7'), 'alice', { value: 'small' })).status, 200);
        await naming(['API_TOKEN', 'DATABASE_URL']);
        for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
            assert.equal((await call('DELETE', path(`CHUNK_${n}`), 'alice')).status, 204);
        }
    });

    test('DELETE of a Secret nothing names: 204; an unknown name: 404', async () => {
        await naming(['API_TOKEN']);
        await eventually(() => assert.deepEqual(decoded(latest()), { API_TOKEN: 'rotated' }));
        assert.equal((await call('DELETE', path('DATABASE_URL'), 'alice')).status, 204);
        assert.equal((await call('DELETE', path('DATABASE_URL'), 'alice')).status, 404);
    });

    test('before the Project has a namespace the value is stored all the same', async () => {
        await pause(200); // the earlier tests' writes
        missingNamespaces.add(`project-${projectId}`);
        const before = appliedSecrets.length;
        assert.equal((await call('PUT', path('LATER'), 'alice', { value: 'v' })).status, 201);
        await pause(200);
        assert.equal(appliedSecrets.length, before);
        missingNamespaces.delete(`project-${projectId}`);
    });

    test('quick changes are written in order, so the last write has the newest value; one write waits for them all', async () => {
        const created = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'secret-order' });
        const orderProject = ((await created.json()) as Project).id;
        const order = `/v1/projects/${orderProject}/secrets/ORDER`;
        assert.equal((await call('PUT', order, 'alice', { value: 'zeroth' })).status, 201);
        const service = (await (
            await call('POST', `/v1/projects/${orderProject}/services`, 'alice', { name: 'reader', image: 'ghcr.io/acme/reader:v1', memoryMb: 256, cpuMillicores: 250, secrets: ['ORDER'] })
        ).json()) as ServiceDetails;
        const writes = () => appliedSecrets.filter((s) => s.metadata.name === `svc-${service.id}-env` && s.metadata.namespace === `project-${orderProject}`);
        const written = () => decoded(writes().at(-1));
        await eventually(() => assert.deepEqual(written(), { ORDER: 'zeroth' }));
        await pause(100);
        const settled = writes().length;
        let reached = () => {};
        let release = () => {};
        const blocked = new Promise<void>((resolve) => (reached = resolve));
        secretHold = { namespace: `project-${orderProject}`, reached, released: new Promise<void>((resolve) => (release = resolve)) };

        assert.equal((await call('PUT', order, 'alice', { value: 'first' })).status, 200);
        await blocked; // the first write has read 'first' and waits to land
        assert.equal((await call('PUT', order, 'alice', { value: 'second' })).status, 200);
        assert.equal((await call('PUT', order, 'alice', { value: 'third' })).status, 200);
        await pause(100);
        release();
        await eventually(() => assert.deepEqual(written(), { ORDER: 'third' }));
        await pause(100);
        assert.deepEqual(written(), { ORDER: 'third' });
        assert.equal(writes().length - settled, 2);
    });

    test("another Account's Project: 404; a read-only key lists but cannot write", async () => {
        assert.equal((await call('GET', path(), 'bob')).status, 404);
        assert.equal((await call('PUT', path('X'), 'bob', { value: 'v' })).status, 404);
        const read = { authorization: 'Bearer madauth_alice_read', 'content-type': 'application/json' };
        assert.equal((await api.request(path(), { headers: read })).status, 200);
        assert.equal((await api.request(path('X'), { method: 'PUT', headers: read, body: '{"value":"v"}' })).status, 403);
    });
});

describe('Services', () => {
    let projectId: string;
    let service: ServiceDetails;
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const path = (rest = '') => `/v1/projects/${projectId}/services${rest}`;
    const input = { name: 'api', image: 'ghcr.io/acme/api:v1', port: 8080, memoryMb: 256, cpuMillicores: 250 };

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'service-tests' });
        projectId = ((await response.json()) as Project).id;
        images.set('acme/api:v1', digest('1'));
        images.set('acme/private:v1', digest('2'));
        images.set('library/nginx:latest', digest('3'));
    });

    test('created with its tag pinned to the digest the registry has now; deploying', async () => {
        const response = await call('POST', path(), 'alice', input);
        assert.equal(response.status, 201);
        service = (await response.json()) as ServiceDetails;
        assert.equal(service.imageDigest, digest('1'));
        assert.equal(service.replicas, 1);
        assert.deepEqual(await heldBy(projectId), { databases: 0, services: 1, jobs: 0, buckets: 0 }, 'counted in the Project list');
        assert.equal(service.homeSite, null);
        assert.equal(service.registryAuth, false);
        assert.equal(service.state, 'deploying');
    });

    test('the rollout defaults to overlap, takes stopFirst, reaches the row and changes its spec only when not overlap (decision 161)', async () => {
        assert.equal(service.rollout, 'overlap');
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'recreate', rollout: 'recreate' })).status, 400);
        const created = await call('POST', path(), 'alice', { ...input, name: 'bot', rollout: 'stopFirst' });
        assert.equal(created.status, 201);
        const bot = (await created.json()) as ServiceDetails;
        assert.equal(bot.rollout, 'stopFirst');
        const rowOf = async (id: string) => (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === id);
        const before = await rowOf(bot.id);
        assert.equal(before?.service.rollout, 'stopFirst');
        const patched = await call('PATCH', path(`/${bot.id}`), 'alice', { rollout: 'overlap' });
        assert.equal(patched.status, 200);
        assert.equal(((await patched.json()) as ServiceDetails).rollout, 'overlap');
        const after = await rowOf(bot.id);
        assert.ok(before !== undefined && after !== undefined);
        assert.notEqual(serviceSpecVersion(after), serviceSpecVersion(before));
        assert.equal(serviceSpecVersion(after).includes('rollout'), false, 'overlap leaves the version as it was');
        assert.equal((await call('DELETE', path(`/${bot.id}`), 'alice')).status, 202);
    });

    test("a command and args replace the image's, reach the row, and null goes back to the image's (decision 239)", async () => {
        assert.deepEqual([service.command, service.args], [null, null]);
        for (const refused of [{ command: [] }, { command: 'run' }, { command: ['x'.repeat(9_000)], args: ['x'.repeat(9_000)] }]) {
            assert.equal((await call('POST', path(), 'alice', { ...input, name: 'refused', ...refused })).status, 400);
        }
        const created = await call('POST', path(), 'alice', { ...input, name: 'tunnel', command: ['cloudflared', 'tunnel'], args: ['run'] });
        assert.equal(created.status, 201);
        const tunnel = (await created.json()) as ServiceDetails;
        assert.deepEqual([tunnel.command, tunnel.args], [['cloudflared', 'tunnel'], ['run']]);
        const rowOf = async (id: string) => (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === id);
        const before = await rowOf(tunnel.id);
        assert.deepEqual([before?.service.command, before?.service.args], [['cloudflared', 'tunnel'], ['run']]);
        // The size counts what the change leaves as it is.
        assert.equal((await call('PATCH', path(`/${tunnel.id}`), 'alice', { args: ['x'.repeat(16 * 1024)] })).status, 400);
        const unrelated = (await (await call('PATCH', path(`/${tunnel.id}`), 'alice', { replicas: 2 })).json()) as ServiceDetails;
        assert.deepEqual(unrelated.command, ['cloudflared', 'tunnel'], 'left out: kept');
        const patched = await call('PATCH', path(`/${tunnel.id}`), 'alice', { command: null, args: null });
        assert.equal(patched.status, 200);
        const after = await rowOf(tunnel.id);
        assert.ok(before !== undefined && after !== undefined);
        assert.equal('command' in after.service || 'args' in after.service, false, "the image's own leaves the row and its version as they were");
        assert.notEqual(serviceSpecVersion(after), serviceSpecVersion(before));
        assert.equal((await call('DELETE', path(`/${tunnel.id}`), 'alice')).status, 202);
    });

    test('the CPU burst defaults to 2×, takes 1, 2 or 4, reaches the row and changes its spec only when not 2× (decision 198)', async () => {
        assert.equal(service.cpuBurst, 2);
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'burst3', cpuBurst: 3 })).status, 400);
        const created = await call('POST', path(), 'alice', { ...input, name: 'steady', cpuBurst: 1 });
        assert.equal(created.status, 201);
        const steady = (await created.json()) as ServiceDetails;
        assert.equal(steady.cpuBurst, 1);
        const rowOf = async (id: string) => (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === id);
        const before = await rowOf(steady.id);
        assert.equal(before?.service.cpuBurst, 1);
        const patched = await call('PATCH', path(`/${steady.id}`), 'alice', { cpuBurst: 4 });
        assert.equal(patched.status, 200);
        assert.equal(((await patched.json()) as ServiceDetails).cpuBurst, 4);
        const after = await rowOf(steady.id);
        assert.ok(before !== undefined && after !== undefined);
        assert.notEqual(serviceSpecVersion(after), serviceSpecVersion(before));
        assert.equal(serviceSpecVersion({ ...after, service: { ...after.service, cpuBurst: 2 } }).includes('burst'), false);
        assert.equal((await call('PATCH', path(`/${steady.id}`), 'alice', { cpuBurst: 0 })).status, 400);
        assert.equal((await call('DELETE', path(`/${steady.id}`), 'alice')).status, 202);
    });

    test("the state is read from the Deployment, and is deploying until it carries the row's current spec", async () => {
        const stateNow = async () => ((await (await call('GET', path(`/${service.id}`), 'alice')).json()) as ServiceDetails).state;
        const row = (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === service.id);
        assert.ok(row);
        const status = {
            replicas: 1,
            generation: 1,
            observedGeneration: 1,
            updatedReplicas: 1,
            availableReplicas: 1,
            allReplicas: 1,
            specVersion: serviceSpecVersion(row),
        };
        deployments.set(`svc-${service.id}`, status);
        assert.equal(await stateNow(), 'running');
        deployments.set(`svc-${service.id}`, { ...status, replicas: 2, updatedReplicas: 2, allReplicas: 2 });
        assert.equal(await stateNow(), 'degraded');
        // The new pod exists but is not available yet: the one available is the old pod, which is still there.
        deployments.set(`svc-${service.id}`, { ...status, allReplicas: 2 });
        assert.equal(await stateNow(), 'deploying');
        // A change the operator has not applied yet: the old Deployment is fully available, but not what was asked for.
        deployments.set(`svc-${service.id}`, { ...status, specVersion: 'an older spec' });
        assert.equal(await stateNow(), 'deploying');
        const listed = (await (await call('GET', path(), 'alice')).json()) as ServiceDetails[];
        assert.equal(listed.find((candidate) => candidate.id === service.id)?.state, 'deploying');
        deployments.delete(`svc-${service.id}`);
    });

    test('an image the registry does not have, or a malformed one: 400; a registry that is down: 503', async () => {
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'gone', image: 'ghcr.io/acme/api:v9' })).status, 400);
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'bad', image: 'ghcr.io/Acme/API' })).status, 400);
        registryDown = true;
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'down' })).status, 503);
        registryDown = false;
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'api' })).status, 409);
    });

    test('a private image needs registryAuth; it is stored sealed and never returned', async () => {
        const image = 'ghcr.io/acme/private:v1';
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'private', image })).status, 400);
        const created = await call('POST', path(), 'alice', {
            ...input,
            name: 'private',
            image,
            registryAuth: { username: 'ci', password: 'token' },
        });
        assert.equal(created.status, 201);
        const body = (await created.json()) as ServiceDetails & { password?: unknown };
        assert.equal(body.registryAuth, true);
        assert.equal(body.imageDigest, digest('2'));
        assert.ok(!JSON.stringify(body).includes('token'));
        const stored = await db.pool.query<{ registry_auth: Buffer }>('select registry_auth from services where id = $1', [body.id]);
        assert.ok(!stored.rows[0]?.registry_auth.toString('latin1').includes('token'));
    });

    test('a new image at another registry drops the stored credentials instead of sending them there', async () => {
        const created = (await (
            await call('POST', path(), 'alice', { ...input, name: 'moving', image: 'ghcr.io/acme/private:v1', registryAuth: { username: 'ci', password: 'token' } })
        ).json()) as ServiceDetails;
        const moved = await call('PATCH', path(`/${created.id}`), 'alice', { image: 'nginx' });
        assert.equal(moved.status, 200);
        const body = (await moved.json()) as ServiceDetails;
        assert.equal(body.registryAuth, false);
        assert.equal(body.imageDigest, digest('3'));
        assert.equal((await call('DELETE', path(`/${created.id}`), 'alice')).status, 202);
    });

    test('logs: the replicas\' last lines as NDJSON, found by the Service\'s label; checked like the Service', async () => {
        pods.set(`project-${projectId} openupstream.io/service-id=${service.id}`, [
            { name: 'svc-a', nodeName: 'node-1', containers: [{ name: 'app', state: 'running', restartCount: 0 }] },
        ]);
        podLogs.set('svc-a/app', ['2026-11-09T10:00:00Z one', '2026-11-09T10:00:01Z two', '2026-11-09T10:00:02Z three']);
        const response = await call('GET', path(`/${service.id}/logs?tail=2`), 'alice');
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /^application\/x-ndjson/);
        const entries = (await response.text())
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as LogEntry);
        assert.deepEqual(entries, [
            { pod: 'svc-a', site: 'hetzner-fsn1', time: '2026-11-09T10:00:01Z', line: 'two', previous: false },
            { pod: 'svc-a', site: 'hetzner-fsn1', time: '2026-11-09T10:00:02Z', line: 'three', previous: false },
        ]);
        assert.equal((await call('GET', path(`/${service.id}/logs`), 'bob')).status, 404);
        assert.equal((await call('GET', path(`/${service.id}/logs?tail=-1`), 'alice')).status, 400);
        assert.equal((await call('GET', path(`/${service.id}/logs?follow=yes`), 'alice')).status, 400);
        assert.equal((await call('GET', path(`/${service.id}/logs?tail=`), 'alice')).status, 400, 'an empty tail is not 0');
        assert.equal((await call('GET', path(`/${service.id}/logs?tail=10001`), 'alice')).status, 400);
        kubeDown = true;
        assert.equal((await call('GET', path(`/${service.id}/logs`), 'alice')).status, 503);
        kubeDown = false;
    });

    test('logs with follow: at most 10 at once per Account; one that ends frees its place', async () => {
        const followed = path(`/${service.id}/logs?follow=true`);
        const clients = Array.from({ length: 10 }, () => new AbortController());
        const open = await Promise.all(
            clients.map(async (client) =>
                api.request(followed, { headers: { authorization: `Bearer ${await token('alice')}` }, signal: client.signal }),
            ),
        );
        assert.deepEqual(
            open.map((response) => response.status),
            Array(10).fill(200),
        );
        const refused = await call('GET', followed, 'alice');
        assert.equal(refused.status, 429);
        assert.equal((await call('GET', path(`/${service.id}/logs`), 'alice')).status, 200, 'without follow there is no limit');
        clients.forEach((client) => client.abort());
        await Promise.all(open.map((response) => response.body?.cancel()));
        let again = await call('GET', followed, 'alice');
        for (let attempt = 0; attempt < 50 && again.status === 429; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            again = await call('GET', followed, 'alice');
        }
        assert.equal(again.status, 200);
        await again.body?.cancel();
    });

    test('logs with follow: ends once no pod is left to write', async () => {
        pods.set(`project-${projectId} openupstream.io/service-id=${service.id}`, []);
        const response = await call('GET', path(`/${service.id}/logs?follow=true`), 'alice');
        assert.equal(response.status, 200);
        assert.equal(await response.text(), '');
    });

    test('PATCH: a new tag is resolved again; replicas alone are not', async () => {
        images.set('acme/api:v2', digest('4'));
        const patched = await call('PATCH', path(`/${service.id}`), 'alice', { image: 'ghcr.io/acme/api:v2', replicas: 2 });
        assert.equal(patched.status, 200);
        const body = (await patched.json()) as ServiceDetails;
        assert.equal(body.imageDigest, digest('4'));
        assert.equal(body.replicas, 2);
        images.set('acme/api:v2', digest('5'));
        const scaled = (await (await call('PATCH', path(`/${service.id}`), 'alice', { replicas: 3 })).json()) as ServiceDetails;
        assert.equal(scaled.imageDigest, digest('4'));
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { replicas: 11 })).status, 400);
    });

    test('deploy resolves the same tag again and pins its new digest', async () => {
        const deployed = await call('POST', path(`/${service.id}/deploy`), 'alice');
        assert.equal(deployed.status, 200);
        const body = (await deployed.json()) as ServiceDetails;
        assert.equal(body.imageDigest, digest('5'));
        assert.ok(body.deployedAt > service.deployedAt);
    });

    test('the operators get the pinned image, the site and a version of the Secrets', async () => {
        const rows = (await listServiceRows(db.pool, 'hetzner-fsn1')).filter((row: ServiceRow) => row.project.id === projectId);
        const api = rows.find((row) => row.service.name === 'api');
        assert.equal(api?.pinnedImage, `ghcr.io/acme/api@${digest('5')}`);
        assert.equal(api?.site, 'hetzner-fsn1');
        const before = api?.envVersion;
        assert.equal((await call('PUT', `/v1/projects/${projectId}/secrets/TOKEN`, 'alice', { value: 'x' })).status, 201);
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { secrets: ['TOKEN'] })).status, 200);
        assert.equal((await call('PUT', `/v1/projects/${projectId}/secrets/TOKEN`, 'alice', { value: 'y' })).status, 200);
        // The version moves once the new values are in the cluster, which the API writes right after answering.
        const versionNow = async () => (await listServiceRows(db.pool, 'hetzner-fsn1')).find((row) => row.service.id === service.id)?.envVersion;
        for (let attempt = 0; attempt < 50 && (await versionNow()) === before; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.notEqual(await versionNow(), before);
    });

    test('a single replica runs where the Project\'s oldest Database is, unless homeSite says otherwise', async () => {
        assert.equal((await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', homeSite: 'ovh-lim', memoryMb: 256, storageGb: 1 })).status, 201);
        const site = async () => (await listServiceRows(db.pool, 'hetzner-fsn1')).find((row) => row.service.id === service.id)?.site;
        assert.equal(await site(), 'ovh-lim');
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { homeSite: 'hetzner-fsn1' })).status, 200);
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { homeSite: 'netcup-nbg' })).status, 400, 'not a compute Site');
        assert.equal(await site(), 'hetzner-fsn1');
    });

    test("the Service's row has the Databases it names, in its order, and no other (decision 173)", async () => {
        const created = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'events-db', memoryMb: 256, storageGb: 1 });
        const second = (await created.json()) as { id: string };
        const databases = async () => (await listServiceRows(db.pool, 'hetzner-fsn1')).find((row) => row.service.id === service.id)?.databases.map((d) => d.name);
        assert.deepEqual(await databases(), [], 'a Database of the Project that it does not name');
        const named = await call('PATCH', path(`/${service.id}`), 'alice', { databases: [{ name: 'events-db', access: 'owner' }, { name: 'main', access: 'owner' }] });
        assert.deepEqual(((await named.json()) as ServiceDetails).databases, [
            { name: 'events-db', access: 'owner' },
            { name: 'main', access: 'owner' },
        ]);
        assert.deepEqual(await databases(), ['events-db', 'main']);
        // A Database that a definition names cannot be deleted.
        const refused = await call('DELETE', `/v1/projects/${projectId}/databases/${second.id}`, 'alice');
        assert.equal(refused.status, 409);
        assert.deepEqual(((await refused.json()) as { usedBy: unknown }).usedBy, [{ kind: 'Service', name: 'api' }]);
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { databases: [{ name: 'main', access: 'owner' }] })).status, 200);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${second.id}`, 'alice')).status, 202);
        assert.deepEqual(await databases(), ['main']);
    });

    test('a Route sends a prefix to the Service, which cannot be deleted while it does', async () => {
        const [domain] = (await (await call('GET', `/v1/projects/${projectId}/domains`, 'alice')).json()) as Domain[];
        assert.ok(domain);
        const routes = `/v1/projects/${projectId}/domains/${domain.id}/routes`;
        const created = await call('POST', routes, 'alice', { pathPrefix: '/api', serviceId: service.id });
        assert.equal(created.status, 201);
        const route = (await created.json()) as Route;
        assert.deepEqual(route.target, { kind: 'service', serviceId: service.id });
        const routing = (await listDomainRoutings(db.pool)).find((d) => d.domainId === domain.id);
        assert.deepEqual(routing?.routes, [{ id: route.id, pathPrefix: '/api', kind: 'service', serviceId: service.id, port: 8080 }]);
        assert.equal((await call('POST', routes, 'alice', { pathPrefix: '/x', serviceId: service.id, spaFallback: true })).status, 400);
        assert.equal((await call('POST', routes, 'alice', { pathPrefix: '/x', serviceId: '00000000-0000-4000-8000-000000000099' })).status, 400);
        assert.equal((await call('DELETE', path(`/${service.id}`), 'alice')).status, 409);
        assert.equal((await call('PATCH', path(`/${service.id}`), 'alice', { port: null })).status, 409, 'a routed Service keeps its port');
        assert.equal((await call('DELETE', `${routes}/${route.id}`, 'alice')).status, 204);
    });

    test('a worker has no port, and no Route can serve it until it gets one', async () => {
        const { port: _port, ...withoutPort } = input;
        const created = await call('POST', path(), 'alice', { ...withoutPort, name: 'worker' });
        assert.equal(created.status, 201);
        const worker = (await created.json()) as ServiceDetails;
        assert.equal(worker.port, null);
        assert.equal(worker.privateUrl, null, 'no port, no private address (decision 233)');
        const [domain] = (await (await call('GET', `/v1/projects/${projectId}/domains`, 'alice')).json()) as Domain[];
        assert.ok(domain);
        const routes = `/v1/projects/${projectId}/domains/${domain.id}/routes`;
        assert.equal((await call('POST', routes, 'alice', { pathPrefix: '/jobs', serviceId: worker.id })).status, 409);
        const withPort = await call('PATCH', path(`/${worker.id}`), 'alice', { port: 9000 });
        assert.equal(withPort.status, 200);
        assert.equal(((await withPort.json()) as ServiceDetails).privateUrl, 'http://worker:9000', 'its name and port, inside the Project');
        const route = await call('POST', routes, 'alice', { pathPrefix: '/jobs', serviceId: worker.id });
        assert.equal(route.status, 201);
        assert.equal((await call('DELETE', `${routes}/${((await route.json()) as Route).id}`, 'alice')).status, 204);
        const removed = await call('PATCH', path(`/${worker.id}`), 'alice', { port: null });
        assert.equal(((await removed.json()) as ServiceDetails).port, null);
        assert.equal((await call('DELETE', path(`/${worker.id}`), 'alice')).status, 202);
    });

    test("a name the platform uses in a Project's namespace is refused: a Service's private name is a Kubernetes Service of its name (decision 233)", async () => {
        for (const name of ['garage-web', 'function-runner', 'database-tunnel', 'svc-api', 'db-main']) {
            const refused = await call('POST', path(), 'alice', { ...input, name });
            assert.equal(refused.status, 400, name);
            assert.match(JSON.stringify(await refused.json()), /the platform does not use itself/);
        }
    });

    test('a public Service has a hostname of its own with a Route / to it, none of the Project\'s Domains (decision 182)', async () => {
        const { port: _port, ...withoutPort } = input;
        assert.equal((await call('POST', path(), 'alice', { ...withoutPort, name: 'web', public: true })).status, 400, 'a worker cannot be public');
        assert.equal(service.publicHostname, null, 'private unless asked');
        const created = await call('POST', path(), 'alice', { ...input, name: 'web', public: true });
        assert.equal(created.status, 201);
        const web = (await created.json()) as ServiceDetails;
        assert.match(web.publicHostname ?? '', /^web-[a-z0-9]{8}\.openupstream\.test$/);
        assert.equal(((await (await call('GET', path(`/${web.id}`), 'alice')).json()) as ServiceDetails).publicHostname, web.publicHostname);
        const routingOf = async (hostname: string | null) => (await listDomainRoutings(db.pool)).find((d) => d.hostname === hostname);
        const routing = await routingOf(web.publicHostname);
        assert.equal(routing?.kind, 'service');
        assert.deepEqual(routing?.routes.map(({ id: _id, ...route }) => route), [{ pathPrefix: '/', kind: 'service', serviceId: web.id, port: 8080 }]);

        const domains = (await (await call('GET', `/v1/projects/${projectId}/domains`, 'alice')).json()) as Domain[];
        assert.ok(!domains.some((domain) => domain.hostname === web.publicHostname), "not listed among the Project's Domains");
        const own = routing?.domainId ?? '';
        assert.equal((await call('POST', `/v1/projects/${projectId}/domains/${own}/routes`, 'alice', { pathPrefix: '/x', serviceId: service.id })).status, 404);
        assert.equal((await call('GET', `/v1/projects/${projectId}/domains/${own}/routes`, 'alice')).status, 404);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/domains/${own}`, 'alice')).status, 404);

        assert.equal((await call('PATCH', path(`/${web.id}`), 'alice', { port: null })).status, 400, 'a public Service keeps its port');
        const deploys = async () => Number((await db.pool.query<{ n: string }>('select count(*) as n from service_deploys where service_id = $1', [web.id])).rows[0]?.n);
        const deploysBefore = await deploys();
        const privateNow = (await (await call('PATCH', path(`/${web.id}`), 'alice', { public: false })).json()) as ServiceDetails;
        assert.equal(privateNow.publicHostname, null);
        assert.equal(await routingOf(web.publicHostname), undefined);
        assert.equal(await deploys(), deploysBefore, 'not a deploy');
        const again = (await (await call('PATCH', path(`/${web.id}`), 'alice', { public: true })).json()) as ServiceDetails;
        assert.match(again.publicHostname ?? '', /^web-[a-z0-9]{8}\.openupstream\.test$/);
        assert.notEqual(again.publicHostname, web.publicHostname, 'a new hostname');
        assert.equal(((await (await call('PATCH', path(`/${web.id}`), 'alice', { public: true })).json()) as ServiceDetails).publicHostname, again.publicHostname, 'kept while public');

        const worker = (await (await call('PATCH', path(`/${web.id}`), 'alice', { public: false, port: null })).json()) as ServiceDetails;
        assert.deepEqual([worker.port, worker.publicHostname], [null, null], 'made private and a worker in one change');
        assert.equal((await call('PATCH', path(`/${web.id}`), 'alice', { public: true })).status, 400);
        const publicAgain = (await (await call('PATCH', path(`/${web.id}`), 'alice', { public: true, port: 8080 })).json()) as ServiceDetails;
        assert.ok(publicAgain.publicHostname !== null);

        assert.equal((await call('DELETE', path(`/${web.id}`), 'alice')).status, 202, 'its own Route does not keep it');
        assert.equal(await routingOf(publicAgain.publicHostname), undefined);
        assert.equal((await db.pool.query("select 1 from domains where kind = 'service' and hostname = $1", [publicAgain.publicHostname])).rowCount, 0);
    });

    test("another Account's Project: 404; deleted: 202, then gone", async () => {
        assert.equal((await call('GET', path(`/${service.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', path(`/${service.id}`), 'alice')).status, 202);
        assert.equal((await call('GET', path(`/${service.id}`), 'alice')).status, 404);
        assert.ok(!(await listServiceRows(db.pool, 'hetzner-fsn1')).some((row) => row.service.id === service.id));
    });
});

describe('Functions (decisions 159 and 216)', () => {
    let accountId: string;
    let projectId: string;
    let site: BucketDetails;
    let api2: ServiceDetails;
    let worker: ServiceDetails;
    let digest: string;
    const base = () => `/v1/projects/${projectId}`;
    const fns = (suffix = '') => `${base()}/functions${suffix}`;
    /** A component: the component model's preamble, then the given bytes. */
    const component = (rest: string) => Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]), Buffer.from(rest)]);
    const upload = async (bytes: Uint8Array, subject = 'fran', contentType = 'application/wasm', project = projectId) =>
        api.request(`/v1/projects/${project}/function-components`, {
            method: 'POST',
            headers: { authorization: `Bearer ${await token(subject)}`, 'content-type': contentType },
            body: new Uint8Array(bytes),
        });
    const garageId = (bucket: BucketDetails) => storage.buckets.get(bucket.name)?.bucketId ?? '';
    const create = (body: Record<string, unknown>, subject = 'fran') => call('POST', fns(), subject, { component: digest, ...body });
    const created = async (body: Record<string, unknown>) => {
        const response = await create(body);
        assert.equal(response.status, 201, await response.clone().text());
        return (await response.json()) as FunctionResource;
    };

    before(async () => {
        const accounts = await db.pool.query<{ id: string }>(`insert into accounts (name) values ('Fran GmbH') returning id`);
        accountId = accounts.rows[0]?.id ?? '';
        await db.pool.query(
            `insert into members (account_id, auth_subject, email, role) values
             ($1, 'fran', 'fran@fran.test', 'owner'), ($1, 'fdev', 'fdev@fran.test', 'developer'), ($1, 'fnone', 'fnone@fran.test', null)`,
            [accountId],
        );
        projectId = ((await (await call('POST', '/v1/projects', 'fran', { accountId, name: 'edge' })).json()) as Project).id;
        site = (await (await call('POST', `${base()}/buckets`, 'fran', { name: 'fran-site' })).json()) as BucketDetails;
        images.set('acme/api:1', `sha256:${'f'.repeat(64)}`);
        api2 = (await (await call('POST', `${base()}/services`, 'fran', { name: 'api', image: 'acme/api:1', port: 8080, memoryMb: 256, cpuMillicores: 250 })).json()) as ServiceDetails;
        worker = (await (await call('POST', `${base()}/services`, 'fran', { name: 'worker', image: 'acme/api:1', memoryMb: 256, cpuMillicores: 250 })).json()) as ServiceDetails;
    });

    test('a component is uploaded by its bytes and answered with its digest; the same bytes again find the same one', async () => {
        const bytes = component('site-router');
        const response = await upload(bytes, 'fdev');
        assert.equal(response.status, 201);
        const uploaded = (await response.json()) as FunctionComponent;
        digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        assert.deepEqual(uploaded, { digest, sizeBytes: bytes.length });
        assert.deepEqual(await (await upload(bytes)).json(), uploaded);
        const { rows } = await db.pool.query<{ n: number }>('select count(*)::int as n from function_components where project_id = $1', [projectId]);
        assert.equal(rows[0]?.n, 1);
    });

    test('only a WebAssembly component of at most 32 MiB, as application/wasm, by a Member with a role of this Account', async () => {
        const core = await upload(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01]));
        assert.equal(core.status, 400);
        assert.match(((await core.json()) as { error: string }).error, /core module.*component.*wasm32-wasip2/);
        assert.equal((await upload(Buffer.from('<html>not wasm</html>'))).status, 400);
        assert.equal((await upload(Buffer.alloc(0))).status, 400);
        assert.equal((await upload(component('x'), 'fran', 'application/octet-stream')).status, 415);
        const tooLarge = await upload(Buffer.concat([component(''), Buffer.alloc(FUNCTION_LIMITS.maxComponentBytes - 7)]));
        assert.equal(tooLarge.status, 413);
        assert.equal((await upload(component('x'), 'fnone')).status, 404, 'a Member without a role');
        assert.equal((await upload(component('x'), 'bob')).status, 404, 'another Account');
    });

    test('created with the runner defaults; listed and shown; a developer may create one, a Member without a role finds nothing', async () => {
        const response = await create({ name: 'router' }, 'fdev');
        assert.equal(response.status, 201);
        const fn = (await response.json()) as FunctionResource;
        assert.equal(response.headers.get('location'), fns(`/${fn.id}`));
        assert.deepEqual(
            { ...fn, id: '', createdAt: '', updatedAt: '' },
            {
                id: '',
                projectId,
                name: 'router',
                component: digest,
                sizeBytes: component('site-router').length,
                memoryMb: 64,
                cpuMs: 50,
                timeoutMs: 30000,
                concurrency: 10,
                origins: [],
                secrets: [],
                variables: {},
                createdAt: '',
                updatedAt: '',
            },
        );
        assert.deepEqual(await (await call('GET', fns(), 'fran')).json(), [fn]);
        assert.deepEqual(await (await call('GET', fns(`/${fn.id}`), 'fran')).json(), fn);
        for (const subject of ['fnone', 'bob']) {
            assert.equal((await call('GET', fns(), subject)).status, 404, subject);
            assert.equal((await call('GET', fns(`/${fn.id}`), subject)).status, 404, subject);
            assert.equal((await create({ name: 'theirs' }, subject)).status, 404, subject);
        }
        assert.equal((await call('DELETE', fns(`/${fn.id}`), 'fran')).status, 202);
        assert.equal((await call('GET', fns(`/${fn.id}`), 'fran')).status, 404);
    });

    test('input is checked: names, limits within the runner maxima, a component of this Project', async () => {
        assert.equal((await created({ name: 'taken' })).name, 'taken');
        assert.equal((await create({ name: 'taken' })).status, 409);
        for (const body of [{ name: 'Bad_Name' }, { name: 'ok', memoryMb: 513 }, { name: 'ok', cpuMs: 0 }, { name: 'ok', timeoutMs: 60001 }, { name: 'ok', concurrency: 0 }, { name: 'ok', concurrency: 101 }, { name: 'ok', concurrency: 2.5 }, { name: 'ok', component: 'sha256:xyz' }, { name: 'ok', extra: 1 }]) {
            assert.equal((await create(body)).status, 400, JSON.stringify(body));
        }
        const unknown = await create({ name: 'ok', component: `sha256:${'0'.repeat(64)}` });
        assert.equal(unknown.status, 400);
        assert.match(((await unknown.json()) as { error: string }).error, /no component/);
        // Another Project's component is not this one's.
        const theirs = ((await (await call('POST', '/v1/projects', 'fran', { accountId, name: 'other' })).json()) as Project).id;
        const theirDigest = ((await (await upload(component('theirs'), 'fran', 'application/wasm', theirs)).json()) as FunctionComponent).digest;
        assert.equal((await create({ name: 'ok', component: theirDigest })).status, 400);
        const max = await created({ name: 'biggest', memoryMb: 512, cpuMs: 60000, timeoutMs: 60000, concurrency: 100 });
        assert.deepEqual([max.memoryMb, max.cpuMs, max.timeoutMs, max.concurrency], [512, 60000, 60000, 100]);
        assert.equal((await created({ name: 'single', concurrency: 1 })).concurrency, 1);
    });

    test('origins: Buckets and Services of the Project by name; a Bucket origin is served as a website', async () => {
        assert.equal(storage.websites.has(garageId(site)), false);
        const fn = await created({ name: 'edge', origins: ['fran-site', 'api'] });
        assert.deepEqual(fn.origins, [
            { name: 'api', kind: 'service', id: api2.id },
            { name: 'fran-site', kind: 'bucket', id: site.id },
        ]);
        assert.equal(storage.websites.get(garageId(site)), false, 'without SPA fallback');
        const refused = async (origins: string[], status: number, pattern: RegExp) => {
            const response = await create({ name: 'refused', origins });
            assert.equal(response.status, status, origins.join());
            assert.match(((await response.json()) as { error?: string; issues?: unknown[] }).error ?? '', pattern);
        };
        await refused(['nowhere'], 400, /no Bucket or Service nowhere/);
        await refused(['worker'], 400, /has no port/);
        await refused(['api', 'api'], 400, /invalid request/);
        await refused(['Not.A.Label'], 400, /invalid request/);
    });

    test('Garage down: 503 and no Function', async () => {
        const docs = (await (await call('POST', `${base()}/buckets`, 'fran', { name: 'fran-docs' })).json()) as BucketDetails;
        storage.down = true;
        assert.equal((await create({ name: 'offline', origins: ['fran-docs'] })).status, 503);
        storage.down = false;
        assert.equal((await db.pool.query(`select 1 from functions where name = 'offline'`)).rowCount, 0);
        assert.equal(storage.websites.has(garageId(docs)), false);
        assert.equal((await call('DELETE', `${base()}/buckets/${docs.id}`, 'fran')).status, 202);
    });

    test('a Bucket or Service named as an origin is not deleted, and the Service keeps its port', async () => {
        const bucket = await call('DELETE', `${base()}/buckets/${site.id}`, 'fran');
        assert.equal(bucket.status, 409);
        assert.deepEqual(await bucket.json(), { error: 'Function edge names this Bucket as an origin; take it out of its origins first', functions: ['edge'] });
        const service = await call('DELETE', `${base()}/services/${api2.id}`, 'fran');
        assert.equal(service.status, 409);
        assert.match(((await service.json()) as { error: string }).error, /^Function edge names this Service as an origin/);
        const port = await call('PATCH', `${base()}/services/${api2.id}`, 'fran', { port: null });
        assert.equal(port.status, 409);
        assert.match(((await port.json()) as { error: string }).error, /keeps a port/);
    });

    test('changed: every field but the name; new origins replace the old, a Bucket no longer used stops being served', async () => {
        const edge = ((await (await call('GET', fns(), 'fran')).json()) as FunctionResource[]).find((fn) => fn.name === 'edge') as FunctionResource;
        const next = ((await (await upload(component('site-router v2'))).json()) as FunctionComponent).digest;
        const response = await call('PATCH', fns(`/${edge.id}`), 'fdev', { component: next, memoryMb: 128, cpuMs: 100, timeoutMs: 5000, concurrency: 25, origins: ['api'], variables: { MODE: 'live' } });
        assert.equal(response.status, 200);
        const changed = (await response.json()) as FunctionResource;
        assert.deepEqual(
            [changed.component, changed.memoryMb, changed.cpuMs, changed.timeoutMs, changed.concurrency, changed.origins, changed.variables],
            [next, 128, 100, 5000, 25, [{ name: 'api', kind: 'service', id: api2.id }], { MODE: 'live' }],
        );
        assert.ok(changed.updatedAt > edge.updatedAt);
        assert.equal(storage.websites.has(garageId(site)), false, 'no Route nor Function uses it any more');
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { name: 'renamed' })).status, 400);
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { concurrency: 101 })).status, 400);
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { concurrency: 0 })).status, 400);
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { origins: ['worker'] })).status, 400);
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { component: `sha256:${'0'.repeat(64)}` })).status, 400);
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fnone', { memoryMb: 1 })).status, 404);
        // A Bucket a Route serves keeps its website, and its SPA fallback, when a Function names it and lets it go again.
        const domain = ((await (await call('GET', `${base()}/domains`, 'fran')).json()) as Domain[])[0] as Domain;
        const route = (await (await call('POST', `${base()}/domains/${domain.id}/routes`, 'fran', { pathPrefix: '/', bucketId: site.id, spaFallback: true })).json()) as Route;
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { origins: ['fran-site'] })).status, 200);
        assert.equal(storage.websites.get(garageId(site)), true);
        assert.equal((await call('DELETE', `${base()}/domains/${domain.id}/routes/${route.id}`, 'fran')).status, 204);
        assert.equal(storage.websites.get(garageId(site)), true, 'the Function still uses it');
        assert.equal((await call('PATCH', fns(`/${edge.id}`), 'fran', { origins: [] })).status, 200);
        assert.equal(storage.websites.has(garageId(site)), false);
    });

    test('a Route targets a Function; a routed Function is not deleted; the Routes operator gets it apart from the others', async () => {
        const fn = await created({ name: 'routed', origins: ['fran-site'] });
        const domain = ((await (await call('GET', `${base()}/domains`, 'fran')).json()) as Domain[])[0] as Domain;
        const routes = `${base()}/domains/${domain.id}/routes`;
        assert.equal((await call('POST', routes, 'fran', { pathPrefix: '/x', functionId: '00000000-0000-4000-8000-000000000000' })).status, 400);
        const response = await call('POST', routes, 'fran', { pathPrefix: '/app', functionId: fn.id });
        assert.equal(response.status, 201);
        const route = (await response.json()) as Route;
        assert.deepEqual(route.target, { kind: 'function', functionId: fn.id });
        assert.deepEqual(((await (await call('GET', routes, 'fran')).json()) as Route[]).map((r) => r.target), [{ kind: 'function', functionId: fn.id }]);
        const routing = (await listDomainRoutings(db.pool)).find((d) => d.domainId === domain.id);
        assert.deepEqual(routing?.routes, []);
        assert.deepEqual(routing?.functionRoutes, [{ id: route.id, pathPrefix: '/app', kind: 'function', functionId: fn.id }]);
        const refused = await call('DELETE', fns(`/${fn.id}`), 'fran');
        assert.equal(refused.status, 409);
        assert.match(((await refused.json()) as { error: string }).error, /a Route serves this Function/);
        assert.equal((await call('DELETE', `${routes}/${route.id}`, 'fran')).status, 204);
        assert.equal(storage.websites.get(garageId(site)), false, 'still an origin');
        assert.equal((await call('DELETE', fns(`/${fn.id}`), 'fran')).status, 202);
        assert.equal(storage.websites.has(garageId(site)), false, 'its last user is gone');
        assert.equal((await call('DELETE', fns(`/${fn.id}`), 'fran')).status, 404);
    });

    test('Secrets and Variables as for a Service: checked, written into its own Kubernetes Secret, and a named Secret is not deleted', async () => {
        const refusal = async (body: Record<string, unknown>, status: number) => {
            const response = await create({ name: 'envy', ...body });
            assert.equal(response.status, status, JSON.stringify(body));
            return ((await response.json()) as { error: string }).error;
        };
        assert.match(await refusal({ secrets: ['MISSING'] }, 409), /no Secret MISSING/);
        assert.match(await refusal({ variables: { OUP_X: '1' } }, 400), /platform's/);
        assert.match(await refusal({ variables: { '1BAD': '1' } }, 400), /no environment variable name/);
        assert.equal((await call('PUT', `${base()}/secrets/TOKEN`, 'fran', { value: 's3cret' })).status, 201);
        assert.match(await refusal({ secrets: ['TOKEN'], variables: { TOKEN: 'x' } }, 400), /a Secret and a Variable/);
        const fn = await created({ name: 'envy', secrets: ['TOKEN'], variables: { MODE: 'test' } });
        assert.deepEqual([fn.secrets, fn.variables], [['TOKEN'], { MODE: 'test' }]);
        const synced = await syncProjectSecrets({ pool: db.pool, kube, kek: domainDeps.kek }, projectId);
        assert.ok(synced.ok);
        const written = appliedSecrets.filter((secret) => secret.metadata.name === functionEnvSecret(fn)).at(-1);
        assert.equal(written?.metadata.namespace, `project-${projectId}`);
        assert.deepEqual(written?.data, { TOKEN: Buffer.from('s3cret').toString('base64') });
        const row = (await listFunctionRows(db.pool)).find((r) => r.id === fn.id);
        assert.notEqual(row?.envVersion, '', 'recorded once the values were written');
        const secret = ((await (await call('GET', `${base()}/secrets`, 'fran')).json()) as Secret[]).find((s) => s.name === 'TOKEN');
        assert.deepEqual(secret?.usedBy, [{ kind: 'function', id: fn.id, name: 'envy' }]);
        const deleted = await call('DELETE', `${base()}/secrets/TOKEN`, 'fran');
        assert.equal(deleted.status, 409);
        assert.match(((await deleted.json()) as { error: string }).error, /^Function envy names this Secret/);
        // Naming none any more queues its Kubernetes Secret for removal.
        assert.equal((await call('PATCH', fns(`/${fn.id}`), 'fran', { secrets: [] })).status, 200);
        assert.equal((await db.pool.query('select 1 from env_secret_removals where name = $1', [functionEnvSecret(fn)])).rowCount, 1);
        assert.equal((await call('DELETE', `${base()}/secrets/TOKEN`, 'fran')).status, 204);
    });

    test('the Functions operator gets every Function of a live Project with what addresses its origins', async () => {
        const fn = await created({ name: 'operated', origins: ['api', 'fran-site'], variables: { A: '1' } });
        const rows = await listFunctionRows(db.pool);
        assert.ok(isFunctionRows(JSON.parse(JSON.stringify(rows))));
        const row = rows.find((r) => r.id === fn.id);
        assert.deepEqual(row, {
            id: fn.id,
            projectId,
            componentDigest: digest,
            memoryMb: 64,
            cpuMs: 50,
            timeoutMs: 30000,
            concurrency: 10,
            secrets: [],
            variables: { A: '1' },
            envVersion: '',
            origins: [
                { name: 'api', kind: 'service', serviceId: api2.id, port: 8080 },
                { name: 'fran-site', kind: 'bucket', bucketId: site.id, bucketName: 'fran-site' },
            ],
        });
    });

    test("the components port serves a component's bytes to the runner, and 404 for anything else", async () => {
        const app = createComponentsApp({ readComponent: (project, wanted) => readComponent(db.pool, project, wanted) });
        const served = await app.request(`/components/${projectId}/${digest}`);
        assert.equal(served.status, 200);
        assert.equal(served.headers.get('content-type'), 'application/wasm');
        assert.deepEqual(Buffer.from(await served.arrayBuffer()), component('site-router'));
        for (const path of [`/components/${projectId}/sha256:${'0'.repeat(64)}`, `/components/not-a-uuid/${digest}`, `/components/${projectId}/md5:x`, `/components/${accountA}/${digest}`, '/v1/health']) {
            assert.equal((await app.request(path)).status, 404, path);
        }
    });

    test('a component nobody names goes a day after its upload', async () => {
        const unused = ((await (await upload(component('never used'))).json()) as FunctionComponent).digest;
        assert.equal(await purgeUnusedComponents(db.pool), 0, 'too young');
        await db.pool.query(`update function_components set created_at = now() - interval '25 hours' where project_id = $1`, [projectId]);
        assert.ok((await purgeUnusedComponents(db.pool)) >= 1);
        assert.equal(await readComponent(db.pool, projectId, unused), undefined);
        assert.notEqual(await readComponent(db.pool, projectId, digest), undefined, 'Functions still run it');
    });

    test("logs: only this Function's lines of the shared runner's log, readable; never another Function's or the runner's own", async () => {
        const mine = await created({ name: 'logged' });
        const other = await created({ name: 'other' });
        pods.set('function-runner app.kubernetes.io/name=function-runner', [
            { name: 'function-runner-a', nodeName: 'node-1', containers: [{ name: 'runner', state: 'running', restartCount: 0 }] },
        ]);
        const line = (time: string, value: Record<string, unknown>) => `2026-12-01T10:00:0${time}Z ${JSON.stringify(value)}`;
        podLogs.set('function-runner-a/runner', [
            line('0', { msg: 'configuration loaded', functions: 2 }),
            line('1', { msg: 'request', function: other.id, ms: 9, cpuMs: 4, outcome: 'done' }),
            line('2', { function: other.id, stream: 'stdout', line: 'secret of the other Function' }),
            line('3', { msg: 'request', function: mine.id, ms: 3, cpuMs: 1, outcome: 'done', status: 200 }),
            line('4', { function: mine.id, stream: 'stdout', line: 'hello from logged' }),
            line('5', { function: mine.id, stream: 'stderr', droppedBytes: 12 }),
            line('6', { msg: 'request', function: mine.id, ms: 30000, cpuMs: 2, outcome: 'timed out', status: 504 }),
            `2026-12-01T10:00:07Z not json ${mine.id}`,
        ]);
        const read = async (query: string) => {
            const response = await call('GET', fns(`/${mine.id}/logs${query}`), 'fdev');
            assert.equal(response.status, 200);
            return (await response.text())
                .trim()
                .split('\n')
                .map((text) => (JSON.parse(text) as LogEntry).line);
        };
        assert.deepEqual(await read(''), [
            'request 200 done (3 ms, 1 ms CPU)',
            'hello from logged',
            '(12 more bytes of stderr dropped: a request keeps its first 64 KiB)',
            'request 504 timed out (30000 ms, 2 ms CPU)',
        ]);
        assert.deepEqual(await read('?tail=2'), ['(12 more bytes of stderr dropped: a request keeps its first 64 KiB)', 'request 504 timed out (30000 ms, 2 ms CPU)'], 'tail counts its own lines');
        assert.equal((await call('GET', fns(`/${mine.id}/logs`), 'bob')).status, 404);
        assert.equal((await call('GET', fns(`/${mine.id}/logs?tail=-1`), 'fran')).status, 400);
        assert.equal((await call('DELETE', fns(`/${mine.id}`), 'fran')).status, 202);
        assert.equal((await call('DELETE', fns(`/${other.id}`), 'fran')).status, 202);
    });

    test('an Account with a Hold creates no Function and uploads no component: 402', async () => {
        assert.equal(await placeHold(db.pool, accountId, 'unpaid'), true);
        const refused = await create({ name: 'held' });
        assert.equal(refused.status, 402);
        assert.deepEqual(((await refused.json()) as { holds: string[] }).holds, ['unpaid']);
        assert.equal((await upload(component('held'))).status, 402);
        assert.equal(await liftHold(db.pool, accountId, 'unpaid'), true);
        assert.equal((await create({ name: 'held' })).status, 201);
    });

    test('deleting the Project leaves its Functions to the cleanup; the operator no longer gets them', async () => {
        assert.equal((await call('DELETE', base(), 'fran')).status, 202);
        assert.ok(!(await listFunctionRows(db.pool)).some((row) => row.projectId === projectId));
        assert.equal(worker.port, null);
    });
});

describe('Jobs', () => {
    let projectId: string;
    let job: JobDetails;
    const digest = (c: string) => `sha256:${c.repeat(64)}`;
    const path = (rest = '') => `/v1/projects/${projectId}/jobs${rest}`;
    const input = { name: 'nightly', image: 'ghcr.io/acme/api:v1', command: ['node', 'dist/nightly.js'], memoryMb: 256, cpuMillicores: 250 };
    const issues = async (response: Response) => JSON.stringify(await response.json());

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'job-tests' });
        projectId = ((await response.json()) as Project).id;
        images.set('acme/api:v1', digest('1'));
        images.set('acme/private:v1', digest('2'));
    });

    test('created with its tag pinned, the default timeout and no schedule; deploying', async () => {
        const response = await call('POST', path(), 'alice', input);
        assert.equal(response.status, 201);
        job = (await response.json()) as JobDetails;
        assert.equal(job.imageDigest, digest('1'));
        assert.deepEqual(job.command, ['node', 'dist/nightly.js']);
        assert.deepEqual(await heldBy(projectId), { databases: 0, services: 0, jobs: 1, buckets: 0 }, 'counted in the Project list');
        assert.equal(job.args, null);
        assert.equal(job.timeoutSeconds, 3600);
        assert.equal(job.schedule, null);
        assert.equal(job.timeZone, null);
        assert.equal(job.registryAuth, false);
        assert.equal(job.state, 'deploying');
        assert.equal((await call('POST', path(), 'alice', input)).status, 409);
    });

    test('the CPU burst defaults to 2× and takes 1, 2 or 4, on creation and in a change (decision 198)', async () => {
        assert.equal(job.cpuBurst, 2);
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'burst8', cpuBurst: 8 })).status, 400);
        const patched = await call('PATCH', path(`/${job.id}`), 'alice', { cpuBurst: 4 });
        assert.equal(patched.status, 200);
        assert.equal(((await patched.json()) as JobDetails).cpuBurst, 4);
        const row = (await listJobRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.job.id === job.id);
        assert.equal(row?.job.cpuBurst, 4);
        assert.equal((await call('PATCH', path(`/${job.id}`), 'alice', { cpuBurst: 2 })).status, 200);
    });

    test("ready once the CronJob carries the row's current spec, deploying while it carries an older one", async () => {
        const stateNow = async () => ((await (await call('GET', path(`/${job.id}`), 'alice')).json()) as JobDetails).state;
        const row = (await listJobRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.job.id === job.id);
        assert.ok(row);
        cronJobs.set(`job-${job.id}`, { specVersion: jobSpecVersion(row), uid: 'u', jobTemplate: undefined });
        assert.equal(await stateNow(), 'ready');
        cronJobs.set(`job-${job.id}`, { specVersion: 'an older spec', uid: 'u', jobTemplate: undefined });
        assert.equal(await stateNow(), 'deploying');
        const listed = (await (await call('GET', path(), 'alice')).json()) as JobDetails[];
        assert.deepEqual(listed.map((candidate) => [candidate.name, candidate.state]), [['nightly', 'deploying']]);
        cronJobs.delete(`job-${job.id}`);
    });

    test("naming a Database changes the Job's spec, so its runs get its DATABASE_URL only once applied", async () => {
        const rowNow = async () => (await listJobRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.job.id === job.id);
        const before = await rowNow();
        assert.deepEqual(before?.databases, []);
        const created = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'jobs-db', memoryMb: 256, storageGb: 1 });
        const database = (await created.json()) as { id: string };
        assert.deepEqual((await rowNow())?.databases, [], 'not named: not reached');
        assert.equal((await call('PATCH', path(`/${job.id}`), 'alice', { databases: [{ name: 'jobs-db' }] })).status, 200);
        // Until its role is there in the Database the Job is held, its row without the Database: never the owner's URL.
        const waiting = await rowNow();
        assert.deepEqual([waiting?.held, waiting?.databases], [true, []]);
        assert.ok(waiting);
        cronJobs.set(`job-${job.id}`, { specVersion: jobSpecVersion(waiting), uid: 'cron-uid', jobTemplate: {} });
        assert.equal(((await (await call('GET', path(`/${job.id}`), 'alice')).json()) as { state: string }).state, 'deploying', 'though the CronJob is what the row says');
        assert.equal((await call('POST', path(`/${job.id}/runs`), 'alice')).status, 409, 'no run without its URL');
        cronJobs.delete(`job-${job.id}`);
        await confirmRoles();
        const after = await rowNow();
        assert.equal(after?.held, undefined);
        assert.equal(after?.databases[0]?.name, 'jobs-db');
        assert.equal(after?.databases[0]?.role?.name, 'job_nightly', 'as a role of its own');
        assert.ok(before !== undefined && after !== undefined && jobSpecVersion(before) !== jobSpecVersion(after));
        assert.equal((await call('PATCH', path(`/${job.id}`), 'alice', { databases: [] })).status, 200);
        assert.equal((await call('DELETE', `/v1/projects/${projectId}/databases/${database.id}`, 'alice')).status, 202);
    });

    test('schedules, time zones, command and timeout are checked before anything is written', async () => {
        const refused = async (extra: Record<string, unknown>, expected: RegExp) => {
            const response = await call('POST', path(), 'alice', { ...input, name: 'refused', ...extra });
            assert.equal(response.status, 400, JSON.stringify(extra));
            assert.match(await issues(response), expected);
        };
        await refused({ schedule: '0 25 * * *' }, /hour: 25 is outside 0-23/);
        await refused({ schedule: '@every 5m' }, /not one of/);
        await refused({ schedule: '0 3 * * *', timeZone: 'Mars/Base' }, /IANA time zone/);
        await refused({ timeZone: 'Europe/Berlin' }, /timeZone needs a schedule/);
        await refused({ command: [] }, /command/);
        await refused({ args: ['x'.repeat(9000), 'y'.repeat(9000)] }, /more than 16384/);
        await refused({ timeoutSeconds: 86401 }, /timeoutSeconds/);
        await refused({ memoryMb: 32 }, /memoryMb/);
        assert.equal((await db.pool.query(`select 1 from jobs where name = 'refused'`)).rowCount, 0);
    });

    test('a Cron job: its schedule is stored trimmed with its time zone', async () => {
        const response = await call('POST', path(), 'alice', { ...input, name: 'cleanup', schedule: ' */15 * * * * ', timeZone: 'Europe/Berlin' });
        assert.equal(response.status, 201);
        const created = (await response.json()) as JobDetails;
        assert.equal(created.schedule, '*/15 * * * *');
        assert.equal(created.timeZone, 'Europe/Berlin');
        const rows = await listJobRows(db.pool, 'hetzner-fsn1', projectId);
        assert.deepEqual(rows.find((row) => row.job.id === created.id)?.job.schedule, '*/15 * * * *');
        // Removing the schedule removes its time zone; setting one alone again is refused.
        const unscheduled = await call('PATCH', path(`/${created.id}`), 'alice', { schedule: null });
        assert.equal(unscheduled.status, 200);
        const body = (await unscheduled.json()) as JobDetails;
        assert.equal(body.schedule, null);
        assert.equal(body.timeZone, null);
        assert.equal((await call('PATCH', path(`/${created.id}`), 'alice', { timeZone: 'UTC' })).status, 400);
        assert.equal((await call('PATCH', path(`/${created.id}`), 'alice', { schedule: '@daily', timeZone: 'UTC' })).status, 200);
        assert.equal((await call('DELETE', path(`/${created.id}`), 'alice')).status, 202);
    });

    test('PATCH: a new tag is resolved again; command, args and resources alone are not', async () => {
        images.set('acme/api:v2', digest('4'));
        const patched = await call('PATCH', path(`/${job.id}`), 'alice', { image: 'ghcr.io/acme/api:v2', args: ['--full'] });
        assert.equal(patched.status, 200);
        const body = (await patched.json()) as JobDetails;
        assert.equal(body.imageDigest, digest('4'));
        assert.deepEqual(body.args, ['--full']);
        images.set('acme/api:v2', digest('5'));
        const changed = (await (await call('PATCH', path(`/${job.id}`), 'alice', { command: null, memoryMb: 512, timeoutSeconds: 60 })).json()) as JobDetails;
        assert.equal(changed.imageDigest, digest('4'));
        assert.equal(changed.command, null);
        assert.deepEqual(changed.args, ['--full']);
        assert.equal(changed.memoryMb, 512);
        assert.equal(changed.timeoutSeconds, 60);
    });

    test('deploy resolves the same tag again and pins its new digest', async () => {
        const deployed = await call('POST', path(`/${job.id}/deploy`), 'alice');
        assert.equal(deployed.status, 200);
        const body = (await deployed.json()) as JobDetails;
        assert.equal(body.imageDigest, digest('5'));
        assert.ok(body.deployedAt > job.deployedAt);
    });

    test("a private image's credentials are sealed, never returned, and rendered for kubelet with the Services'", async () => {
        const image = 'ghcr.io/acme/private:v1';
        assert.equal((await call('POST', path(), 'alice', { ...input, name: 'private', image })).status, 400);
        const created = await call('POST', path(), 'alice', { ...input, name: 'private', image, registryAuth: { username: 'ci', password: 'token' } });
        assert.equal(created.status, 201);
        const body = (await created.json()) as JobDetails;
        assert.equal(body.registryAuth, true);
        assert.ok(!JSON.stringify(body).includes('token'));
        const stored = await db.pool.query<{ registry_auth: Buffer }>('select registry_auth from jobs where id = $1', [body.id]);
        assert.ok(!stored.rows[0]?.registry_auth.toString('latin1').includes('token'));
        // The API writes the Project's Secrets right after answering.
        const rendered = async () =>
            appliedSecrets
                .filter((secret) => secret.metadata.namespace === `project-${projectId}` && secret.metadata.name === 'project-registry-auth')
                .at(-1);
        const configOf = async () =>
            JSON.parse(Buffer.from((await rendered())?.data['.dockerconfigjson'] ?? 'e30=', 'base64').toString()) as { auths?: Record<string, { username: string }> };
        // An earlier write of this Project (a Database's app password) left one without the entry.
        for (let attempt = 0; attempt < 50 && (await configOf()).auths?.['ghcr.io/acme/private'] === undefined; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal((await configOf()).auths?.['ghcr.io/acme/private']?.username, 'ci');
        // A deploy pulls with the stored credentials.
        assert.equal((await call('POST', path(`/${body.id}/deploy`), 'alice')).status, 200);
        assert.equal((await call('DELETE', path(`/${body.id}`), 'alice')).status, 202);
    });

    test('the operator gets the pinned image and where the runs go', async () => {
        const row = (await listJobRows(db.pool, 'hetzner-fsn1')).find((candidate) => candidate.job.id === job.id);
        assert.equal(row?.pinnedImage, `ghcr.io/acme/api@${digest('5')}`);
        assert.equal(row?.site, 'hetzner-fsn1');
        assert.equal((await call('PATCH', path(`/${job.id}`), 'alice', { homeSite: 'ovh-lim' })).status, 200);
        assert.equal((await call('PATCH', path(`/${job.id}`), 'alice', { homeSite: 'home-a' })).status, 400, 'no such Site');
        assert.equal((await listJobRows(db.pool, 'hetzner-fsn1')).find((candidate) => candidate.job.id === job.id)?.site, 'ovh-lim');
    });

    test('a run starts only once the CronJob has the current template; a One-off job copies it with its own args and env', async () => {
        const runsPath = path(`/${job.id}/runs`);
        assert.equal((await call('POST', runsPath, 'alice')).status, 409, 'no CronJob yet');
        const row = (await listJobRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.job.id === job.id);
        assert.ok(row);
        const jobTemplate = {
            metadata: { labels: { 'openupstream.io/job-id': job.id, 'openupstream.io/component': 'jobs' } },
            spec: { template: { spec: { containers: [{ name: 'job', image: row.pinnedImage, args: ['--full'] }] } } },
        };
        cronJobs.set(`job-${job.id}`, { specVersion: 'an older spec', uid: 'cron-uid', jobTemplate });
        assert.equal((await call('POST', runsPath, 'alice')).status, 409, 'an older template');
        cronJobs.set(`job-${job.id}`, { specVersion: jobSpecVersion(row), uid: 'cron-uid', jobTemplate });
        const started = await call('POST', runsPath, 'alice', { args: ['--only', '42'], env: { ORDER_ID: '42' } });
        assert.equal(started.status, 201);
        const run = (await started.json()) as JobRun;
        assert.deepEqual([run.jobId, run.trigger, run.state], [job.id, 'api', 'pending']);
        assert.equal(started.headers.get('location'), `/v1/projects/${projectId}/jobs/${job.id}/runs/${run.id}`);
        const container = (runs.get(run.id)?.spec as { template: { spec: { containers: { args: string[]; env: unknown }[] } } }).template.spec
            .containers[0];
        assert.deepEqual(container?.args, ['--only', '42']);
        assert.deepEqual(container?.env, [{ name: 'ORDER_ID', value: '42' }]);
        // Without a body the run takes the Job's args.
        assert.equal((await call('POST', runsPath, 'alice')).status, 201);
    });

    test('runs list newest first, scheduled ones included; one can be read and deleted', async () => {
        const runsPath = path(`/${job.id}/runs`);
        runs.set(`job-${job.id}-29384756`, {
            apiVersion: 'batch/v1',
            kind: 'Job',
            metadata: {
                name: `job-${job.id}-29384756`,
                namespace: `project-${projectId}`,
                labels: { 'openupstream.io/job-id': job.id },
                creationTimestamp: new Date('2026-01-01T03:00:00Z'),
            },
            status: { conditions: [{ type: 'Complete', status: 'True' }], completionTime: new Date('2026-01-01T03:01:00Z') },
        });
        const listed = (await (await call('GET', runsPath, 'alice')).json()) as JobRun[];
        assert.equal(listed.length, 3);
        assert.deepEqual(listed.at(-1), {
            id: `job-${job.id}-29384756`,
            jobId: job.id,
            trigger: 'schedule',
            state: 'succeeded',
            reason: null,
            createdAt: '2026-01-01T03:00:00.000Z',
            startedAt: null,
            finishedAt: '2026-01-01T03:01:00.000Z',
        });
        const [newest] = listed;
        assert.ok(newest);
        assert.equal(((await (await call('GET', `${runsPath}/${newest.id}`, 'alice')).json()) as JobRun).id, newest.id);
        assert.equal((await call('GET', `${runsPath}/job-${job.id}-nothere`, 'alice')).status, 404);
        assert.equal((await call('GET', `${runsPath}/svc-${job.id}-abc`, 'alice')).status, 404);
        assert.equal((await call('GET', runsPath, 'bob')).status, 404);
        assert.equal((await call('DELETE', `${runsPath}/${newest.id}`, 'bob')).status, 404);
        assert.equal((await call('DELETE', `${runsPath}/${newest.id}`, 'alice')).status, 204);
        assert.equal((await call('DELETE', `${runsPath}/${newest.id}`, 'alice')).status, 404);
        kubeDown = true;
        assert.equal((await call('GET', runsPath, 'alice')).status, 503);
        assert.equal((await call('POST', runsPath, 'alice')).status, 503);
        kubeDown = false;
    });

    test("a run's logs come from its pod, found by the run's name; only a run of the Job is looked up", async () => {
        const runId = `job-${job.id}-29384757`;
        pods.set(`project-${projectId} batch.kubernetes.io/job-name=${runId}`, [
            { name: `${runId}-x1`, nodeName: 'node-1', containers: [{ name: 'job', state: 'terminated', restartCount: 0 }] },
        ]);
        podLogs.set(`${runId}-x1/job`, ['2026-11-09T03:00:00Z done 42 tasks']);
        const response = await call('GET', path(`/${job.id}/runs/${runId}/logs`), 'alice');
        assert.equal(response.status, 200);
        assert.equal(((JSON.parse(await response.text()) as LogEntry)).line, 'done 42 tasks');
        assert.equal((await call('GET', path(`/${job.id}/runs/svc-${job.id}-abc/logs`), 'alice')).status, 404);
        assert.equal((await call('GET', path(`/${job.id}/runs/${runId}/logs`), 'bob')).status, 404);
    });

    test('a run is checked before it starts; an Account with a Hold starts none', async () => {
        const runsPath = path(`/${job.id}/runs`);
        const before = runs.size;
        assert.equal((await call('POST', runsPath, 'alice', { env: { 'NOT-A-NAME': 'x' } })).status, 400);
        assert.equal((await call('POST', runsPath, 'alice', { args: [] })).status, 400);
        assert.equal((await call('POST', runsPath, 'alice', { image: 'nginx' })).status, 400);
        const malformed = await api.request(runsPath, {
            method: 'POST',
            headers: { authorization: 'Bearer madauth_alice_write', 'content-type': 'application/json' },
            body: '{"args": ["42"',
        });
        assert.equal(malformed.status, 400, 'a broken body is not taken for none');
        const big = await call('POST', runsPath, 'alice', { env: { A: 'x'.repeat(9000), B: 'y'.repeat(9000) } });
        assert.equal(big.status, 400);
        assert.match(JSON.stringify(await big.json()), /more than 16384/);
        assert.equal(await placeHold(db.pool, accountA, 'unpaid'), true);
        const held = await call('POST', runsPath, 'alice');
        assert.equal(held.status, 402);
        assert.deepEqual(((await held.json()) as { holds: string[] }).holds, ['unpaid']);
        assert.equal(await liftHold(db.pool, accountA, 'unpaid'), true);
        assert.equal(runs.size, before);
    });

    test("another Account's Project: 404; deleted: 202, then gone", async () => {
        assert.equal((await call('GET', path(`/${job.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', path(`/${job.id}`), 'bob')).status, 404);
        assert.equal((await call('DELETE', path(`/${job.id}`), 'alice')).status, 202);
        assert.equal((await call('GET', path(`/${job.id}`), 'alice')).status, 404);
        assert.equal((await call('DELETE', path(`/${job.id}`), 'alice')).status, 404);
        assert.ok(!(await listJobRows(db.pool, 'hetzner-fsn1')).some((row) => row.job.id === job.id));
    });
});

describe('Holds', () => {
    /** The API as the platform runs it with a billing service: new Accounts wait for a payment method. */
    let gated: ReturnType<typeof createApi>;
    let accountId: string;
    let projectId: string;

    before(() => {
        gated = createApi({
            pool: db.pool,
            kube,
            storage,
            ...domainDeps,
            newAccountHolds: ['payment-method'],
            authenticate: madauthAuthenticator(sessionVerifier({ issuer: ISSUER, keys: createLocalJWKSet({ keys: [] }) }), apiKeys),
        });
    });

    const gatedCall = (method: string, path: string, body?: unknown) =>
        gated.request(path, {
            method,
            headers: { authorization: 'Bearer madauth_erin_write', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const createDb = (name: string) => gatedCall('POST', `/v1/projects/${projectId}/databases`, { name, memoryMb: 256, storageGb: 1 });

    test('a new Account starts with the configured Holds and shows them', async () => {
        const created = await gatedCall('POST', '/v1/accounts', { name: 'Erin AG' });
        assert.equal(created.status, 201);
        const account = (await created.json()) as Account;
        accountId = account.id;
        assert.deepEqual(account.holds, ['payment-method']);
        const listed = (await (await gatedCall('GET', '/v1/accounts')).json()) as Account[];
        assert.deepEqual(listed.map((a) => a.holds), [['payment-method']]);
    });

    test('Projects are free; a Resource in an Account with a Hold: 402', async () => {
        const project = await gatedCall('POST', '/v1/projects', { accountId, name: 'shop' });
        assert.equal(project.status, 201);
        projectId = ((await project.json()) as Project).id;
        const refused = await createDb('orders');
        assert.equal(refused.status, 402);
        assert.deepEqual(await refused.json(), {
            error: 'this Account may not create Resources now: payment-method',
            holds: ['payment-method'],
        });
        assert.equal((await db.pool.query('select 1 from databases where project_id = $1', [projectId])).rowCount, 0);
    });

    test('lifting the last Hold lets it create Resources; another Hold stops it again', async () => {
        assert.equal(await placeHold(db.pool, accountId, 'unpaid'), true);
        assert.equal(await liftHold(db.pool, accountId, 'payment-method'), true);
        assert.equal((await createDb('orders')).status, 402);
        assert.equal(await liftHold(db.pool, accountId, 'unpaid'), true);
        assert.equal((await createDb('orders')).status, 201);
        assert.equal(await placeHold(db.pool, accountId, 'unpaid'), true);
        assert.equal(await placeHold(db.pool, accountId, 'unpaid'), true, 'placing it twice is the same');
        assert.equal((await createDb('invoices')).status, 402);
        // The schema refuses every kind of Resource, whichever route inserts it.
        await assert.rejects(
            db.pool.query(`insert into buckets (project_id, name, garage_bucket_id, access_key_id) values ($1, 'erin-assets', 'b', 'GK')`, [
                projectId,
            ]),
            /has a Hold/,
        );
        assert.equal((await gatedCall('POST', `/v1/projects/${projectId}/buckets`, { name: 'erin-assets' })).status, 402);
        assert.ok(!storage.calls.includes('create erin-assets'), 'a held Account makes no Garage calls');
        await assert.rejects(
            db.pool.query(
                `insert into services (project_id, name, image, image_digest, memory_mb, cpu_millicores, port)
                 values ($1, 'web', 'nginx', 'sha256:${'0'.repeat(64)}', 128, 100, 80)`,
                [projectId],
            ),
            /has a Hold/,
        );
        await assert.rejects(
            db.pool.query(
                `insert into jobs (project_id, name, image, image_digest, memory_mb, cpu_millicores, timeout_seconds)
                 values ($1, 'nightly', 'nginx', 'sha256:${'0'.repeat(64)}', 128, 100, 60)`,
                [projectId],
            ),
            /has a Hold/,
        );
        // The Database it already has stays.
        assert.equal((await gatedCall('GET', `/v1/projects/${projectId}/databases`)).status, 200);
        assert.equal(await liftHold(db.pool, accountId, 'unpaid'), true);
        assert.equal(await liftHold(db.pool, accountId, 'unpaid'), true, 'lifting a Hold that is not there is fine');
    });

    test('without configured Holds a new Account may create Resources at once', async () => {
        const account = (await (await call('POST', '/v1/accounts', 'frank', { name: 'Frank' })).json()) as Account;
        assert.deepEqual(account.holds, []);
    });

    test('the billing view of an Account has its Members; unknown Accounts are reported', async () => {
        const { rows } = await db.pool.query<{ id: string; created_at: Date }>(
            `insert into accounts (name) values ('Gina') returning id, created_at`,
        );
        const [{ id, created_at }] = rows as [{ id: string; created_at: Date }];
        await db.pool.query(
            `insert into members (account_id, auth_subject, email, role, created_at) values
             ($1, 'gina', 'gina@g.test', 'owner', now()), ($1, 'hal', 'hal@g.test', 'developer', now() + interval '1 second')`,
            [id],
        );
        await placeHold(db.pool, id, 'payment-method');
        assert.deepEqual(await getAccountRecord(db.pool, id), {
            id,
            name: 'Gina',
            createdAt: created_at.toISOString(),
            holds: ['payment-method'],
            members: [
                { authSubject: 'gina', email: 'gina@g.test', role: 'owner' },
                { authSubject: 'hal', email: 'hal@g.test', role: 'developer' },
            ],
        });
        const unknown = '00000000-0000-4000-8000-0000000000ff';
        assert.equal(await getAccountRecord(db.pool, unknown), undefined);
        assert.equal(await placeHold(db.pool, unknown, 'unpaid'), false);
        assert.equal(await liftHold(db.pool, unknown, 'unpaid'), false);
    });
});

describe("Usage: what a Project's Resources use now", () => {
    let projectId: string;
    let database: DatabaseDetails;
    let namespace: string;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'usage-tests' });
        projectId = ((await response.json()) as Project).id;
        namespace = `project-${projectId}`;
        const created = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 512, storageGb: 10 });
        assert.equal(created.status, 201);
        database = (await created.json()) as DatabaseDetails;
        pods.set(`${namespace} openupstream.io/project-id=${projectId}`, [
            { name: `db-${database.id}-1`, nodeName: 'node-lim', containers: [{ name: 'postgres', restartCount: 1, state: 'running' }], phase: 'Running', startedAt: new Date('2026-11-15T10:00:00Z'), terminating: false },
        ]);
    });

    test('each Resource with its instances and what Prometheus measured, for Members only', async () => {
        const pod = `db-${database.id}-1`;
        prometheusAnswers = async (query) =>
            query === databaseSizeQuery(namespace)
                ? // Postgres's own database is not a Database of the Project.
                  ok([
                      { labels: { pod, datname: 'main' }, value: 1500 },
                      { labels: { pod, datname: 'postgres' }, value: 400 },
                  ])
                : ok([{ labels: { pod }, value: query === cpuQuery(namespace) ? 0.25 : query === memoryQuery(namespace) ? 1000 : query === diskQuery(namespace, 'shared') ? 2000 : query === walQuery(namespace) ? 600 : -1 }]);
        const response = await call('GET', `/v1/projects/${projectId}/usage`, 'alice');
        assert.equal(response.status, 200);
        const usage = (await response.json()) as ProjectUsage;
        assert.equal(usage.measured, true);
        assert.ok(Math.abs(Date.parse(usage.measuredAt) - Date.now()) < 60_000);
        assert.deepEqual(usage.resources, [
            {
                kind: 'postgres_server',
                id: database.id,
                name: 'main',
                cpuMillicores: { used: 250, allocated: null },
                memoryBytes: { used: 1000, allocated: 512 * 2 ** 20 },
                storageBytes: { used: 2000, allocated: 10 * 2 ** 30 },
                instances: [
                    { name: '1', role: 'database', site: 'ovh-lim', state: 'running', restarts: 1, startedAt: '2026-11-15T10:00:00.000Z', cpuMillicores: 250, memoryBytes: 1000, storageBytes: 2000 },
                ],
                databases: [{ id: database.id, name: 'main', storageBytes: 1500 }],
                walBytes: 600,
            },
        ]);
        assert.equal((await call('GET', `/v1/projects/${projectId}/usage`, 'bob')).status, 404);
        assert.equal((await call('GET', `/v1/projects/${projectId}/usage`)).status, 401);
    });

    test("a Function with its requests and CPU ms over the last hour, from the runner's counters (decision 218)", async () => {
        const digest = `sha256:${'b'.repeat(64)}`;
        await db.pool.query(`insert into function_components (project_id, digest, bytes, size_bytes) values ($1, $2, '\\x00', 1)`, [projectId, digest]);
        const fn = (await db.pool.query<{ id: string }>(`insert into functions (project_id, name, component_digest) values ($1, 'router', $2) returning id`, [projectId, digest])).rows[0]?.id ?? '';
        prometheusAnswers = async (query) =>
            ok(query === functionQuery('requests', projectId) ? [{ labels: { function: fn }, value: 120.2 }] : query === functionQuery('cpu_ms', projectId) ? [{ labels: { function: fn }, value: 900 }] : []);
        const usage = (await (await call('GET', `/v1/projects/${projectId}/usage`, 'alice')).json()) as ProjectUsage;
        assert.deepEqual(usage.resources.at(-1), {
            kind: 'function',
            id: fn,
            name: 'router',
            cpuMillicores: { used: null, allocated: null },
            memoryBytes: { used: null, allocated: null },
            storageBytes: { used: null, allocated: null },
            instances: [],
            lastHour: { requests: 120, cpuMs: 900 },
        });
        assert.equal(functionQuery('requests', projectId), `sum by (function) (increase(oup_function_requests_total{project="${projectId}"}[1h]))`);
        prometheusAnswers = async () => err('connect ECONNREFUSED');
        const down = (await (await call('GET', `/v1/projects/${projectId}/usage`, 'alice')).json()) as ProjectUsage;
        assert.equal(down.resources.at(-1)?.lastHour, null, 'not measured');
        await db.pool.query('delete from functions where id = $1', [fn]);
    });

    test('Prometheus down: the instances are listed, nothing is measured', async () => {
        prometheusAnswers = async () => err('connect ECONNREFUSED');
        const usage = (await (await call('GET', `/v1/projects/${projectId}/usage`, 'alice')).json()) as ProjectUsage;
        assert.equal(usage.measured, false);
        assert.deepEqual(usage.resources[0]?.memoryBytes, { used: null, allocated: 512 * 2 ** 20 });
        assert.deepEqual(usage.resources[0]?.instances.map((instance) => [instance.name, instance.state, instance.cpuMillicores]), [['1', 'running', null]]);
        assert.deepEqual(usage.resources[0]?.databases, [{ id: database.id, name: 'main', storageBytes: null }]);
    });

    test('the cluster not answering is a 503', async () => {
        kubeDown = true;
        try {
            assert.equal((await call('GET', `/v1/projects/${projectId}/usage`, 'alice')).status, 503);
        } finally {
            kubeDown = false;
        }
    });
});

describe("Customer alerts: what only the customer can fix, firing now (decision 199)", () => {
    let projectId: string;
    let serverId: string;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'alerts-tests' });
        projectId = ((await response.json()) as Project).id;
        const created = await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 512, storageGb: 10 });
        serverId = ((await created.json()) as DatabaseDetails).serverId;
    });
    after(() => {
        prometheusAlerts = async () => ok([]);
    });

    test("the Project's own firing customer alerts with their Resource's name, for Members only", async () => {
        prometheusAlerts = async () =>
            ok([
                {
                    labels: { alertname: 'PostgresServerStorageAtMaximum', owner: 'customer', severity: 'warning', namespace: `project-${projectId}`, resource_kind: 'postgres_server', resource_id: serverId },
                    annotations: { summary: 'Storage is 93% full and will not grow', fix: 'Raise its maximum' },
                    state: 'firing',
                    activeAt: '2026-11-30T14:00:00Z',
                },
                {
                    labels: { alertname: 'NodeMemoryAbove80Percent', owner: 'platform', severity: 'warning', namespace: `project-${projectId}`, resource_kind: 'postgres_server', resource_id: serverId },
                    annotations: {},
                    state: 'firing',
                    activeAt: '2026-11-30T14:00:00Z',
                },
            ]);
        const response = await call('GET', `/v1/projects/${projectId}/alerts`, 'alice');
        assert.equal(response.status, 200);
        const body = (await response.json()) as ProjectAlerts;
        assert.equal(body.available, true);
        assert.deepEqual(body.alerts, [
            {
                name: 'PostgresServerStorageAtMaximum',
                resource: { kind: 'postgres_server', id: serverId, name: 'main' },
                instance: null,
                severity: 'warning',
                summary: 'Storage is 93% full and will not grow',
                fix: 'Raise its maximum',
                since: '2026-11-30T14:00:00.000Z',
            },
        ]);
        assert.equal((await call('GET', `/v1/projects/${projectId}/alerts`, 'bob')).status, 404);
        assert.equal((await call('GET', `/v1/projects/${projectId}/alerts`)).status, 401);
    });

    test('Prometheus down: not available, rather than all well', async () => {
        prometheusAlerts = async () => err('connect ECONNREFUSED');
        const body = (await (await call('GET', `/v1/projects/${projectId}/alerts`, 'alice')).json()) as ProjectAlerts;
        assert.deepEqual([body.available, body.alerts], [false, []]);
    });

    test("what happened to the Project's Services and Jobs, newest first, with a gone Resource unnamed (decision 203)", async () => {
        const gone = '23c8c43b-9eed-4b43-acc1-5174ee058c46';
        const insert = (kind: string, exitCode: number | null, happenedAt: string, uid: string) =>
            db.pool.query(
                `insert into resource_events (project_id, resource_kind, resource_id, instance, kind, exit_code, happened_at, pod_uid, container)
                 values ($1, 'service', $2, 'a-b', $3, $4, $5, $6, 'app')`,
                [projectId, gone, kind, exitCode, happenedAt, uid],
            );
        await insert('out_of_memory', 128, '2026-11-30T14:00:00Z', '11111111-1111-4111-8111-111111111111');
        await insert('crashed', 1, '2026-11-30T15:00:00Z', '22222222-2222-4222-8222-222222222222');
        const response = await call('GET', `/v1/projects/${projectId}/events?limit=10`, 'alice');
        assert.equal(response.status, 200);
        const events = (await response.json()) as ResourceEvent[];
        assert.deepEqual(
            events.map((event) => [event.kind, event.resource.name, event.happenedAt, event.summary]),
            [
                ['crashed', null, '2026-11-30T15:00:00.000Z', "The replica's process exited with code 1 and was restarted."],
                ['out_of_memory', null, '2026-11-30T14:00:00.000Z', 'The replica ran out of memory and was stopped, then restarted.'],
            ],
        );
        assert.equal(((await (await call('GET', `/v1/projects/${projectId}/events?limit=1`, 'alice')).json()) as ResourceEvent[]).length, 1);
        assert.equal((await call('GET', `/v1/projects/${projectId}/events?limit=0`, 'alice')).status, 400);
        assert.equal((await call('GET', `/v1/projects/${projectId}/events?resource=nope`, 'alice')).status, 400);
        assert.equal((await call('GET', `/v1/projects/${projectId}/events`, 'bob')).status, 404);
    });
});

describe("The platform's own Project, read-only for madAuth's admins", () => {
    const namespace = `project-${PLATFORM.project.id}`;
    const asAdmin = async (roles: string[] = ['admin']) =>
        api.request('/v1/admin/platform', { headers: { authorization: `Bearer ${await token('alice', { roles })}` } });

    before(async () => {
        await seedPlatform(db.pool, { billing: true, homeSite: 'hetzner-fsn1' });
        const instance = (name: string, nodeName: string) => ({ name, nodeName, containers: [{ name: 'postgres', restartCount: 0, state: 'running' as const }], phase: 'Running', terminating: false });
        // The control plane's Database failed over to ovh-lim; madAuth's runs at home with its standby down.
        const { database, authDatabase } = PLATFORM;
        clusters.set(`db-${database.id}`, { instances: 2, readyInstances: 2, ready: true, currentPrimary: `db-${database.id}-2` });
        pods.set(`${namespace} cnpg.io/cluster=db-${database.id},cnpg.io/podRole=instance`, [instance(`db-${database.id}-1`, 'node-fsn'), instance(`db-${database.id}-2`, 'node-lim')]);
        clusters.set(`db-${authDatabase.id}`, { instances: 2, readyInstances: 1, ready: false, currentPrimary: `db-${authDatabase.id}-1` });
        pods.set(`${namespace} cnpg.io/cluster=db-${authDatabase.id},cnpg.io/podRole=instance`, [
            instance(`db-${authDatabase.id}-1`, 'node-fsn'),
            { ...instance(`db-${authDatabase.id}-2`, 'node-lim'), phase: 'Pending' },
        ]);
        const deployment = { replicas: 2, generation: 1, observedGeneration: 1, updatedReplicas: 2, allReplicas: 2, specVersion: undefined };
        deployments.set('control-plane', { ...deployment, availableReplicas: 2 });
        deployments.set('madauth', { ...deployment, availableReplicas: 1 });
        pods.set(`${namespace} app.kubernetes.io/name=control-plane`, [instance('control-plane-b', 'node-lim'), instance('control-plane-a', 'node-fsn')]);
    });

    after(() => {
        for (const name of ['control-plane', 'madauth']) {
            deployments.delete(name);
        }
        for (const database of [PLATFORM.database, PLATFORM.authDatabase]) {
            clusters.delete(`db-${database.id}`);
        }
        for (const key of [...pods.keys()].filter((key) => key.startsWith(`${namespace} `))) {
            pods.delete(key);
        }
    });

    test('only for an admin signed in: not another role, not an API key, not a Member', async () => {
        assert.equal((await call('GET', '/v1/admin/platform', 'alice')).status, 403);
        assert.equal((await asAdmin(['support'])).status, 403);
        const withKey = await api.request('/v1/admin/platform', { headers: { authorization: 'Bearer madauth_alice_read' } });
        assert.equal(withKey.status, 403);
        assert.equal((await api.request('/v1/admin/platform')).status, 401);
    });

    test('its Databases and components, live, with the Site of every pod', async () => {
        const response = await asAdmin();
        assert.equal(response.status, 200);
        const report = (await response.json()) as PlatformReport;
        assert.deepEqual([report.account, report.project], [
            { id: PLATFORM.account.id, name: 'openupstream' },
            { id: PLATFORM.project.id, name: 'platform' },
        ]);
        assert.deepEqual(
            report.databases.map((each) => [each.name, each.homeSite, each.state, each.failedOver, each.instances.map((i) => [i.primary, i.site, i.running])]),
            [
                ['control-plane', 'hetzner-fsn1', 'ready', true, [[true, 'ovh-lim', true], [false, 'hetzner-fsn1', true]]],
                ['auth', 'hetzner-fsn1', 'degraded', false, [[true, 'hetzner-fsn1', true], [false, 'ovh-lim', false]]],
                ['billing', 'hetzner-fsn1', 'provisioning', false, []],
            ],
        );
        assert.deepEqual(
            report.components.map((each) => [each.name, each.state, each.availableReplicas, each.replicas, each.instances.map((i) => [i.name, i.site])]),
            [
                ['control-plane', 'running', 2, 2, [['control-plane-a', 'hetzner-fsn1'], ['control-plane-b', 'ovh-lim']]],
                ['madauth', 'degraded', 1, 2, []],
                ['dashboard', 'absent', 0, 0, []],
            ],
        );
        assert.deepEqual(report.sites.map((site) => site.id), ['hetzner-fsn1', 'ovh-lim']);
    });

    test('admins are no Members: no other route serves the platform Project', async () => {
        const admin = { authorization: `Bearer ${await token('alice', { roles: ['admin'] })}` };
        for (const path of [`/v1/projects/${PLATFORM.project.id}`, `/v1/projects/${PLATFORM.project.id}/databases`, `/v1/projects/${PLATFORM.project.id}/databases/${PLATFORM.database.id}`]) {
            assert.equal((await api.request(path, { headers: admin })).status, 404, path);
        }
        const accounts = (await (await api.request('/v1/accounts', { headers: admin })).json()) as Account[];
        assert.ok(!accounts.some((account) => account.id === PLATFORM.account.id));
    });

    test('Kubernetes not answering: the Sites cannot be read, 503; a Cluster not read is unknown, pods not listed are none', async () => {
        nodesDown = true;
        try {
            assert.equal((await asAdmin()).status, 503);
        } finally {
            nodesDown = false;
        }
        kubeDown = true;
        clusters.set(`db-${PLATFORM.database.id}`, 'connect ETIMEDOUT');
        try {
            const report = (await (await asAdmin()).json()) as PlatformReport;
            const [controlPlane] = report.databases;
            assert.deepEqual([controlPlane?.state, controlPlane?.failedOver, controlPlane?.instances], ['unknown', false, []]);
            assert.deepEqual(report.components[0]?.instances, []);
        } finally {
            kubeDown = false;
        }
    });
});

describe('The task to save the key-encryption key (decision 180)', () => {
    const asAdmin = async (method: string, path: string, body?: unknown, roles: string[] = ['admin']) =>
        api.request(`/v1/admin/key-encryption-key${path}`, {
            method,
            headers: { authorization: `Bearer ${await token('alice', { roles })}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    const key = Buffer.alloc(32, 1).toString('base64');
    const sha256 = createHash('sha256').update(key).digest('hex');

    test('only for an admin signed in: not another role, not an API key, not a Member', async () => {
        for (const [method, path] of [['GET', ''], ['POST', '/copy'], ['POST', '/confirm']] as const) {
            assert.equal((await call(method, `/v1/admin/key-encryption-key${path}`, 'alice')).status, 403);
            assert.equal((await asAdmin(method, path, undefined, ['support'])).status, 403);
            const withKey = await api.request(`/v1/admin/key-encryption-key${path}`, { method, headers: { authorization: 'Bearer madauth_alice_read' } });
            assert.equal(withKey.status, 403);
            assert.equal((await api.request(`/v1/admin/key-encryption-key${path}`, { method })).status, 401);
        }
    });

    test('open: the key and its SHA-256 are shown, never stored by a cache; a wrong SHA-256 does not close it', async () => {
        assert.deepEqual(await (await asAdmin('GET', '')).json(), { id: 'test-kek', saved: null });
        const copy = await asAdmin('POST', '/copy');
        assert.equal(copy.status, 200);
        assert.equal(copy.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await copy.json(), { id: 'test-kek', key, sha256 });
        assert.equal((await asAdmin('POST', '/confirm', { sha256: sha256.replace(/.$/, 'x') })).status, 400);
        assert.equal((await asAdmin('POST', '/confirm', {})).status, 400);
        assert.deepEqual(await (await asAdmin('GET', '')).json(), { id: 'test-kek', saved: null });
    });

    test('confirmed with the SHA-256 as pasted: who and when is kept, and the key is shown no more', async () => {
        const confirmed = await asAdmin('POST', '/confirm', { sha256: ` ${sha256.toUpperCase()}\n` });
        assert.equal(confirmed.status, 200);
        const task = (await confirmed.json()) as KeyEncryptionKeyTask;
        assert.equal(task.id, 'test-kek');
        assert.ok(task.saved !== null && !Number.isNaN(Date.parse(task.saved.at)));
        assert.equal(task.saved.by, 'alice@example.test');
        assert.equal((await asAdmin('POST', '/copy')).status, 409);
        const again = (await (await asAdmin('POST', '/confirm', { sha256 })).json()) as KeyEncryptionKeyTask;
        assert.deepEqual(again.saved, task.saved, 'the first confirmation stays');
        assert.deepEqual(((await (await asAdmin('GET', '')).json()) as KeyEncryptionKeyTask).saved, task.saved);
    });

    test('a key with another id has a task of its own, open', async () => {
        const rotated = parseKeyEncryptionKey('test-kek-2', Buffer.alloc(32, 2).toString('base64'));
        assert.ok(rotated.ok);
        assert.deepEqual(await kekTask(db.pool, rotated.value), { id: 'test-kek-2', saved: null });
    });
});

describe('The environment a definition names (decision 170)', () => {
    let projectId: string;
    const digest = `sha256:${'7'.repeat(64)}`;
    const services = (rest = '') => `/v1/projects/${projectId}/services${rest}`;
    const jobs = (rest = '') => `/v1/projects/${projectId}/jobs${rest}`;
    const secrets = (rest = '') => `/v1/projects/${projectId}/secrets${rest}`;
    const service = { name: 'api', image: 'ghcr.io/acme/env:v1', port: 8080, memoryMb: 256, cpuMillicores: 250 };
    const job = { name: 'scraper', image: 'ghcr.io/acme/env:v1', memoryMb: 256, cpuMillicores: 250 };
    const written = (name: string) => {
        const secret = appliedSecrets.filter((applied) => applied.metadata.namespace === `project-${projectId}` && applied.metadata.name === name).at(-1);
        return secret === undefined ? undefined : Object.fromEntries(Object.entries(secret.data).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')]));
    };
    const eventually = async (check: () => boolean) => {
        for (let attempt = 0; attempt < 50 && !check(); attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(check());
    };
    let api: ServiceDetails;
    let scraper: JobDetails;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'environment-tests' });
        projectId = ((await response.json()) as Project).id;
        images.set('acme/env:v1', digest);
        for (const name of ['API_KEY', 'SITE_LOGINS']) {
            assert.equal((await call('PUT', secrets(`/${name}`), 'alice', { value: `value of ${name}` })).status, 201);
        }
    });

    test('a Service without secrets and variables gets none; a Secret no definition names is unused', async () => {
        const response = await call('POST', services(), 'alice', { ...service, name: 'bare' });
        assert.equal(response.status, 201);
        const bare = (await response.json()) as ServiceDetails;
        assert.deepEqual(bare.secrets, []);
        assert.deepEqual(bare.variables, {});
        const listed = (await (await call('GET', secrets(), 'alice')).json()) as Secret[];
        assert.deepEqual(listed.map((secret) => secret.usedBy), [[], []]);
        const row = (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === bare.id);
        assert.deepEqual([row?.secrets, row?.variables], [[], {}]);
    });

    test('names that are no environment variable names, the platform\'s, twice, or both a Secret and a Variable: 400', async () => {
        for (const environment of [
            { secrets: ['1X'] },
            { secrets: ['OUP_KEYS_URL'] },
            { variables: { OUP_THING: 'x' } },
            { variables: { 'A-B': 'x' } },
            { secrets: ['API_KEY', 'API_KEY'] },
            { secrets: ['API_KEY'], variables: { API_KEY: 'x' } },
            { variables: { BIG: 'x'.repeat(32 * 1024 + 1) } },
        ]) {
            assert.equal((await call('POST', services(), 'alice', { ...service, ...environment })).status, 400, JSON.stringify(environment).slice(0, 60));
            assert.equal((await call('POST', jobs(), 'alice', { ...job, ...environment })).status, 400);
        }
    });

    test('a Secret the Project has not: 409, naming it', async () => {
        const refused = await call('POST', services(), 'alice', { ...service, secrets: ['API_KEY', 'MISSING'] });
        assert.equal(refused.status, 409);
        assert.deepEqual(((await refused.json()) as { unknown: string[] }).unknown, ['MISSING']);
        assert.equal((await call('POST', jobs(), 'alice', { ...job, secrets: ['MISSING'] })).status, 409);
        assert.equal((await db.pool.query(`select 1 from services where project_id = $1 and name = 'api'`, [projectId])).rowCount, 0);
    });

    test('a Service and a Job get a Kubernetes Secret of their own with the values they name; the operators get the lists', async () => {
        const created = await call('POST', services(), 'alice', { ...service, secrets: ['API_KEY'], variables: { LOG_LEVEL: 'debug', DATABASE_URL: 'postgres://mine' } });
        assert.equal(created.status, 201);
        api = (await created.json()) as ServiceDetails;
        assert.deepEqual(api.secrets, ['API_KEY']);
        assert.deepEqual(api.variables, { LOG_LEVEL: 'debug', DATABASE_URL: 'postgres://mine' });
        const createdJob = await call('POST', jobs(), 'alice', { ...job, secrets: ['SITE_LOGINS'], variables: { SITES: 'a,b' } });
        assert.equal(createdJob.status, 201);
        scraper = (await createdJob.json()) as JobDetails;
        assert.deepEqual(scraper.secrets, ['SITE_LOGINS']);
        await eventually(() => written(`svc-${api.id}-env`) !== undefined && written(`job-${scraper.id}-env`) !== undefined);
        assert.deepEqual(written(`svc-${api.id}-env`), { API_KEY: 'value of API_KEY' });
        assert.deepEqual(written(`job-${scraper.id}-env`), { SITE_LOGINS: 'value of SITE_LOGINS' });

        const row = (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === api.id);
        assert.deepEqual(row?.secrets, ['API_KEY']);
        assert.deepEqual(row?.variables, { LOG_LEVEL: 'debug', DATABASE_URL: 'postgres://mine' });
        assert.ok(row?.envVersion);
        // Without a Database of the Project's nothing sets DATABASE_URL but the Variable.
        assert.deepEqual(api.overridden, []);
        const jobRow = (await listJobRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.job.id === scraper.id);
        assert.deepEqual([jobRow?.secrets, jobRow?.variables], [['SITE_LOGINS'], { SITES: 'a,b' }]);

        const listed = (await (await call('GET', secrets(), 'alice')).json()) as Secret[];
        assert.deepEqual(
            listed.map((secret) => [secret.name, secret.usedBy]),
            [
                ['API_KEY', [{ kind: 'service', id: api.id, name: 'api' }]],
                ['SITE_LOGINS', [{ kind: 'job', id: scraper.id, name: 'scraper' }]],
            ],
        );
    });

    test("a Variable or Secret of a name the platform sets for the Project's Databases is marked as overridden", async () => {
        assert.equal((await call('PUT', secrets('/DATABASE_READ_URL_MAIN'), 'alice', { value: 'postgres://old' })).status, 201);
        assert.equal((await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 256, storageGb: 1 })).status, 201);
        const patched = await call('PATCH', jobs(`/${scraper.id}`), 'alice', {
            secrets: ['SITE_LOGINS', 'DATABASE_READ_URL_MAIN'],
            variables: { SITES: 'a,b', DATABASE_URL_OTHER: 'x' },
            databases: [{ name: 'main', access: 'owner' }],
        });
        assert.deepEqual(((await patched.clone().json()) as JobDetails).overridden, ['DATABASE_READ_URL_MAIN']);
        // Only for a definition that names the Database: another gets no such variable from the platform.
        assert.deepEqual(((await (await call('GET', services(`/${api.id}`), 'alice')).json()) as ServiceDetails).overridden, []);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { databases: [{ name: 'main', access: 'owner' }] })).status, 200);
        const listed = (await (await call('GET', services(), 'alice')).json()) as ServiceDetails[];
        assert.deepEqual(listed.find((candidate) => candidate.id === api.id)?.overridden, ['DATABASE_URL']);
        assert.deepEqual(listed.find((candidate) => candidate.name === 'bare')?.overridden, []);
        assert.equal((await call('PATCH', jobs(`/${scraper.id}`), 'alice', { secrets: ['SITE_LOGINS'], variables: { SITES: 'a,b' }, databases: [] })).status, 200);
        assert.equal((await call('DELETE', secrets('/DATABASE_READ_URL_MAIN'), 'alice')).status, 204);
    });

    test('a changed Secret rolls the Service that names it and no other', async () => {
        const versions = async () => Object.fromEntries((await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).map((row) => [row.service.name, row.envVersion]));
        const before = await versions();
        assert.equal((await call('PUT', secrets('/API_KEY'), 'alice', { value: 'rotated' })).status, 200);
        await eventually(() => written(`svc-${api.id}-env`)?.['API_KEY'] === 'rotated');
        for (let attempt = 0; attempt < 50 && (await versions())['api'] === before['api']; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const after = await versions();
        assert.notEqual(after['api'], before['api']);
        assert.equal(after['bare'], before['bare']);
    });

    test('a PATCH replaces a list or the map and leaves the one it does not give; a name stays one of the two', async () => {
        const patched = await call('PATCH', services(`/${api.id}`), 'alice', { variables: { LOG_LEVEL: 'info' } });
        assert.equal(patched.status, 200);
        const body = (await patched.json()) as ServiceDetails;
        assert.deepEqual(body.variables, { LOG_LEVEL: 'info' });
        assert.deepEqual(body.secrets, ['API_KEY']);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { variables: { API_KEY: 'x' } })).status, 400, 'API_KEY is one of its Secrets');
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { secrets: ['LOG_LEVEL'] })).status, 400, 'LOG_LEVEL is one of its Variables');
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { secrets: ['NOPE'] })).status, 409);
        assert.equal((await call('PATCH', jobs(`/${scraper.id}`), 'alice', { secrets: ['NOPE'] })).status, 409);
        const both = await call('PATCH', jobs(`/${scraper.id}`), 'alice', { secrets: ['SITE_LOGINS', 'API_KEY'], variables: {} });
        assert.deepEqual(((await both.json()) as JobDetails).secrets, ['SITE_LOGINS', 'API_KEY']);
        await eventually(() => written(`job-${scraper.id}-env`)?.['API_KEY'] === 'rotated');
    });

    test('a Secret a definition names cannot be deleted: 409, naming them; a run adds no name of the platform\'s', async () => {
        const refused = await call('DELETE', secrets('/API_KEY'), 'alice');
        assert.equal(refused.status, 409);
        const body = (await refused.json()) as { error: string; usedBy: { kind: string; name: string }[] };
        assert.deepEqual(body.usedBy.map((user) => `${user.kind} ${user.name}`).sort(), ['job scraper', 'service api']);
        assert.match(body.error, /Service api/);
        assert.equal((await call('POST', jobs(`/${scraper.id}/runs`), 'alice', { env: { OUP_KEYS_URL: 'http://evil' } })).status, 400);
    });

    test("a Service's pre-deploy Job is a Job of its Project; its deploy waits for that Job's run, and the Job cannot be deleted (decision 173)", async () => {
        assert.equal((await call('POST', services(), 'alice', { ...service, name: 'gated', preDeployJobId: '99999999-9999-4999-8999-999999999999' })).status, 409);
        assert.equal((await call('POST', services(), 'alice', { ...service, name: 'gated', preDeployJobId: 'migrate' })).status, 400, 'an id, not a name');
        const created = await call('POST', services(), 'alice', { ...service, name: 'gated', preDeployJobId: scraper.id });
        assert.equal(created.status, 201);
        const gated = (await created.json()) as ServiceDetails;
        assert.equal(gated.preDeployJobId, scraper.id);
        assert.equal(gated.state, 'pre-deploy');
        assert.equal(gated.preDeploy?.state, 'pending');
        const row = (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((candidate) => candidate.service.id === gated.id);
        assert.equal(row?.held, true, 'the operators leave it as it is');

        const refused = await call('DELETE', jobs(`/${scraper.id}`), 'alice');
        assert.equal(refused.status, 409);
        assert.deepEqual(((await refused.json()) as { services: string[] }).services, ['gated']);

        await db.pool.query(`update services set pre_deploy_state = 'failed', pre_deploy_run = 'job-x-pd1' where id = $1`, [gated.id]);
        const failed = (await (await call('GET', services(`/${gated.id}`), 'alice')).json()) as ServiceDetails;
        assert.deepEqual([failed.state, failed.preDeploy], ['pre-deploy-failed', { state: 'failed', runId: 'job-x-pd1' }]);

        const released = await call('PATCH', services(`/${gated.id}`), 'alice', { preDeployJobId: null });
        assert.equal(released.status, 200);
        const body = (await released.json()) as ServiceDetails;
        assert.deepEqual([body.preDeployJobId, body.preDeploy, body.state], [null, null, 'deploying']);
        assert.equal((await call('DELETE', services(`/${gated.id}`), 'alice')).status, 202);
    });

    test('naming no Secret any more, and deleting, removes the Kubernetes Secret; the Secret can then go', async () => {
        const removedNow = () => removedObjects.filter((object) => object.namespace === `project-${projectId}`).map((object) => `${object.kind} ${object.name}`);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { secrets: [] })).status, 200);
        await eventually(() => removedNow().includes(`Secret svc-${api.id}-env`));
        assert.equal((await call('DELETE', jobs(`/${scraper.id}`), 'alice')).status, 202);
        await eventually(() => removedNow().includes(`Secret job-${scraper.id}-env`));
        assert.equal((await call('DELETE', secrets('/API_KEY'), 'alice')).status, 204);
    });
});

describe('The Databases a definition names (decision 173)', () => {
    let projectId: string;
    let main: { id: string };
    const services = (rest = '') => `/v1/projects/${projectId}/services${rest}`;
    const jobs = (rest = '') => `/v1/projects/${projectId}/jobs${rest}`;
    const service = { name: 'api', image: 'ghcr.io/acme/dbs:v1', port: 8080, memoryMb: 256, cpuMillicores: 250 };
    const job = { name: 'nightly-report', image: 'ghcr.io/acme/dbs:v1', memoryMb: 256, cpuMillicores: 250 };
    const rolesIn = async (databaseId: string) =>
        ((await listDatabaseRows(db.pool)).find((row) => row.database.id === databaseId)?.roles ?? []).flatMap((role) => ('name' in role ? [role] : []));
    const serviceRow = async (id: string) => (await listServiceRows(db.pool, 'hetzner-fsn1', projectId)).find((row) => row.service.id === id);
    const secretOf = (roleId: string) => appliedSecrets.filter((secret) => secret.metadata.name === `pg-role-${roleId}`).at(-1);
    const eventually = async (check: () => boolean) => {
        for (let attempt = 0; attempt < 50 && !check(); attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(check());
    };
    let api: ServiceDetails;

    before(async () => {
        const response = await call('POST', '/v1/projects', 'alice', { accountId: accountA, name: 'database-naming' });
        projectId = ((await response.json()) as Project).id;
        images.set('acme/dbs:v1', `sha256:${'9'.repeat(64)}`);
        main = (await (await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'main', memoryMb: 256, storageGb: 1 })).json()) as { id: string };
        assert.equal((await call('POST', `/v1/projects/${projectId}/databases`, 'alice', { name: 'events', memoryMb: 256, storageGb: 1 })).status, 201);
    });

    test('a Service that names no Database reaches none, though the Project has two', async () => {
        const created = await call('POST', services(), 'alice', { ...service, name: 'bare' });
        assert.equal(created.status, 201);
        const bare = (await created.json()) as ServiceDetails;
        assert.deepEqual(bare.databases, []);
        assert.deepEqual((await serviceRow(bare.id))?.databases, []);
        assert.deepEqual(await rolesIn(main.id), []);
    });

    test('a Database the Project has not: 409, naming it; a name twice or an access that is none: 400', async () => {
        const unknown = await call('POST', services(), 'alice', { ...service, databases: [{ name: 'main' }, { name: 'nope' }] });
        assert.equal(unknown.status, 409);
        assert.deepEqual(((await unknown.json()) as { unknown: string[] }).unknown, ['nope']);
        assert.equal((await call('POST', services(), 'alice', { ...service, databases: [{ name: 'main' }, { name: 'main', access: 'owner' }] })).status, 400);
        assert.equal((await call('POST', services(), 'alice', { ...service, databases: [{ name: 'main', access: 'write' }] })).status, 400);
        assert.equal((await call('POST', jobs(), 'alice', { ...job, databases: [{ name: 'nope' }] })).status, 409);
        assert.equal((await db.pool.query(`select 1 from services where project_id = $1 and name = 'api'`, [projectId])).rowCount, 0);
    });

    test('named without an access, it gets a role of its own there: svc_<name>, its password in a Secret, in the Cluster with a login', async () => {
        const created = await call('POST', services(), 'alice', { ...service, databases: [{ name: 'main' }, { name: 'events', access: 'owner' }] });
        assert.equal(created.status, 201);
        api = (await created.json()) as ServiceDetails;
        assert.deepEqual(api.databases, [
            { name: 'main', access: 'own' },
            { name: 'events', access: 'owner' },
        ]);
        const [role] = await rolesIn(main.id);
        assert.deepEqual([role?.name, role?.login], ['svc_api', true]);
        // The Cluster is told of the role at once; the Service waits until the Database says the role is there.
        const waiting = await serviceRow(api.id);
        assert.deepEqual([waiting?.held, waiting?.databases[0]?.role], [true, undefined]);
        await confirmRoles();
        const row = await serviceRow(api.id);
        assert.deepEqual(row?.databases.map((database) => [database.name, database.access, database.role?.name]), [
            ['main', 'own', 'svc_api'],
            ['events', 'owner', undefined],
        ]);
        assert.equal(row?.databases[0]?.role?.id, role?.id);
        assert.equal(row?.held, undefined, 'its role is there: nothing to wait for');
        // The password is in the Secret CloudNativePG and the pods read, as the role's user.
        await eventually(() => secretOf(role?.id ?? '') !== undefined);
        const secret = secretOf(role?.id ?? '');
        assert.equal(secret?.type, 'kubernetes.io/basic-auth');
        assert.equal(Buffer.from(secret?.data['username'] ?? '', 'base64').toString(), 'svc_api');
        assert.ok(Buffer.from(secret?.data['password'] ?? '', 'base64').toString().length >= 32);
        // A Job's is job_<name>, its name's - as _.
        const madeJob = await call('POST', jobs(), 'alice', { ...job, databases: [{ name: 'main' }] });
        assert.equal(madeJob.status, 201);
        assert.deepEqual((await rolesIn(main.id)).map((r) => r.name), ['svc_api', 'job_nightly_report']);
    });

    test('a role lives as long as its Service: no login while the Database is not named, the same role again when it is', async () => {
        const [before] = await rolesIn(main.id);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { databases: [{ name: 'events', access: 'owner' }] })).status, 200);
        const [off] = await rolesIn(main.id);
        assert.deepEqual([off?.id, off?.login], [before?.id, false]);
        assert.deepEqual((await serviceRow(api.id))?.databases.map((database) => database.name), ['events']);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { databases: [{ name: 'main' }] })).status, 200);
        const [again] = await rolesIn(main.id);
        assert.deepEqual([again?.id, again?.login], [before?.id, true], 'with its password and its grants');
        assert.equal((await serviceRow(api.id))?.held, true, 'its login is not back yet');
        await confirmRoles();
        assert.equal((await serviceRow(api.id))?.held, undefined);
        // A change that says nothing of Databases leaves the list.
        const scaled = (await (await call('PATCH', services(`/${api.id}`), 'alice', { replicas: 2 })).json()) as ServiceDetails;
        assert.deepEqual(scaled.databases, [{ name: 'main', access: 'own' }]);
    });

    test("a definition stored without its role (a failure in between) is held, and gets the role from the next write of the Project's Secrets", async () => {
        const created = await call('POST', services(), 'alice', { ...service, name: 'late', databases: [{ name: 'main' }] });
        const late = (await created.json()) as ServiceDetails;
        await db.pool.query('delete from definition_roles where service_id = $1', [late.id]);
        assert.equal((await serviceRow(late.id))?.held, true, 'its pods would start without the URL');
        assert.ok((await syncProjectSecrets({ pool: db.pool, kube, kek: domainDeps.kek }, projectId)).ok);
        await confirmRoles();
        const row = await serviceRow(late.id);
        assert.deepEqual([row?.held, row?.databases[0]?.role?.name], [undefined, 'svc_late']);
        assert.equal((await call('DELETE', services(`/${late.id}`), 'alice')).status, 202);
    });

    test('where there can be no role of its own: a name too long for one, and a Database from before the group roles', async () => {
        const long = 'x'.repeat(60);
        assert.equal((await call('POST', services(), 'alice', { ...service, name: long, databases: [{ name: 'main' }] })).status, 400);
        assert.equal((await call('POST', services(), 'alice', { ...service, name: long, databases: [{ name: 'main', access: 'owner' }] })).status, 201);
        await db.pool.query(`update databases set group_roles = false where project_id = $1 and name = 'events'`, [projectId]);
        const refused = await call('PATCH', services(`/${api.id}`), 'alice', { databases: [{ name: 'events' }] });
        assert.equal(refused.status, 409);
        assert.match(((await refused.json()) as { error: string }).error, /created before/);
        assert.equal((await call('PATCH', services(`/${api.id}`), 'alice', { databases: [{ name: 'main' }, { name: 'events', access: 'owner' }] })).status, 200);
    });

    test('a named Database cannot be deleted; a deleted Service leaves its role without a login', async () => {
        const refused = await call('DELETE', `/v1/projects/${projectId}/databases/${main.id}`, 'alice');
        assert.equal(refused.status, 409);
        // The Service with the long name names it too, as its owner.
        assert.match(((await refused.json()) as { error: string }).error, /^Service api, Service x+, Job nightly-report name this Database/);
        assert.equal((await call('DELETE', services(`/${api.id}`), 'alice')).status, 202);
        const roles = await rolesIn(main.id);
        assert.deepEqual(roles.map((role) => [role.name, role.login]), [
            ['svc_api', false],
            ['job_nightly_report', true],
            // Of the Service deleted in the test before.
            ['svc_late', false],
        ]);
    });
});
