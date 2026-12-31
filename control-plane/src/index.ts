/**
 * openupstream control plane.
 *
 * Owns accounts, projects, databases, buckets, services, the routing table,
 * secrets, API keys and usage events. Provisions by writing rows that the
 * operators reconcile into Kubernetes objects; carries out deletes itself
 * (src/cleanup.ts) and renders the Projects' Secrets, whose key only it
 * holds (src/secrets/render.ts).
 *
 * Its HTTP servers: the public API on PORT (src/api) and the internal API
 * for the operators on INTERNAL_PORT (src/internal), the Site checks for
 * Prometheus on METRICS_PORT (src/metrics), the key API on KEYS_PORT
 * (src/keys), the mail API on MAIL_PORT (src/mail/api.ts), Functions' components for the runner on COMPONENTS_PORT
 * (src/functions/components.ts); while SIGNUP=closed also the waitlist on
 * WAITLIST_PORT (src/waitlist). At startup it applies
 * pending migrations and seeds the platform's own rows. Settings:
 * src/config.ts.
 */
import { ciTokenDeps } from './accounts/trust.js';
import { serve } from '@hono/node-server';
import { KubeConfig } from '@kubernetes/client-node';
import { INTERNAL_API_AUDIENCE, KEYS_AUDIENCE, MAIL_AUDIENCE } from '@openupstream/sdk';
import pg from 'pg';
import { createApi } from './api/app.js';
import { lockPool, runExclusively } from './exclusive.js';
import { accessTokenVerifier, apiKeyVerifier, keysFrom, madauthAuthenticator, sessionVerifier } from './api/auth.js';
import { removeUser } from './accounts/members.js';
import { getAccountRecord, liftHold, placeHold } from './accounts/store.js';
import { s3BackupStore } from './backups.js';
import { cleanupPass } from './cleanup.js';
import { createComponentsApp } from './functions/components.js';
import { listFunctionRows, readComponent } from './functions/store.js';
import { growthBlockedMetrics, growthPass, readGrowthSettings } from './databases/growth.js';
import { forgetDroppedRoles, revokeApiKey } from './databases/roles.js';
import { prometheusAlertsClient, prometheusClient } from './prometheus.js';
import { meteringPass } from './usage/meter.js';
import { accountUsage } from './usage/store.js';
import { type MailConfig, configFrom } from './config.js';
import { listDatabaseRows } from './databases/rows.js';
import { delegationsPass, dnsZoneRemoved, listDnsZoneRows, reportDnsZone } from './dns/serving.js';
import { delegationDeps, delegationLookup, dsLookup } from './dns/delegation.js';
import { txtLookup } from './domains/dns.js';
import { ensureDefaultDomains } from './domains/store.js';
import { garageStorage } from './garage.js';
import { listenForChanges, pgListenClient } from './db/changes.js';
import { drainable } from './drain.js';
import { migrate } from './db/migrate.js';
import { tokenReviewAuthenticator } from './internal/auth.js';
import { createInternalServer } from './internal/server.js';
import { CALLER_LIMIT, CALL_LIMIT, REFUSAL_LIMIT, createKeyApiServer, rememberingAuthenticator } from './keys/api.js';
import { limitedCalls, recordKeyCall } from './keys/calls.js';
import { rateLimiter } from './keys/limit.js';
import { keyForCall, openKeyMaterial } from './keys/store.js';
import { controlPlaneKube, podResizeKube, resourcePodsLister } from './kube.js';
import { eventsPass } from './events/record.js';
import { SIZING_INTERVAL_MS, sizingPass } from './services/sizing.js';
import { siteReader } from './sites.js';
import { createMetricsApp } from './metrics.js';
import { platformRowsMissing, seedPlatform } from './platform.js';
import { createMailApiServer } from './mail/api.js';
import { mailBudget } from './mail/budget.js';
import { mailDns, mailDomainsPass } from './mail/check.js';
import { ensureDkimKeys } from './mail/keys.js';
import { leaseDeliveries, leasedContent, recordOutcomes } from './mail/queue.js';
import { mailMetrics, readMailMetrics } from './mail/metrics.js';
import { recordReturn } from './mail/returns.js';
import { sendMessage } from './mail/send.js';
import { mailAccountsPass } from './mail/standing.js';
import { webhookCalls } from './mail/webhook-call.js';
import { type Message, sesClient, sesSend } from './mail.js';
import { registryDeps } from './registry.js';
import { err, ok } from './result.js';
import { isInvited } from './accounts/invitations.js';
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
const MEMORY_SIZING_LOCK = 7_310_011;
const EVENTS_LOCK = 7_310_012;
const MAIL_DOMAINS_LOCK = 7_310_014;
/** How often the Mail domains whose check is due are looked for (decision 255). */
const MAIL_DOMAINS_INTERVAL_MS = 30_000;
const MAIL_WEBHOOKS_LOCK = 7_310_015;
/** How often the webhook calls that are due are started (decision 265). */
const MAIL_WEBHOOKS_INTERVAL_MS = 1_000;
const MAIL_ACCOUNTS_LOCK = 7_310_016;
/** How often Accounts leave probation and owners are told of a pause (decision 266). */
const MAIL_ACCOUNTS_INTERVAL_MS = 60_000;
/** How often the stops of Services' and runs' containers are recorded (decision 203); Kubernetes keeps a container's last stop until its next. */
const EVENTS_INTERVAL_MS = 30_000;
const DNS_DELEGATIONS_LOCK = 7_310_013;
const DNS_DELEGATIONS_INTERVAL_MS = 60_000;
/** How often the roles that nothing has confirmed are asked about: a deploy waits for it, and a pass without one is one query. */
const ROLE_READINESS_INTERVAL_MS = 1_000;
/** How often the open deploys are looked at: a deploy's end is the one step timed by the pass itself (decision 177). */
const DEPLOY_TIMES_INTERVAL_MS = 3_000;
/** How long a request or pass waits for one of the pool's connections before it fails. */
const POOL_WAIT_MS = 10_000;
/** How long the requests under way at SIGTERM may take, which with the preStop pause stays below the pod's `terminationGracePeriodSeconds` (deploy/control-plane.yaml). */
const DRAIN_LIMIT_MS = 20_000;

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
    // A request or pass waits this long for a free connection, then fails
    // and is logged, rather than hanging (decision 191).
    const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: POOL_WAIT_MS });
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
    const { mailHostDomain } = config.value;
    const mailHost = mailHostDomain === undefined ? undefined : { hostDomain: mailHostDomain, dns: mailDns(), budget: mailBudget() };
    if (mailHost !== undefined) {
        const selectors = await ensureDkimKeys(pool, config.value.kek);
        if (selectors.length > 0) {
            log({ msg: 'DKIM keys created: publish their TXT records (GET /v1/admin/mail)', selectors });
        }
    }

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
        functionsCallers: config.value.functionsCallers,
        dnsCallers: config.value.dnsCallers,
        mailCallers: config.value.mailCallers,
        ...(mailHost === undefined
            ? {}
            : {
                  mail: {
                      lease: (asking) => leaseDeliveries(pool, config.value.kek, asking),
                      content: (messageId) => leasedContent(pool, config.value.kek, messageId),
                      record: (outcomes) => recordOutcomes(pool, outcomes),
                      returned: (returned) => recordReturn(pool, config.value.kek, returned),
                  },
              }),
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
        listFunctionRows: () => listFunctionRows(pool),
        // Without DNS hosting nothing is published, and nothing removed either.
        listDnsZoneRows: async () => (config.value.dnsHosting === undefined ? [] : listDnsZoneRows(pool, config.value.dnsHosting)),
        reportDnsZone: async (zoneId, report) => (config.value.dnsHosting === undefined ? undefined : reportDnsZone(pool, config.value.dnsHosting, zoneId, report)),
        dnsZoneRemoved: (removalId) => dnsZoneRemoved(pool, removalId),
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
        isInvited: (emailSha256Hex) => isInvited(pool, emailSha256Hex),
        changes,
        stop: stop.signal,
        log,
    });
    const internalDrain = drainable(internal);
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
    const keysDrain = drainable(keys);
    keys.listen(config.value.keysPort);

    // The mail API (decision 262), as the key API with a token of its own; without Mail it says so.
    const mailApi = createMailApiServer({
        authenticate: rememberingAuthenticator(tokenReviewAuthenticator(kubeConfig, MAIL_AUDIENCE)),
        ...(mailHost === undefined
            ? {}
            : { send: (caller, body) => sendMessage({ pool, kek: config.value.kek, hostDomain: mailHost.hostDomain }, caller.projectId, caller, body) }),
        budget: mailHost?.budget ?? mailBudget(),
        limits: { callers: rateLimiter(CALL_LIMIT), refusals: rateLimiter(REFUSAL_LIMIT) },
        log,
    });
    const mailDrain = drainable(mailApi);
    mailApi.listen(config.value.mailPort);

    // The control plane's own e-mails, the invitations (decision 142).
    const mailSender = (mail: MailConfig) =>
        mail.kind === 'ses'
            ? sesSend(sesClient(mail.region), mail.from)
            : // The dev cluster: the e-mail, with its links, goes to the log instead of a mailbox.
              async (to: string, message: Message) => {
                  log({ msg: 'e-mail (not sent: MAIL=log)', to, subject: message.subject, text: message.text });
                  return ok(undefined);
              };
    const { mail } = config.value;
    const sendMail = mail === undefined ? undefined : mailSender(mail);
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
        ...(config.value.prometheusUrl === undefined
            ? {}
            : {
                  prometheus: prometheusClient(config.value.prometheusUrl, fetch, USAGE_PROMETHEUS_TIMEOUT_MS),
                  prometheusAlerts: prometheusAlertsClient(config.value.prometheusUrl, fetch, USAGE_PROMETHEUS_TIMEOUT_MS),
              }),
        databaseVolumes: config.value.databaseVolumes,
        signup: config.value.signup,
        lookupTxt: txtLookup(),
        ...(mailHost === undefined ? {} : { mail: mailHost }),
        ...(config.value.dnsHosting === undefined ? {} : { dns: { hosting: config.value.dnsHosting, lookupDelegation: delegationLookup(delegationDeps()), lookupDs: dsLookup(delegationDeps()) } }),
        newAccountHolds: config.value.newAccountHolds,
        ...(auth.cliClientId === undefined ? {} : { cliLogin: { issuer: auth.issuer, clientId: auth.cliClientId } }),
        ...(config.value.websiteUrl === undefined ? {} : { websiteUrl: config.value.websiteUrl }),
        cookieSessions: sessions,
        ...(sendMail === undefined ? {} : { sendMail }),
        ciTokens: ciTokenDeps(),
        authenticate: madauthAuthenticator(
            sessions,
            apiKeyVerifier(auth.madauthUrl),
            accessTokenVerifier({ issuer: auth.issuer, keys: madauthKeys, clientIds: auth.cliClientId === undefined ? [] : [auth.cliClientId] }),
        ),
        log,
    });
    const server = serve({ fetch: api.fetch, port: config.value.port });
    const deploys = deployMetrics();
    // Only where storage grows by itself: elsewhere nothing grows, which is the installation's doing, not the customer's.
    const growsByItself = config.value.prometheusUrl !== undefined && config.value.databaseVolumes !== 'shared';
    const moreMetrics = async (): Promise<string> =>
        deploys.render() +
        (growsByItself
            ? await readGrowthSettings(pool).then(growthBlockedMetrics, (error: unknown) => {
                  log({ msg: 'metrics: cannot read the servers\' growth settings', error: String(error) });
                  return '';
              })
            : '') +
        (mailHost === undefined
            ? ''
            : await readMailMetrics(pool).then(mailMetrics, (error: unknown) => {
                  log({ msg: "metrics: cannot read Mail's", error: String(error) });
                  return '';
              }));
    const metrics = serve({ fetch: createMetricsApp(sites, moreMetrics).fetch, port: config.value.metricsPort });
    // Functions' components for the runner (decision 216); only its namespace reaches this port.
    const components = serve({
        fetch: createComponentsApp({ readComponent: (projectId, digest) => readComponent(pool, projectId, digest) }).fetch,
        port: config.value.componentsPort,
    });

    const { waitlist } = config.value;
    const waitlistServer =
        waitlist === undefined
            ? undefined
            : serve({
                  fetch: createWaitlistSite({
                      pool,
                      url: `https://${config.value.platformDomain}`,
                      websiteUrl: waitlist.websiteUrl,
                      sendMail: mailSender(waitlist.mail),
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
        componentsPort: config.value.componentsPort,
        mailPort: config.value.mailPort,
        allowedCallers: [...config.value.allowedCallers],
        billingCallers: [...config.value.billingCallers],
        newAccountHolds: config.value.newAccountHolds,
        usageAndMetering: config.value.prometheusUrl === undefined ? 'off (no PROMETHEUS_URL)' : config.value.prometheusUrl,
        storageAutoGrow: config.value.prometheusUrl === undefined ? 'off (no PROMETHEUS_URL)' : config.value.databaseVolumes === 'shared' ? 'off (DATABASE_VOLUMES=shared)' : 'on',
        mail: mailHostDomain ?? 'off (no MAIL_HOST_DOMAIN)',
        signup: config.value.signup,
        waitlist: waitlist === undefined ? 'off' : { websiteUrl: waitlist.websiteUrl, port: waitlist.port, mail: waitlist.mail.kind },
    });

    const drains = [
        internalDrain,
        keysDrain,
        mailDrain,
        ...[server, metrics, components, ...(waitlistServer === undefined ? [] : [waitlistServer])].map(drainable),
    ];
    const drained = new Promise<void>((resolve) => {
        process.once('SIGTERM', () => {
            clearInterval(limitedFlush);
            const ended = Promise.all(drains.map((drain) => drain.end(DRAIN_LIMIT_MS)));
            // After the drain began, so the long-polls this answers end their connections.
            stop.abort();
            void ended.then((whole) => {
                if (whole.includes(false)) {
                    log({ msg: 'stopped with requests still under way', afterMs: DRAIN_LIMIT_MS });
                }
                resolve();
            });
        });
    });
    const defaultSite = async () => {
        const site = await sites();
        return site.ok ? site.value.default : undefined;
    };
    const cleanupDeps = { pool, kube, backups: s3BackupStore(backup), clusterId: backup.prefix, storage, retention: backup.retention, log, sendMail, platformDomain: config.value.platformDomain };
    const secretsDeps = { pool, kube, kek: config.value.kek, log };
    const interval = config.value.cleanupIntervalMs;
    const hosting = config.value.dnsHosting;
    const prometheusUrl = config.value.prometheusUrl;
    const webhooks = webhookCalls({ pool, kek: config.value.kek, log });
    // Each loop's lock on a connection of its own, never one of `pool`'s (decision 191).
    const lockPools: pg.Pool[] = [];
    const locks = (name: string) => {
        const locking = lockPool(databaseUrl, name, log);
        lockPools.push(locking);
        return locking;
    };
    await Promise.all([
        runExclusively('cleanup', locks('cleanup'), CLEANUP_LOCK, () => cleanupPass(cleanupDeps), interval, stop.signal, log),
        runExclusively('secrets', locks('secrets'), SECRETS_LOCK, () => secretsPass(secretsDeps), interval, stop.signal, log),
        runExclusively('role cleanup', locks('role cleanup'), ROLE_CLEANUP_LOCK, () => definitionRolesPass({ pool, kek: config.value.kek, runCleanup, log }), interval, stop.signal, log),
        runExclusively(
            'role readiness',
            locks('role readiness'),
            ROLE_READINESS_LOCK,
            () => roleReadinessPass({ pool, kek: config.value.kek, kube, readLogins, log }),
            ROLE_READINESS_INTERVAL_MS,
            stop.signal,
            log,
        ),
        runExclusively('database setup', locks('database setup'), DATABASE_SETUP_LOCK, () => setupPass({ pool, kek: config.value.kek, runSetup, log }), ROLE_READINESS_INTERVAL_MS * 5, stop.signal, log),
        runExclusively('retired names', locks('retired names'), RETIRED_NAMES_LOCK, () => retiredNamesPass({ pool, kek: config.value.kek, readLeftovers, log }), ROLE_READINESS_INTERVAL_MS * 15, stop.signal, log),
        runExclusively(
            'pre-deploy',
            locks('pre-deploy'),
            PRE_DEPLOY_LOCK,
            () => preDeployPass({ pool, kube, defaultSite, log }),
            PRE_DEPLOY_INTERVAL_MS,
            stop.signal,
            log,
        ),
        runExclusively(
            'deploy-times',
            locks('deploy-times'),
            DEPLOY_TIMES_LOCK,
            () => deployTimesPass({ pool, kube, defaultSite, metrics: deploys, log }),
            DEPLOY_TIMES_INTERVAL_MS,
            stop.signal,
            log,
        ),
        // Shared volumes report their node's disk, not the Database's, and cannot grow (decision 124).
        ...(prometheusUrl === undefined || config.value.databaseVolumes === 'shared'
            ? []
            : [runExclusively('growth', locks('growth'), GROWTH_LOCK, () => growthPass({ pool, kube, prometheus: prometheusClient(prometheusUrl), log }), interval, stop.signal, log)]),
        ...(prometheusUrl === undefined
            ? []
            : [runExclusively('metering', locks('metering'), METERING_LOCK, () => meteringPass({ pool, prometheus: prometheusClient(prometheusUrl), storage, log }), interval, stop.signal, log)]),
        // Services' memory requests follow their measured use (decision 193); without Prometheus they stay at the limit.
        ...(prometheusUrl === undefined
            ? []
            : [
                  runExclusively(
                      'memory sizing',
                      locks('memory sizing'),
                      MEMORY_SIZING_LOCK,
                      () => sizingPass({ pool, prometheus: prometheusClient(prometheusUrl), kube: podResizeKube(kubeConfig), log }),
                      SIZING_INTERVAL_MS,
                      stop.signal,
                      log,
                  ),
              ]),
        ...(mailHost === undefined
            ? []
            : [runExclusively('mail domains', locks('mail domains'), MAIL_DOMAINS_LOCK, () => mailDomainsPass({ pool, ...mailHost, log }), MAIL_DOMAINS_INTERVAL_MS, stop.signal, log)]),
        ...(mailHost === undefined ? [] : [runExclusively('mail webhooks', locks('mail webhooks'), MAIL_WEBHOOKS_LOCK, webhooks.pass, MAIL_WEBHOOKS_INTERVAL_MS, stop.signal, log)]),
        ...(mailHost === undefined
            ? []
            : [
                  runExclusively(
                      'mail accounts',
                      locks('mail accounts'),
                      MAIL_ACCOUNTS_LOCK,
                      () => mailAccountsPass({ pool, log, sendMail, platformDomain: config.value.platformDomain }),
                      MAIL_ACCOUNTS_INTERVAL_MS,
                      stop.signal,
                      log,
                  ),
              ]),
        runExclusively('events', locks('events'), EVENTS_LOCK, () => eventsPass({ pool, listResourcePods: resourcePodsLister(kubeConfig), log }), EVENTS_INTERVAL_MS, stop.signal, log),
        ...(hosting === undefined
            ? []
            : [
                  runExclusively(
                      'DNS delegations',
                      locks('DNS delegations'),
                      DNS_DELEGATIONS_LOCK,
                      () => delegationsPass({ pool, hosting, lookupDelegation: delegationLookup(delegationDeps()), lookupDs: dsLookup(delegationDeps()), log }),
                      DNS_DELEGATIONS_INTERVAL_MS,
                      stop.signal,
                      log,
                  ),
              ]),
    ]);
    // The requests and webhook calls under way still need the pool.
    await Promise.all([drained, webhooks.settled()]);
    // What was counted since the last minute's flush, before the pool goes.
    await limited.flush();
    await Promise.all(lockPools.map((locking) => locking.end()));
    await pool.end();
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
    main().catch((error: unknown) => {
        log({ msg: 'control plane failed', error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    });
}
