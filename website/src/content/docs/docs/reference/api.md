---
title: HTTP API
description: The openupstream API that oup, the dashboard and the SDK are built on. Its address, how to authenticate, what errors mean, and every route.
---

`oup`, the dashboard and the [TypeScript SDK](/docs/reference/sdk/) are
built on this API, so everything they do can be done with any HTTP
client. From TypeScript, the SDK is the easier way: it has the types of
every request and answer.

## Address and authentication

The API is at `https://console.openupstream.com/api`, or
`https://<its platform domain>/api` on an installation of your own. Every
route below is relative to it.

```sh
curl -H "Authorization: Bearer $OUP_API_KEY" https://console.openupstream.com/api/v1/projects
```

The bearer token is an [Account token](/docs/concepts/#accounts-and-members)
(`oup_tok_…`) or an API key of yours:

- An Account token acts in its own Account, with the developer role or
  only its grants. It never sees or changes the Account's Members or
  tokens (403). An expired one gets 401.
- An API key acts as you, in every Account you are a Member of. It needs
  the scope `openupstream:read` for `GET` and `openupstream:write` for
  everything else. It cannot change Members or tokens either.

Requests and answers are JSON. A route names a Resource by the id the
API returned for it, not by its name; only Secrets are named by their
name.

## Errors

| Status | Meaning |
| --- | --- |
| 400 | The request is not valid. The answer names each field the API objected to. |
| 401 | No token, or one that is not valid or has expired. |
| 402 | The Account has a Hold, so it may not create a Resource or grow one now. The answer lists the Holds. |
| 403 | Your role, grant or token does not allow it, or an Account token is used from an address outside its source ranges. |
| 404 | No such thing, also for a Project of an Account you are not a Member of. |
| 409 | It conflicts with what exists: a name that is taken, a Bucket a Route still serves, a Secret a Service still names. |
| 410 | An invitation link that has expired. |
| 429 | Too many invitation e-mails: 20 a day per Account, one an hour per address. |
| 503 | A service the platform needs did not answer, such as the one that sends invitation e-mails. Try again. |
| 507 | The Sites lack the room for the size you asked for. |

## Routes

### Accounts and Members

| Route | |
| --- | --- |
| `GET /v1/accounts` | your Accounts, each with its Holds and your role in it |
| `POST /v1/accounts` | a new Account, with you as its owner |
| `GET /v1/accounts/{id}/members` | the Members, with their role and grants |
| `PATCH /v1/accounts/{id}/members/{id}` | another role (`owner`, `developer` or `null`); owners only |
| `PUT /v1/accounts/{id}/members/{id}/grants/{databaseId}` | a grant on one Database: `{access: read\|write\|owner}`; owners only |
| `DELETE /v1/accounts/{id}/members/{id}/grants/{databaseId}` | takes the grant away |
| `DELETE /v1/accounts/{id}/members/{id}` | removes a Member, owners only; `me` in place of the id leaves the Account |
| `GET /v1/accounts/{id}/invitations` | the pending invitations; owners only |
| `POST /v1/accounts/{id}/invitations` | `{email, role}`, or `{email, grants: [{databaseId, access}]}` for access to single Databases: sends the e-mail with a link valid 7 days |
| `POST /v1/accounts/{id}/invitations/{id}/resend` | a new link and 7 new days; the old link stops working |
| `DELETE /v1/accounts/{id}/invitations/{id}` | revokes the invitation |
| `POST /v1/invitations/lookup` | `{token}`, from the link, no sign-in needed: who invites you to which Account, and with what |
| `POST /v1/invitations/accept`, `…/decline` | `{token}`: accept signed in with the invited address, or decline |
| `GET /v1/accounts/{id}/account-tokens` | the Account tokens, never their secrets |
| `POST /v1/accounts/{id}/account-tokens` | `{name, role?, expiresAt, sourceRanges?}`: a new token, its secret in this answer only; owners only. With `trustRules` (`[{issuer: github\|gitlab, repository, branch?, environment?}]`) in place of `expiresAt`: a token for CI, without secret or expiry. `sourceRanges`: up to 20 CIDR ranges or addresses it may be used from; a request from elsewhere gets 403 |
| `PATCH /v1/accounts/{id}/account-tokens/{id}` | another name, role, `sourceRanges` (`[]`: from anywhere) or `trustRules` (a token for CI) |
| `POST /v1/account-tokens/exchange` | `{accountTokenId, idToken}`, no other credential: a CI run's GitHub Actions or GitLab.com ID token, with the API's origin as audience, for a secret of that token valid 15 minutes, if one of its trust rules names the run |
| `POST /v1/accounts/{id}/account-tokens/{id}/roll` | `{expiresAt}`: a new secret; the old one works for 24 hours more |
| `PUT`, `DELETE /v1/accounts/{id}/account-tokens/{id}/grants/{databaseId}` | a token's grant on one Database, as for a Member |
| `DELETE /v1/accounts/{id}/account-tokens/{id}` | revokes the token at once |
| `GET /v1/sites` | the Sites you can choose as a Home site |

### Projects

| Route | |
| --- | --- |
| `GET /v1/projects` | the Projects of your Accounts, with how many Resources of each kind they hold |
| `POST /v1/projects` | `{accountId, name}`: a new Project, with its default Domain |
| `GET /v1/projects/{id}` | one Project |
| `DELETE /v1/projects/{id}` | deletes the Project and everything in it |
| `GET /v1/projects/{id}/usage` | what each Resource uses now; see [Usage and billing](/docs/billing/#what-a-project-uses-now) |
| `GET /v1/projects/{id}/alerts` | the alerts firing now; `available: false` when they cannot be read, which is not the same as none |
| `GET /v1/projects/{id}/events` | what happened to Services and Jobs in the last 30 days; `?limit=` (up to 500) and `?resource=<id>` |

### Databases and Postgres servers

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/databases` | the Databases, with their state and connection details, no passwords |
| `POST /v1/projects/{id}/databases` | `{name, memoryMb, storageGb, homeSite?, tier?, postgresVersion?, autoGrow?, maxStorageGb?}` for a Database with a server of its own (`postgresVersion`: 17, 18 or 19, default 18); `{name, server}` for one on an existing server; with `restoreFrom: {databaseId, targetTime?}` a restore |
| `GET /v1/projects/{id}/databases/{id}` | one Database |
| `PATCH /v1/projects/{id}/databases/{id}` | `{memoryMb?, storageGb?, tier?, autoGrow?, maxStorageGb?}`: resizes its server; `{postgresVersion}` alone upgrades it to a newer major (down for minutes, no way back) |
| `DELETE /v1/projects/{id}/databases/{id}` | deletes it, and its server with its last Database |
| `POST /v1/projects/{id}/databases/{id}/proxy` | `{access?: read\|write\|owner}`: your own Postgres role and the tunnel `oup pg proxy` uses |
| `GET /v1/projects/{id}/postgres-servers` | the Postgres servers, with their Databases |
| `GET /v1/projects/{id}/postgres-servers/{id}` | one server |
| `POST /v1/projects/{id}/postgres-servers` | `{name, restoreFrom: {serverId, targetTime?}}`: a new server as a copy of another, with every Database it held |
| `PATCH /v1/projects/{id}/postgres-servers/{id}` | resizes or upgrades the server, as for a Database |
| `DELETE /v1/projects/{id}/postgres-servers/{id}` | deletes the server with every Database on it |

### Buckets, Domains and Routes

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/buckets` | the Buckets, without their keys |
| `POST /v1/projects/{id}/buckets` | `{name}`: a new Bucket, with its endpoint and key in `access` |
| `GET /v1/projects/{id}/buckets/{id}` | one Bucket with `access`; a key with only `openupstream:read` gets no secret |
| `DELETE /v1/projects/{id}/buckets/{id}` | deletes it with every object |
| `GET /v1/projects/{id}/domains` | the Domains, the default one first |
| `POST /v1/projects/{id}/domains` | `{hostname}`: claims a custom domain, with the TXT record that proves it |
| `POST /v1/projects/{id}/domains/{id}/verify` | looks the TXT record up now |
| `DELETE /v1/projects/{id}/domains/{id}` | deletes a custom domain and its Routes |
| `GET /v1/projects/{id}/domains/{id}/routes` | the Domain's Routes, longest prefix first |
| `POST /v1/projects/{id}/domains/{id}/routes` | `{pathPrefix, bucketId, spaFallback?}`, `{pathPrefix, serviceId}` or `{pathPrefix, functionId}` |
| `DELETE /v1/projects/{id}/domains/{id}/routes/{id}` | deletes the Route |

### DNS

A domain whose records are kept here is a DNS zone in the API. See
[DNS](/docs/dns/) for what the steps mean.

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/dns-zones` | the zones, each with its proof, its delegation, its number of records and its DNSSEC |
| `POST /v1/projects/{id}/dns-zones` | `{domain}`: pending until it is verified; it takes records meanwhile |
| `GET /v1/projects/{id}/dns-zones/{id}` | one zone |
| `POST /v1/projects/{id}/dns-zones/{id}/verify` | looks the proof up now: the TXT record, or the nameservers |
| `DELETE /v1/projects/{id}/dns-zones/{id}` | `?confirm=<domain>`, needed for a verified zone: deletes it with its records |
| `GET /v1/projects/{id}/dns-zones/{id}/records` | the records, each `applied`, `waiting` or `refused` at the nameservers |
| `POST /v1/projects/{id}/dns-zones/{id}/records` | `{name, type, value, ttl?}`: `name` is relative to the domain, `@` for the domain itself; the type `PLATFORM` takes neither `value` nor `ttl` |
| `PUT /v1/projects/{id}/dns-zones/{id}/records/{id}` | the same fields, in place of the record's |
| `DELETE /v1/projects/{id}/dns-zones/{id}/records/{id}` | deletes the record |
| `POST /v1/projects/{id}/dns-zones/{id}/import` | `{zoneFile}`: adds the records of a zone file, all or none |
| `GET /v1/projects/{id}/dns-zones/{id}/zone-file` | `{zoneFile}`: the records as a zone file |
| `POST /v1/projects/{id}/dns-zones/{id}/dnssec` | signs the zone, once it is delegated to our nameservers |
| `DELETE /v1/projects/{id}/dns-zones/{id}/dnssec` | stops signing it, once its DS record is gone |
| `POST /v1/projects/{id}/domains/{id}/point` | points a Domain's name here, in place of the A, AAAA and CNAME records its zone has for it |

### Mail domains

Sending e-mail is not available yet; you can set up your domains.

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/mail/domains` | the Mail domains, each with the DNS records to set and what was found of them |
| `POST /v1/projects/{id}/mail/domains` | `{domain, bounceLabel?}`: a domain to send e-mail from; it is verified by itself once its two DKIM records are found |
| `GET /v1/projects/{id}/mail/domains/{id}` | one Mail domain |
| `POST /v1/projects/{id}/mail/domains/{id}/verify` | looks the records up now |
| `DELETE /v1/projects/{id}/mail/domains/{id}` | deletes it |

### Services and Jobs

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/services` | the Services, with their state |
| `POST /v1/projects/{id}/services` | `{name, image, port?, command?, args?, memoryMb, cpuMillicores, cpuBurst?, rollout?, replicas?, public?, homeSite?, registryAuth?, secrets?, variables?, databases?, preDeployJobId?}` |
| `GET /v1/projects/{id}/services/{id}` | one Service |
| `PATCH /v1/projects/{id}/services/{id}` | any of the fields above but the name |
| `POST /v1/projects/{id}/services/{id}/deploy` | resolves the image's tag again and rolls out what it points at now |
| `GET /v1/projects/{id}/services/{id}/logs` | `?tail=&follow=`: the log stream, one JSON object per line |
| `DELETE /v1/projects/{id}/services/{id}` | deletes the Service |
| `GET /v1/projects/{id}/jobs` | the Jobs, with their state |
| `POST /v1/projects/{id}/jobs` | `{name, image, memoryMb, cpuMillicores, cpuBurst?, command?, args?, timeoutSeconds?, schedule?, timeZone?, homeSite?, registryAuth?, secrets?, variables?, databases?}` |
| `GET /v1/projects/{id}/jobs/{id}` | one Job |
| `PATCH /v1/projects/{id}/jobs/{id}` | any of the fields above but the name |
| `POST /v1/projects/{id}/jobs/{id}/deploy` | resolves the image's tag again for later Runs |
| `DELETE /v1/projects/{id}/jobs/{id}` | deletes the Job and its Runs |
| `POST /v1/projects/{id}/jobs/{id}/runs` | `{args?, env?}`: starts a One-off job |
| `GET /v1/projects/{id}/jobs/{id}/runs` | the last day's Runs, newest first |
| `GET /v1/projects/{id}/jobs/{id}/runs/{runId}` | one Run |
| `GET /v1/projects/{id}/jobs/{id}/runs/{runId}/logs` | its output, as for a Service |
| `DELETE /v1/projects/{id}/jobs/{id}/runs/{runId}` | stops a Run and removes it |

### Front Functions

| Route | |
| --- | --- |
| `POST /v1/projects/{id}/function-components` | the component's raw bytes as the body, `Content-Type: application/wasm`, at most 32 MiB → `{digest, sizeBytes}`; the same bytes again answer the same digest. 400 for a core module or anything else that is no component of the `wasi:http/proxy` world; a component no Function names is deleted a day after its upload |
| `GET /v1/projects/{id}/functions` | the Functions: `{id, name, component, sizeBytes, memoryMb, cpuMs, timeoutMs, concurrency, origins: [{name, kind, id}], secrets, variables, …}` |
| `POST /v1/projects/{id}/functions` | `{name, component, memoryMb?, cpuMs?, timeoutMs?, concurrency?, origins?, secrets?, variables?}`: `component` is a digest uploaded to this Project; `memoryMb` 1–512 (default 64), `cpuMs` and `timeoutMs` 1–60000 (defaults 50 and 30000); `concurrency` 1–100 (default 10), its requests running at once per Site, one more answered 429 with `Retry-After: 1`; `origins` names Buckets and Services of the Project |
| `GET /v1/projects/{id}/functions/{id}` | one Function |
| `PATCH /v1/projects/{id}/functions/{id}` | any of the fields above but the name; a list or map replaces the whole one |
| `GET /v1/projects/{id}/functions/{id}/logs` | `?tail=&follow=`: its log stream as for a Service, a line per request and what it wrote; `tail` counts its own lines |
| `DELETE /v1/projects/{id}/functions/{id}` | deletes the Function, unless a Route targets it |

### Secrets and Keys

| Route | |
| --- | --- |
| `GET /v1/projects/{id}/secrets` | the Secrets' names, with the Services and Jobs that name each; never a value |
| `PUT /v1/projects/{id}/secrets/{name}` | `{value}`: sets a Secret |
| `DELETE /v1/projects/{id}/secrets/{name}` | deletes it, unless a Service or Job names it |
| `GET /v1/projects/{id}/keys` | the Keys, never any key material |
| `POST /v1/projects/{id}/keys` | `{name}`: a new Key |
| `GET /v1/projects/{id}/keys/{id}` | one Key |
| `POST /v1/projects/{id}/keys/{id}/rotate` | adds a version |
| `DELETE /v1/projects/{id}/keys/{id}` | starts the 7 days of pending deletion |
| `POST /v1/projects/{id}/keys/{id}/restore` | brings back a Key pending deletion |
| `GET /v1/projects/{id}/keys/{id}/calls` | the record of its calls, newest first |
| `PUT`, `DELETE /v1/projects/{id}/keys/{id}/grants/{serviceOrJobId}` | `{access: encrypt\|decrypt\|both}`: lets a Service or Job use the Key, or no longer |

Encrypting and decrypting is not part of this API: a Service's or Job's
containers call the platform for that, as [Keys](/docs/keys/#without-the-sdk)
describes.
