---
title: Cloudflare Workers
description: Connect a Cloudflare Worker to a Database with Hyperdrive and a Cloudflare Tunnel that runs as a Service in your Project, without opening Postgres to the internet.
---

A Cloudflare Worker can use a Database here through
[Hyperdrive](https://developers.cloudflare.com/hyperdrive/), Cloudflare's
connection pool for Postgres. Nothing faces the internet: Cloudflare's
tunnel client, `cloudflared`, runs as a Service in your Project and
connects out to Cloudflare, and Hyperdrive reaches the Database through
that tunnel.

```
Worker → Hyperdrive → VPC Service → Cloudflare Tunnel → cloudflared (a Service) → PgBouncer → Postgres
```

You need `oup` 0.17.0 or later, and a Cloudflare account in which
you may create tunnels and VPC Services (the role Connectivity Directory
Admin). VPC Services are in beta at Cloudflare; its
[own guide](https://developers.cloudflare.com/hyperdrive/configuration/connect-to-private-database-vpc/)
has the current state of steps 1, 4 and 5.

## 1. Create the tunnel

Sign in to Cloudflare, then create the tunnel. The command prints its ID;
ignore its hint to run the tunnel, which step 2 does:

```sh
npx wrangler login
npx wrangler tunnel create openupstream
```

`cloudflared` connects with the tunnel's token, which Wrangler does not
print. This fetches it from Cloudflare's API and stores it as a Secret of
your Project without showing it (it needs `curl` and `jq`;
`npx wrangler whoami` prints your account ID):

```sh
curl -sS -H "Authorization: Bearer $(npx wrangler auth token --json | jq -r .token)" \
  "https://api.cloudflare.com/client/v4/accounts/<account ID>/cfd_tunnel/<tunnel ID>/token" \
  | jq -r '.result // empty' | oup secret set TUNNEL_TOKEN
```

If `oup` answers `no value for TUNNEL_TOKEN on stdin`, Cloudflare refused
the request: check both IDs and that you are signed in.

You can also create the tunnel in the Cloudflare dashboard, under Workers
VPC, Tunnels. Of the install command it shows you need only the token, the
long text that starts with `eyJ`: run `oup secret set TUNNEL_TOKEN` and
paste it.

## 2. Run cloudflared in your Project

Deploy `cloudflared` as a worker that names the Database:

```sh
oup service deploy cloudflared --image cloudflare/cloudflared:2026.12.2 \
  --no-port --replicas 2 --secret TUNNEL_TOKEN --database main \
  -- cloudflared tunnel run
```

- `--database main` opens the network from this Service to `main`. Without
  it `cloudflared` cannot reach the Database.
- `--replicas 2` runs one in each compute Site, so the tunnel stays up when
  a Site fails. Each replica is billed like any other Service's.
- What follows `--` is the command; without one the image only prints its
  version and exits.
- `cloudflared` does not update itself here. Deploy a newer tag from time
  to time.

`oup service logs cloudflared` shows `Registered tunnel connection` once it
is connected, and the Cloudflare dashboard shows the tunnel as healthy.

## 3. Create a login for the Worker

Give the Worker a Postgres role of its own, through an
[Account token](/docs/databases/#from-your-own-machine) that may use this
one Database:

```sh
oup token create cloudflare-worker --expires 365d
oup token grant cloudflare-worker write --database main
```

`write` reads and changes rows but not the schema; use `read` for a Worker
that only reads. Then start the proxy once with that token, which creates
the role and prints its URL:

```sh
OUP_API_KEY=<the token> oup pg proxy main --access write
```

From the printed `postgres://<user>:<password>@127.0.0.1:5432/<database>`
you need the user, the password and the database. Stop the proxy with
Ctrl-C; the role stays.

The role lives as long as the token: it is dropped when the token expires
or is revoked, and the Worker can then no longer log in. Before the token
expires, `oup token roll cloudflare-worker --expires 365d` extends it; user
and password stay the same. The Account's owners get an e-mail 14 days
before.

## 4. Create the VPC Service

The Database's address inside the Project is `connection.host` in the
output of:

```sh
oup pg show main
```

```sh
npx wrangler vpc service create openupstream-main \
  --type tcp --tcp-port 5432 --app-protocol postgresql \
  --tunnel-id <tunnel ID> --hostname <connection.host> \
  --cert-verification-mode disabled
```

`disabled` turns off the check of the certificate, not the encryption:
Hyperdrive still speaks TLS to PgBouncer. The certificate comes from a
private authority of the Database, which changes by itself and is not
handed out, so Cloudflare's default check refuses it: step 5 then fails with
`Server connection attempt failed: http_request_error`. The connection
cannot be intercepted from the internet, since it runs inside the tunnel's
own encryption up to your Project.

## 5. Create the Hyperdrive configuration

With the service ID that the last command printed:

```sh
npx wrangler hyperdrive create openupstream-main \
  --service-id <service ID> --scheme postgresql \
  --database <database> --user <user> --password <password> \
  --origin-connection-limit 20
```

Keep the connection limit at about 20. Each PgBouncer takes 100 client
connections, which your Services and Jobs share with Hyperdrive, and
opens at most 40 to Postgres.

Bind it in the Worker's `wrangler.toml`:

```toml
compatibility_flags = ["nodejs_compat"]
compatibility_date = "2026-12-01"

[[hyperdrive]]
binding = "HYPERDRIVE"
id = "<Hyperdrive ID>"
```

and use it with the `pg` package (8.16.3 or later):

```js
import { Client } from 'pg';

export default {
    async fetch(request, env) {
        const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
        await client.connect();
        const { rows } = await client.query('select now()');
        return Response.json(rows);
    },
};
```

## Good to know

- **Hyperdrive caches reads.** By default the answer to a `SELECT` may be
  up to a minute old, also after your own write. Turn it off with
  `npx wrangler hyperdrive update <Hyperdrive ID> --caching-disabled`.
- **Transactions, not sessions.** Hyperdrive and PgBouncer both pool per
  transaction: `LISTEN`, session advisory locks and a `SET` outside a
  transaction do not work.
- **Migrations** do not belong in the Worker. Run them in a
  [Job](/docs/databases/#a-role-of-its-own) or with
  `oup pg proxy --access owner`.
- **Distance.** The Database is in one place and Workers run everywhere.
  For several queries per request, Cloudflare's
  [placement](https://developers.cloudflare.com/workers/configuration/placement/)
  runs the Worker near the Database.
- **Who can use the tunnel.** Whoever may add VPC Services or routes to the
  tunnel in your Cloudflare account can reach what the Service
  `cloudflared` can: the Databases it names (a login is still needed) and
  the Project's other Services at their private addresses.
- **Traffic.** Queries and answers pass through Cloudflare's network.

## Take it away

```sh
oup service delete cloudflared
oup secret delete TUNNEL_TOKEN
oup token delete cloudflare-worker
```

Deleting the token drops the Postgres role. Then, at Cloudflare, in this
order:

```sh
npx wrangler hyperdrive delete <Hyperdrive ID>
npx wrangler vpc service delete <service ID>
npx wrangler tunnel delete <tunnel ID>
```
