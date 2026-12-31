# dashboard

The web UI of openupstream: a Next.js app built as static files
(ARCHITECTURE.md, decision 116). Every page renders in the browser, which
calls the API itself through `@openupstream/sdk`.

What it does now:

- sign-in and sign-up with madAuth's dialog (`@madauth/web`: passkeys,
  e-mail and password, the e-mail link, Google and GitHub once added, each
  but a passkey with a required second factor; decision 222), sign-out,
  and madAuth's dialogs for the Member's sign-in methods (passkeys, the
  authenticator app and its recovery codes, sessions) and API keys
- "Delete my login" in the user's menu (`/delete-login`, decision 226):
  madAuth's account deletion, with the app's code when the person has set
  it up, held back while they are the only owner of an Account that has
  another Member or a Project
- a footer on every page with the website's privacy notice and Impressum
  (`GET /v1/legal`, decision 226); none on an installation without
  `WEBSITE_URL`
- for madAuth's admins, "Sign-in providers": madAuth's admin dialog, which
  adds Google, GitHub or another provider and switches it on (decision 222)
- the approval dialog of `oup login`, when opened with
  `?madauth_device=<code>` (decision 87)
- an Account on the first visit (decision 62)
- the header (decision 171): the brand and, after it, the Account shown,
  as text for a Member of one Account and as a choice for a Member of
  several (kept in the browser's storage; a Project's page shows its own
  Account); "Projects", "Account" and "CLI", the current one marked; for
  madAuth's admins the operator's pages under "Admin"; and the user's
  e-mail address, which opens their sign-in methods, API keys, deleting
  their login and the sign-out
- Projects (`/`), of the Account shown: list, each with how many
  Databases, Services, Jobs and Buckets it holds (decision 175), and
  create; a Project is deleted at the end of its page's Overview. A Member
  without a role in the Account (decision 139) sees its Projects without
  the counts and without create, and a Project's page with only the
  Databases their grants name, each with its level and the `oup pg proxy`
  command to reach it
- a Project's DNS (decision 264), only where the installation has DNS
  hosting: bring a domain, prove that it is yours, see what is left to do at
  its registrar, delete it (a verified one asks for its name). Its records,
  read when they are opened: add, edit, delete, import a zone file, export
  one. DNSSEC on and off, with the DS record to enter and from when
- a Project's Mail domains (decision 255), only where the installation has
  Mail: add one, see its DNS records with what the last check found, check
  now, delete; what is left of the Account's send limit and why it is
  paused (decision 266); the installation's own DKIM records are on the
  admins' Platform page
- the Account (`/account`): the caller's role, its Holds, its Members
  with their role or grants, and its Account tokens with what they reach,
  their expiry, last use and where they may be used from. An owner changes a Member's role, removes a
  Member and deletes a token; the last owner's role is fixed. Tokens are
  created and rolled with `oup token`, which prints the secret once, and
  grants given with `oup member grant` and `oup token grant`. A Member
  without a role sees themselves and no tokens.
  An owner also sees the pending invitations (decision 142), resends and
  revokes them, and invites an address with a role.
- an invitation (`/invitations#<token>`, the e-mail's link; decision 142),
  signed in or not: the Account, who invited and with what, from the
  token, which is sent in a request body only. Signed out, a button opens
  madAuth's dialog with the invited address filled in, to sign in or sign
  up; signed in with that address, Accept and Decline; with another, a
  note to sign out. The token is kept in the browser's storage until it
  is answered, since madAuth's verification link opens the page with a
  fragment of its own.
- for madAuth's admins (role `admin`), "Sites & nodes" (`/nodes`, decisions
  153 and 155): every Site with its role and default label, whose name
  (description) they change in place; every node with its Site, role
  (compute or quorum-only) and state; and what is wrong with the Site
  labels, each problem with the `kubectl` command that fixes it; then how
  full the nodes are (decision 183): each node's CPU and memory requested
  of its allocatable, used by the whole machine, and free, with the totals
  of the compute nodes and of all nodes, the largest new Database that fits
  now per Home site, and every customer Project with its Account, a
  deleted one with when it was deleted while something of it still runs
  (decision 188), then the platform's namespaces, with what their pods
  request and use (memory used beyond a request marked); asked again every
  30 seconds while it is in front
