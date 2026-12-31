# control-plane

The API behind the dashboard, the CLI and the SDK. Single Node.js process,
own Postgres for state, talks to the Kubernetes API to provision and to
Garage's admin API for Buckets.

Responsibilities:

- accounts, members with their roles (owner, developer) and grants on
  Databases, API keys (sign-in and keys via madAuth), Account tokens (the
  Account's own secrets, with the developer role or grants), and the Holds
  that stop an Account from creating Resources, and invitations into an
  Account (decision 142)
- projects and their resources: databases, buckets, sites, services, jobs
- the routing table (`domain → prefix → target`)
- secrets (envelope-encrypted, injected into containers as env)
- usage events (stored here; rated, invoiced and collected by the private
  billing service)
- the waitlist, while sign-up on the hosted service is closed

Not here: anything that reconciles cluster state in a loop. That is
`operators/`. Nor payments: the billing service (ARCHITECTURE.md, decision
77) sees Accounts through the internal API and holds them until they have a
payment method.

## Schema

Plain SQL migrations in `migrations/`, applied with
[node-pg-migrate](https://salsita.github.io/node-pg-migrate/); each file has an
`-- Up Migration` and a `-- Down Migration` part. The tables and what they
enforce are described at the top of each migration and in `ARCHITECTURE.md`.

```sh
DATABASE_URL=postgres://… npm run migrate -w control-plane up
npm run migrate:create -w control-plane add-something
```

`src/db/migrate.ts` runs the same migrations from code.

## Running

`npm run build -w control-plane`, then `node control-plane/dist/index.js`
with the environment `src/config.ts` lists (`DATABASE_URL`, the `AUTH_*`
and `BACKUP_*` settings and the backup credentials; Garage's admin API and
S3 API inside the cluster, `GARAGE_ADMIN_URL` and `GARAGE_S3_URL`, with
`GARAGE_ADMIN_TOKEN`; the key-encryption key for Secrets, `SECRETS_KEK`
(32 bytes, base64) with its id `SECRETS_KEK_ID`; optionally `CLI_CLIENT_ID`, the client ID of `oup`
in madAuth (`infra/madauth/register-cli.sh`); `CUSTOMER_DOMAIN`, under which Buckets are reached
at `<bucket>.s3.<CUSTOMER_DOMAIN>`; `PLATFORM_DOMAIN`, our own hostnames,
which like `CUSTOMER_DOMAIN` cannot be claimed as custom domains; optionally
`NEW_ACCOUNT_HOLDS`, the Holds every new Account starts with, e.g.
`payment-method`, and `BILLING_CALLERS`, the billing service's
ServiceAccount; `DNS_NAMESERVERS` for DNS hosting (decision 246), the two
nameserver names customers delegate to, e.g.
`ns1.oupdns.net,ns2.oupdns.eu`, with `DNS_ZONES_PER_ACCOUNT` (default 10)
and `DNS_RECORDS_PER_ZONE` (default 1000, at most 5000); without it the
DNS zone routes answer 503 and the DNS operator has nothing to do;
`DNS_CALLERS`, default the DNS operator's (`dns-operator`); `ROUTES_CALLERS`, default the Routes operator's;
`SERVICES_CALLERS`, default the Services operator's; `JOBS_CALLERS`,
default the Jobs operator's; `FUNCTIONS_CALLERS`, default the Functions
operator's (`functions-operator`); `MAIL_CALLERS`, default Mail's sender
(`mail-sender`); `MADAUTH_CALLERS`, default madAuth's
ServiceAccount, whose sidecar passes on deleted users and revoked API
keys and asks whether an address is invited; `MAIL` for the invitations'
e-mails (decision 142): `ses` with `MAIL_FROM`, `SES_REGION` and the
send-only key in `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, or `log`;
without it inviting answers 503; `MAIL_HOST_DOMAIN`, the domain Mail's
hosts and DKIM keys live under (decision 245), without which the
installation has no Mail; `SIGNUP` and `WEBSITE_URL` for the
waitlist, see below). At startup it applies pending migrations, seeds the
platform's own Account, Project and Database rows (`src/platform.ts`) and
gives every Project without one its default Domain, then listens on `PORT`
(8080, public API), `INTERNAL_PORT` (8081), `METRICS_PORT` (8083, the
Site checks for Prometheus, decision 153, why a Postgres server's storage
will not grow, decision 199, and the Services' deploy times,
decision 177, `src/services/deploy-times.ts`), `KEYS_PORT` (8084, the key
API, see below), `COMPONENTS_PORT` (8085, Functions' components for the
runner, see below) and `MAIL_PORT` (8086, the mail API, see below), and with `SIGNUP=closed` on `WAITLIST_PORT` (8082).

In the cluster it runs from the image built by `Dockerfile` (GitHub Actions
pushes it to `ghcr.io/openupstream/control-plane`) with
`deploy/control-plane.yaml`, in the platform Project's namespace next to its
Database. `infra/dev-cluster/platform.sh` bootstraps both.

## Public API

`src/api/` (Hono, zod validation). Every route but `GET /v1/health`,
`GET /v1/signup`, `GET /v1/login` and `GET /v1/legal` (the website's privacy
notice and Impressum from `WEBSITE_URL`, decision 226) needs a madAuth credential as `Authorization: Bearer …`
(`src/api/auth.ts`): a session token, verified against madAuth's JWKS
(`MADAUTH_URL`, madAuth inside the cluster) for the issuer `AUTH_ISSUER`;
an access token `oup login` got (`typ: at+jwt`, verified the same way, with
`aud` = `CLI_CLIENT_ID`), which may do what a session may; or an API key
(`madauth_…`), which madAuth checks for us; a key needs `openupstream:read`
for GET and `openupstream:write` for anything else. The caller acts for
every Account its madAuth user is a Member of. An Account token
(`oup_tok_…`, decision 144) is looked up by the control plane itself, by
the SHA-256 of the secret, on every request: it acts in its own Account
with the developer role or only its grants, never manages the Account or
sees its Members (403), and an expired one gets 401 with a hint to roll
it. A Project of another
Account answers 404, like one that does not exist. An Account with a Hold
gets 402 when it creates a Resource, with `{error, holds}`.

The dashboard's browser sends no header but madAuth's session cookie
(`madauth_session`, decisions 116 and 120). The API reads it only on a
request the browser marks `Sec-Fetch-Site: same-origin`, as a session
token only; on any other request the cookie counts for nothing (401). The
API sets no CORS headers. On a cluster it is reached under `/api` of the
platform's host; the ingress strips the prefix, so the routes below are
what the control plane sees.

| Route | |
| --- | --- |
| `GET /v1/signup` | no token needed, any origin: `{signup: 'open' \| 'closed'}`, SIGNUP as madAuth has it; the website offers the waitlist or sign-up from it (decision 215) |
| `GET /v1/login` | no token needed: `{issuer, clientId}`, where `oup login` signs in with the device grant; 404 without `CLI_CLIENT_ID` |
| `GET /v1/admin/capacity` | how full the nodes are and who fills them (decision 183): `{measuredAt, measured, nodes, namespaces, largestDatabase, sites}`; each node with `ready`, `cpuMillicores` and `memoryBytes` as `{allocatable, requested, used}` (`used`: the whole machine, from node-exporter), each namespace (every live Project, each deleted one that still has pods, then the platform's) with its `project` (`{id, name, accountId, accountName, deletedAt}`, `deletedAt` set for a deleted Project, decision 188; or null), `platform`, `pods` and `{requested, used}` (its pods: the CPU agent, cAdvisor where the agent does not run, and the working set); `largestDatabase` counts the Ready compute nodes only; `used` is null where Prometheus has nothing or does not answer (`measured: false`). Only madAuth's role `admin`, signed in; 503 when the nodes or pods cannot be read |
| `GET /v1/admin/mail` | the two wildcard TXT records with the installation's DKIM keys (decision 253) and whether DNS answers them now: `{hostDomain, records: [{type, name, value, state}]}`; admins only, 503 without Mail |
| `GET /v1/admin/mail/accounts` | the Accounts that have sent, the paused first, 500 at most (decision 266): `{accountId, accountName, pool, sendLimit, ownLimit, acceptedLast24h, paused, cleanSince, deliveredSince, week: {delivered, noAddress, bounced, complained}}`; admins only, 503 without Mail |
| `PUT /v1/admin/accounts/{id}/mail` | `{sendLimit?, paused?, pool?}`, at least one: pauses the Account's sending or lifts the pause, sets its limit (null: its pool's) or moves it to `main` or `probation` → 200 with the Account as above; admins only |
| `PUT /v1/admin/accounts/{id}/dns-zone-limit` | `{limit}` (0 to 10000): how many DNS zones the Account may have; null for the installation's setting again |
| `POST /v1/admin/dns-zones/release` | `{domain}` → 200 with `{domain, projectId, accountId}`: takes the domain's verified zone from its Project; it is pending again with another token, keeps its records and is no longer served (ADR-0026); 404 when no zone of the domain is verified. Only madAuth's role `admin`, signed in |
| `GET /v1/admin/platform` | the platform Account's Project, read-only (decision 164): `{account, project, databases, components, sites}`; each Database with its `state`, `failedOver` and `instances` (`{name, site, running, primary}`), the Deployments `control-plane`, `madauth`, `dashboard` with `state`, `replicas`, `availableReplicas` and `instances`, all read live from Kubernetes. Only madAuth's role `admin`, signed in: 403 for anyone else, an API key or an Account token; 503 when the nodes cannot be read |
| `GET /v1/admin/key-encryption-key` | the task "save the key-encryption key" (decision 180): `{id, saved}`, `saved` null while nobody confirmed this key id, else `{by, at}`; never the key. Only for madAuth's `admin` role, signed in |
| `POST /v1/admin/key-encryption-key/copy` | `{id, key, sha256}`: the key as `SECRETS_KEK` holds it and the SHA-256 of that text, `cache-control: no-store`, each answer logged with the caller; 409 once the key is confirmed. The only route that returns the key |
| `POST /v1/admin/key-encryption-key/confirm` | `{sha256}` → the task, now saved by the caller; 400 when it is not this key's SHA-256. The first confirmation of a key id stays |
| `GET /v1/accounts` | the caller's Accounts, each with its `holds` and the caller's `role` in it |
| `POST /v1/accounts` | `{name}` → 201: a new Account, the caller its first Member and owner |
| `GET /v1/accounts/{id}/members` | the Members with their `role` (`owner`, `developer`, or null) and `grants` (`{databaseId, databaseName, projectId, projectName, access}`), for owners and developers; a Member without a role gets only themselves; 404 for anyone else |
| `PATCH /v1/accounts/{id}/members/{id}` | `{role}`: another role, or `null` for only the grants, owners only (403 otherwise); without a role, their Postgres roles beyond what their grants allow are dropped as on a removal. 409 when the Account would have no owner. Never with an API key (403) |
| `PUT /v1/accounts/{id}/members/{id}/grants/{databaseId}` | `{access: read\|write\|owner}` → 201 for a new grant, 200 for another level (decision 139); owners only (403), never with an API key (403); 404 for a Database outside the Account. A lower level drops the Member's Postgres roles above it while they have no role |
| `DELETE /v1/accounts/{id}/members/{id}/grants/{databaseId}` | 204: the grant goes, and with it the Member's Postgres roles on that Database while they have no role; 404 when there is none |
| `DELETE /v1/accounts/{id}/members/{id}` | 204: removes the Member, owners only, and drops their and their API keys' Postgres roles in the Account's Databases, deleting the database tunnel's pod in each Project where they had `owner` (the secrets pass retries it within the hour); `me` leaves the Account, which anyone may. 409 for the last owner. Never with an API key (403) |
| `GET /v1/accounts/{id}/invitations` | the pending invitations (decision 142), newest first, expired ones too until the cleanup deletes them 30 days on: `{id, email, role, grants, invitedBy, createdAt, expiresAt}`; owners only, with a session or `oup login` (403 for a developer, an API key or an Account token) |
| `POST /v1/accounts/{id}/invitations` | `{email, role?, grants?}`: a `role`, or `grants` (`[{databaseId, access}]`, live Databases of the Account) without one, not both → 201 and the e-mail, sent through SES as `MAIL_FROM`, with a link to `https://<platform domain>/invitations#<token>` valid 7 days; the token is 32 random bytes, only its SHA-256 is stored. Inviting the address again replaces its pending invitation. 409 when a Member has the address, 429 past 20 e-mails a day per Account or one an hour per address, 503 without `MAIL` or when SES refuses (nothing is stored then); owners only |
| `POST /v1/accounts/{id}/invitations/{id}/resend` | a new token and 7 new days, and the e-mail again; the old link stops working. 429 as above; when SES refuses, the old link keeps working (503) |
| `DELETE /v1/accounts/{id}/invitations/{id}` | 204: revokes a pending invitation; owners only |
| `POST /v1/invitations/lookup` | `{token}`, no sign-in needed (the token is the secret, in the body so no log has it) → `{accountName, invitedBy, email, role, grants, expiresAt}`; 404 for an unknown, used, revoked or replaced token, 410 once expired |
| `POST /v1/invitations/accept` | `{token}` with a session or `oup login` whose madAuth address equals the invited one, ignoring case → 201 and the new Member with the role, or the grants on the Databases that still live; 403 for another address (or an API key or Account token), 409 for someone who is a Member already, 404/410 as for the lookup |
| `POST /v1/invitations/decline` | `{token}`, as accept → 204 |
| `GET /v1/accounts/{id}/account-tokens` | the Account's tokens that are not revoked: `{id, name, role, grants, expiresAt (null for a token for CI), trustRules, lastUsedAt, sourceRanges, createdAt}`, never a secret; owners and developers (also with an API key), 404 for anyone else, 403 for an Account token |
| `POST /v1/accounts/{id}/account-tokens` | `{name, role?: developer\|null, expiresAt, sourceRanges?}`, or `trustRules` (1 to 10 `{issuer: github\|gitlab, repository, branch?, environment?}`) in place of `expiresAt` for a token for CI without secret or expiry (decision 234; 400 for a malformed rule or a GitHub owner GitHub does not know, whose numeric id is looked up and kept as `ownerId`; 503 when GitHub cannot be asked); else (`sourceRanges`: at most 20 CIDR ranges or addresses, stored as ranges, `/32` or `/128` for an address; 400 for a malformed one or one with bits set beyond its prefix; a token with some is refused, 403, from any address outside them, the tunnel check included: the address is the last entry of `X-Forwarded-For`, which Traefik appends, and a request without one is refused; decision 214) → 201 with the token and its `secret` (`oup_tok_…`), shown only now; `expiresAt` in the future and at most 365 days away; 409 for a name taken in the Account. Owners only (403), never with an API key or an Account token (403) |
| `PATCH /v1/accounts/{id}/account-tokens/{id}` | `{name?, role?, sourceRanges?, trustRules?}` (`trustRules` replaces the rules of a token for CI; 409 for a token with a secret) (`sourceRanges` replaces the list, `[]` for anywhere); without the role, its Postgres roles beyond what its grants allow are dropped. Owners only, never with an API key |
| `POST /v1/account-tokens/exchange` | `{accountTokenId, idToken}`, no other credential (decision 234): a CI run's OIDC ID token from GitHub Actions or GitLab.com, for the audience `https://<PLATFORM_DOMAIN>` → 200 `{secret, expiresAt}`, a secret of that token valid 15 minutes; 401 for an ID token that is not valid (issuer, signature, audience, lifetime) or a token id without trust rules, 403 when no rule names the run (with its repository, branch and environment) or from outside the token's source ranges, 503 when the issuer's keys cannot be fetched |
| `POST /v1/accounts/{id}/account-tokens/{id}/roll` | (409 for a token for CI, which has no secret) `{expiresAt}` → 200 with a new `secret` and `previousSecretValidUntil`: the old secret works 24 hours more (not past its own expiry), name, rights and Postgres roles stay. Also brings back an expired token. Owners only, never with an API key |
| `DELETE /v1/accounts/{id}/account-tokens/{id}` | 204: revoked at once, its secrets deleted, its Postgres roles dropped (and the tunnel pod deleted where it had `owner`). Owners only, never with an API key |
| `PUT`, `DELETE /v1/accounts/{id}/account-tokens/{id}/grants/{databaseId}` | as a Member's grants: `{access}` → 201 or 200, 204 on removal; they count while the token has no role |
| `GET /v1/projects` | the Projects of the caller's Accounts, each with `resources`: `{databases, services, jobs, buckets}`, how many it holds (decision 175); a Project reached through a grant alone comes without it |
| `POST /v1/projects` | `{accountId, name}` → 201, with its default Domain `<name>-<random>.<CUSTOMER_DOMAIN>`; 409 if the name is taken in the Account |
| `GET /v1/projects/{id}` | |
| `GET /v1/projects/{id}/usage` | what each Resource uses now: `{measuredAt, measured, resources: [{kind, id, name, cpuMillicores, memoryBytes, storageBytes: {used, allocated}, instances: [{name, role, site, state, restarts, startedAt, cpuMillicores, memoryBytes, storageBytes}], databases?: [{id, name, storageBytes}], walBytes?, lastHour?}]}`; `databases` and `walBytes` only for a Postgres server: each Database's own size (decision 206) and the server's WAL (decision 207); each Function as kind `function` with no instances and `lastHour: {requests, cpuMs}` over the last hour, null when not measured (decision 218); `used` and `storageBytes` are null where nothing was measured. 503 when the cluster does not answer |
| `GET /v1/projects/{id}/events` | what happened to the Project's Services and Jobs in the last 30 days (decision 203), newest first: `[{id, happenedAt, resource: {kind, id, name}, instance, kind, exitCode, summary, message}]`, `kind` one of `out_of_memory`, `crashed`, `exited`, `evicted`, `name` null for a deleted Resource; `?limit=` 1 to 500 (100), `?resource=` a Service's or Job's id. Recorded by the events pass (`src/events/record.ts`) every 30 s |
| `GET /v1/projects/{id}/alerts` | the Project's customer alerts firing now (decision 199): `{checkedAt, available, alerts: [{name, resource: {kind, id, name}, instance, severity, summary, fix, since}]}`, newest first, from Prometheus's alerts API; `available` false (and no alerts) without Prometheus or when it does not answer |
| `DELETE /v1/projects/{id}` | 202: the Project and its Databases and Buckets are deleted, see Cleanup; its Domains and Routes at once; 409 while it has DNS zones |
| `GET /v1/projects/{id}/databases` | with each Database's `state`, its in-cluster `connection` (no password: the Project's Services and Jobs get the URL as `DATABASE_URL_<NAME>`, the oldest's as `DATABASE_URL`) and its `readConnection`, to the standby (`DATABASE_READ_URL_<NAME>`, `DATABASE_READ_URL`; decision 157) |
| `POST /v1/projects/{id}/databases` | `{name, homeSite?, memoryMb, storageGb, autoGrow?, maxStorageGb?, restoreFrom?, tier?, postgresVersion?}` → 201, `state: provisioning` (`postgresVersion`: the server's Postgres major, one of `POSTGRES_VERSIONS`, default `DEFAULT_POSTGRES_VERSION`, decision 220; a restore runs the major of the archive holding its time, 400 for another); 402 if the Account has a Hold, 507 when no node in one of the compute Sites has room for `storageGb` or `memoryMb` (for `tier: development`, decision 201, in its Home site only: one instance, no standby, no backups; default `production`). Storage grows by itself unless `autoGrow` is false, up to `maxStorageGb` if set (decision 111). `restoreFrom: {databaseId, targetTime?}` makes it a copy of another Database of the Project, live or deleted within the retention window, at that time (RFC 3339 with its zone) or the latest point its backups reach (decision 108): 400 for a time before its oldest base backup or less than 5 minutes before now (or its deletion), 409 before its first base backup has finished |
| `GET /v1/projects/{id}/databases/{id}` | `state` read live from the Cluster |
| `PATCH /v1/projects/{id}/databases/{id}` | `{memoryMb?, storageGb?, autoGrow?, maxStorageGb?, tier?}`, or `{postgresVersion}` alone (its server's, as `PATCH …/postgres-servers/{id}`): an upgrade to a newer major (decision 221) → 200 with `state: upgrading` until the Cluster runs it, 400 for an older major or with another field, 409 unless the server is `ready`; the cleanup pass records it finished, or gives the server its previous major back when CloudNativePG's `pg_upgrade` Job failed (`failedUpgrade` on the server) and deletes the old major's archive the retention window after it. Otherwise → 200 with `state: resizing` until the Cluster has the new sizes (decision 110); 400 for a smaller `storageGb` (a volume cannot shrink), 402 for growing or `tier: production` on a development server while the Account has a Hold, 507 when that server has no room for a standby outside its Home site, 507 when the nodes holding its instances lack the extra disk (TopoLVM's CSIStorageCapacity) or memory (allocatable less requests); 400 for a `maxStorageGb` below the storage (`null` removes the limit) |
| `DELETE /v1/projects/{id}/databases/{id}` | 202 |
| `POST /v1/projects/{id}/databases/{id}/proxy` | `{access?: read\|write\|owner}` (default `read`) → 201 on the first ask, 200 after: the caller's own Postgres role at that level (any level with a role, up to the grant's otherwise, 403 above it), `{access, user, password, database, tunnelUrl}` (decision 126). The control plane generates the password, keeps it sealed with the Project's data key and writes it into the role's Secret `pg-role-<id>`, which CloudNativePG reads; the Databases operator adds the role. `tunnelUrl` is `wss://pg-<project id>.<CUSTOMER_DOMAIN>/databases/<id>/pooler`, or `/primary` at `owner`. An API key gets roles of its own and needs `openupstream:write` at every level; 503 when madAuth did not name the key |
| `GET /v1/database-tunnel` | for Traefik's ForwardAuth in front of a tunnel, never routed by the platform's ingress: 204 when the caller has a role in the Account of the Project named by `X-Forwarded-Host`, or a grant on the Database named by `X-Forwarded-Uri` (at `owner` for `/primary`), and it is live, otherwise 403, never 404: Traefik answers 404 itself while a new Project's tunnel route does not exist yet, which `oup` waits out |
| `GET /v1/projects/{id}/buckets` | the Buckets, without their keys |
| `POST /v1/projects/{id}/buckets` | `{name}` → 201 with `access`: the Bucket's `endpoint`, `region` and its own key; 409 if the name is taken in any Project, also by a Bucket still being deleted; 402 if the Account has a Hold; 503 if Garage cannot be reached |
| `GET /v1/projects/{id}/buckets/{id}` | with `access`, the secret read from Garage; an API key with only `openupstream:read` gets no secret, since the Bucket's key may write |
| `DELETE /v1/projects/{id}/buckets/{id}` | 202: its key is deleted at once, the Bucket with every object by the next cleanup pass; 409 while a Route serves it, or with `functions` while a Function names it as an origin |
| `GET /v1/projects/{id}/domains` | the Project's Domains, the default one first; a custom one in a verified DNS zone of the Project has `dns`: `{zoneId, zone, delegated, pointsHere, replaced, wildcard, blockedBy, certificateBlockedBy}` (decision 259); the last are the zone's CAA records that keep Let's Encrypt from issuing its certificate |
| `POST /v1/projects/{id}/domains` | `{hostname}` → 201: a custom domain, pending, with the TXT record (`_openupstream.<hostname>`, a random token) that proves it; 400 for a hostname under `CUSTOMER_DOMAIN` or `PLATFORM_DOMAIN`; 409 if the Project has claimed it already or another Project has verified it. In a verified DNS zone of the Project it gets its platform record, unless the name has records, a wildcard's addresses answer for it or the zone is full, and is verified by itself once that is served and the zone's domain delegated to us alone |
| `POST /v1/projects/{id}/domains/{id}/point` | points the hostname here in the Project's DNS zone → 200 with the Domain: a platform record in place of its A, AAAA and CNAME records (`dns.replaced`); 409 without such a zone, when it is full, or while the records in `dns.blockedBy` are there, which it never deletes |
| `POST /v1/projects/{id}/domains/{id}/verify` | looks the TXT record up now → 200 with the Domain verified (it stays so), its Routes served from the next Routes operator pass, with a certificate of its own once its CNAME points at `ingress.<CUSTOMER_DOMAIN>` (set it before the first Route; a failed certificate is retried after an hour); 409 if the record is not there yet (with the values found) or another Project verified the hostname first; 503 if DNS cannot be asked |
| `DELETE /v1/projects/{id}/domains/{id}` | 204: the custom domain, its Routes and its platform record; a Bucket left without Routes stops being served by Garage; 409 for the default Domain |
| `GET /v1/projects/{id}/domains/{id}/routes` | the Domain's Routes, longest prefix first |
| `POST /v1/projects/{id}/domains/{id}/routes` | `{pathPrefix, bucketId, spaFallback?}`, `{pathPrefix, serviceId}` or `{pathPrefix, functionId}` → 201 (`target`: `{kind: 'bucket', bucketId, spaFallback}`, `{kind: 'service', serviceId}` or `{kind: 'function', functionId}`): the Bucket is served below the prefix (stripped), or the Service or Function gets the requests with their path unchanged, within one Routes operator pass (a Function's once the Functions operator is built); 400 for a Bucket, Service or Function not in the Project; 409 if the prefix is taken, if the Bucket's other Routes have another `spaFallback`, or if the Service has no port; 503 if Garage cannot be reached |
| `DELETE /v1/projects/{id}/domains/{id}/routes/{id}` | 204; the last use of a Bucket, by a Route or a Function's origin, also stops Garage serving it |
| `GET /v1/projects/{id}/dns-zones` | the Project's DNS zones (decision 246); this and every route below it: 503 without `DNS_NAMESERVERS` |
| `POST /v1/projects/{id}/dns-zones` | `{domain}` → 201: a pending zone, which takes records at once, with both ways to prove the domain in `verification`: `txtRecord` and the zone's own `nameservers`; 400 for a domain of the platform's, below or above it; 402 if the Account has a Hold; 409 if the Project has it already or has a verified zone above it, or the Account is at its limit |
| `GET /v1/projects/{id}/dns-zones/{id}` | the zone, with the `nameservers` to set once verified; then also `publication` (`{state, reason}`: `waiting`, `published` or `refused` by the DNS provider) and `delegation` (`{state, nameservers, checkedAt}` as public DNS says: `active`, `partly`, `elsewhere` or `none`; null until first asked); and `dnssec` (decision 260): `signing` (`off`, `starting`, `on` or `stopping`), the `dsRecord` for the registrar with the key and `enterFrom`, the time from which to enter it, what the zone above has now (`parent`: `none`, `ours` or `other`), and `cachedUntil`, before which signing cannot stop |
| `POST /v1/projects/{id}/dns-zones/{id}/verify` | looks both proofs up now → 200 with the zone verified (it stays so) and `merged`, the Project's subdomain zones whose records moved into it (decision 254); 409 without a proof (with what was found), when the domain is delegated to another Project's zone, when another Project has a zone above or below it, or while the DS record of a signed subdomain that would move is in use; 503 if DNS cannot be asked |
| `DELETE /v1/projects/{id}/dns-zones/{id}` | 204: the zone and its records; 409 for a verified one without `?confirm=<domain>` |
| `POST /v1/projects/{id}/dns-zones/{id}/dnssec` | has the zone signed → 200 with the zone, its `dnssec.dsRecord` there within a minute; 409 unless the domain is delegated to the zone's nameservers alone |
| `DELETE /v1/projects/{id}/dns-zones/{id}/dnssec` | has signing stopped → 200 with the zone; 409 while the DS record is at the registrar, or resolvers may have it (`until`); 503 if DNS cannot be asked |
| `GET /v1/projects/{id}/dns-zones/{id}/records` | its records, as in a zone file: by name, the domain's own (`@`) first; each with its `state` (`waiting`, `applied` or `refused`) and the provider's `reason` |
| `POST /v1/projects/{id}/dns-zones/{id}/records` | `{name, type, value, ttl?}` → 201: A, AAAA, CNAME, MX, TXT, CAA, SRV, NS or PLATFORM, the platform record, which has no `value` to give and a TTL of 60 s (a CNAME to `ingress.<CUSTOMER_DOMAIN>` becomes one); the name relative to the domain or in full with a trailing dot, the value as in a zone file with full names (a TXT value without quotes), the TTL 60 to 604800 s, shared by the name's records of that type and by its A and AAAA records together (setting it sets all; left out: theirs, else 300); 400 for what is no such record, 409 for one that is there already, a CNAME beside other records, a platform record beside A, AAAA or CNAME or, below the domain itself, beside any, or a full zone |
| `PUT /v1/projects/{id}/dns-zones/{id}/records/{id}` | replaces the whole record, with the same answers |
| `DELETE /v1/projects/{id}/dns-zones/{id}/records/{id}` | 204 |
| `GET /v1/projects/{id}/dns-zones/{id}/zone-file` | `{zoneFile}`: the records in BIND format |
| `POST /v1/projects/{id}/dns-zones/{id}/import` | `{zoneFile}` (at most 1,000,000 characters) → `{added, unchanged, skipped}`: adds its records, all or none; the SOA, the domain's own NS records and other types are `skipped` with their lines, and a TTL out of bounds becomes the nearest allowed; 400 with `problems` (line and reason) when a line is refused, 409 over the zone's limit |
| `GET /v1/projects/{id}/services` | with each Service's `state`, read live from its Deployment, and `overridden`: those of its `secrets` and `variables` that the platform's variable of that name for the Project's Databases replaces (a Job has it too) |
| `POST /v1/projects/{id}/services` | `{name, image, port?, command?, args?, memoryMb, cpuMillicores, cpuBurst?, rollout?, replicas?, homeSite?, registryAuth?, secrets?, variables?, databases?}` (`cpuBurst`: 1, 2 or 4 times the CPU its pods may use while cores are idle, default 2, decision 198; `rollout`: `overlap`, the default, starts a new pod before an old one stops, `stopFirst` stops the old pods first, decision 161; `command` and `args`: instead of the image's entrypoint and command, as a Job's, decision 239: at most 256 entries each and 16 KiB together, else 400; `databases`: `[{name, access?}]`, the Databases of the Project its containers reach, decision 173: `access` is `own`, a Postgres role of its own, or `owner`; 409 with `unknown` for a Database the Project has not, 400 for a name twice or a Service whose name is too long for a role of its own, 409 for `own` in a Database from before the group roles; none named, no `DATABASE_URL`; without `port`: a worker; `secrets`: names of the Project's Secrets its containers read, `variables`: `{NAME: value}` plain settings, decision 170: 400 for a name that is no environment variable name, starts with `OUP_`, is twice in `secrets` or in both, for more than 256 of either, a value over 32 KiB or 256 KiB of Variables; 409 with `unknown` for a Secret the Project has not) → 201, `state: deploying`, the image pinned to the digest its tag points at now (`src/registry.ts`); 400 for an image the registry does not have or will not serve with `registryAuth` (`{username, password}`, never returned), or a registry at a private address; 503 if the registry cannot be reached; 409 if the name is taken in the Project; 402 if the Account has a Hold |
| `GET /v1/projects/{id}/services/{id}` | `state`: `deploying` (also until the Services operator has applied the latest change: its Deployment carries the spec version of the row), `running`, `degraded`, or `unknown` when Kubernetes cannot be asked |
| `PATCH /v1/projects/{id}/services/{id}` | any of `image, port, command, args, replicas, memoryMb, cpuMillicores, cpuBurst, rollout, homeSite, registryAuth, secrets, variables, databases` (`secrets`, `variables` and `databases` each replace the whole list or map; `null` removes `port`, `command`, `args`, `homeSite` and `registryAuth`; 409 for `port: null` while a Route serves the Service); a new image or new credentials resolve the tag again; a new image at another registry without new credentials drops the stored ones |
| `POST /v1/projects/{id}/services/{id}/deploy` | resolves the same tag again and pins what it points at now. Like every change of a Service with a `preDeployJobId` (a Job of the Project, set with `POST` or `PATCH`, `null` to take it off; 409 for an unknown one), it first runs that Job (decision 173, `src/services/pre-deploy.ts`): the Service's `state` is `pre-deploy` until the run succeeded and `pre-deploy-failed` when it did not, with `preDeploy: {state, runId}`, and nothing rolls out before |
| `GET /v1/projects/{id}/services/{id}/logs` | `?tail=&follow=`: the log stream (`src/logs/stream.ts`, decision 21) as NDJSON (`application/x-ndjson`), one `{pod, site, time, line, previous}` per line. Without `follow`: the last `tail` lines (default 100, at most 10 000) of every replica, sorted by time, the container before its last restart first (`previous: true`). With `follow`: then new lines as they are written; the pods are listed again every 5 s, so replicas started by a rollout are added and a restarted container is read on from its last line. `tail=0` sends only what is written from now on. A followed stream sends an empty line every 30 s as a heartbeat, waits on Kubernetes rather than queue more than 1000 entries for a slow client, and ends after an hour, when the client goes, or once no pod is left that can write. Without `follow`, at most the newest 4 MiB of lines per container. 400 for a bad query; 429 beyond 10 followed streams at once per Account (per control-plane replica); 503 if Kubernetes cannot be reached before it starts |
| `DELETE /v1/projects/{id}/services/{id}` | 202: the row goes at once, the Deployment with the next Services operator pass; 409 while a Route serves it, or with `functions` while a Function names it as an origin (also for `port: null` in a `PATCH`) |
| `POST /v1/projects/{id}/function-components` | the raw bytes of a WebAssembly component of the `wasi:http/proxy` world as the body, `Content-Type: application/wasm` (decision 216) → 201 `{digest, sizeBytes}`, `digest` being `sha256:<hex>` of the bytes; the same bytes again answer the same. 400 for a core module (built for `wasm32-wasip1`, say, rather than `wasm32-wasip2`) or anything else that is no component; 413 above 32 MiB; 415 for another content type; 402 if the Account has a Hold. Stored per Project in the control plane's Database; one no Function names is deleted a day after its upload |
| `GET /v1/projects/{id}/functions` | the Functions (Front Functions to customers): `{id, projectId, name, component, sizeBytes, memoryMb, cpuMs, timeoutMs, concurrency, origins: [{name, kind: 'bucket' \| 'service', id}], secrets, variables, createdAt, updatedAt}` |
| `POST /v1/projects/{id}/functions` | `{name, component, memoryMb?, cpuMs?, timeoutMs?, concurrency?, origins?, secrets?, variables?}` → 201: `component` the digest of one uploaded to this Project (400 otherwise); `memoryMb` 1–512 (default 64), `cpuMs` 1–60000 (default 50), `timeoutMs` 1–60000 (default 30000), the runner's limits; `concurrency` 1–100 (default 10), how many of its requests run at once in each runner replica, one per compute Site, the runner answering one more 429 with `Retry-After: 1` (decision 227); `origins`: names of the Project's Buckets and Services it reaches at `http://<name>/` (400 for an unknown name, a Service without a port, a name both a Bucket and a Service have, or one named twice; at most 64), each Bucket then served by Garage's website endpoint (503 if Garage cannot be reached); `secrets` and `variables` as for a Service (decision 170), the named values written into the Kubernetes Secret `fn-<id>-env`; 409 if the name is taken; 402 if the Account has a Hold |
| `GET /v1/projects/{id}/functions/{id}` | the Function |
| `PATCH /v1/projects/{id}/functions/{id}` | any field but `name`; `origins`, `secrets` and `variables` replace the whole list or map; a Bucket no longer named stops being served once nothing else uses it |
| `DELETE /v1/projects/{id}/functions/{id}` | 202: the row and its origins go at once, from the runner with the next Functions operator pass; 409 while a Route targets it |
| `GET /v1/projects/{id}/functions/{id}/logs` | the Function's log stream (decision 219), `tail` and `follow` as for a Service's: the lines of the shared runner's pods (namespace `function-runner`) that carry this Function's id, rewritten as text: one line per request (`request done (12 ms, 3 ms CPU)`, `request failed: …`, `request timed out …`), each line it wrote on stdout or stderr, a request refused without running (`refused: 10 requests already running (concurrency 10)`, or the runner full, decision 227), and a component that does not load. `tail` counts its own lines, looked for among each runner replica's last 20 000; another Function's lines and the runner's own are never sent |
| `GET /v1/projects/{id}/jobs` | with each Job's `state`, read live from its CronJob |
| `POST /v1/projects/{id}/jobs` | `{name, image, memoryMb, cpuMillicores, cpuBurst?, command?, args?, timeoutSeconds?, schedule?, timeZone?, homeSite?, registryAuth?, secrets?, variables?, databases?}` (the last three as for a Service) → 201, `state: deploying`, the image pinned as for a Service, with the same 400, 503, 409 and 402. `command` replaces the image's entrypoint, `args` its command; `timeoutSeconds` defaults to 3600, at most 86400; `schedule` is five cron fields or `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly` (`src/jobs/schedule.ts`), read in `timeZone` (an IANA name, only with a schedule; default UTC) |
| `GET /v1/projects/{id}/jobs/{id}` | `state`: `deploying` until the Jobs operator has applied the latest change (its CronJob carries the spec version of the row), then `ready`; `unknown` when Kubernetes cannot be asked |
| `PATCH /v1/projects/{id}/jobs/{id}` | any of `image, command, args, memoryMb, cpuMillicores, cpuBurst, timeoutSeconds, schedule, timeZone, homeSite, registryAuth, secrets, variables, databases` (`null` removes all but the image and the numbers; removing the schedule removes its time zone); the tag and the credentials as for a Service |
| `POST /v1/projects/{id}/jobs/{id}/deploy` | resolves the same tag again; later runs start what it points at now |
| `DELETE /v1/projects/{id}/jobs/{id}` | 202: the row goes at once, the CronJob and its runs with the next Jobs operator pass; 409 with `services` while a Service names it as its pre-deploy Job |
| `POST /v1/projects/{id}/jobs/{id}/runs` | `{args?, env?}` → 201, a One-off job: a Kubernetes Job copied from the jobTemplate of the Job's CronJob (`src/jobs/runs.ts`), `args` replacing the Job's, `env` added over the Job's Secrets and Variables (400 for a name starting with `OUP_`); 409 while the Job is `deploying`; 402 if the Account has a Hold; 400 when command, args and env take more than 16 KiB; 503 if Kubernetes cannot be reached |
| `GET /v1/projects/{id}/jobs/{id}/runs` | the Job's runs, scheduled (`trigger: schedule`) and started (`api`), newest first, read live from Kubernetes: `state` `pending`, `running`, `succeeded` or `failed` with Kubernetes' `reason` (`BackoffLimitExceeded`, `DeadlineExceeded`); kept 24 h after they finish |
| `GET /v1/projects/{id}/jobs/{id}/runs/{runId}` | one run; `runId` is its Kubernetes Job's name |
| `GET /v1/projects/{id}/jobs/{id}/runs/{runId}/logs` | the run's output, as for a Service; its pod is found by the label the Job controller sets (`batch.kubernetes.io/job-name`). A followed stream ends once the run has finished |
| `DELETE /v1/projects/{id}/jobs/{id}/runs/{runId}` | 204: stops it if it still runs, and removes it with its pod |
| `GET /v1/projects/{id}/secrets` | the Project's Secrets, names and times only, each with `usedBy`: the Services and Jobs whose definition names it (`{kind, id, name}`); empty for one that reaches no container |
| `PUT /v1/projects/{id}/secrets/{name}` | `{value}` → 201 for a new Secret, 200 for a new value; written into the Kubernetes Secret of each Service and Job that names it right after the answer (or by the next secrets pass, before the Project has a namespace), which then rolls those Services. The name is an environment variable name; 400 for a value over 64 KiB, or if the values a Service or Job that names it names together would pass 512 KiB; 409 for more than 1000 Secrets in the Project |
| `DELETE /v1/projects/{id}/secrets/{name}` | 204; 409 with `usedBy` while a Service or Job names it |
| `GET /v1/projects/{id}/mail/domains` | the Project's Mail domains (decisions 241 and 255): `{id, projectId, domain, verification, records, checkedAt, createdAt}`; `records` are the DNS records to set, each `{purpose, required, type, name, value, state}` with what the last check found (`unchecked`, `found`, `missing`, `different`). 503 on an installation without Mail, as for the next three |
| `POST /v1/projects/{id}/mail/domains` | `{domain, bounceLabel?}` → 201, pending; 400 for a name under `CUSTOMER_DOMAIN`, `PLATFORM_DOMAIN` or `MAIL_HOST_DOMAIN`; 409 for one the Project has and for more than 20; 402 for an Account with a Hold. Another Project's claim, verified or not, does not stand in the way |
| `GET /v1/projects/{id}/mail/domains/{id}` | the Mail domain |
| `POST /v1/projects/{id}/mail/domains/{id}/verify` | looks the records up now → 200 with the Mail domain as it is then, verified or not; 503 when DNS does not answer |
| `DELETE /v1/projects/{id}/mail/domains/{id}` | 204 |
| `PUT /v1/projects/{id}/mail/domains/{id}/grants/{service or job id}` | lets the Service or Job send from it through the mail API → 200 with the Mail domain, whose `grants` name them; 404 for neither in the Project |
| `DELETE /v1/projects/{id}/mail/domains/{id}/grants/{service or job id}` | 204; its next call is refused |
| `POST /v1/projects/{id}/mail/messages` | `{from, to, cc?, bcc?, replyTo?, subject, text?, html?, attachments?, headers?, idempotencyKey?}` → 202 with `{id}` once it is queued (decisions 242 and 262), and `suppressed` when some recipients are on the Suppression list and are left out. 400 with `issues` for what is not valid; 403 when `from` is at no verified Mail domain of the Project; 409 for an idempotency key used for another Message in the last 24 hours; 422 when every recipient is on the Suppression list; 403 while the Account's sending is paused and 429 above its send limit (decision 266); 413 above 12 MiB of JSON or 10 MiB as sent; 408 for a body that takes over 30 seconds; 503 with `Retry-After` while there is no room for another large one, and on an installation without Mail |
| `GET /v1/projects/{id}/mail/sending` | what the Project's Account may send (decision 266): `{probation, sendLimit, acceptedLast24h, paused}`, `paused` null or `{at, reason}` with `bounces`, `complaints` or `admin`; 503 without Mail |
| `GET /v1/projects/{id}/mail/events?limit=&before=&message=&recipient=&type=` | the Delivery events of the last 30 days, newest first (decision 265): `{id, at, messageId, type, from, recipient, bounce, response, code, status, host, encrypted}`; `limit` 1 to 1000 (default 100), `before` an event's id. `type`: `accepted`, `delivered`, `deferred`, `bounced` (with `bounce`: `address`, `undeliverable`, `refused` or `expired`) or `complained` |
| `GET /v1/projects/{id}/mail/suppressions?limit=&before=&address=` | the Suppression list, newest first: `{id, address, reason, createdAt}`, `reason` `bounced` or `complained` |
| `DELETE /v1/projects/{id}/mail/suppressions/{address}` | 204; Messages are sent to it again |
| `GET /v1/projects/{id}/mail/webhook` | where the events are sent: `{url, createdAt, lastSuccessAt, failingSince, lastError, waiting}`; 404 without one |
| `PUT /v1/projects/{id}/mail/webhook` | `{url}` (https, no user name) → 201 with its `secret`, this once, or 200 for another URL; 503 without Mail |
| `POST /v1/projects/{id}/mail/webhook/secret` | replaces the secret → 200 with the new `secret`, this once; the old one signs beside it for 24 hours |
| `DELETE /v1/projects/{id}/mail/webhook` | 204; events that wait for it are not sent |
| `GET /v1/projects/{id}/keys` | the Project's Keys (decision 167), those pending deletion included: `{id, name, version, state, deletesAt, createdAt, rotatedAt}`, never any key material |
| `POST /v1/projects/{id}/keys` | `{name}` (a DNS label) → 201 with the Key at version 1; 409 for a name in use (a Key pending deletion keeps its name) and for more than 20 Keys in the Project; 402 for an Account with a Hold |
| `GET /v1/projects/{id}/keys/{id}` | the Key |
| `POST /v1/projects/{id}/keys/{id}/rotate` | 200 with the Key at its new version, which encrypting uses from then on; older versions are kept. 409 while it is pending deletion, and above 1,000 versions |
| `DELETE /v1/projects/{id}/keys/{id}` | 200 with the Key, now `pending-deletion` with `deletesAt` 7 days on: nothing is erased yet. The cleanup erases it and its versions after that; deleting it again keeps the date |
| `POST /v1/projects/{id}/keys/{id}/restore` | 200 with the Key, `active` again; 409 for a Key that is not pending deletion, 404 once `deletesAt` has passed, also before the cleanup has erased it |
| `GET /v1/projects/{id}/keys/{id}/calls` | the record of the Key's calls through the key API (decision 169), newest first: `{id, at, holder, holderId, holderName, operation, outcome, version, calls, context}`; `?limit=` (100 by default, 1000 at most) and `?before=<id>` for the next page. `outcome` is `ok`, `forbidden`, `pending-deletion`, `invalid`, `cannot-decrypt` or `rate-limited` (one record per minute, `calls` saying how many). Never a plaintext or ciphertext. Kept 30 days |
| `PUT /v1/projects/{id}/keys/{id}/grants/{service or job id}` | `{access: encrypt\|decrypt\|both}` → 200 with the Key and its `grants` (`{holder, id, name, access, createdAt}`): the Service's or Job's pods may call the key API for it (decision 168); a second PUT changes the level. Its first grant on any Key gives the Service's pods their identity, which rolls it once. 404 for an id that is no Service or Job of the Project, 409 for a Key pending deletion |
| `DELETE /v1/projects/{id}/keys/{id}/grants/{service or job id}` | 204: the next call of its pods is refused; 404 without such a grant |

A Bucket name is a hostname label of 3 to 63 characters. Creating one
creates its Garage bucket (the name as its global alias) and a key that may
read and write only that bucket, through Garage's admin API while the
request waits (`src/garage.ts`); the row is inserted only after Garage has
both, and if the insert fails, the Garage bucket is deleted again.

The sdk's `OpenUpstreamClient` wraps these. `scripts/dev-token.mjs` mints
madAuth-shaped session tokens for running the control plane without madAuth
(`AUTH_JWKS` with its public key).

## madAuth sidecar

`src/madauth-sidecar.ts`, run from this image next to madAuth in its pod
(`infra/madauth`): madAuth only calls https or localhost URLs, so this serves
it on 127.0.0.1:8788 the API key scopes (`GET /api-key-scopes`) and receives
its webhooks (`POST /webhooks`, Standard Webhooks signatures with
`WEBHOOK_SECRET`). E-mails (`src/madauth/mail.ts`) go through Amazon SES
with `MAIL=ses` (`MAIL_FROM`, `SES_REGION` and the send-only key in
`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`), to the log with `MAIL=log`,
and are refused without `MAIL`.

madAuth's `user.deleted` and `user.api_key_revoked` (decision 143) are
answered with 202 and passed on to the internal API at `CONTROL_PLANE_URL`
with the projected token at `TOKEN_PATH` (`src/madauth/events.ts`).
madAuth sends an event once, so the sidecar retries while the control
plane answers 401, 408, 429, 5xx or nothing, waiting 1 s and doubling up
to 5 minutes, for up to an hour; other answers are given up and logged.
The retries live in memory and end with the sidecar. Without
`CONTROL_PLANE_URL` the events are only logged.

Who may sign up (ARCHITECTURE.md, decision 86): madAuth asks before it
creates a user, when its `WEBHOOK_EVENTS` list `user.signing_up`. With
`SIGNUP=open`, the default, everyone may. With `SIGNUP=closed` only the
addresses and `@domains` in `SIGNUP_ALLOW` (comma-separated, any case)
may, and everyone else is refused with `SIGNUP_MESSAGE`, which madAuth
shows them, except an address with a pending invitation (decision 142):
the sidecar asks `GET /internal/v1/invited/{sha256}` at `CONTROL_PLANE_URL`,
naming the address by the hex SHA-256 of its lowercased form, and lets it
in on `{invited: true}`; when the control plane cannot be asked, it is
refused like any other. Users who exist keep signing in. Refused
addresses are not logged.

## Waitlist

While sign-up is closed (`SIGNUP=closed`, as madAuth has it), `src/waitlist/`
serves the waitlist under `/waitlist` of the platform domain (decisions 86
and 215): plain HTML, no script, no cookies, routed by
`infra/ingress/waitlist-route.yaml`. Its form is a page of the website
(`website/src/pages/waitlist.astro`), which posts here; the consent text
both use is `src/waitlist/consent.ts`, so the text ticked is the one
stored. It needs `WEBSITE_URL`, the website, whose pages have the form,
the privacy notice and the Impressum its pages and e-mails link to, and
`MAIL`. The website asks `GET /v1/signup` whether to offer the waitlist or
sign-up.

| Route | |
| --- | --- |
| `GET /waitlist` | redirects to the website's form |
| `POST /waitlist` | `email`, `consent=yes`, `consent_version` (form fields): stores the address as pending and mails a link to confirm; an address on the list already gets a link to remove it instead. At most one e-mail per address an hour; the answer is the same either way. 400 without consent, with a `consent_version` other than the current text's or without a valid address (the form again), 503 if the e-mail could not be sent |
| `GET /waitlist/confirm?token=` | a button that confirms; 404 for an unknown or expired token |
| `POST /waitlist/confirm` | `token`: the address is on the list (`confirmed_at`) |
| `GET /waitlist/remove?token=` | a button that removes |
| `POST /waitlist/remove` | `token`: the address is deleted |

The table `waitlist` keeps each address with the consent text's version
and when it was asked for, mailed and confirmed; `waitlist_tokens` the
SHA-256 of the token in each of its e-mails (the newest 20), so a request
by someone else adds links and breaks none. A link works for 48 hours
until the address is confirmed, and from then on until the address is
removed.

## Background passes

The cleanup and the other passes (`src/index.ts`) run in both replicas;
`runExclusively` in `src/exclusive.ts` takes a Postgres session advisory lock
per kind of pass, so one replica runs it at a time. Each loop holds its lock
on a pool of its own with one connection (`lockPool`), never on the shared
pool its pass and the API use: a lock from that pool would hold one of its
connections for the whole pass, and with as many loops as connections the
passes would wait for each other forever (decision 191). The shared pool waits
at most 10 s for a connection, then the request or pass fails.

## Mail domains

`src/mail/` (ARCHITECTURE.md, "Mail"). With `MAIL_HOST_DOMAIN` set the
control plane makes the platform's two DKIM keys at its first start
(`mail_dkim_keys`, the private halves sealed with the key-encryption key;
`keys.ts`), and a pass every 30 s looks up the Mail domains whose check is
due (`check.ts`), through the cluster's resolver. What a check changes is
in `recordCheck` (`store.ts`, decision 255).

`queue.ts` is the queue (decision 258): a Message's signed bytes, sealed
with its Project's data key until its last delivery ends, and a delivery
per recipient, which the sender (`operators/src/mail-sender`) leases and
reports on through the internal API. Each thing that happens to a delivery
is an event (`events.ts`, which also has the Suppression list and the
purge); `bounce.ts` says which kind of bounce an answer is, and
`returns.ts` matches bounce notices and complaint reports the sender took
on port 25. An event is queued for the Project's webhook in the same
statement, and counted for the Account's standing: `standing.ts` has the
send limit, probation and the pause, and `metrics.ts` what the platform
alerts read (decision 266). `webhooks.ts` decides which are due, `webhook-call.ts` makes
the calls, at most 50 at once and 4 per webhook, on one replica at a time
(decision 265).

`send.ts` puts a Message there, for the public API and the mail API alike:
it checks it and the caller's right to its Mail domain (`message.ts`,
`grants.ts`), builds and signs it, and answers an idempotency key's first
Message again. A large Message takes about ten times its size in memory on
the way, so each replica admits 24 MiB of request bodies at a time, 12 MiB
of one Project, with 4 MiB beside it for requests of at most 256 KiB, and a
body has 30 seconds to arrive (`budget.ts`).

## Cleanup

Deleting only marks rows (`deleted_at`): the operator stops seeing them at
once, and a Database's name can be used again. `src/cleanup.ts` then, every 30 s and
on one replica at a time (a Postgres advisory lock), removes a deleted
Database's Cluster, Pooler and ScheduledBackup, and again on every pass for
5 minutes, in case an operator pass that read the row before the delete
re-applies them; after `BACKUP_RETENTION` it
deletes the Database's backup folder from the bucket, its ObjectStore and its
row. Until the retention has passed a deleted Database can be restored
into a new one (`restoreFrom` on create, decision 108); while a restore
from it is unfinished (for at most `RESTORE_GRACE`, a day) it is not
purged. Each pass first records restores whose Cluster has a ready
instance as finished (`restore_finished_at`); the operator then renders
their Cluster without the source's ObjectStore. Each pass also marks the
Postgres roles of expired Account tokens to be dropped, as a revocation
does; the secrets pass deletes their Secrets. It deletes Delivery events
after 30 days, and Messages that have none left. With `MAIL`, each pass e-mails the owners of
every Account token that expires within 14 days, once per expiry, unless
its expiry was set less than 14 days ahead (decision 214); a token none
of whose e-mails went out is tried again by the next pass. Answered and
expired invitations go 30 days later.

A deleted Bucket keeps nothing: the next pass deletes its key, if the
DELETE could not already (so nothing written meanwhile is lost unnoticed),
deletes every object and unfinished upload
with the control plane's own Garage key (`openupstream-control-plane`,
created on first use), then the Garage bucket and the row. Until then its
name stays taken.

Functions' components no Function names go once they were uploaded more
than 24 hours ago (decision 216). A Function of a deleted Project still
names its Buckets as origins until the Project's row goes; purging such a
Bucket removes those origins with it.

A Bucket's key is an owner of its bucket in Garage, so that the customer
sets CORS rules through the S3 API (decision 165). A Bucket created before
that has `key_is_owner` false: each pass makes such a key an owner and
records it.

A deleted Project's namespace goes once the delete is 5 minutes old and its
Databases' objects are removed (decision 188), with whatever still runs
there: its Services, Jobs and database tunnel. The pass records that in
`projects.namespace_removed_at`. Once the Project has neither Database nor
Bucket rows left, the pass removes its namespace again (gone already,
unless it was deleted before decision 188) and its row.

First, before anything that can fail, it deletes the waitlist's addresses
that were not confirmed within 48 hours of their last e-mail.

## Internal API

For the operators, the billing service and madAuth's sidecar, on its own
port, never routed by ingress (`src/internal/`). Callers send their ServiceAccount token for
the audience `openupstream-control-plane`; a TokenReview confirms it, and
only the ServiceAccounts listed for the route get an answer: 401 without a
valid token, 403 for anyone else, 503 when the token cannot be checked.

- `GET /internal/v1/routes`: every Domain with Routes to live Buckets,
  Services or Functions, with its Project and each Route's Bucket name or
  Service id and port in `routes`, and its Routes to Functions apart, in
  `functionRoutes`, only when it has one (`DomainRouting`). For
  `ROUTES_CALLERS` (default: the Routes operator).
- `GET /internal/v1/services`: every Service of a live Project with the
  image pinned by digest, the Site a single replica runs in and a version of
  the Project's Secrets that changes with them (`ServiceRow`). For
  `SERVICES_CALLERS` (default: the Services operator).
- `GET /internal/v1/jobs`: every Job of a live Project with the image
  pinned by digest, the Site its runs go to and the version of the
  Project's Secrets (`JobRow`). For `JOBS_CALLERS` (default: the Jobs
  operator).
- `GET /internal/v1/functions`: every Function of a live Project with its
  component's digest, its limits, the Secrets' names, Variables and the
  version of the values in `fn-<id>-env`, and its origins as the Routes
  operator addresses them: a Bucket by `bucketName` (the `Host` header at
  Garage's website endpoint), a Service by `serviceId` and `port`
  (`FunctionRow`, checked by `isFunctionRows`). For `FUNCTIONS_CALLERS`
  (default: the ServiceAccount `functions-operator` in
  `openupstream-system`).
- `GET /internal/v1/dns-zones`: every verified DNS zone with its
  nameserver names, whether it is to be signed, its records and their last
  reported states, and the
  domains whose zone is to be deleted at the provider (`DnsZoneRow`).
  `PUT /internal/v1/dns-zones/{id}/state` reports what became of a zone
  and its records, and its DNSSEC key (`DnsZoneReport`; 400 for another body), `DELETE
  /internal/v1/dns-zones/removals/{id}` that a removed one is gone; both
  answer 204, also when there is nothing left to change. For
  `DNS_CALLERS` (default: the ServiceAccount `dns-operator` in
  `openupstream-system`).
- These, but for the reports, and `GET /internal/v1/databases` answer with the rows' tag in `ETag`. With `?wait=<tag>` they are a
  long-poll (decision 178, `src/db/changes.ts`): the answer comes once the
  rows differ from that tag, looked at again after each notification on
  the Postgres channel `operator_rows` (sent by a trigger on every table
  the rows are read from), or as 304 after 25 s. Each replica listens on a
  connection of its own, connected again after a failover.
- `POST /internal/v1/mail/leases`: `{pool, limit}` (`main` or `probation`,
  1 to 100) → up to `limit` deliveries to make within five minutes
  (`MailLease`), in turns per Account; the other pool's too while its
  sender has not asked for two minutes. `GET
  /internal/v1/mail/messages/{id}/content`: a leased Message's signed
  bytes, `message/rfc822`; 404 when none of its deliveries is leased.
  `POST /internal/v1/mail/outcomes`: `{outcomes}`, at most 100
  (`MailOutcome`: `delivered`, `bounced`, `deferred` or `postponed`) →
  204. `POST /internal/v1/mail/returns`: a bounce notice or complaint
  report (`MailReturn`) → `{recorded}`, false when it names no delivery of
  ours. For `MAIL_CALLERS` only; 503 without Mail (decisions 258 and 265)
- `GET /internal/v1/databases`: every Database with its Project
  (`DatabaseRow` in `sdk/src/internal.ts`). For `ALLOWED_CALLERS`
  (default: the Databases operator).
- `GET /internal/v1/accounts/{id}`: the Account with its Holds and Members
  (`AccountRecord`). For `BILLING_CALLERS` (default: none).
- `PUT` and `DELETE /internal/v1/accounts/{id}/holds/{reason}`: place or
  lift a Hold; 204 whether or not it was there, 404 for an unknown Account.
  A reason is a DNS label. For `BILLING_CALLERS`.
- `GET /internal/v1/accounts/{id}/usage?month=YYYY-MM`: the Account's usage
  of that month (UTC), summed per Project, Resource and unit, with the
  month's hours and how many are metered (`AccountUsage`); 400 for another
  form of month, 404 for an unknown Account. For `BILLING_CALLERS`.
- `DELETE /internal/v1/users/{madAuth user id}`: a user madAuth deleted
  leaves every Account and their and their API keys' Postgres roles are
  dropped; an Account it leaves without an owner is logged as an error.
  `DELETE /internal/v1/users/{id}/api-keys/{key id}`: a revoked key's
  roles are dropped and no new one is created for it. Both answer 204,
  also when there was nothing to do. For `MADAUTH_CALLERS` (default:
  madAuth's ServiceAccount in the platform Project's namespace).
- `GET /internal/v1/invited/{sha256}`: `{invited}`, whether the address
  whose lowercased form has this hex SHA-256 has a pending invitation that
  has not expired (decision 142), so it may sign up while sign-up is
  closed. For `MADAUTH_CALLERS`.

The control plane's ServiceAccount is bound to `system:auth-delegator` to
create TokenReviews.

## Key API

What the pods of a Project's Services and Jobs call to encrypt and decrypt
with a Key (decisions 167 and 168, `src/keys/api.ts`), on its own port,
which only Project namespaces reach (`deploy/control-plane.yaml`,
`key-api-from-projects`) and ingress never routes.

| Route | |
| --- | --- |
| `POST /v1/keys/{name}/encrypt` | `{plaintext, context?}` → `{ciphertext}`. `plaintext` is standard base64 of at most 4096 bytes; `context` an object of strings, at most 16 entries and 1 KiB, authenticated and never stored in the ciphertext |
| `POST /v1/keys/{name}/decrypt` | `{ciphertext, context?}` → `{plaintext}` (base64). The context must equal the one given to encrypt, in any order |

`name` is a Key of the caller's own Project. The caller is who its bearer
token says: a ServiceAccount token for the audience `openupstream-keys`,
which the Kubernetes API checks (a TokenReview, its answer remembered for
60 seconds per token), of the ServiceAccount `svc-<service id>` or
`job-<job id>` in `project-<project id>`. The Services and Jobs operators
give exactly the Services and Jobs with a grant such a ServiceAccount and
mount the token at the path in `OUP_KEYS_TOKEN_FILE`, next to
`OUP_KEYS_URL`. The grant is read on every call. A caller retries a
refused connection: in a pod's first second the network policies do not
know its address yet. `@openupstream/sdk/keys` does all of this.

Every call on a Key of the caller's Project is recorded (`src/keys/calls.ts`)
before it is answered, and fails if the record cannot be written. A
Service or Job may make 20 calls a second per Key name, with a burst of
40, counted in each replica's memory (`src/keys/limit.ts`), so at most
twice that with two replicas, and 100 a second with a burst of 200 over
all Key names together; above either the answer is 429, and the calls
are counted and written once a minute as one `rate-limited` record.
Callers without a valid token get 1 call a second with a burst of 10 per
source address, then 429.

401 without a token the Kubernetes API accepts for that audience, or one of
another ServiceAccount; 503 when the token cannot be checked now; 404 for
no such Key; 403 without a grant for the operation; 409 for a Key pending
deletion; 429 above a rate limit; 400 for a body that is no such JSON or larger than 16 KiB, and
one same 400 for every ciphertext that does not decrypt (another context,
another Key, a changed or malformed ciphertext).

A ciphertext is `oupk1.<key id>.<version>.<base64url of nonce, ciphertext
and tag>`, AES-256-GCM (`src/keys/cipher.ts`). Its associated data is the
Key's id and the context's entries sorted by the bytes of their names, each
name and value with its length in front.

## Mail API

What the pods of a Project's Services and Jobs send from (decision 262,
`src/mail/api.ts`), on a port of its own that only Project namespaces reach
(`mail-api-from-projects`). `POST /v1/messages` takes and answers what `POST
/v1/projects/{id}/mail/messages` does, with 403 without a grant on the Mail
domain of `from`, read on every call. The caller is who its token says, as
for the key API, but the token is for the audience `openupstream-mail`: it
is at the path in `OUP_MAIL_TOKEN_FILE`, next to `OUP_MAIL_URL`, in the
containers of the Services and Jobs with a grant on a Mail domain. 20 calls
a second per Service or Job on each replica, with a burst of 40.
`@openupstream/sdk/mail` does all of this.

## Components port

Functions' components for the shared runner (decision 216,
`src/functions/components.ts`), on `COMPONENTS_PORT` (8085):
`GET /components/{project id}/{digest}` answers the bytes as
`application/wasm` (cacheable for good: a digest names fixed bytes), 404
for anything else. It asks no credentials, so only the namespace
`function-runner` reaches the port (`deploy/control-plane.yaml`,
`components-from-function-runner`); ingress never routes it.

## Secrets

`src/secrets/envelope.ts` holds the envelope encryption as pure functions;
`src/secrets/store.ts` stores and reads Secrets with it. The key-encryption
key is 32 random bytes, base64 encoded, with an id
(`parseKeyEncryptionKey`); the wrapped data keys record that id.

`src/databases/definition-roles.ts` keeps the Postgres role of each
Service and Job in each Database it names with a role of its own
(decision 173), and `src/databases/cleanup.ts` deletes the role of a
deleted one: it holds `oup_admin`'s password per Database and its pass
calls the cleanup function in the Database. `src/databases/readiness.ts`
asks each Database, every second, whether the roles nothing has confirmed
yet are there with their login (decision 186): Postgres as `oup_admin`,
or the Cluster's status for a Database from before it. A definition that
waits for a role is `held` in the operators' rows. These two are the
only times the control plane connects to a customer's Database.

`src/secrets/render.ts` writes, for each Service, Job and Function that
names Secrets (decisions 170 and 216; the rules are in
`src/environment/rules.ts`), the values it names into a Kubernetes Secret
of its own (`svc-<id>-env`, `job-<id>-env`, `fn-<id>-env`) in the
Project's namespace, records the version of those
Secrets on the row once they are written (`src/environment/version.ts`),
and deletes the Kubernetes Secrets queued in `env_secret_removals`. It writes the Services' and Jobs'
registry credentials into the dockerconfigjson Secret `project-registry-auth`, with server-side apply under the
field manager `openupstream-control-plane`: the API does so after every
change, queued per Project so that each write reads the values when it
starts and none lands after a newer one (at most one waits; the pass is
not queued with them and the next pass repairs a crossing), and the secrets pass every `CLEANUP_INTERVAL_SECONDS` for every
live Project that has a data key, a Service or a Job, on one replica at a time (its own
advisory lock). A Project without a namespace yet is skipped until an
operator has created it.

`src/services/sizing.ts` is the memory sizing pass (decision 193): every
5 minutes, on one replica at a time, it asks Prometheus at
`PROMETHEUS_URL` for each Service's peak memory over 7 days, sets the
Service's `memory_request_mb` to that peak × a margin that narrows with
its history's age (none in the first hour, × 2, after a day × 1.5, after
a week × 1.25), and resizes its running pods in place
(`pods/resize`). A raise the kubelet defers or finds infeasible (its node
has no room) is written to the pod template at the next pass, which rolls
the Service (decision 204). Each change is logged (`memory sizing:`). Without
`PROMETHEUS_URL` it does not run, and every Service requests its limit.

