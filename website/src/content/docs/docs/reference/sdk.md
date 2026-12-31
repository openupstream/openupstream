---
title: TypeScript SDK
description: "@openupstream/sdk, the typed TypeScript client for the openupstream API that oup and the dashboard are built on."
---

`@openupstream/sdk` is the typed client for the openupstream API. `oup` and
the dashboard are built on it, so everything they do can be scripted.

```sh
npm i @openupstream/sdk
```

```ts
import { OpenUpstreamClient } from '@openupstream/sdk';

const client = new OpenUpstreamClient({ token: process.env.OPENUPSTREAM_TOKEN! });
const project = await client.createProject({ accountId, name: 'shop-prod' });
if (project.ok) {
    const db = await client.createDatabase(project.value.id, { name: 'orders', memoryMb: 512, storageGb: 10 });
}
```

## Authentication

The token is an Account token (`oup_tok_…`, from `oup token create`) or an
API key. An Account token may do what its role or grants allow, in its own
Account. A key with the scope `openupstream:read` may read everything its
Member may, one with `openupstream:write` may do everything its Member
may. Neither manages the Account's Members or tokens.

## Another installation

The client talks to `https://console.openupstream.com/api`. For an
installation of your own, pass `baseUrl`:
`https://<its platform domain>/api`.

## Results, not exceptions

Every call returns `{ ok: true, value }` or
`{ ok: false, error: { status, message } }`. Nothing throws. A status of 0
means the API was not reached. For a refused request, `message` names each
field the API objected to.

## Calls

| Area | Methods |
| --- | --- |
| Accounts and Projects | `listAccounts`, `createAccount`, `listProjects`, `createProject`, `getProject`, `deleteProject`, `listSites` |
| Members | `listMembers`, `updateMember`, `setGrant`, `removeGrant`, `removeMember` |
| Invitations | `listInvitations`, `createInvitation`, `resendInvitation`, `revokeInvitation`, `lookupInvitation`, `acceptInvitation`, `declineInvitation` |
| Account tokens | `listAccountTokens`, `createAccountToken`, `updateAccountToken`, `rollAccountToken`, `setAccountTokenGrant`, `removeAccountTokenGrant`, `deleteAccountToken` |
| Usage, alerts and events | `getUsage`, `listAlerts`, `listEvents` |
| Databases | `listDatabases`, `createDatabase`, `getDatabase`, `updateDatabase`, `deleteDatabase`, `openDatabaseProxy` |
| Postgres servers | `listPostgresServers`, `getPostgresServer`, `updatePostgresServer`, `restorePostgresServer`, `deletePostgresServer` |
| Buckets | `listBuckets`, `createBucket`, `getBucket`, `deleteBucket` |
| Domains and Routes | `listDomains`, `createDomain`, `verifyDomain`, `pointDomain`, `deleteDomain`, `listRoutes`, `createRoute`, `deleteRoute` |
| DNS | `listDnsZones`, `createDnsZone`, `getDnsZone`, `verifyDnsZone`, `deleteDnsZone`, `listDnsRecords`, `createDnsRecord`, `updateDnsRecord`, `deleteDnsRecord`, `importDnsZone`, `exportDnsZone`, `startDnssec`, `stopDnssec` |
| Mail domains | `listMailDomains`, `createMailDomain`, `getMailDomain`, `verifyMailDomain`, `deleteMailDomain` |
| Delivery events, the Suppression list and the webhook | `listMailEvents`, `listMailSuppressions`, `deleteMailSuppression`, `getMailWebhook`, `putMailWebhook`, `rotateMailWebhookSecret`, `deleteMailWebhook` |
| Services | `listServices`, `createService`, `getService`, `updateService`, `deployService`, `deleteService`, `serviceLogs` |
| Front Functions | `uploadFunctionComponent`, `listFunctions`, `createFunction`, `getFunction`, `updateFunction`, `deleteFunction`, `functionLogs` |
| Jobs | `listJobs`, `createJob`, `getJob`, `updateJob`, `deployJob`, `deleteJob`, `startJobRun`, `listJobRuns`, `getJobRun`, `deleteJobRun`, `jobRunLogs` |
| Secrets | `listSecrets`, `putSecret`, `deleteSecret` |
| Keys | `listKeys`, `createKey`, `getKey`, `rotateKey`, `deleteKey`, `restoreKey`, `putKeyGrant`, `deleteKeyGrant`, `listKeyCalls` |