- for madAuth's admins, "Platform" (`/platform`, decision 164), read-only:
  the platform Account's Project, its Databases (control plane, madAuth,
  billing where it runs) with state, whether each failed over, and the
  Site of its primary and standby, and the control plane's, madAuth's and
  the dashboard's Deployments with their available replicas and the Site
  of each pod; what needs a look is named at the top; asked again every
  10 seconds while it is in front. No buttons there: admins are not Members of
  the platform Account. Where the installation has Mail, also the Accounts
  that send, with their rates (decision 266): pause one, lift the pause,
  set its send limit.
- for madAuth's admins, the task "save the key-encryption key" (decision
  180): one line on every page while it is open, and on "Platform" the
  reason, the key with its SHA-256 once asked for, and a field for the
  SHA-256 that confirms the copy (`src/components/kek-task.tsx`). Done, it
  is a line saying who saved the key and when. It does not wait for the
  platform report, which needs Kubernetes.
- a Project's page (`/project?id=<id>`), asked again every 10 seconds
  while it is in front. It shows one section at a time (decision 172),
  chosen in a menu at its left that counts each kind (a row above it on a
  narrow screen) and named in the address, e.g. `#services`: an Overview
  with every Resource in one line and its state, then one section per
  kind. A form for a new Resource opens behind its button, by itself
  while there is none yet; a Resource's instances are behind a line that
  counts them per state.
  - Alerts (decision 199), right after the Overview: the customer alerts
    firing now from `/alerts`, each with its Resource (a link to its
    section), instance, since when, what happened and what to do; the
    menu's count turns red while one fires, the Overview opens with a
    notice naming the Resources, and each of their rows carries a link
    to the section. Says so when the alerts cannot be read, rather than
    showing none. Below them, what happened in the last 30 days (decision
    203): the newest 50 events from `/events`, each with its time,
    Resource and instance, what happened and Kubernetes' message.
  - Databases: a card per Postgres server (decision 196) with its sizes,
    Site, usage (its storage split into Databases, WAL and the rest,
    decision 207) and resize, and its Databases inside, each with its state,
    its own size (decision 206), connection details and delete; create a Database with a server of its
    own (name, memory, storage, Site) or on an existing server
  - Services: list with state, image and digest; deploy (name, image,
    port or none for a worker, replicas, memory, CPU, Site), change,
    redeploy what the tag points at now, delete. Public images only: a
    private registry's password is given to `oup service deploy`, never
    typed into the page (decision 127).
  - Jobs: list with state, image, digest and schedule; deploy (name,
    image, schedule, time zone, timeout, memory, CPU, Site), change,
    redeploy, start a run, delete. Their runs of the last day, read while
    the list is open, with stop and remove. A Job from the page runs the
    image's own command, from a public image; another command and a run's
    arguments and variables are given to `oup` (decision 129).
  - Functions (Front Functions to customers, decisions 212 and 216): a
    card per Function with its component's digest and size, its limits
    per request, its origins, Secrets and Variables, its requests and CPU
    time over the last hour from `/usage` (decision 218), the addresses
    Routes serve it at, its log (decision 219) and delete, refused with
    the API's message while a Route goes to it (`lib/functions.ts`,
    `components/functions.tsx`). Deploying is `oup function deploy`'s,
    which uploads the component; the card names the command.
  - Secrets: names with the time their value was set and the Services and
    Jobs that name each, delete (not while one names it). A value is
    set with `oup secret set`, never typed into the page (decision 129).
  - The environment of a Service or Job (decision 170), in its form for a
    new one and under Change: the Project's Secrets as boxes to tick and
    its Variables as rows of a name and a value (`lib/environment.ts`,
    `components/environment.tsx`). Its card says what its containers get,
    and which names the platform's own variables replace.
  - The Databases a Service or Job reaches (decision 173), in the same
    forms: for each of the Project's Databases not at all, with a role of
    its own, or as the owner, and which one `DATABASE_URL` points at (the
    first of the list). A Service's form also chooses its pre-deploy Job
    from the Project's Jobs. The card says both, with how the pre-deploy
    run of the latest deploy stands (`lib/named-databases.ts`,
    `components/named-databases.tsx`).
  - Keys (decisions 167 to 169): each with its version, state and the
    Services and Jobs that may encrypt or decrypt with it, and behind
    "Calls" its newest 50 calls (when, who, the outcome, the context;
    never a value). Read only: Keys are managed with `oup key`.
  - Logs of a Service, of a run and of a Function: a live tail (decision 131), open only
    while its "Logs" is and the tab is looked at; the newest 2000 lines.
  - Buckets: list with the S3 endpoint and the addresses Routes serve them
    at, create, delete. A Bucket's key is not shown and never fetched
    (decision 128): it comes from `oup bucket export-env` or
    `show-access-key` (decision 133), and `oup site deploy` gets it itself.
  - Domains: the default Domain and custom domains, claimed with a
    hostname, with the TXT record that proves ownership and the CNAME to
    publish, verify, delete. Per Domain its Routes: add (path, a Bucket,
    a Service with a port or a Function, the fallback to `index.html` for a
    single-page app) and delete.
  - what every Resource uses now, from the API's `/usage` (decision 124):
    CPU, memory and storage against what it was given, and its instances
    with their Site, state and restarts.

