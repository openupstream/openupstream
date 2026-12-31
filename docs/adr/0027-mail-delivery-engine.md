# ADR-0027: What delivers Mail: KumoMTA, Haraka or a sender of our own

Date: 2026-12-31
Status: accepted

## Context

[ADR-0025](0025-mail.md) chose KumoMTA to deliver Mail's Messages to the
recipients' servers. Its spike (Build order 20, step 1) confirmed what
KumoMTA does and turned up a mismatch: KumoMTA's HTTP injection is a
message generator, which expands templates and rebuilds every message, so
either KumoMTA signs and holds every Mail domain's DKIM key, or the
control plane signs and hands Messages over by SMTP (decision 247). That
reopened the choice of the engine itself. This ADR records the three
candidates as they were compared, and the choice (decision 248, which
settled Open question 54).

What Mail is for narrows the choice: transactional mail, one finished
Message per API call, such as a code that proves an address or a
notification of a new match. No templates, no lists, no campaigns
(`docs/scope.md`). Volume per Account is modest, and capped by a send limit (decision 251).

Delivery has three parts of unequal difficulty:

1. The SMTP conversation, a queue that survives restarts, and retries.
   Well specified.
2. Limits per mailbox provider, reuse of connections, and fairness
   between Accounts. Learned from experience, and what a sender of large
   volume needs most.
3. Reading the bounce notices and complaint reports that come back, and
   classifying bounces. Fiddly.

## The candidates

### KumoMTA

Apache-2.0, Rust, built for mail providers; its policy is Lua. Run on
2026-12-31 as version 2026.12.14 in a container against a sink and a
webhook receiver written for the test.

- Seen working: a pool per Account with its own source address and
  greeting name; a limit per destination (20 messages at 2 a second took
  9.2 s); a 550 reported as a bounce and classified; a 451 retried and
  delivered on the third attempt; a bounce notice and a complaint report
  sent to port 25 parsed and reported; a stranger's relay attempt
  refused; every outcome pushed to a webhook; queued mail sent after a
  restart.
- The mismatch: over HTTP it rebuilt the message (a base64 body left as
  quoted-printable, `To` rewritten, headers reordered), unconditionally
  in its source, so a signature made before it failed. Signed by KumoMTA
  after the rebuild, or handed over by SMTP already signed, the message
  verified.
- Also has, not run: lowering a destination's rate by itself when it
  defers (a separate daemon), MTA-STS and DANE.
- Costs: a second system beside the control plane, with its own queue
  and state that reaches us by webhook; Lua of ours to maintain; the
  question of where the DKIM keys live.

### Haraka

MIT, Node.js, extended by plugins in JavaScript; since 2011. Not run:
this is from reading the source of version 3.6.1 (2026-12-28) and its
documentation.

- Its outbound code is about 3,000 lines with about 3,800 lines of tests
  (305 cases): the SMTP conversation with opportunistic TLS, MX lookup, a
  queue of files written with fsync, retries on a configurable schedule,
  hooks for delivered, deferred and bounced, and a hook that sets the
  source address and greeting name per message.
- Missing: connections are not reused (one per message); the core has
  one global concurrency setting, rate limits per destination are in a
  plugin that needs Redis, and a connection limit per domain is, by that
  plugin's README, not possible without changes to the core; one queue
  for everyone, so no fairness between Accounts and no pausing of one;
  no reading of incoming bounce notices or complaint reports and no
  classification; no MTA-STS, no DANE.
- Comes with: the whole server (inbound, plugin system, about 10,000
  lines of core and its packages), a Redis client and a native build
  tool as required packages (a Redis server is needed only for the
  rate-limit plugin), one author for 189 of 247 commits in 2026, a
  version 4 in alpha with releases almost daily, and a 3.6 changelog
  with many recent corrections to the outbound code.

### A sender of our own

A service of ours on the mail nodes, in TypeScript like the control
plane. Not built; a sketch, as it stood when the three were compared.
The design that followed is in `ARCHITECTURE.md`, "Mail".

- A queue table in the control plane's Postgres (`SKIP LOCKED`), taken
  in turns per Account, so one Account's backlog does not hold up
  another's.
- Simple rules in place of tuning per provider: a few connections and a
  modest rate per destination, a growing wait after a "try later" answer
  with that destination slowed for a while, a bounce after 72 hours.
  Starting values from general practice; the providers publish no exact
  limits.
- A send limit per Account, which also keeps Mail to transactional use.
- A small SMTP server on port 25 for bounce notices and complaint
  reports only.
- Libraries for the well-specified parts: an SMTP client, an SMTP
  server, DKIM signing, parsing of messages and reports. The queue, the
  turns, the limits and the retries are ours.
