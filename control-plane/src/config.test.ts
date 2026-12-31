import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configFrom } from './config.js';

const env = {
    DATABASE_URL: 'postgres://app@db/app',
    AUTH_ISSUER: 'https://console.openupstream.com',
    MADAUTH_URL: 'http://madauth.project-00000000-0000-4000-8000-000000000002.svc:8787',
    BACKUP_BUCKET: 'openupstream-pg-backup',
    BACKUP_PREFIX: '20261127-a1b2c3',
    ACCESS_KEY_ID: 'id',
    ACCESS_SECRET_KEY: 'secret',
    BACKUP_RETENTION: '30d',
    GARAGE_ADMIN_URL: 'http://garage.garage.svc.cluster.local:3903',
    GARAGE_ADMIN_TOKEN: 'admin-token',
    GARAGE_S3_URL: 'http://garage.garage.svc.cluster.local:3900',
    CUSTOMER_DOMAIN: 'openupstream.app',
    PLATFORM_DOMAIN: 'console.openupstream.com',
    SECRETS_KEK_ID: 'kek-2026-10',
    SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
};

test('a complete environment, with defaults for the rest', () => {
    const config = configFrom(env);
    assert.ok(config.ok);
    assert.equal(config.value.port, 8080);
    assert.equal(config.value.internalPort, 8081);
    assert.equal(config.value.metricsPort, 8083);
    assert.equal(config.value.keysPort, 8084);
    assert.equal(config.value.componentsPort, 8085);
    assert.equal(config.value.mailPort, 8086);
    assert.deepEqual(config.value.mailCallers, new Set(['system:serviceaccount:openupstream-system:mail-sender']));
    assert.deepEqual(config.value.dnsCallers, new Set(['system:serviceaccount:openupstream-system:dns-operator']));
    assert.deepEqual(config.value.functionsCallers, new Set(['system:serviceaccount:openupstream-system:functions-operator']));
    assert.equal(config.value.backup.endpoint, 'https://nbg1.your-objectstorage.com');
    assert.equal(config.value.backup.retention, '30 days');
    assert.deepEqual(config.value.auth, { issuer: env.AUTH_ISSUER, madauthUrl: env.MADAUTH_URL });
    assert.equal(config.value.cleanupIntervalMs, 30_000);
    assert.deepEqual(config.value.billingCallers, new Set());
    assert.deepEqual(config.value.newAccountHolds, []);
});

test('Garage inside the cluster, the customer domain and the platform domain', () => {
    const config = configFrom(env);
    assert.ok(config.ok);
    assert.deepEqual(config.value.garage, {
        adminUrl: env.GARAGE_ADMIN_URL,
        adminToken: 'admin-token',
        s3Url: env.GARAGE_S3_URL,
    });
    assert.equal(config.value.customerDomain, 'openupstream.app');
    assert.equal(config.value.platformDomain, 'console.openupstream.com');
    assert.equal(config.value.auth.cliClientId, undefined);
    const withCli = configFrom({ ...env, CLI_CLIENT_ID: 'mc_cli' });
    assert.equal(withCli.ok && withCli.value.auth.cliClientId, 'mc_cli');
    const bad = configFrom({ ...env, GARAGE_S3_URL: 'not a url', CUSTOMER_DOMAIN: 'https://openupstream.app', PLATFORM_DOMAIN: 'Openupstream' });
    assert.deepEqual(bad.ok ? [] : bad.error, [
        'GARAGE_ADMIN_URL and GARAGE_S3_URL must be URLs',
        'CUSTOMER_DOMAIN must be a domain name, e.g. openupstream.app',
        'PLATFORM_DOMAIN must be a domain name, e.g. console.openupstream.com',
    ]);
});

