/**
 * Entry point of the madAuth sidecar (src/madauth/sidecar.ts), run from the
 * control plane's image next to madAuth: `node control-plane/dist/madauth-sidecar.js`.
 *
 * Environment: WEBHOOK_SECRET (the same `whsec_…` madAuth signs with),
 * SIDECAR_PORT (default 8788), MAIL:
 * - `ses`: send through Amazon SES (src/madauth/mail.ts) as MAIL_FROM, in
 *   SES_REGION, with the send-only key in AWS_ACCESS_KEY_ID and
 *   AWS_SECRET_ACCESS_KEY;
 * - `log`: write the e-mails to the log instead (dev cluster, tests);
 * - unset: no mail sender, e-mails are refused.
 *
 * SIGNUP (ARCHITECTURE.md, decision 86): `open` (the default) lets anyone
 * sign up; `closed` refuses every new user but the addresses and `@domains`
 * in SIGNUP_ALLOW, with SIGNUP_MESSAGE as madAuth's answer. Users who exist
 * keep signing in either way.
 *
 * CONTROL_PLANE_URL (the internal API, `http://control-plane.<ns>.svc:8081`)
 * and TOKEN_PATH (a projected ServiceAccount token for it): where
 * `user.deleted` and `user.api_key_revoked` are passed on (decision 143),
 * and, while sign-up is closed, which is asked whether an address has a
 * pending invitation (decision 142). Without them the events are only
 * logged and only SIGNUP_ALLOW lets anyone in.
 */
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { type ControlPlaneCall, controlPlaneSender, deliver, invitationChecker } from './madauth/events.js';
import { sesClient } from './mail.js';
import { sesMail } from './madauth/mail.js';
import {
    DEFAULT_SIGNUP_MESSAGE,
    type SendMail,
    type SignupPolicy,
    createSidecar,
    logMail,
    signupAllowList,
} from './madauth/sidecar.js';

const log = (entry: Record<string, unknown>): void =>
    console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

const webhookSecret = process.env['WEBHOOK_SECRET'] ?? '';
const port = Number(process.env['SIDECAR_PORT'] ?? 8788);
if (!webhookSecret.startsWith('whsec_') || !Number.isInteger(port)) {
    log({ msg: 'WEBHOOK_SECRET (whsec_…) and a numeric SIDECAR_PORT are required' });
    process.exit(1);
}
const mail = process.env['MAIL'] ?? '';
const mailFrom = process.env['MAIL_FROM'] ?? '';
const sesRegion = process.env['SES_REGION'] ?? '';
const sendMail = ((): SendMail | undefined => {
    switch (mail) {
        case 'ses':
            if (mailFrom === '' || sesRegion === '' || process.env['AWS_ACCESS_KEY_ID'] === undefined) {
                log({ msg: 'MAIL=ses needs MAIL_FROM, SES_REGION and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY' });
                process.exit(1);
            }
            return sesMail(sesClient(sesRegion), mailFrom);
        case 'log':
            return logMail(log);
        case '':
            return undefined;
        default:
            log({ msg: `MAIL=${mail} is not supported: ses, log, or unset` });
            process.exit(1);
    }
})();

const signupSetting = process.env['SIGNUP'] ?? 'open';
if (signupSetting !== 'open' && signupSetting !== 'closed') {
    log({ msg: `SIGNUP=${signupSetting} is not supported: open or closed` });
    process.exit(1);
}
const signup: SignupPolicy =
    signupSetting === 'open'
        ? { open: true }
        : {
              open: false,
              allow: signupAllowList(process.env['SIGNUP_ALLOW'] ?? ''),
              message: process.env['SIGNUP_MESSAGE'] || DEFAULT_SIGNUP_MESSAGE,
          };

const controlPlaneUrl = process.env['CONTROL_PLANE_URL'] ?? '';
const tokenPath = process.env['TOKEN_PATH'] ?? '';
if ((controlPlaneUrl === '') !== (tokenPath === '')) {
    log({ msg: 'CONTROL_PLANE_URL and TOKEN_PATH go together' });
    process.exit(1);
}
const send = controlPlaneUrl === '' ? undefined : controlPlaneSender(controlPlaneUrl, () => readFile(tokenPath, 'utf8'));
/** Events still being passed on: lost if the sidecar stops, so they are logged then. */
const pending = new Set<ControlPlaneCall>();
const forward =
    send === undefined
        ? undefined
        : (call: ControlPlaneCall): void => {
              // In the background: madAuth has its answer already.
              pending.add(call);
              deliver(call, { send, log, now: Date.now, sleep: async (ms) => void (await sleep(ms)) })
                  .catch((error: unknown) =>
                      log({ msg: 'madauth event lost', event: call.event, error: error instanceof Error ? error.message : String(error) }),
                  )
                  .finally(() => pending.delete(call));
          };
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
        for (const call of pending) {
            log({ msg: 'madauth event lost: the sidecar stopped while retrying', event: call.event, path: call.path });
        }
        process.exit(0);
    });
}

const invited = controlPlaneUrl === '' ? undefined : invitationChecker(controlPlaneUrl, () => readFile(tokenPath, 'utf8'), log);
const app = createSidecar({ webhookSecret, sendMail, signup, log, forward, invited });
// Only madAuth, in the same pod, may call it.
serve({ fetch: app.fetch, port, hostname: '127.0.0.1' });
log({
    msg: 'madauth sidecar listening',
    port,
    mail: mail === '' ? 'none' : mail,
    ...(mail === 'ses' ? { from: mailFrom, region: sesRegion } : {}),
    signup: signupSetting,
    ...(signup.open ? {} : { signupAllowed: signup.allow.length }),
    controlPlane: controlPlaneUrl === '' ? 'none' : controlPlaneUrl,
});
