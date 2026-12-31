# ADR-0026: DNS hosting, served by bunny.net

Date: 2026-12-31
Status: accepted

## Context

A custom domain reaches the platform through a CNAME to
`ingress.<customer domain>`, whose A and AAAA records for both compute
Sites are health-checked and lose a failed Site within a minute (decisions
32 and 34). An apex domain (`example.com`) cannot be a CNAME: it always
has SOA and NS records, and DNS forbids a CNAME next to other records. So
far the customer needed CNAME flattening (ALIAS/ANAME) at their own DNS
provider, or a `www` Domain with the apex redirecting to it. Apex domains
are common, and many registrars' DNS has no flattening.

Addresses copied into the customer's zone as A records do not solve it:
our health checks cannot change a record in a zone we do not answer for,
so a failed Site, or a failed front (open question 2), stays in the
customer's answers until they edit it by hand. Fixed addresses would have
to never fail and never change: two fronts at different providers, or
anycast with address space of our own.

The apex record follows our Sites only if we answer for the customer's
zone. `docs/scope.md` listed DNS under "Deliberately not offered"; this
decision reverses that.

Running authoritative DNS well is its own business: nameservers on several
networks, anycast, absorbing attacks. bunny.net already hosts our zones
and health-checks our ingress. Read in its documentation on 2026-12-31:

- Hosting is free for up to 500 zones per account and queries are not
  billed; a zone holds up to 5,000 records. Both limits are raised on
  request.
- A zone may use custom nameserver names, which must resolve to
  bunny.net's two nameserver addresses.
- A, AAAA, CNAME, TXT, MX, SRV, CAA, NS, SVCB, HTTPS, TLSA and PTR
  records; a CNAME at the apex is flattened.
- A, AAAA and CNAME records can be monitored (ping, or HTTP on port 80),
  every 30 s from three regions. When all records of a set are unhealthy,
  all are returned.
- DNSSEC with algorithm 13 (ECDSA P-256).
- API keys can be scoped to chosen products, permissions, resources and
  source addresses. In October 2026 there was only the account's key
  (open question 17).

## Decision

openupstream offers DNS hosting, in version 1. To the customer the zone
and its records are openupstream's: created, changed and shown in the
dashboard, `oup` and the API, and nowhere else. bunny.net answers the
queries and is named as a subprocessor, not as a place to configure
anything.

- **DNS zone.** A Project may have DNS zones, each a domain name with its
  records.
- **Free, with a payment method.** Zones, records and queries have no
  price. An Account needs a payment method before its first DNS zone, as
  before its first Resource (decision 65), so that throwaway Accounts
  cannot park or abuse domains here.
- **Limits.** An Account may have 10 DNS zones, pending ones included,
  and a zone 1,000 records. Both are the installation's settings, and its
  admins raise an Account's zone limit on request. 1,000 records stay
  under bunny.net's 5,000 per zone.
- **Ownership.** A new DNS zone is pending and takes records at once, so
  it can be prepared before anything changes for the domain. The Account
  proves to the platform that the domain is its own, since every customer
  delegates to the same nameservers and they answer with whatever zone is
  published under a name: without a proof, whoever creates a zone first
  would get the domain of whoever delegates it. Nobody else asks for the
  proof, not bunny.net and not the registry. A pending zone reserves
  nothing; a domain name is published for one Project at a time. There
  are two proofs:
  - **By TXT record**, as for a custom domain (decision 85): the record
    `_openupstream.<domain>` with the zone's token, at the domain's
    present DNS provider, looked up in public DNS. The zone is published
    at once, so the nameservers already answer when the customer changes
    them at the registrar, and the domain is never without an answer. The
    platform then sees the delegation and shows the zone as active. This
    is the way for a domain in use.
  - **By delegation**, for a domain with nowhere to put a TXT record (new,
    or its DNS provider gone). Each zone has nameserver names of its own,
    with its token as a label below the installation's names, which
    resolve to the same nameservers. Once the parent zone's NS records
    are those names, ownership is proven, since only who controls the
    registration can set them, and the zone is published with those
    names and active. Nothing answers for the domain between the change
    at the registrar and the operator's next run, so the dashboard
    advises against it for a domain in use.
