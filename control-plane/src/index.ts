/**
 * openupstream control plane.
 *
 * Owns accounts, projects, databases, buckets, services, the routing table,
 * secrets, API keys and usage events. Provisions by writing rows that the
 * operators reconcile into Kubernetes objects; carries out deletes itself
 * (src/cleanup.ts) and renders the Projects' Secrets, whose key only it
 * holds (src/secrets/render.ts).
 *
 * Three HTTP servers: the public API on PORT (src/api) and the internal API
 * for the operators on INTERNAL_PORT (src/internal), the Site checks for
 * Prometheus on METRICS_PORT (src/metrics); with WAITLIST_URL a
 * fourth, the waitlist page on WAITLIST_PORT (src/waitlist). At startup it applies
 * pending migrations and seeds the platform's own rows. Settings:
 * src/config.ts.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { KubeConfig } from '@kubernetes/client-node';
import { INTERNAL_API_AUDIENCE, KEYS_AUDIENCE } from '@openupstream/sdk';
import pg from 'pg';
import { createApi } from './api/app.js';
import { accessTokenVerifier, apiKeyVerifier, keysFrom, madauthAuthenticator, sessionVerifier } from './api/auth.js';
import { removeUser } from './accounts/members.js';
import { getAccountRecord, liftHold, placeHold } from './accounts/store.js';
import { s3BackupStore } from './backups.js';
import { cleanupPass } from './cleanup.js';
import { growthPass } from './databases/growth.js';
import { forgetDroppedRoles, revokeApiKey } from './databases/roles.js';
import { prometheusClient } from './prometheus.js';
import { meteringPass } from './usage/meter.js';
import { accountUsage } from './usage/store.js';
import { configFrom } from './config.js';
import { listDatabaseRows } from './databases/rows.js';
import { txtLookup } from './domains/dns.js';
import { ensureDefaultDomains } from './domains/store.js';
import { garageStorage } from './garage.js';
import { listenForChanges, pgListenClient } from './db/changes.js';
import { migrate } from './db/migrate.js';
import { tokenReviewAuthenticator } from './internal/auth.js';
import { createInternalServer } from './internal/server.js';
import { CALLER_LIMIT, CALL_LIMIT, REFUSAL_LIMIT, createKeyApiServer, rememberingAuthenticator } from './keys/api.js';
import { limitedCalls, recordKeyCall } from './keys/calls.js';
import { rateLimiter } from './keys/limit.js';
import { keyForCall, openKeyMaterial } from './keys/store.js';
import { controlPlaneKube } from './kube.js';
import { siteReader } from './sites.js';
import { createMetricsApp } from './metrics.js';
import { platformRowsMissing, seedPlatform } from './platform.js';
import { type Message, sesClient, sesSend } from './mail.js';
import { registryDeps } from './registry.js';
import { err, ok } from './result.js';
import { listDomainRoutings } from './routes/store.js';
import { secretsPass } from './secrets/render.js';
import { deployMetrics, deployTimesPass } from './services/deploy-times.js';
import { preDeployPass } from './services/pre-deploy.js';
import { definitionRolesPass, runCleanup } from './databases/cleanup.js';
import { readLogins, roleReadinessPass } from './databases/readiness.js';
import { runSetup, setupPass } from './databases/setup.js';
import { readLeftovers, retiredNamesPass } from './databases/retired.js';
import { listServiceRows } from './services/store.js';
import { listJobRows } from './jobs/store.js';
import { createWaitlistSite } from './waitlist/site.js';

const log = (entry: Record<string, unknown>): void =>
    console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

/** Any numbers will do, as long as nothing else in this database uses them. */
const CLEANUP_LOCK = 7_310_001;
const SECRETS_LOCK = 7_310_002;
const GROWTH_LOCK = 7_310_003;
const PRE_DEPLOY_LOCK = 7_310_005;
const ROLE_CLEANUP_LOCK = 7_310_006;
/** How often a waiting pre-deploy run is looked at: a deploy waits for it, so far more often than the other passes. */
const PRE_DEPLOY_INTERVAL_MS = 3_000;
const METERING_LOCK = 7_310_004;
// Not ROLE_CLEANUP_LOCK's number, which it had: each skipped its pass while the other ran.
const DEPLOY_TIMES_LOCK = 7_310_007;
const ROLE_READINESS_LOCK = 7_310_008;
/** The setup of Databases added to a running server (decision 189). */
const DATABASE_SETUP_LOCK = 7_310_009;
/** Freeing a deleted Database's name on its server once it is gone (decision 189). */
const RETIRED_NAMES_LOCK = 7_310_010;
/** How often the roles that nothing has confirmed are asked about: a deploy waits for it, and a pass without one is one query. */
const ROLE_READINESS_INTERVAL_MS = 1_000;
/** How often the open deploys are looked at: a deploy's end is the one step timed by the pass itself (decision 177). */
const DEPLOY_TIMES_INTERVAL_MS = 3_000;

