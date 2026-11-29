# function-runner

Runs the Functions of every Project ([ADR-0010](../docs/adr/0010-functions.md)):
WebAssembly components of the `wasi:http/proxy` world (WASI 0.2), each
request in a fresh instance with a memory limit, a CPU budget and a deadline
of its own. Traefik sends a Function's Route here with the Function's id in
`x-oup-function`. Rust on [wasmtime](https://wasmtime.dev/) 51.

## Configuration

`FUNCTIONS_CONFIG` names a JSON file (a ConfigMap in the cluster), read again
within 2 s whenever its text or one of the components it names changes;
`LISTEN` the address, default `0.0.0.0:8080`.

```json
{
  "functions": {
    "<function id>": {
      "component": "/components/<digest>.wasm",
      "memoryMb": 64,
      "cpuMs": 50,
      "timeoutMs": 30000,
      "env": { "SITE_RULES": "{…}" },
      "origins": {
        "site": { "address": "garage-web.garage:3902", "host": "<bucket>.web" },
        "api": { "address": "svc-<id>.project-<id>:8080" }
      }
    }
  },
  "nodeAddresses": ["195.201.10.1", "2a01:4f8::1"]
}
```

- `memoryMb` (1–512, default 64), `cpuMs` (1–60000, default 50) and
  `timeoutMs` (1–900000, default 30000) apply to each request. The CPU
  budget counts the 1 ms ticks the guest runs through; waiting on the
  network costs at most one tick per wait.
- `origins` are the Project's Buckets and Services. The function reaches
  one at `http://<name>/…`; the runner connects to `address` over plain HTTP
  and sends `host` (the name when absent) as the `Host` header, which is
  how a Bucket's website endpoint picks the Bucket.
- Every other host is the internet: public unicast addresses only, checked
  after the DNS lookup. A single label that is no origin is never looked
  up. `nodeAddresses`, the cluster nodes' InternalIPs and ExternalIPs, are
  reachable on 80 and 443 only, as for a Service (decision 105), so a
  node's public address does not open its API server, kubelet or etcd.
- The body of an outgoing request is read to its end whatever becomes of
  the request: refused, failed, or answered before the body was sent. A
  function sends the body while it waits for the response, and would
  otherwise fail with "connection reset" in place of the answer or the
  refusal.
- A component that fails to load keeps its last version, with the
  Function's new settings; a file that does not parse keeps the last good
  configuration. Functions running the same
  component share one compilation.

Answers of its own, without `x-oup-function`: `GET /healthz` is 200 once a
configuration has loaded and 503 before (readiness), `GET /livez` always
200 (liveness). With it: 404 for an unknown Function, 502 when the function
fails (a trap, its CPU budget or memory used up) before answering, 504 when
it passes its deadline before answering. A request's stdout and stderr go
to the log after it, one JSON line each with the Function's id; past 64 KiB
each the rest is dropped and counted (`droppedBytes`), never an error for
the function.

On SIGTERM it stops accepting connections, and each open one closes after
the response in flight (keep-alive ends); it exits once they are all gone,
after 25 s at most.

## Image and deployment

`Dockerfile` (build from the repository root: `docker build -f
function-runner/Dockerfile .`) builds a distroless image that runs as uid
65532; the Images workflow publishes it as `ghcr.io/openupstream/function-runner`.
[`infra/function-runner/function-runner.yaml`](../infra/function-runner/function-runner.yaml)
runs it in the namespace `function-runner`, two replicas in two compute
Sites under gVisor, with NetworkPolicies that admit only Traefik and let
it reach DNS, Garage's website endpoint, Traefik's pods and the internet
without the private ranges. `infra/dev-cluster/platform.sh` applies it and
creates its ConfigMap `function-runner-config` empty, once; the Functions
operator will own it.

## Building and testing

Needs Rust with the `wasm32-wasip2` target (`rustup target add
wasm32-wasip2`), or Docker:

```bash
./test.sh
```

```bash
docker run --rm -v "$PWD/..":/repo -w /repo rust:1-bookworm bash -c 'rustup target add wasm32-wasip2 && function-runner/test.sh'
```

`test.sh` builds the example [`site-router`](../examples/functions/site-router)
(ProjectMatch's CloudFront Function, ported) and the test function
[`misbehave`](tests/guests/misbehave), which loops, allocates 256 MB,
sleeps past its deadline and calls private addresses, then runs the unit
tests and `tests/runner.rs` against the built binary.

## Measured

On one 2-CPU container (2026-11-28, release build, the `site-router`
fetching a file from a local origin):

| Functions loaded | Memory (RSS) | Sequential request |
| --- | --- | --- |
| 1 | 39 MiB idle, 44 MiB peak under 20 clients | 0.4 ms |
| 50, one component | 40 MiB idle, 45 MiB peak | 0.4 ms |
| 50, each compiled apart | 115 MiB idle, 120 MiB peak | 0.4 ms |

So a distinct component costs about 1.5 MiB once loaded (this one is
333 KB of WebAssembly), a request a few MB while it runs. 20 clients got
about 470 requests a second, limited by the test's Python origin.
