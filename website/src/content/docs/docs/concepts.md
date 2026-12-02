---
title: Accounts, Projects and Sites
description: How Accounts, Members, Projects and Resources belong together, where openupstream runs and what happens when a site fails.
---

## Accounts and Members

An **Account** is the customer: the party that pays and gets one invoice.
Its **Members** are the people who sign in and act on its Projects. Each
has a role, or none:

- an **owner** may do everything, including who else is a Member and
  with which role. An Account always keeps at least one owner.
- a **developer** may do everything in every Project, but not change the
  Account's Members.
- a Member **without a role** uses only what their **grants** give: a
  grant lets them use one Database at `read`, `write` or `owner` level.
  They see that Database and its Project's name and connect with
  `oup pg proxy` at that level or below, and nothing else of the Project.
  Good for an analyst or a BI tool that reads one Database.

An owner invites someone by e-mail address, with a role, on the Account
page of the dashboard or with `oup member invite`. The invited person
opens the link in the e-mail within 7 days and accepts it signed in with
that address; someone without a sign-in creates one with it, even while
sign-up is closed.

```sh
oup member invite ana@example.com developer
oup member invitations
oup member list
oup member role ana@example.com owner
oup member grant bo@example.com read --database main
oup member revoke bo@example.com --database main
oup member remove bo@example.com
oup member leave
```

`oup member invitations` shows the pending invitations; `reinvite` sends
one again with a new link and `uninvite` revokes it. An Account sends at
most 20 invitation e-mails a day. Owners change roles and grants and
remove Members; a grant names a Database of the linked Project, and
counts only while the Member has no role. Anyone may leave an Account,
except its last owner. The dashboard's Account page shows the same: your
role, the Account's Holds, its Members with their roles or grants, the
pending invitations and its Account tokens. There an owner invites,
changes a Member's role, removes a Member and deletes a token. A Member
without a role sees only themselves there, and on a Project's page only
the Databases their grants name, each with the `oup pg proxy` command
that reaches it.

A removed Member loses their Postgres roles
in the Account's Databases within about a minute. If they had a
connection open at `owner` level, every `oup pg proxy` connection to that
Project's Databases is closed once, so tools reconnect within seconds.
Deleting your sign-in removes you from every Account in the same way,
and revoking an API key drops the Postgres roles it had.

An **Account token** is a secret that belongs to the Account rather than
to a person, for CI, BI tools and scripts. It has the developer role or
only grants, never owner, expires after at most a year, and keeps working
when the person who made it leaves. It cannot manage the Account's
Members or tokens. A token for CI has **trust rules** instead of a secret:
the runs of a GitHub repository or a GitLab.com project, optionally of one
branch or environment, get a secret valid 15 minutes for their ID token,
and such a token does not expire. See [Deploy from Git](/docs/deploy-from-git/).

```sh
oup token create ci --developer --expires 90d | gh secret set OUP_API_KEY
oup token create metabase --expires 365d
oup token grant metabase read --database main
```

- `oup token create` prints the secret (`oup_tok_…`) once, alone on
  stdout, so it can go straight to where it is kept. Owners make tokens.
- `oup token grant` and `oup token revoke` give and take a token's access
  to one Database, as for a Member; `oup token role <name> developer|none`
  gives or takes the developer role.
- `oup token roll` gives it a new secret and expiry and keeps the old
  secret working for 24 hours, so CI can be switched over. Its name,
  rights and Postgres roles stay, and an expired token works again.
- `oup token from <name> <range>…` limits it to the addresses it is used
  from, such as a BI service's published ones, and refuses it anywhere
  else; `oup token from <name> anywhere` lifts that. `--from` on `create`
  sets them at once.
- The owners get an e-mail 14 days before a token expires.
- `oup token list` shows each token's role, grants, expiry, last use and
  where it may be used from, never its secret.
- `oup token delete` revokes it at once and drops its Postgres roles.