/**
 * Runs `pass` every interval until stopped. Both replicas run the loop; a
 * session advisory lock lets only one of them do a pass at a time. A failed
 * pass is logged and the next one retries.
 */
async function runExclusively(
    name: string,
    pool: pg.Pool,
    lock: number,
    pass: () => Promise<void>,
    intervalMs: number,
    signal: AbortSignal,
    log: (entry: Record<string, unknown>) => void,
): Promise<void> {
    while (!signal.aborted) {
        const connected = await pool.connect().then(
            (client) => ({ ok: true as const, client }),
            (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }),
        );
        if (!connected.ok) {
            // E.g. our Database is failing over: wait for the next pass.
            log({ msg: `${name} pass skipped: no database connection`, error: connected.error });
            await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
            continue;
        }
        const { client } = connected;
        const attempt = client
            .query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [lock])
            .then(async ({ rows }) => {
                if (rows[0]?.locked === true) {
                    await pass().finally(() => client.query('select pg_advisory_unlock($1)', [lock]));
                }
            });
        await attempt.then(
            () => client.release(),
            (error: unknown) => {
                log({ msg: `${name} pass failed`, error: error instanceof Error ? error.message : String(error) });
                // The connection may hold the lock in an unknown state; do not reuse it.
                client.release(true);
            },
        );
        await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
    }
}

/** A request for usage waits this long for Prometheus, then answers unmeasured; the passes wait longer. */
const USAGE_PROMETHEUS_TIMEOUT_MS = 5_000;

