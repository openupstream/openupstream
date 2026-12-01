---
title: Keys
description: Encrypt values your app stores so that one Service can write them and only another can read them. The key never leaves the platform.
---

A Key is an encryption key of a Project that stays in the platform. Your
containers do not get it. They ask the platform to encrypt or decrypt a
small value with it, and each Service or Job may be allowed one direction
only.

Use a Key for values your app stores on behalf of its users and must
protect even from parts of itself: a password for another site, an API
token, a recovery code. The Service that receives such a value can store
it without being able to read it back, so taking over that Service, or
reading its database or a backup, yields ciphertext only.

A Secret is different: it is a setting of your app, handed to every
container as an environment variable.

## Create a Key and say who may use it

```sh
oup key create site-passwords
oup key grant site-passwords --service api --access encrypt
oup key grant site-passwords --job apply --access decrypt
```

- `--access` is `encrypt`, `decrypt` or `both`. `encrypt` does not include
  `decrypt`, nor the reverse.
- A grant names one Service or one Job of the Key's Project.
- A Service restarts once when it gets its first grant on any Key, to
  receive its identity.
- `oup key show site-passwords` lists the grants, `oup key revoke
  site-passwords --service api` takes one away. A revoked grant counts
  from the next call.
- People cannot encrypt or decrypt, with no role and no token.

## Encrypt and decrypt from a container

In Node, with the SDK:

```ts
import { keys } from '@openupstream/sdk/keys';

// In the Service with the grant `encrypt`:
const stored = await keys().encrypt('site-passwords', password, { user: userId });
if (stored.ok) {
    await db.query('update users set site_password = $1 where id = $2', [stored.value, userId]);
}

// In the Job with the grant `decrypt`:
const read = await keys().decryptText('site-passwords', row.site_password, { user: row.id });
if (read.ok) {
    await signIn(read.value);
}
```

- A value has at most 4096 bytes. For more, encrypt the data with a key of
  your own and that key with the Key.
- The result of `encrypt` is a string. Store it anywhere; it names its Key
  and version, never the value.
- Nothing throws. A failure is `{ ok: false, error }`, with the platform's
  status and message.

### The context

The third argument is the context: a few strings that belong to the value,
such as the user it is for. It is not stored in the ciphertext and must be
given again, equal, to decrypt. A ciphertext copied into another user's
row then does not decrypt for that user.

- At most 16 entries and 1 KiB together. The order does not matter.
- The context is **not secret**. It is recorded with every call. Use an id
  rather than an e-mail address where an id will do.

### Without the SDK

A container with a grant has two environment variables:

| Variable | |
| --- | --- |
| `OUP_KEYS_URL` | where the platform answers |
| `OUP_KEYS_TOKEN_FILE` | a file with the container's token; the platform replaces it about once an hour, so read it for every call |

```sh
curl --retry 5 --retry-connrefused -X POST "$OUP_KEYS_URL/v1/keys/site-passwords/encrypt" \
  -H "Authorization: Bearer $(cat "$OUP_KEYS_TOKEN_FILE")" -H 'content-type: application/json' \
  -d '{"plaintext": "aHVudGVyMg==", "context": {"user": "42"}}'
```

`plaintext` is base64. `…/decrypt` takes `{"ciphertext": "…", "context":
{…}}` and answers `{"plaintext": "<base64>"}`.

| Status | |
| --- | --- |
| 403 | the Service or Job has no grant for this direction |
| 404 | the Project has no Key of that name |
| 400 | the request is not valid, or the value does not decrypt: another context, another Key or a changed ciphertext, all with the same answer |
| 409 | the Key is pending deletion |
| 429 | too many calls |

Try a refused connection again. In a container's first second the
platform's network does not know it yet. The SDK does this for you.

## See who used a Key

```sh
oup key log site-passwords
```

```text
2026-11-28 22:42:39  job apply                    decrypt  ok v2  {"user":"42"}
2026-11-28 22:42:35  service api                  decrypt  forbidden  {"user":"42"}
2026-11-28 22:42:30  service api                  encrypt  ok v2  {"user":"42"}
```

Every call is recorded for 30 days: when, which Service or Job, the
outcome, the Key's version and the context. Values are never recorded.
Equal calls within a minute, by the same Service or Job with the same
context and outcome, are one line with their number (`ok ×1200`) and the
time of the first.
The Project's page on the dashboard shows the same under "Keys".

## Limits

- A Service or Job may make 20 calls a second per Key, with short bursts
  of 40, and 100 a second over all its Keys. Above that the answer is 429,
  and the log holds one `rate-limited` line per minute with their number.
  With two platform replicas up to twice that gets through.
- 20 Keys per Project.

## Rotate

```sh
oup key rotate site-passwords
```

adds a version that encrypting uses from then on. What older versions
encrypted still decrypts, and nothing is re-encrypted. A Key has at most
1,000 versions.

## Delete

```sh
oup key delete site-passwords
```

does not erase the Key at once. For 7 days it is pending deletion: it
refuses every call, keeps its name, and `oup key restore site-passwords`
brings it back. After that it is erased, and **everything it encrypted is
unreadable for good**.

## What a Key protects against, and what not

- A Service with `encrypt` only cannot read what it stored, also when
  someone takes it over.
- A copy of your database or of its backups holds ciphertext only.
- A Service or Job with `decrypt` can read what it is given while it runs.
  If it is taken over, the attacker can decrypt too, at most at the rate
  limit, only while they are in, and the log shows which values. They
  cannot carry the key away.
- A Member with the developer role can grant a Job of their own
  `decrypt`. The log shows that Job's calls.
- Whoever operates the installation can read a Key. Keys are kept in
  software, not in a hardware security module; if you need one, keep
  using a key service that has it from your container.

## How it is stored

A Key's versions are 32 random bytes each, encrypted with a key of the
Project and that with a key the platform keeps apart from its database,
as Secrets are. Values are encrypted with AES-256-GCM. The platform
stores no value and no ciphertext of yours.
