---
title: Front Functions
description: Build a WebAssembly component, deploy it with oup function deploy, route a path to it, give it origins, Secrets and Variables, read its log, and know its limits.
---

A Front Function, a **Function** in `oup`, the API and the SDK, answers the
requests of a Route with your own code, a WebAssembly component. What it
offers and what it leaves out is on the
[Front Functions product page](/front-functions/).

:::note
The `oup function` commands and the SDK's Function methods come with the
next releases of `oup` and `@openupstream/sdk`; until then, use the
[HTTP API](/docs/reference/api/).
:::

## Build a component

A Function is a WebAssembly component of the `wasi:http/proxy` world
(WASI 0.2): it gets an HTTP request and answers one. Any language with a
component toolchain works: Rust, Go (TinyGo), JavaScript (ComponentizeJS),
Python (componentize-py) or C#. The examples here are in Rust, whose
`wasm32-wasip2` target builds components directly:

```sh
rustup target add wasm32-wasip2
cargo new router
```

In `Cargo.toml`, build a binary and add [`wstd`](https://docs.rs/wstd),
which turns an `async fn` into a component and needs Rust 1.100 or later:

```toml
[dependencies]
wstd = "0.7"

[profile.release]
opt-level = "s"
lto = true
strip = true
```

`src/main.rs` answers every request; this one passes `GET` and `HEAD`
requests on to the Bucket `site`, its origin, and refuses the rest:

```rust
use wstd::http::body::Body;
use wstd::http::{Client, Error, Method, Request, Response, StatusCode};

#[wstd::http_server]
async fn main(request: Request<Body>) -> Result<Response<Body>, Error> {
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return Ok(Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .body("Method not allowed.\n".into())?);
    }
    let origin = std::env::var("ORIGIN").unwrap_or_else(|_| "site".to_string());
    let path = match request.uri().path() {
        "/" => "/index.html",
        path => path,
    };
    println!("{} {path}", request.method());
    let outgoing = Request::builder()
        .method(request.method().clone())
        .uri(format!("http://{origin}{path}"))
        .body(Body::empty())?;
    let incoming = Client::new().send(outgoing).await?;
    let mut response = Response::builder().status(incoming.status());
    for (name, value) in incoming.headers() {
        response = response.header(name, value.clone());
    }
    Ok(response.body(incoming.into_body())?)
}
```

```sh
cargo build --release --target wasm32-wasip2
```

The component is `target/wasm32-wasip2/release/router.wasm`. A complete
example is
[`examples/functions/site-router`](https://github.com/openupstream/openupstream/tree/main/examples/functions/site-router)
in the repository: it serves a prerendered site from a Bucket, with app
routes, redirects, generated pages and a real 404 page, its rules read from
a Variable. Its routing is a pure function with unit tests that run on your
machine (`cargo test --lib`); only the part that speaks HTTP is built for
`wasm32-wasip2`.

A file built for `wasm32-wasip1`, or any other core module, is not a
component, and the upload refuses it.

## Deploy

```sh
oup function deploy router target/wasm32-wasip2/release/router.wasm --origin site
```

`oup function deploy` uploads the component, then creates the Function the
first time; later it changes what differs and prints each change, and
flags you leave out keep what the Function has. The same file with the
same flags changes nothing. The runner serves the new version within a
minute; a request already running finishes on the old one.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--memory <MB>` | 64 | Memory of one request's instance, 1 to 512. |
| `--cpu-ms <n>` | 50 | CPU budget of one request in milliseconds, up to 60000. |
| `--timeout-ms <n>` | 30000 | Deadline of one whole response in milliseconds, up to 60000. |
| `--concurrency <n>` | 10 | Requests that run at once per site, 1 to 100; one more gets 429. |
| `--origin <name>` | none | A Bucket or Service of the Project it reaches; repeat it for more. |
| `--no-origins` | | Takes every origin away. |
| `--secret <NAME>`, `--env <NAME>=<value>`, … | none | Its Secrets and Variables, as for a [Service](/docs/secrets/). |

```sh
oup function list
oup function show router
```

`oup function list` shows each Function with its limits and concurrency, its component's
digest and size, and its origins; `oup function show` prints one as JSON.

## Route a path to it

```sh
oup route add www.example.com --function router
oup route add /api --function api
```

The Function gets every request below the path prefix, with the path as it
came, prefix included. A Function can be at `/` in front of a whole site,
or at one path next to a Bucket and a Service on the same hostname. See
[Domains and Routes](/docs/domains/).

## Origins

An origin is a Bucket or a Service of the same Project that the Function
names. It reaches each at `http://<name>/`:

- a Bucket as a website: `http://site/de/index.html` is the object
  `de/index.html`, and a missing object answers 404;
- a Service on its port: `http://api/v1/orders`. The Service needs a port.

`--origin` states the whole list: deploying with `--origin site --origin
api` replaces what the Function had. A Bucket or Service a Function names
cannot be deleted, and such a Service keeps its port.

A Function can also call the internet over HTTP and HTTPS, public
addresses only. It does not reach another Project's Buckets or Services,
except through their public addresses like anyone else.

## Secrets and Variables

A Function gets the Secrets and Variables it names as environment
variables, read the way its language reads the environment
(`std::env::var` in Rust). The flags work as for a Service:

```sh
printf %s "$UPSTREAM_TOKEN" | oup secret set UPSTREAM_TOKEN
oup function deploy router router.wasm --secret UPSTREAM_TOKEN --env-file site-rules.env
```

`--secret` and `--env` state the whole list, `--add-secret`,
`--remove-secret`, `--set-env` and `--unset-env` change one entry, and a
Secret a Function names cannot be deleted. A Variable is shown to everyone
who may read the Project; credentials belong in a Secret. When a Secret's
value changes, the runner has the new one within a minute or two.

## Logs

```sh
oup function logs router
oup function logs router --follow
```

You get a line per request and what each request wrote:

```text
request 200 done (3 ms, 1 ms CPU)
GET /index.html
request 502 failed: used up its CPU budget of 50 ms: … (51 ms, 51 ms CPU)
request 504 timed out (30000 ms, 2 ms CPU)
refused: 10 requests already running, answered 429 (concurrency 10)
```

- The request's line comes first, with the HTTP status the client got,
  its outcome, its wall time and its CPU time; the lines it wrote on
  stdout and stderr follow it.
- `done` means your code ran to its end, whatever it answered: a `404` it
  passed on from a Bucket is `request 404 done`.
- A request keeps the first 64 KiB of each; the rest is dropped, and a line
  says how many bytes.
- A request refused because the Function already ran its `--concurrency`
  gets a `refused` line; so does one refused because the runner was full.
- A component that does not load says so, with the error.
- Without flags you get the Function's last 100 lines. `--tail <n>`
  changes the number, `--follow` goes on with new lines for up to an hour
  and `--timestamps` puts the time in front.

Logs are not stored: you see what the runner's recent log still holds, so
on a busy runner a quiet Function's older lines may be gone. See
[Logs](/docs/logs/).

## Limits

Each request runs in a fresh instance with the Function's limits:

- **Memory.** An allocation beyond `--memory` fails, which most languages
  turn into a crash of that request.
- **CPU budget.** The milliseconds your code runs, counted in 1 ms ticks;
  time spent waiting on an origin or the internet does not count. A
  request that uses up its budget is stopped. When it has not answered
  yet, the client gets 502.
- **Deadline.** The whole response, the body included, must be done within
  `--timeout-ms`; otherwise the request is stopped, and a client that got
  no answer yet gets 504 `The function took too long.`
- **The component**: at most 32 MiB.
- **No files and no sockets.** Nothing is kept between requests, and HTTP
  to the origins and the internet is the only way out.

And at most `--concurrency` of a Function's requests run at the same
time, 10 by default, from 1 to 100:

- **Per site.** The limit holds in each of our two compute sites, which
  both serve your Function, so while both are up up to twice that many
  run at once, and during a site outage the remaining site alone runs at
  most that many.
- **One more is answered at once** with `429 Too Many Requests`,
  `Retry-After: 1` and a short text naming the limit. Your code does not
  run for it, and it is not billed. The log shows a `refused` line.
- **What to do about 429s.** Raise `--concurrency` if your Function is
  meant to take more at once (each request still gets its own memory), or
  make it faster: requests that wait long on a slow origin hold their
  place. Clients that retry after `Retry-After` see the next free place.
  The limit keeps one busy Function from slowing your others, and a
  runaway client from running up your bill.
- **A 503 with `Retry-After: 1`** means our runner was full, not your
  limit: it is ours to fix, and we are alerted. Retry it.

A Function that fails (a panic, an error from the handler) answers 502
`The function failed`, and its log shows the error.

## Delete

```sh
oup route delete www.example.com
oup function delete router
```

A Function a Route goes to cannot be deleted: delete the Route first. The
runner stops serving it within a minute.

## In the dashboard

On the Project page, "Functions" shows each Function with its component's
digest and size, its limits and concurrency, origins, Secrets and Variables, and its
requests and CPU time over the last hour. Routes to a Function are added
and deleted there too, and a Function deleted. Deploying a component is
done with `oup function deploy`.

## Billing

A Function is billed by its requests, whatever their outcome, and by its
CPU time (a request refused with 429 or 503 never ran and is not billed); memory and wall time are included, and its responses count as
egress. `oup usage` shows each Function's requests and CPU time over the
last hour. See [Usage and billing](/docs/billing/).

## Through the API

```ts
import { readFile } from 'node:fs/promises';

const uploaded = await client.uploadFunctionComponent(projectId, await readFile('router.wasm'));
if (uploaded.ok) {
    const fn = await client.createFunction(projectId, { name: 'router', component: uploaded.value.digest, origins: ['site'] });
    if (fn.ok) {
        await client.createRoute(projectId, domainId, { pathPrefix: '/', functionId: fn.value.id });
    }
}
```

See the [SDK](/docs/reference/sdk/) and the [API](/docs/reference/api/).
