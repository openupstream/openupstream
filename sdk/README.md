# @openupstream/sdk

Typed TypeScript client for the openupstream API. The CLI and the dashboard are
built on it; customers can use it to script their own account.

API types are defined here first and implemented in `control-plane/`, so this
package doubles as the contract between client and server.

```ts
import { OpenUpstreamClient } from '@openupstream/sdk';

const client = new OpenUpstreamClient({ token: process.env.OPENUPSTREAM_TOKEN! });
const project = await client.createProject({ accountId, name: 'shop-prod' });
if (project.ok) {
    const db = await client.createDatabase(project.value.id, { name: 'orders', memoryMb: 512, storageGb: 10 });
}
```

The API is at `https://console.openupstream.com/api` (`baseUrl` for another
installation: `https://<its platform domain>/api`). In a browser on the
dashboard's origin, which is the API's too, the client takes `{ baseUrl:
'/api', session: 'cookie' }` in place of a token: the browser then sends
madAuth's session cookie with every call (ARCHITECTURE.md, decisions 116
and 120).

Every call returns `{ ok: true, value }` or `{ ok: false, error: { status, message } }`
(status 0: the API was not reached); nothing throws. For a refused request
`message` also names each field the API objected to, e.g. `invalid request
(name: a DNS label: lowercase letters, digits and hyphens)`. `src/internal.ts` holds
the contract between the control plane and its internal callers (the
operators and the billing service), not for customers.

## Releasing

Raise `version` in `package.json` (and `SDK_VERSION` in `src/index.ts`,
and the range of `@openupstream/sdk` in the other workspaces when the
minor version changes: `^0.1.0` does not match `0.2.0`), merge, then tag that commit `sdk-v<version>` and push the tag; only admins
may. The workflow `.github/workflows/sdk-release.yml` then checks that the
tag names the version, builds, tests and publishes at once, without an
approval, with npm trusted publishing and provenance: no npm token exists
anywhere (ARCHITECTURE.md, decision 80). A security update of a runtime
dependency is released by itself (decision 238).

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
Mail domain is not verified or the Account's sending is paused, 409 for an idempotency key that was used
for another Message, 422 when every recipient is on the Suppression
list, 413 above 10 MB and 429 above 20 calls a second or the Account's
send limit (`client.getMailSending`, `oup mail status`). From outside the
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