An **API key** belongs to you: it acts as you, in every Account you are a
Member of. Make one in the dashboard, under your e-mail address at the top
right, with the scope `openupstream:read` to read or `openupstream:write`
to change. It cannot change the Account's Members or tokens, and you
revoke it in the same place. For CI, prefer an Account token, which keeps working when you
leave. Either goes into `OUP_API_KEY` for `oup`, or to the
[API](/docs/reference/api/) as a bearer token.

An Account can have a **Hold**: a reason it may not create Resources now,
such as a missing payment method. Its existing Resources keep running,
but a Database's storage does not grow by itself while it lasts. The
dashboard's Account page names the Holds, and the API answers a create
with status 402 and the Holds.

## Projects and Resources

A **Project** is the unit of isolation and lifecycle. Staging and
production are separate Projects.

- Every **Resource** (a Database, a Bucket, a Service, a Job or a
  Function) belongs to
  exactly one Project.
- Deleting a Project deletes everything in it: Resources, Secrets, Keys
  and Domains.
- Projects cannot reach each other on the network, also not two Projects
  of one Account. They talk through their public Routes.
- A Project's Services and Jobs reach its Databases directly, and get
  their URLs and the Secrets they name as environment variables.
- A Project's Services and Jobs reach each of its Services at a private
  address, `http://<name>:<port>`, without the Service being public; see
  [Services](/docs/services/#call-another-service-of-the-project).

## CPU

Every container of a Service or Job and every instance of a Postgres
server has a **guaranteed CPU**: for a Service or Job, the CPU you
configure; for a Postgres instance, a quarter core per GB of its memory.
It is a share of the server it runs on, not a core of its own:

- **When the server is busy**, everything on it that wants CPU gets at
  least its guaranteed CPU. A server never holds more guaranteed CPU than
  it has cores, so the guarantee always holds. What is left over goes to
  those that want more, in proportion to their guaranteed CPU: on 4 cores,
  a database guaranteed 2 cores and one guaranteed a quarter core, both
  fully loaded, get about 3.6 and 0.4 cores.
- **When cores are idle**, a container uses them beyond its guaranteed
  CPU, up to its CPU burst (once, twice or four times its CPU) for a
  Service or Job, and with no limit for a Postgres instance.
- **When a quiet neighbour gets busy again**, it gets its share back
  within milliseconds, taken from whoever was using the idle cores.

On a server with 4 cores, a 1 GB Postgres server is guaranteed a
quarter core:

| The server is | A query that needs 40 ms of CPU takes |
| --- | --- |
| mostly idle | 40 ms, on an idle core |
| fully busy | up to 160 ms: the database still gets at least its quarter core |

You pay for the guaranteed CPU (for a Postgres server, in the price of
its memory); what a container uses of idle cores is not counted. For
more speed when servers are busy, give a Service more CPU or a Postgres
server more memory.

## Sites

A **Site** is one location of one hosting provider, treated as one unit
that can fail. openupstream runs in three, all in Germany:

| Site | Location | Runs |
| --- | --- | --- |
| `hetzner-fsn1` | Falkenstein | Databases, Services, Jobs, Functions, a copy of every object |
| `ovh-lim` | Limburg, Frankfurt region | Databases, Services, Jobs, Functions, a copy of every object |
| third Site | Nuremberg | a copy of every object, and the deciding vote when the other two disagree |

A Database's **Home site** is where its primary runs when nothing has
failed, `hetzner-fsn1` unless you choose `ovh-lim`. `oup sites` lists the
Sites you can choose from. A self-hosted installation names its own Sites.

## When a Site fails

| Resource | What happens |
| --- | --- |
| Database | The standby in the other Site becomes the primary by itself. Writes pause for about 90 seconds. Writes of the last seconds before the failure can be missing. |
| Bucket | Reads and writes go on; two of three copies are enough. |
| Service with two or more replicas | The replicas in the other Site keep serving. |
| Service with one replica | It restarts in the other Site. |
| Function | The other Site's runner keeps serving it. |
| Your domains | DNS drops the failed Site's addresses after a health check fails. |

When the Site returns, a Database's old primary rejoins as the standby.
Moving the primary back to its Home site (**Failback**) is done
deliberately, not automatically, and pauses writes for about 15 seconds.

The figures were measured on a development cluster with a whole Site
switched off.
