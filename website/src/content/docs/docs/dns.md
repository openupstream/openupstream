---
title: DNS
description: Keep the DNS records of your own domain here. Import a zone file, change the nameservers, serve the apex, and switch DNSSEC on.
---

You can keep all DNS records of a domain you own in a Project: those for its
website, its e-mail and everything else. You register and renew the domain
with a registrar, as before; only its nameservers change to ours.

You do not need this to serve a Project at your own domain. A
[custom domain](/docs/domains/#add-a-custom-domain) works with any DNS
provider. Bring the DNS here when you want:

- `example.com` itself, without `www`, to lead to your Project, and to
  follow when a Site fails;
- Domains that need no TXT record and no CNAME set by hand;
- your records in the dashboard, `oup` and the API, next to what they
  point at.

DNS is free. An Account needs a payment method on file before its first
domain, and may have 10 domains with up to 1,000 records each.

## Bring a domain that is in use

Do the steps in this order, and nothing stops working on the way. In the
dashboard they are under **DNS** on the Project's page, which says what
comes next.

1. **Add it.** This changes nothing for the domain yet.

   ```sh
   oup dns add example.com
   ```

2. **Bring its records.** Export a zone file at your present DNS provider
   and import it:

   ```sh
   oup dns import example.com example.com.zone
   oup dns record list example.com
   ```

   The import says which lines it left out: SOA records and the domain's own
   NS records are ours to set. Compare the list with what your provider
   shows, the MX and TXT records for e-mail above all. A provider's own
   record types, such as ALIAS or a proxied record, are not in a zone file as
   what they do; add those by hand.

3. **Prove that it is yours.** Publish the TXT record that `oup dns add`
   printed at your present DNS provider, then:

   ```sh
   oup dns verify example.com
   ```

4. **Switch off DNSSEC at the old provider**, if the domain has it: delete
   the DS record at the registrar and wait a day. With that record left in
   place, the domain stops resolving once the nameservers change.
   `oup dns show example.com` warns while there is one.

5. **Change the nameservers** at the registrar to the two that
   `oup dns show example.com` prints, in place of all others.

The change is noticed within a few minutes of the registry having it, and
`oup dns show` then says that the domain is in use. Resolvers may ask the
old nameservers for up to two days more, so keep the records there, and
unchanged, for that long.

## Bring a new domain

A domain that nothing uses yet, or that has no DNS provider, has nowhere to
publish a TXT record. Set the two nameservers that `oup dns add` names for
this case at its registrar, then run `oup dns verify`. They are the domain's
own, so setting them is the proof.

Do not do this with a domain in use: until it is verified, nothing answers
for it.

## Bring only a subdomain

`app.example.com` can come alone, while `example.com` stays where it is.
The steps are the same, but in place of the registrar you set the
nameservers at the DNS provider of `example.com`: two NS records for `app`.

If you bring `example.com` to the same Project later, the subdomain's
records move into it by themselves when it is verified.

## Records

```sh
oup dns record add www.example.com A 203.0.113.7
oup dns record add example.com MX 10 mail.example.com
oup dns record add example.com TXT "v=spf1 include:mail.example.net ~all"
oup dns record add "*.dev.example.com" CNAME dev.example.net --ttl 600
oup dns record set www.example.com A 203.0.113.8
oup dns record delete www.example.com A
```

Name, type and value are written as `dig` prints them, with the name in
full. Quote what your shell would take apart or change: a text with spaces,
a name with `*`. A long text that `dig` prints as several quoted strings
goes in single quotes as it is. In the dashboard and in the API the name is relative to the
domain, as in `www`.

- The types are A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and `PLATFORM`, which
  points a name at this platform.
- A TTL is 60 seconds to 7 days, and 300 seconds if you name none.
- A change is at the nameservers within a minute. Resolvers that have the
  old answer keep it for its TTL.
- `oup dns export example.com` prints all records as a zone file, for a
  backup or another provider.

## Serve your Project at it

Add the hostname as a Domain and give it a Route, as with
[any Domain](/docs/domains/):

```sh
oup domain add example.com
oup route add example.com --bucket my-site
```

Its record is added by itself, for `example.com` as for `www.example.com`,
and there is no TXT record to publish. If the name has A, AAAA or CNAME
records already, they stay and keep answering. When you are ready to
replace them:

```sh
oup domain point example.com
```

CAA records limit who may issue certificates for the domain. If yours leave
out Let's Encrypt, `oup domain list` says so, since the Domain would get no
certificate. Add `0 issue "letsencrypt.org"`:

```sh
oup dns record add example.com CAA 0 issue "letsencrypt.org"
```

## DNSSEC

DNSSEC signs the answers for your domain, so that nobody can forge them on
the way. Switch it on once the domain is in use here:

```sh
oup dns dnssec on example.com
oup dns dnssec show example.com
```

The second command prints a DS record and the time from which to enter it,
two days after the nameservers changed. Enter it at the registrar then, not
before: resolvers that still ask the old nameservers would refuse their
unsigned answers. Some registrars ask for the key instead, which is printed
too. For a subdomain, the DS record goes to the DNS provider of its domain.

To switch it off, delete the DS record at the registrar first.
`oup dns dnssec off example.com` is refused while the record is there, and
until resolvers have forgotten it, about a day.

## Move a domain away

1. If DNSSEC is on, delete the DS record at the registrar, wait until
   `oup dns dnssec off` succeeds.
2. Export the records with `oup dns export example.com` and import them at
   the new provider. The name of a `PLATFORM` record is a CNAME in the file.
3. Change the nameservers at the registrar.
4. Two days later, delete the domain here:
   `oup dns delete example.com --confirm example.com`.

A Project cannot be deleted while it has domains under DNS.