- The control plane signs, the DKIM keys stay in it, and nothing
  rewrites a Message.
- Costs: the most code of the three to write and test (an estimate: a
  few thousand lines); the lessons mature mail servers already carry
  are ours to learn; limited room for an Account of large volume;
  MTA-STS and DANE only if we build them; a Message's body, up to 10 MB,
  sits in the control plane's Postgres until it is delivered or given
  up, where the first design kept no body; and the sender, on the nodes
  with port 25 open to the internet, needs the queue: either a
  connection to that Database with a role that reads the queue and
  nothing else, or the internal API.

ZoneMTA (Node.js, EUPL-1.2, built for mail providers) was left out: it
needs MongoDB and Redis. Postfix was left out: outcomes come only as log
lines to parse, bounce notices and complaints need tooling of their own,
and behaviour per Account is awkward in configuration files.

## Comparison

| | KumoMTA | Haraka | Own sender |
| --- | --- | --- | --- |
| SMTP conversation, queue, retries | has it | has it | a library and our code |
| Limits per provider, connection reuse | has it, tested | missing, or needs Redis | simple rules of ours |
| Fairness between Accounts, pausing one | queues per Account | missing | ours, in Postgres |
| Bounce notices, complaints, classification | has it, tested | missing | ours, with a library |
| MTA-STS, DANE | has both | neither | neither unless built |
| Where a Message's state lives | in KumoMTA, pushed to us | in Haraka, through hooks | in our Postgres |
| DKIM keys | on the mail nodes, or SMTP handover | on the mail nodes, or SMTP handover | stay in the control plane |
| Another system to run and learn | yes, with Lua | yes, and Redis for rate limits | no |
| Code of ours | least | plugins for every missing part | most |
| Room for large volume | yes | little | little |
| Evidence | run in a spike | source read, not run | none |

A dependency earns its cost when it brings proven code for the hard
part. KumoMTA does: parts 2 and 3. Haraka brings part 1, the easiest,
and leaves 2 and 3 to plugins written against another project's
internals while it is being rewritten. A sender of our own brings no
dependency of that kind and makes all three parts ours.

How much part 2 is worth depends on volume. Tuning per provider matters
to a sender that pushes against the providers' limits. Transactional
mail at modest volume stays far below them, where a few conservative
rules deliver as fast as tuned ones and only a burst is slowed. What
decides whether a new sender's mail arrives is elsewhere, and no engine
takes it off us: new addresses are distrusted at any rate, and
reputation comes from complaints, bounces and correct authentication.

## Decision

A sender of our own delivers Mail (decision 248). Haraka is not built
on, and KumoMTA is not run.

1. Mail is for transactional mail, with a send limit per Account of
   10,000 recipients in 24 hours unless raised (decision 251).
2. The control plane builds and signs a Message and queues it in its
   Database, its bytes sealed with the Project's data key. The sender, `operators/src/mail-sender` on the mail nodes,
   leases deliveries from the control plane's internal API and reports
   outcomes there, so it reaches neither the Database nor a DKIM key.
3. Deliveries are leased in turns per Account, under a few fixed limits
   per destination, and retried for 72 hours (decision 249).
4. The sender reads the bounce notices and complaint reports that come
   back to port 25, and bounces are of three kinds, of which only a
   missing or disabled address is suppressed (decision 250).
5. The boundary stays what it is in this design: a queue goes in,
   outcomes come out. If an Account ever needs volume the simple rules
   do not carry, KumoMTA can take the delivery behind that boundary;
   the spike is the record of what it brings.

## Consequences

- Decision 240's choice of KumoMTA and decision 247's handover are
  replaced. The spike's findings stay in Build order 20, step 1.
- The most code of the three candidates is ours to write, test and keep
  right: the queue, the turns, the limits, the retries, the reading of
  bounce notices. Libraries cover the SMTP client, the SMTP server and
  the parsing.
- What mature mail servers have learned about each provider's ways is
  not in it. At Mail's volume that costs lateness in a burst, not loss;
  the limits are starting values.
- A Message's bytes are in the control plane's Database from the call
  until its last delivery ends: up to 10 MB each, sealed, in its
  storage, its write-ahead log and its backups for that time.
- A Message is signed once for all its recipients, so a complaint
  report that hides the recipient cannot be tied to one of several.
- A delivery can be sent twice when a sender dies between a recipient's
  server's answer and its report.
- No MTA-STS, no DANE, no IPv6 at first (Open question 52).
- No second system to run, no Lua, no Redis; a Message's state is rows
  we can query, and the DKIM keys never leave the control plane.