test('a billing service: its ServiceAccount and the Holds new Accounts start with', () => {
    const config = configFrom({
        ...env,
        BILLING_CALLERS: 'system:serviceaccount:project-x:billing',
        NEW_ACCOUNT_HOLDS: 'payment-method, ',
    });
    assert.ok(config.ok);
    assert.deepEqual(config.value.billingCallers, new Set(['system:serviceaccount:project-x:billing']));
    assert.deepEqual(config.value.newAccountHolds, ['payment-method']);
    const bad = configFrom({ ...env, NEW_ACCOUNT_HOLDS: 'Payment Method' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['NEW_ACCOUNT_HOLDS must be reasons that are DNS labels, e.g. payment-method']);
});

test('Database volumes are dedicated unless said to be shared', () => {
    const config = configFrom(env);
    assert.equal(config.ok && config.value.databaseVolumes, 'dedicated');
    const shared = configFrom({ ...env, DATABASE_VOLUMES: 'shared', PROMETHEUS_URL: 'http://prometheus:9090' });
    assert.deepEqual(shared.ok && [shared.value.databaseVolumes, shared.value.prometheusUrl], ['shared', 'http://prometheus:9090']);
    const bad = configFrom({ ...env, DATABASE_VOLUMES: 'local' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['DATABASE_VOLUMES must be dedicated or shared']);
});

test('Mail is off without MAIL_HOST_DOMAIN, which is a domain name', () => {
    const off = configFrom({ ...env, MAIL_HOST_DOMAIN: '' });
    assert.ok(off.ok && !('mailHostDomain' in off.value));
    const on = configFrom({ ...env, MAIL_HOST_DOMAIN: 'oupmail.net' });
    assert.equal(on.ok && on.value.mailHostDomain, 'oupmail.net');
    const bad = configFrom({ ...env, MAIL_HOST_DOMAIN: 'https://oupmail.net' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['MAIL_HOST_DOMAIN must be a domain name, e.g. oupmail.net']);
});

test('every problem is reported at once', () => {
    const config = configFrom({ AUTH_JWKS: '{"keys": ', BACKUP_RETENTION: '1w', PORT: 'http' });
    assert.deepEqual(config.ok ? [] : config.error, [
        'DATABASE_URL is not set',
        'AUTH_ISSUER is not set',
        'MADAUTH_URL is not set',
        'AUTH_JWKS must be a JWKS document: {"keys": [...]}',
        'BACKUP_BUCKET is not set',
        'BACKUP_PREFIX is not set',
        'ACCESS_KEY_ID is not set',
        'ACCESS_SECRET_KEY is not set',
        'BACKUP_RETENTION must be days, e.g. 30d',
        'GARAGE_ADMIN_URL is not set',
        'GARAGE_S3_URL is not set',
        'GARAGE_ADMIN_TOKEN is not set',
        'SECRETS_KEK_ID is not set',
        'SECRETS_KEK is not set',
        'CUSTOMER_DOMAIN is not set',
        'PLATFORM_DOMAIN is not set',
        'PORT, INTERNAL_PORT, METRICS_PORT and KEYS_PORT must be port numbers',
    ]);
});

test("an inline JWKS replaces madAuth's; MADAUTH_URL must be a URL", () => {
    const inline = configFrom({ ...env, AUTH_JWKS: '{"keys":[]}' });
    assert.ok(inline.ok);
    assert.equal(inline.value.auth.jwks, '{"keys":[]}');
    const url = configFrom({ ...env, MADAUTH_URL: 'not a url' });
    assert.deepEqual(url.ok ? [] : url.error, ['MADAUTH_URL must be a URL']);
});

const waitlistEnv = {
    ...env,
    SIGNUP: 'closed',
    WEBSITE_URL: 'https://openupstream.com/',
    MAIL: 'ses',
    MAIL_FROM: 'no-reply@openupstream.com',
    SES_REGION: 'eu-central-1',
    AWS_ACCESS_KEY_ID: 'AKIA',
    AWS_SECRET_ACCESS_KEY: 'secret',
};

test('sign-up is open and the waitlist off unless SIGNUP=closed', () => {
    const config = configFrom(env);
    assert.ok(config.ok);
    assert.equal(config.value.signup, 'open');
    assert.equal(config.value.waitlist, undefined);
    const withWebsite = configFrom({ ...waitlistEnv, SIGNUP: 'open' });
    assert.ok(withWebsite.ok);
    assert.equal(withWebsite.value.waitlist, undefined, 'WEBSITE_URL alone turns nothing on');
    const bad = configFrom({ ...env, SIGNUP: 'waitlist' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['SIGNUP must be open or closed']);
});

test('WEBSITE_URL, for the legal links, without the trailing slash and also with sign-up open; a malformed one is refused', () => {
    const none = configFrom(env);
    assert.ok(none.ok);
    assert.equal(none.value.websiteUrl, undefined);
    const open = configFrom({ ...env, WEBSITE_URL: 'https://openupstream.com/' });
    assert.ok(open.ok);
    assert.equal(open.value.websiteUrl, 'https://openupstream.com');
    const bad = configFrom({ ...env, WEBSITE_URL: 'openupstream.com' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['WEBSITE_URL must be the http(s) URL of the website, e.g. https://openupstream.com']);
});

test('SIGNUP=closed: the waitlist with its port, the website without the trailing slash, and MAIL', () => {
    const config = configFrom(waitlistEnv);
    assert.ok(config.ok);
    assert.equal(config.value.signup, 'closed');
    assert.deepEqual(config.value.waitlist, {
        port: 8082,
        websiteUrl: 'https://openupstream.com',
        mail: { kind: 'ses', from: 'no-reply@openupstream.com', region: 'eu-central-1' },
    });
    const logged = configFrom({ ...env, SIGNUP: 'closed', WEBSITE_URL: 'http://localhost:4321', MAIL: 'log' });
    assert.ok(logged.ok);
    assert.deepEqual(logged.value.waitlist?.mail, { kind: 'log' });
});

test('a waitlist needs the website and a way to send its e-mails', () => {
    const bad = configFrom({ ...env, SIGNUP: 'closed', WEBSITE_URL: 'openupstream.com', WAITLIST_PORT: 'x' });
    assert.deepEqual(bad.ok ? [] : bad.error, [
        'SIGNUP=closed needs WEBSITE_URL, the http(s) URL of the website with the waitlist form, e.g. https://openupstream.com',
        'WAITLIST_PORT must be a port number',
        'SIGNUP=closed needs MAIL (ses or log): the waitlist sends an e-mail to confirm each address',
    ]);
    const { AWS_ACCESS_KEY_ID: _, ...withoutKey } = waitlistEnv;
    const noKey = configFrom(withoutKey);
    assert.deepEqual(noKey.ok ? [] : noKey.error, ['MAIL=ses needs MAIL_FROM, SES_REGION and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY', 'SIGNUP=closed needs MAIL (ses or log): the waitlist sends an e-mail to confirm each address']);
});

test('the key-encryption key with its id; a malformed key is reported', () => {
    const config = configFrom(env);
    assert.ok(config.ok);
    assert.equal(config.value.kek.id, 'kek-2026-10');
    assert.equal(config.value.kek.key.length, 32);
    const bad = configFrom({ ...env, SECRETS_KEK: 'too short' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['SECRETS_KEK: the key-encryption key must be 32 bytes in standard base64']);
});

test('BACKUP_PREFIX becomes the backup folder and must be a plain name', () => {
    const config = configFrom(env);
    assert.ok(config.ok);
    assert.equal(config.value.backup.prefix, '20261127-a1b2c3');
    const bad = configFrom({ ...env, BACKUP_PREFIX: 'a/b' });
    assert.deepEqual(bad.ok ? [] : bad.error, ['BACKUP_PREFIX must be lowercase letters, digits and dashes, e.g. 20261127-a1b2c3']);
});

test('DNS hosting is off without nameserver names, and takes two', () => {
    const off = configFrom(env);
    assert.equal(off.ok && off.value.dnsHosting, undefined);
    const on = configFrom({ ...env, DNS_NAMESERVERS: 'ns1.oupdns.net,ns2.oupdns.eu', DNS_ZONES_PER_ACCOUNT: '20', DNS_RECORDS_PER_ZONE: '' });
    assert.ok(on.ok);
    assert.deepEqual(on.value.dnsHosting, { nameservers: ['ns1.oupdns.net', 'ns2.oupdns.eu'], zonesPerAccount: 20, recordsPerZone: 1000, ingress: `ingress.${env.CUSTOMER_DOMAIN}` });
    const bad = configFrom({ ...env, DNS_NAMESERVERS: 'ns1.oupdns.net', DNS_RECORDS_PER_ZONE: '0.5' });
    assert.deepEqual(bad.ok ? [] : bad.error, [
        'DNS_NAMESERVERS must be two different hostnames, e.g. ns1.oupdns.net,ns2.oupdns.eu',
        'DNS_RECORDS_PER_ZONE must be a whole number from 1 to 5000',
    ]);
});