`src/databases/growth.ts` is storage auto-grow (decision 111): every
`CLEANUP_INTERVAL_SECONDS`, on one replica at a time, it asks Prometheus at
`PROMETHEUS_URL` for each Database volume's use (`kubelet_volume_stats_*`)
and raises `storageGb` by half for every Database with `autoGrow` whose
fullest volume is 90% used, up to `maxStorageGb` and the room on its nodes,
except while the Account has a Hold. A Cluster CloudNativePG stopped for a
full disk (phase `Not enough disk space`) gets its PVCs grown to the row's
size once its spec has it, as CloudNativePG waits for that without doing
it. Each decision is logged (`growth:`).
Without `PROMETHEUS_URL` the pass does not run, and neither with
`DATABASE_VOLUMES=shared`: there the volumes are directories of the node's
disk (a single node's local-path), which report that disk's use and cannot
grow.

`src/usage/meter.ts` is metering (decision 114): every
`CLEANUP_INTERVAL_SECONDS`, on one replica at a time, it turns each
completed and settled hour into usage events, CPU, egress and Functions'
requests and CPU ms (the runner's counters, decision 218) from
Prometheus, each Function under its row's Project or, once deleted, its
counters' `project` label, Databases' sizes from their rows, Buckets' bytes from Garage,
Mail's recipients and bytes per Mail domain from the rows kept beside the
Messages (`mail_message_accounts`, decision 270),
and lists the hour in `metered_hours`; an hour whose figures cannot all be
read waits for the next pass. It also needs `PROMETHEUS_URL`.

`src/usage/live.ts` is what the API's `/usage` answers (decision 124): the
Project's pods from Kubernetes as instances of its Resources, with seven
Prometheus queries for their CPU (the CPU agent's counter as a two-minute
rate), memory (the pod cgroup's working set), for Database instances
disk (the volume's used bytes, or with `DATABASE_VOLUMES=shared`
Postgres's databases plus WAL), and each Postgres database's size
(`cnpg_pg_database_size_bytes` by pod and `datname`), which gives each
Database of a server its own size on the server's fullest instance
(decision 206), the WAL's size (`cnpg_collector_pg_wal`, decision
207), and each Function's requests and CPU ms over the last hour (the
runner's counters with the Project's `project` label, decision 218). Without `PROMETHEUS_URL`, or when
Prometheus does not answer, `measured` is false and only Buckets, sized by
Garage, have a `used`.

## Tests

The schema and store tests run against a real Postgres. Each test file
creates its own database and drops it afterwards, once every connection of
its pool has closed: `pg`'s `pool.end()` returns before they have, and
`drop database … with (force)` would terminate one still closing, an error
that ends the test run.

- With `TEST_DATABASE_URL` set (CI does this), they use that server.
- Otherwise `npm test` starts one `postgres:17-alpine` container for the
  whole run with [testcontainers](https://node.testcontainers.org), in a
  node:test global setup (`src/testing/global-setup.ts`, passed with
  `--test-global-setup`, Node 24), and stops it when the run ends. All test
  files create their databases on it. The test runner's process ignores
  `--import tsx`, so the setup module registers tsx itself.
- A test file run on its own (`node --test --import tsx src/…test.ts`)
  without `TEST_DATABASE_URL` starts its own container.
- With Colima, point testcontainers at its socket:

  ```sh
  export DOCKER_HOST=unix://$HOME/.colima/default/docker.sock
  export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock
  ```