- **A domain that changes hands.** A TXT proof is checked once, so a
  published zone could hold a name its Account no longer owns. A later
  TXT proof by another Account takes the name over only from a zone the
  domain is not delegated to, which goes back to pending. A proof by
  delegation takes it over from any zone: the registry says whose the
  domain is now. Otherwise a zone the domain is delegated to is given up
  only by its own Account or by the installation's admins.
- **Deleting.** Deleting an active zone stops every answer for the
  domain, e-mail included, so it asks for the domain's name. A Project
  with a DNS zone cannot be deleted until its zones are, unlike its
  Domains, which go with it.
- **Records.** A, AAAA, CNAME, MX, TXT, CAA, SRV and NS, each with a TTL,
  and a zone file (BIND format) can be imported and exported.
- **Platform records.** A name in the zone, the apex included, can point
  at the platform instead of at addresses. It is answered with the
  compute Sites' A and AAAA records, health-checked like the ingress
  name's, so a failed Site leaves the answers the same way. A hostname of
  the zone that is added as a Domain of the same Project gets its platform
  record by itself and needs no TXT proof once the record is served and
  the domain is delegated to us alone (decision 259). How a provider answers a
  platform record is its implementation's: at bunny.net, a CNAME to the
  ingress name, which it flattens at the apex (see "Checks"). Apart from
  the apex, a name with a platform record therefore has no other records,
  as with any CNAME. A Domain added at a name that has records, or
  that a wildcard's addresses answer for, leaves
  them, and says that it does not point here; pointing it here is a step
  of its own, which replaces A, AAAA and CNAME records and no others
  (decision 259).
- **Certificates.** A Domain in a hosted zone gets its certificate as any
  other, over HTTP-01. CAA records in the zone that keep Let's Encrypt from
  issuing it are accepted, since they may be meant, and shown at the
  Domain (decision 259); those above a hosted subdomain are not known to
  us. DNS-01 comes later, with what it needs first in open question 53.
- **The platform's database holds the desired state.** The control plane
  stores the zones and records the customer asked for. What the
  nameservers answer is the truth about the domain, and the two can
  differ: a change is saved before it is served, and the provider may
  refuse it. An operator makes the provider match the database: it
  applies changes, reads back what the provider has and puts right what
  differs, records the database does not have included, as the Routes
  operator does with Traefik. A whole zone is different: it is deleted at
  the provider only when the database records its deletion, and one of
  ours that the database does not know is logged and keeps answering
  (decision 256). A database restored to an earlier state must not take
  a customer's domain down. Every zone
  and record shows whether it is applied, waiting or refused by the
  provider, with the provider's reason. Whether a domain is delegated and
  whether its DS record is at the parent are asked of public DNS, never
  read from the database. The dashboard and the API keep working while
  the provider's API is down; changes reach the nameservers when it is
  back.
- **A provider interface.** The operator talks to a DNS provider through
  an interface (publish and delete a zone, write its records, DNSSEC keys,
  read its state), with bunny.net as the first implementation. DNS hosting
  is optional for an installation: without a configured provider the API
  refuses DNS zones and the dashboard does not show them, and custom
  domains work by CNAME as before.