- `/cli`: how to use `oup`, for anyone, signed in or not (decision 125).
  The text is the part of `cli/README.md` between its `docs` comments, read
  when the dashboard is built (`src/app/cli/page.tsx`) and shown by
  `src/lib/docs.ts`, which knows paragraphs, list items, code blocks and
  inline code and leaves out pointers to decisions. On an installation
  other than the hosted service the page names its own API address, in a
  note and in the example's `oup login --api …`.

## How it reaches madAuth and the API

- madAuth is expected on the dashboard's own origin under `/auth/*` and
  `/.well-known/*` (decision 67). It keeps the session in an HttpOnly
  cookie, so no script holds a credential.
- The API is under `/api` of the dashboard's own host (decision 120), so
  the browser sends the session cookie along (`session: 'cookie'` in the
  SDK) and no other host ever receives it. The API accepts the cookie
  only with the browser's `Sec-Fetch-Site: same-origin`, which browsers
  send to HTTPS and localhost origins only: the dashboard does not work
  over plain HTTP on another host.

## Development

```sh
npm run dev -w dashboard
```

serves it at `http://localhost:3000` and, as the ingress does on a
cluster, passes `/auth/*` and `/.well-known/*` on to a madAuth server at
`MADAUTH_URL` (default `http://localhost:8787`) and `/api/*`, without the
prefix, to the control plane at `API_URL` (default
`http://localhost:8080`). It needs:

- a madAuth server with `MADAUTH_ISSUER` and `ALLOWED_ORIGINS` set to
  `http://localhost:3000` and e-mail and password on, e.g.
  `npx @madauth/server@0.7.17 init --app-url http://localhost:3000 --password --webhook-url http://127.0.0.1:8788/webhooks`
  and `npx @madauth/server@0.7.17 start --env-file .env`, with the control
  plane's sidecar as its webhook receiver
  (`WEBHOOK_SECRET=… MAIL=log node control-plane/dist/madauth-sidecar.js`
  writes the e-mails, with their codes, to its log). The sidecar checks
  the `WEBHOOK_SECRET` signature, which `init` no longer writes: add one to
  `.env` from `npx @madauth/server@0.7.17 generate-webhook-secret`. For the
  cluster's sign-in methods (decision 222), also add
  `PASSKEY_RP_ID=localhost` and `platform.sh`'s `WEBHOOK_EVENTS`, then pipe
  the setup token from madAuth's log into
  `infra/madauth/sign-in-methods.sh http://localhost:3000`
- the control plane with `AUTH_ISSUER=http://localhost:3000` and
  `MADAUTH_URL=http://localhost:8787`. Accounts and Projects need
  only its Postgres, once the platform's rows are in it: the first start
  seeds them and needs a cluster for that (its default Site). Point `KUBECONFIG` at a file that names no real
  cluster: the control plane otherwise works on whichever cluster your
  kubeconfig selects.

`npm run build -w dashboard` writes the static files to `dashboard/out`.

## On a cluster

`dashboard/Dockerfile` puts the static files into an unprivileged nginx
image (`deploy/nginx.conf`: no framing by other sites, `no-cache` for the
pages, a year for the content-named files under `/_next/static/`). The
Images workflow publishes it as `ghcr.io/openupstream/dashboard`, and
`infra/dev-cluster/platform.sh` installs `deploy/dashboard.yaml`: two
replicas, one per compute Site, behind every path of the platform domain
that madAuth and the API do not have (decision 123). It has no settings
and talks to nothing. For the hosted service that host is
`console.openupstream.com`; `openupstream.com` is the welcome page with the
waitlist and never shows the dashboard.

```sh
docker build -f dashboard/Dockerfile -t dashboard . && docker run --rm --read-only --tmpfs /tmp -p 8080:8080 dashboard
```

serves the files alone at `http://localhost:8080`, without madAuth or the
API behind it.

## Tests

`npm test -w dashboard` runs the tests of the pure parts (`src/lib`).
