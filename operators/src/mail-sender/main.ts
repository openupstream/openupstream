/**
 * The mail sender (ARCHITECTURE.md, "Mail"; decisions 248, 249, 257 and
 * 258): one per sending pool (operators/deploy/mail-sender.yaml), each on
 * its mail node. An ordinary pod: the mail address agent
 * (../mail-address-agent) makes what it sends to port 25 leave from the
 * node's mail address and then says so in a file, without which nothing is
 * sent.
 *
 * Environment:
 * - CONTROL_PLANE_URL, TOKEN_PATH: as for the operators (../main.ts)
 * - MAIL_POOL: `main` or `probation`
 * - POD_IP: the pod's own IPv4 address
 * - ADDRESS_DIRECTORY: where the agent writes `<pod IP>.address`
 */
import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAIL_POOLS } from '@openupstream/sdk';
import { type MailAddress, parseMailAddress } from '../mail-address-agent/address.js';
import { controlPlaneMail } from './control-plane.js';
import { mailRoute } from './mx.js';
import { cached } from './cache.js';
import { mailSender } from './sender.js';
import { smtpConnect } from './smtp.js';

const log = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const required = (name: string): string => {
    const value = process.env[name];
    if (value === undefined || value === '') {
        log({ msg: `${name} is not set` });
        process.exit(1);
    }
    return value;
};

const pool = MAIL_POOLS.find((name) => name === process.env['MAIL_POOL']);
if (pool === undefined) {
    log({ msg: `MAIL_POOL must be one of ${MAIL_POOLS.join(', ')}` });
    process.exit(1);
}
const tokenPath = required('TOKEN_PATH');
const addressPath = join(required('ADDRESS_DIRECTORY'), `${required('POD_IP')}.address`);

let address: MailAddress | undefined;
const ready = async (): Promise<boolean> => {
    const now = await readFile(addressPath, 'utf8').then(parseMailAddress, () => undefined);
    if (now?.address !== address?.address || now?.hostname !== address?.hostname) {
        log(now === undefined ? { msg: 'no mail address: nothing is sent' } : { msg: 'sending', from: now.address, as: now.hostname });
    }
    address = now;
    return now !== undefined;
};

const dns = new Resolver({ timeout: 3_000, tries: 2 });
const stop = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => stop.abort());
}

log({ msg: 'mail sender started', pool });
await mailSender({
    pool,
    queue: controlPlaneMail(required('CONTROL_PLANE_URL'), () => readFile(tokenPath, 'utf8')),
    // Long enough for a burst to one domain, short enough for a customer who fixes a record.
    route: cached((domain: string) => mailRoute({ resolveMx: (name) => dns.resolveMx(name), resolve4: (name) => dns.resolve4(name) }, domain), 5 * 60_000, 10_000),
    // Nothing is connected before `ready` found an address.
    connect: smtpConnect({ name: () => address?.hostname ?? 'localhost' }),
    ready,
    log,
}).run(stop.signal);
log({ msg: 'mail sender stopped' });