- **Nameserver names of our own.** Customers delegate to names in
  domains of ours kept only for this, never to `kiki.bunny.net` and
  `coco.bunny.net`: for the hosted service `ns1.oupdns.net` and
  `ns2.oupdns.eu`, under two top-level domains so that one registry's
  outage or one lost registration leaves a name that answers. The names
  are the installation's configuration; their address records point at
  bunny.net's nameservers. The two domains are zones at bunny.net
  themselves, delegated to `kiki.bunny.net` and `coco.bunny.net`, so they
  need no glue (decision 267). A customer's zone
  is published with them as its NS records, or with its own names below
  them when it was proven by delegation; wildcard address records answer
  for those. Another provider can be
  added or bunny.net replaced by changing those address records, without
  any customer changing a delegation.
- **DNSSEC.** A zone can be signed. The platform shows the DS record to
  enter at the registrar and whether the parent zone has it, and refuses
  to switch signing off while the parent still does, or resolvers may
  still have it from their caches (decision 260). A domain that is
  signed at its present provider must lose its DS record before the
  nameservers change, since our keys are others: the platform warns while
  the parent zone still has a DS record that is not ours, and the domain
  is signed again after the move: a zone is signed only once it is
  delegated to us, and its DS record is to be entered two days later,
  when no resolver asks the old nameservers any more.
- **bunny.net account.** Customer zones are in the account that holds our
  own zones. The operator uses a scoped API key that may only manage DNS
  zones.
- **Certificates** for Domains in a hosted zone stay HTTP-01, as for
  every custom domain.

Alternatives considered:

- **Leave it to the customer's provider** (the state so far): nothing to
  build, but an apex domain works only where that provider flattens.
- **Fixed addresses for apex A records**, as Vercel, Netlify and GitHub
  Pages publish: no DNS hosting, but it needs two fronts at different
  providers at least, better anycast (an own /24 and AS number, about
  €150/month, open question 2), and an address once handed out can never
  be given up.
- **Nameservers of our own** (PowerDNS Authoritative, which has ALIAS
  records, an API and health-checked Lua records): no dependence on a DNS
  provider, but we would carry anycast or several unicast locations,
  attacks and DNSSEC operation for a service whose outage takes down
  every hosted domain. The provider interface and our own nameserver
  names keep this open.
- **Cloudflare as the DNS provider**: free DNS on a larger anycast
  network, apex flattening on every plan and DNSSEC with multi-signer
  support. Read in its documentation on 2026-12-31: nameserver names of
  our own need its Business or Enterprise plan, so customers would
  delegate to Cloudflare's names and leaving it would need every customer
  at their registrar; plain DNS records have no health checks, so
  dropping a failed Site needs its paid Load Balancing or a watcher of
  our own (the alternative decision 32 turned down); the nameserver
  names it assigns are per Cloudflare account, so all customers' zones
  in our account would share them and our own proof of ownership stays;
  and nothing says whether an account may host its customers' zones. It
  is a US company: DNS shows it little data, but whoever runs a zone can
  redirect its website and mail, and decision 32 and open question 2
  turned it down for that already. It could be a second provider behind
  our nameserver names later, with the same limits.
- **bunny.net as the only store of records**, with the platform keeping
  only a zone's Project, proof and platform records: a saved record would
  be served at once and nothing could differ, but a pending zone would
  have to exist at bunny.net before its proof, a platform record would
  have to be recognised again among bunny.net's address records, the
  dashboard would stop with bunny.net's API, nothing would notice a
  record changed or lost there, and another provider would mean a
  migration of data, not of configuration.
- **bunny.net's nameserver names**: nothing to register or maintain, but
  leaving bunny.net would need every customer at their registrar.
- **A separate bunny.net account for customer zones**: a leaked key could
  not reach `openupstream.com`, and the 500 zones would be the customers'
  alone; turned down for one account to run.
- **Monitored A and AAAA records in each zone for platform records**, as
  this ADR first had it, because bunny.net does not document health checks
  on flattened records: the operator would rewrite every zone when a
  Site's address changes, and each platform record would be four records.
  Replaced by the CNAME on 2026-12-31, once the checks showed that a
  flattened record follows the ingress name's health checks.
- **Version 1 without DNSSEC**: less to build, but a domain that is
  signed today would stay unsigned after the move.