The types of every request and answer come with the package. Each method
is one call of the [API](/docs/reference/api/). Members, invitations
and Account tokens are changed only by an owner signed in, not with an
API key or an Account token; any Member signed in may leave with
`removeMember(accountId, 'me')`.

Some calls do more than their name says:

- `createDatabase` with `{ name, server }` adds a Database to an existing
  Postgres server; with `restoreFrom: { databaseId, targetTime }` it
  restores one, also a deleted one, into a new Database.
- `updateDatabase` and `updatePostgresServer` resize, change the `tier`
  and set how storage grows (`autoGrow`, `maxStorageGb`).
- `restorePostgresServer` makes a new server as a copy of another at a
  time, with every Database it held then.
- `deployService` and `deployJob` resolve the image's tag again and pin
  what it points at now.
- `uploadFunctionComponent` sends a component's bytes (a `Uint8Array`,
  such as what `readFile` returns) as `application/wasm` and answers its
  digest, which `createFunction` and `updateFunction` take as `component`.

## Keys from inside a container

A Service or Job with a grant on a Key (`oup key grant`) encrypts and
decrypts with `@openupstream/sdk/keys`, in Node:

```ts
import { keys } from '@openupstream/sdk/keys';

const stored = await keys().encrypt('site-passwords', password, { user: userId });
if (stored.ok) {
    // stored.value is a string to keep anywhere; it names its Key and version.
}
const read = await keys().decryptText('site-passwords', ciphertext, { user: userId });
```

The context is optional, not secret and recorded with the call; the same
one must be given to decrypt. A value has at most 4096 bytes. The client
finds the platform through `OUP_KEYS_URL` and `OUP_KEYS_TOKEN_FILE`, which
a container with a grant gets, reads the token on every call, and tries
again while the connection is refused, as it is in a container's first
second. Errors come back as `{ ok: false, error }` with a `kind` of
`no-identity` (no grant on any Key), `unreachable` or `status` (403 without
a grant for the operation, 404 for no such Key, 400 for what does not
decrypt, 429 above 20 calls a second).

## Mail from inside a container

A Service or Job with a grant on a Mail domain (`oup mail grant`) sends
from any address at it with `@openupstream/sdk/mail`, in Node:

```ts
import { mail } from '@openupstream/sdk/mail';

const sent = await mail().send({
    from: 'Shop <orders@example.com>',
    to: 'ada@example.net',
    subject: 'Your order',
    text: 'It is on its way.',
    html: '<p>It is on its way.</p>',
    attachments: [{ filename: 'invoice.pdf', content: pdfBytes }],
    idempotencyKey: `order-${orderId}`,
});
```

`to`, `cc`, `bcc` and `replyTo` take one address or a list, together at
most 50 recipients, who each get the Message once. A Message has at most
10 MB as it is sent, where an attachment is a third larger than its file;
attachments are bytes or base64. `headers` adds headers of your own, such
as `List-Unsubscribe` or `In-Reply-To`.

`{ ok: true, value: { id } }` means the Message is queued, not that it
has arrived; `suppressed` beside the id names recipients it is not sent
to, because they are on the Project's Suppression list. What becomes of
it is in the Project's Delivery events (`client.listMailEvents`, `oup
mail log`) and is sent to its webhook. The same `idempotencyKey` again
within 24 hours sends nothing and answers the first Message's id, so a
job that starts over does not mail twice; without one, the client still
makes sure that its own repeated attempts are not sent twice. Errors
come back as for Keys: `no-identity`, `unreachable`, or `status` with
400 for a Message that is not valid, 403 without a grant or while the
Mail domain is not verified, 409 for an idempotency key that was used
for another Message, 422 when every recipient is on the Suppression
list, 413 above 10 MB and 429 above 20 calls a second. From outside the
platform, send with `client.sendMail(projectId, message)` and an Account
token.

### The webhook

`oup mail webhook set https://shop.example/hooks/mail` has every Delivery
event sent to your app as it happens, as
[Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks).
Check the signature with one of its libraries, over the body as it
arrived:

```ts
import { Webhook } from 'standardwebhooks';
import type { MailWebhookCall } from '@openupstream/sdk';

const call = new Webhook(process.env.MAIL_WEBHOOK_SECRET).verify(rawBody, headers) as MailWebhookCall;
if (call.type === 'mail.bounced' && call.data.bounce === 'address') {
    // call.data.recipient does not exist: ask for another address
}
```

Answer with a 2xx within 15 seconds and do longer work afterwards. A call
may come twice and out of order; `webhook-id` tells one event from another.
While your app does not answer, its events wait for up to 72 hours and one
call at a time, at most hourly, tests whether it is back.
