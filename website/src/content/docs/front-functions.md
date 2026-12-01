---
title: 'Front Functions: code in front of your site'
description: 'Front Functions run your WebAssembly code in front of a site or a Service, in Germany: routing, redirects, headers and small APIs, billed by requests and CPU time.'
---

:::tip[New]
Front Functions are the newest product of openupstream.
:::

A **Front Function** answers the requests of a Route with code you bring:
it can route a site's paths to its files, redirect, set headers, check a
token or be a small API at `/api`. It is what a CloudFront Function or
Lambda@Edge does on AWS, run in our compute sites instead of at a CDN's
edge. In the API, in `oup` and in the SDK it is called a **Function**.

## What you get

- **Any language that compiles to a WebAssembly component.** A Function is
  a component of the `wasi:http/proxy` world (WASI 0.2), built for
  `wasm32-wasip2`: from Rust, Go (TinyGo), JavaScript (ComponentizeJS),
  Python, C# or another language with a component toolchain. It gets an
  HTTP request and answers one.
- **A fresh instance per request.** Nothing is shared between two
  requests, so one request cannot see another's data, and a crash costs
  only that request.
- **Origins.** A Function reaches the Buckets and Services of its Project
  that it names, at `http://<name>/`: a Bucket as a website, a Service on
  its port. It can also call the internet, public addresses only.
- **Secrets and Variables.** It gets the Secrets and Variables it names as
  environment variables, as a Service does.
- **Routing and TLS.** A Route sends a path prefix of a Domain to it, next
  to Buckets and Services on the same hostname, with a certificate.
- **A live log stream.** A line per request with its outcome, its time and
  its CPU time, and what the request wrote on stdout and stderr.
- **One command to deploy.** `oup function deploy` uploads the component
  and creates the Function, or changes what differs.

## What to know before you use it

- **Not at a CDN edge.** Functions run in our compute sites in Germany,
  where the rest of your Project runs. They save the round trip to a
  container, not the distance to your visitors. Put a CDN in front for a
  global edge.
- **Limits per request.** Memory from 1 to 512 MB (64 by default); a CPU
  budget, 50 ms by default and at most 60 s, counted while your code runs,
  not while it waits on the network; and a deadline for the whole
  response, 30 s by default and at most 60 s. A request past its budget
  fails, one past its deadline answers 504.
- **At most 10 requests at once per site, by default.** Each Function has
  a concurrency, 1 to 100, in each of our two compute sites. One more
  request is answered at once with `429 Too Many Requests` and
  `Retry-After: 1`, without running and without being billed; raise the
  concurrency with `oup function deploy --concurrency`, or make slow
  requests faster. A `503` with `Retry-After` means our runner is full,
  which is ours to fix.
- **A component of at most 32 MiB.**
- **No files and no sockets.** A Function keeps nothing between requests;
  state belongs in a Bucket, or in a Service with a Database. Its only way
  out is HTTP, through its origins or to the internet.
- **No Database connection.** A Function reaches a Database through a
  Service of yours.
- **Logs are not stored.** You see what the runner's recent log still
  holds.
- **No builds.** You build the component yourself, or in your CI, and
  deploy the file.

## Billing

By requests (every request that runs, whatever its outcome; one refused
with 429 or 503 is not billed) and CPU time (the milliseconds its code
runs). Memory and wall time are included. The
response bytes are egress, as for any Route; what a Function fetches from
its origins or the internet is not billed: €0.20 per million requests and
€0.02 per million ms of CPU time, net ([Prices](/docs/billing/#prices)).
A month under €1 in all is not charged, as for everything.

## How to use it

```sh
cargo build --release --target wasm32-wasip2
oup function deploy router target/wasm32-wasip2/release/router.wasm --origin my-site
oup route add www.example.com --function router
```

The [Front Functions guide](/docs/front-functions/) covers building a
component, origins, Secrets, logs and the limits.