- **Both nameserver names in one domain** (`oupdns.net` alone, like
  Mail's `oupmail.net`, or `oupdns.eu` alone): one domain to protect, but
  every hosted zone would hang on one registry and one registration.
- **A price per zone** (AWS Route 53 charges $0.50 a month and for
  queries): idle zones would cost their owner, but bunny.net charges us
  nothing, Cloudflare, Vercel, Netlify and DigitalOcean host DNS free,
  and an Account with one zone and little else would be under decision
  209's €1.00 anyway.
- **Free without a payment method**: the lowest barrier, but free DNS
  attracts phishing and parked domains, whose abuse reports reach us and
  bunny.net.
- **50 zones per Account, or 3**: with 50, ten Accounts use up
  bunny.net's 500 and one taken-over Account publishes 50 domains; with
  3, a customer with a company, a product and a redirect domain has to
  ask at once.

## Consequences

- A failure of ours or of bunny.net now reaches a customer's e-mail and
  every other name in a hosted zone, not only their site. Open question 2
  (bunny.net as the single DNS provider) weighs more; our own nameserver
  names are what lets a second provider be added.
- The domains of the nameserver names become critical: if one expires
  or its registrar account is taken over, half of every hosted zone's
  delegation is the attacker's or gone. Both need registry lock and
  automatic renewal, two sets of address records are kept in
  step, and if bunny.net changes its nameserver addresses both must
  follow. `.eu` needs a holder in the EU, so a self-hoster elsewhere
  picks other domains.
- DNS hosting earns nothing by itself; it pays through the Domains it
  brings. Nothing but the limit holds back an Account with idle zones,
  and 50 Accounts at their limit reach bunny.net's 500 zones.
- A zone whose recorded deletion is lost, for example by restoring the
  database, stays at bunny.net until someone deletes it by hand. The
  operator logs it on every pass.
- The scoped key can change every zone in the account, our own included,
  and customer zones count against the account's 500. A raise is asked
  for before 400 zones.
- When all Sites fail their health check, bunny.net returns all records,
  for platform records as for the ingress name.
- A saved change is not yet a served one. The API answers before the
  provider has the change, so a client that needs it served (a
  certificate request, a script that switches nameservers next) must
  wait for the record's state, and what the platform accepts must be
  what the provider accepts, or the refusal shows up only afterwards.
- A Site's address change touches only the ingress name's records, no
  customer zone.
- A platform record at the apex follows a failed Site later than the
  ingress name does: 18 s later in the check, where the target's TTL was
  15 s. With the ingress name's 60 s it is not measured and may be more.
- bunny.net answers a name below a zone it hosts from that zone alone, so
  of two published zones where one lies below the other only the upper one
  is served. Published zones therefore never lie below one another: a
  Project's subdomain zone moves into its domain's zone when that is
  proven, and between Projects the second is refused (decision 254).
- A domain that is a zone in another bunny.net account is refused there,
  as far as the checks show. Its owner has to delete that zone first, and
  the domain has no answers until the operator has published ours.
- Customers who keep their DNS elsewhere use the CNAME, and for an apex
  their provider's flattening or the `www` redirect, as before. Both paths
  stay documented.
- Self-hosters get the same product with a bunny.net account, nameserver
  names and a domain for them of their own; `docs/self-hosting.md`
  describes the setup when it is built.
- Still open (open question 53): what the checks could not cover, and what comes later (a second DNS provider, DNS-01, Mail's
  records written by the platform).

## Checks

Run on 2026-12-31 against bunny.net's API and nameservers, with throwaway
zones and one server as the health checks' target, all deleted afterwards.
The zones were asked at bunny.net's nameservers directly; none was reached
through a delegation at a registrar.

- **Nameserver names.** One pair of names in another domain served two
  zones, in their NS and SOA records. A zone with names of its own
  (`<token>.<name>`, resolved by a wildcard address record) worked the
  same way, so both proofs stand as decided.
- **DNSSEC** works with a zone's own nameserver names: `POST` and `DELETE
  /dnszone/{id}/dnssec`, which answer the DS record; answers are signed,
  flattened ones and denials included. Switching it off and on again
  changes the DS record, and so does making the zone anew; switching it on
  when it is on answers the same key. The operator's code signed a zone
  and stopped it, and the DS record the control plane made of the key was
  that of the key which signed the zone's keys. Not checked: validation
  through a DS record at a parent.
- **Flattening.** A CNAME at the apex stood next to MX and TXT records. Its
  target was a name with two monitored A records, TTL 15 s. When the
  server answered 500, the target dropped its address after 13 s and the
  flattened apex after 31 s; it came back after 11 s and 31 s. One run
  each, with A records only. A second check, with AAAA records and a TTL
  of 60 s, covered the target alone: it dropped the failed IPv6 address
  after 28 s and had it back after 10 s. The flattened apex answered
  nothing at all in it, neither A nor AAAA; its target was in a zone that
  no parent delegates, so bunny.net seems to look the target up in public
  DNS. AAAA at a flattened apex is therefore still to check, with a target
  that public DNS knows. The API refuses the record type "Flatten" (6), and a CNAME beside
  another record below the apex.
- **Probes are per address, not per record.** One monitored record got one
  request every 30 s; 12 records with the same address in three zones, and
  18 in six, got two.
- **An address that was never healthy stays in the answers.** A monitored
  record for an address that does not answer (`192.0.2.1`) kept the status
  "unknown" for the minutes it existed and was always returned. The
  address is a reserved one; whether a public one behaves the same was not
  checked.
- **Nested zones.** With a zone and one below it in the same account, names
  in the lower one were answered from the upper one: NXDOMAIN, or a
  referral where the upper one had NS records for it. The lower zone was
  not served in the minute and a half it was watched, while one with no
  zone above it answered within seconds.
- **A name is taken once.** A second zone with the same name is refused
  (`dnszone.name_taken`). `POST /dnszone/checkavailability` also calls
  `bunny.net` unavailable, which is no zone of our account, so names seem
  to be unique across accounts.
- **Scoped keys**, read from the API's permission list, no key was made:
  reading, changing and deleting zones can be limited to chosen zones;
  creating them needs a key for all zones. The operator's key therefore
  reaches our own zones too.
- **Rate limits.** 100 reads in 1.4 s and 60 writes in 5 s, ten at a time,
  were all accepted, and no answer names a limit.
- **Records.** TTLs of 1 s and 604,800 s, a TXT value of 600 characters,
  wildcards, SRV, CAA and NS records are accepted; an invalid address is
  refused with a reason.
- **What the operator relies on**, seen while building it, the last of it
  with the finished operator going through a zone's whole life:
  - A name's A and AAAA records have one TTL: setting one record's sets
    all of them. A new record takes the TTL that its name and type have,
    whatever is asked for. Records of other types keep a TTL each, which
    DNS does not allow within one name and type. The API therefore keeps
    those that share a TTL on one.
  - `MX 0 .` and `SRV 0 0 0 .` are taken and served as such. A CAA record
    without a value is refused.
  - The same record can be there twice, so the operator removes doubles.
  - A zone can be created with its records in one call (1,002 records took
    14 s), but not with its nameserver names, which take a second one. Until
    then a TXT record `_openupstream-new` marks the zone as the
    installation's, so one whose creation was cut short is finished or
    deleted, not taken for someone else's (both seen with the real API). A
    record it does not take is left out without an error there, so the
    operator adds it again by itself and gets the reason.
  - Reading a list of zones brings all their records (1,002 in 0.2 s).
- **Nameserver addresses.** bunny.net's documentation lists them for glue
  records and does not promise that they stay.