async function main(): Promise<void> {
    const config = configFrom(process.env);
    if (!config.ok) {
        log({ msg: 'invalid configuration', problems: config.error });
        process.exit(1);
    }
    const { databaseUrl, auth, backup } = config.value;
    const applied = await migrate(databaseUrl);
    log({ msg: 'migrations applied', applied });
    const pool = new pg.Pool({ connectionString: databaseUrl });
    // A failover or switchover of our Database ends idle connections; without
    // a listener the pool's 'error' event would end the process.
    pool.on('error', (error) => log({ msg: 'idle database connection lost', error: error.message }));
    const kubeConfig = new KubeConfig();
    kubeConfig.loadFromDefault();
    const kube = controlPlaneKube(kubeConfig);
    const sites = siteReader(() => kube.listNodes(), undefined, undefined, log);
    // A billing service needs its Database (ARCHITECTURE.md, decision 79).
    const billing = config.value.billingCallers.size > 0;
    // The platform's Databases are seeded in the default Site (ADR-0007). Only
    // a missing row needs it: a cluster whose nodes are not labelled yet still
    // starts, and its requests that need a Site answer 503 until they are.
    if (await platformRowsMissing(pool, { billing })) {
        const startSites = await sites();
        if (!startSites.ok || startSites.value.default === undefined) {
            log({ msg: 'cannot seed the platform Databases: no default Site', error: startSites.ok ? 'no node carries the compute label' : startSites.error });
            process.exit(1);
        }
        await seedPlatform(pool, { billing, homeSite: startSites.value.default });
    }
    const domains = await ensureDefaultDomains(pool, config.value.customerDomain);
    if (domains > 0) {
        log({ msg: 'default Domains created for existing Projects', domains });
    }
    const storage = garageStorage(config.value.garage);

    const stop = new AbortController();
    // The operators' long-polls wait for these (decision 178).
    const changes = listenForChanges(pgListenClient(databaseUrl), log, stop.signal);
    const internal = createInternalServer({
        authenticate: tokenReviewAuthenticator(kubeConfig, INTERNAL_API_AUDIENCE),
        allowedCallers: config.value.allowedCallers,
        billingCallers: config.value.billingCallers,
        routesCallers: config.value.routesCallers,
        servicesCallers: config.value.servicesCallers,
        jobsCallers: config.value.jobsCallers,
        madauthCallers: config.value.madauthCallers,
        listDatabaseRows: () => listDatabaseRows(pool, config.value.customerDomain),
        listDomainRoutings: () => listDomainRoutings(pool),
        listServiceRows: async () => {
            const site = await sites();
            return site.ok && site.value.default !== undefined ? ok(await listServiceRows(pool, site.value.default)) : err('cannot read the default Site');
        },
        listJobRows: async () => {
            const site = await sites();
            return site.ok && site.value.default !== undefined ? ok(await listJobRows(pool, site.value.default)) : err('cannot read the default Site');
        },
        getAccount: (id) => getAccountRecord(pool, id),
        accountUsage: (accountId, month) => accountUsage(pool, accountId, month),
        placeHold: (accountId, reason) => placeHold(pool, accountId, reason),
        liftHold: (accountId, reason) => liftHold(pool, accountId, reason),
        removeUser: async (subject) => {
            const removed = await removeUser(pool, subject);
            log({ msg: 'deleted madAuth user removed from their Accounts', accounts: removed.accounts, droppedRoles: removed.dropped.length });
            for (const accountId of removed.ownerless) {
                // decision 143: the operator of the installation gives the Account a new owner by hand.
                log({ level: 'error', msg: 'Account left without an owner: its last owner deleted their madAuth user', accountId });
            }
            await forgetDroppedRoles(pool, kube, removed.dropped, log);
        },
        revokeApiKey: async (subject, apiKeyId) => {
            const dropped = await revokeApiKey(pool, subject, apiKeyId);
            log({ msg: 'revoked API key recorded', droppedRoles: dropped.length });
            await forgetDroppedRoles(pool, kube, dropped, log);
        },
        changes,
        stop: stop.signal,
        log,
    });
    internal.listen(config.value.internalPort);

    // The key API (decision 167): a pod's token is checked by the Kubernetes API, once a minute per pod.
    // Calls above the rate limit are counted here and written once a minute (decision 169).
    const limited = limitedCalls({
        keyIdOf: async (caller, name) => (await keyForCall(pool, caller, name))?.id,
        record: (call) => recordKeyCall(pool, call),
        log,
    });
    const limitedFlush = setInterval(() => void limited.flush(), 60_000);
    const keys = createKeyApiServer({
        authenticate: rememberingAuthenticator(tokenReviewAuthenticator(kubeConfig, KEYS_AUDIENCE)),
        keyForCall: (caller, name) => keyForCall(pool, caller, name),
        openMaterial: (projectId, keyId, version) => openKeyMaterial(pool, config.value.kek, projectId, keyId, version),
        record: (call) => recordKeyCall(pool, call),
        limits: { callers: rateLimiter(CALLER_LIMIT), calls: rateLimiter(CALL_LIMIT), refusals: rateLimiter(REFUSAL_LIMIT), limited: limited.note },
        log,
    });
    keys.listen(config.value.keysPort);

    const madauthKeys = keysFrom(auth.jwks === undefined ? { jwksUrl: new URL('/.well-known/jwks.json', auth.madauthUrl).href } : { jwks: auth.jwks });
    const sessions = sessionVerifier({ issuer: auth.issuer, keys: madauthKeys });
    const api = createApi({
        pool,
        kube,
        sites,
        storage,
        kek: config.value.kek,
        registry: registryDeps(),
        customerDomain: config.value.customerDomain,
        platformDomain: config.value.platformDomain,
        ...(config.value.prometheusUrl === undefined ? {} : { prometheus: prometheusClient(config.value.prometheusUrl, fetch, USAGE_PROMETHEUS_TIMEOUT_MS) }),
        databaseVolumes: config.value.databaseVolumes,
        ...(config.value.waitlist === undefined ? {} : { waitlistDomain: new URL(config.value.waitlist.url).hostname }),
        ...(config.value.websiteProjectId === undefined ? {} : { websiteProjectId: config.value.websiteProjectId }),
        lookupTxt: txtLookup(),
        newAccountHolds: config.value.newAccountHolds,
        ...(auth.cliClientId === undefined ? {} : { cliLogin: { issuer: auth.issuer, clientId: auth.cliClientId } }),
        cookieSessions: sessions,
        authenticate: madauthAuthenticator(
            sessions,
            apiKeyVerifier(auth.madauthUrl),
            accessTokenVerifier({ issuer: auth.issuer, keys: madauthKeys, clientIds: auth.cliClientId === undefined ? [] : [auth.cliClientId] }),
        ),
        log,
    });
    const server = serve({ fetch: api.fetch, port: config.value.port });
    const deploys = deployMetrics();
    const metrics = serve({ fetch: createMetricsApp(sites, deploys.render).fetch, port: config.value.metricsPort });

    const { waitlist } = config.value;
    const waitlistServer =
        waitlist === undefined
            ? undefined
            : serve({
                  fetch: createWaitlistSite({
                      pool,
                      url: waitlist.url,
                      imprint: waitlist.imprint,
                      sendMail:
                          waitlist.mail.kind === 'ses'
                              ? sesSend(sesClient(waitlist.mail.region), waitlist.mail.from)
                              : // The dev cluster: the link goes to the log instead of a mailbox.
                                async (to: string, message: Message) => {
                                    log({ msg: 'waitlist e-mail (not sent: WAITLIST_MAIL=log)', to, subject: message.subject, text: message.text });
                                    return ok(undefined);
                                },
                      log,
                  }).fetch,
                  port: waitlist.port,
              });
    log({
        msg: 'control plane listening',
        port: config.value.port,
        internalPort: config.value.internalPort,
        metricsPort: config.value.metricsPort,
        keysPort: config.value.keysPort,
        allowedCallers: [...config.value.allowedCallers],
        billingCallers: [...config.value.billingCallers],
        newAccountHolds: config.value.newAccountHolds,
        usageAndMetering: config.value.prometheusUrl === undefined ? 'off (no PROMETHEUS_URL)' : config.value.prometheusUrl,
        storageAutoGrow: config.value.prometheusUrl === undefined ? 'off (no PROMETHEUS_URL)' : config.value.databaseVolumes === 'shared' ? 'off (DATABASE_VOLUMES=shared)' : 'on',
        waitlist: waitlist === undefined ? 'off' : { url: waitlist.url, port: waitlist.port, mail: waitlist.mail.kind },
    });

    process.once('SIGTERM', () => {
        stop.abort();
        server.close();
        internal.close();
        keys.close();
        clearInterval(limitedFlush);
        metrics.close();
        waitlistServer?.close();
    });
    const defaultSite = async () => {
        const site = await sites();
        return site.ok ? site.value.default : undefined;
    };
    const cleanupDeps = { pool, kube, backups: s3BackupStore(backup), storage, retention: backup.retention, log };
    const secretsDeps = { pool, kube, kek: config.value.kek, log };
    const interval = config.value.cleanupIntervalMs;
    const prometheusUrl = config.value.prometheusUrl;
    await Promise.all([
        runExclusively('cleanup', pool, CLEANUP_LOCK, () => cleanupPass(cleanupDeps), interval, stop.signal, log),
        runExclusively('secrets', pool, SECRETS_LOCK, () => secretsPass(secretsDeps), interval, stop.signal, log),
        runExclusively('role cleanup', pool, ROLE_CLEANUP_LOCK, () => definitionRolesPass({ pool, kek: config.value.kek, runCleanup, log }), interval, stop.signal, log),
        runExclusively(
            'role readiness',
            pool,
            ROLE_READINESS_LOCK,
            () => roleReadinessPass({ pool, kek: config.value.kek, kube, readLogins, log }),
            ROLE_READINESS_INTERVAL_MS,
            stop.signal,
            log,
        ),
        runExclusively('database setup', pool, DATABASE_SETUP_LOCK, () => setupPass({ pool, kek: config.value.kek, runSetup, log }), ROLE_READINESS_INTERVAL_MS * 5, stop.signal, log),
        runExclusively('retired names', pool, RETIRED_NAMES_LOCK, () => retiredNamesPass({ pool, kek: config.value.kek, readLeftovers, log }), ROLE_READINESS_INTERVAL_MS * 15, stop.signal, log),
        runExclusively(
            'pre-deploy',
            pool,
            PRE_DEPLOY_LOCK,
            () => preDeployPass({ pool, kube, defaultSite, log }),
            PRE_DEPLOY_INTERVAL_MS,
            stop.signal,
            log,
        ),
        runExclusively(
            'deploy-times',
            pool,
            DEPLOY_TIMES_LOCK,
            () => deployTimesPass({ pool, kube, defaultSite, metrics: deploys, log }),
            DEPLOY_TIMES_INTERVAL_MS,
            stop.signal,
            log,
        ),
        // Shared volumes report their node's disk, not the Database's, and cannot grow (decision 124).
        ...(prometheusUrl === undefined || config.value.databaseVolumes === 'shared'
            ? []
            : [runExclusively('growth', pool, GROWTH_LOCK, () => growthPass({ pool, kube, prometheus: prometheusClient(prometheusUrl), log }), interval, stop.signal, log)]),
        ...(prometheusUrl === undefined
            ? []
            : [runExclusively('metering', pool, METERING_LOCK, () => meteringPass({ pool, prometheus: prometheusClient(prometheusUrl), storage, log }), interval, stop.signal, log)]),
    ]);
    // What was counted since the last minute's flush, before the pool goes.
    await limited.flush();
    await pool.end();
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
    main().catch((error: unknown) => {
        log({ msg: 'control plane failed', error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    });
}
