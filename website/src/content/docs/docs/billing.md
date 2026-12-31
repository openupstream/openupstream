---
title: Usage and billing
description: The billed units (memory, CPU, storage, egress, a Function's requests and CPU time, and e-mail recipients), their prices, what a production app costs, what each Resource is billed for, and how to see what a Project uses now.
---

:::note
The hosted service does not invoice yet. The prices below are what it
will charge once it does.
:::

## Units

| Unit | What is counted |
| --- | --- |
| Memory, in GB-hours | The memory you configured, for as long as the Resource exists or runs. A Postgres server's memory has its own price, one for production and one for development servers; it includes the standby and the CPU. |
| CPU, in CPU-hours | The CPU you configured for a Service or Job, for as long as its containers run. Its CPU burst sets how far a container may use idle cores of its server beyond that: not at all, up to twice or up to four times it. Each choice has its own price per CPU-hour; what a container uses beyond its CPU is not counted. |
| Storage, in GB-hours | A Postgres server's configured storage, at its own price for production and for development servers (the standby's copy and the backups included); what a Bucket holds. |
| Egress, in GB | Bytes sent to the internet in HTTP responses, for your Domains and Buckets, and in the e-mails you send: an e-mail's size, attachments included, times its recipients. |
| Function requests, in millions | Every request a Function answers, whatever its outcome: an answer, a failure, a used-up CPU budget or a timeout. |
| Function CPU time, in millions of ms | The milliseconds a Function's code runs, counted in 1 ms ticks; waiting on the network costs at most one tick per wait. Its memory and wall time are included. |
| Mail recipients, in thousands | Each recipient the platform accepts an e-mail for, also one whose server then turns it away. One e-mail to three people counts three. Not counted: recipients left out because they are on your Suppression list, and e-mails refused, for example over the send limit. |

A GB is 2^30 bytes. [DNS](/docs/dns/) costs nothing.

## Prices

Usage is billed by the hour. The monthly figures assume 730 hours, the
average month; a month of 31 days has 744. Prices are net. VAT is added
as your country's law requires; the right-hand column shows the price
with German VAT (19%).

| Unit | Net | With 19% VAT |
| --- | --- | --- |
| Postgres memory, production server | €0.030 per GB-hour (€21.90 per GB-month) | €0.0357 (€26.06) |
| Postgres storage, production server | €0.20 per GB-month | €0.238 |
| Postgres memory, development server | €0.010 per GB-hour (€7.30 per GB-month) | €0.0119 (€8.69) |
| Postgres storage, development server | €0.03 per GB-month | €0.0357 |
| Memory of Services and Jobs | €0.010 per GB-hour (€7.30 per GB-month) | €0.0119 (€8.69) |
| CPU, burst 1× | €0.010 per CPU-hour (€7.30 per CPU-month) | €0.0119 (€8.69) |
| CPU, burst 2× (the default) | €0.012 per CPU-hour (€8.76 per CPU-month) | €0.0143 (€10.42) |
| CPU, burst 4× | €0.020 per CPU-hour (€14.60 per CPU-month) | €0.0238 (€17.37) |
| Bucket storage | €0.020 per GB-month | €0.0238 |
| Egress | €0.010 per GB | €0.0119 |
| Function requests | €0.20 per million | €0.238 |
| Function CPU time | €0.02 per million ms | €0.0238 |
| Mail (not available yet) | €0.25 per 1,000 recipients | €0.2975 |

Sending e-mail from your own domain is planned and not there yet; this
is what it will cost. 10,000 e-mails of 50 KB to one recipient each come
to €2.50 net, and less than a cent for their 0.5 GB of egress.

A production server's price includes its standby in a second Site, the
CPU that comes with its memory (a quarter core per GB guaranteed on each
instance, with no CPU limit, so it also uses idle cores; see
[CPU](/docs/concepts/#cpu)) and 14 days of point-in-time restore.

## Example: a production app

A web app with one Service, a production Database and a Bucket, at the
default sizes, over a month of 730 hours:

| Resource | Size | Net per month |
| --- | --- | --- |
| Postgres server, production | 256 MB memory | €5.48 |
| | 1 GB storage | €0.20 |
| Service, one replica | 256 MB memory | €1.83 |
| | 250 millicores CPU, burst 2× | €2.19 |
| Bucket | 1 GB stored | €0.02 |
| | 10 GB egress | €0.10 |
| **Total** | | **€9.81 net, €11.67 with 19% VAT** |

Each line is rounded to the cent; the total is not.

The Database survives the loss of a Site: its standby takes over. A
single replica restarts in the other Site when its own fails, so the app
is down meanwhile; with `--replicas 2` it runs in both Sites, for €4.02
net (€4.78 with VAT) more a month.

## Per Resource

| Resource | Billed by |
| --- | --- |
| Database | through its Postgres server: memory (its CPU included), storage, each at the price of its tier |
| Bucket | storage, egress |
| Static site | through its Bucket |
| Service | memory, CPU, egress |
| Job | memory and CPU for the time its Runs take |
| Front Function | requests, CPU time, egress (its responses, as for any Route) |
| Mail domain | recipients, egress |

Not billed:

- the copies in other Sites: a production server's standby, the three
  copies of an object and the backups are in the unit price
- traffic inside the platform, such as a Service talking to its Database
- connections a Service opens to the internet, and what a Function
  fetches from its origins or the internet
- Projects, Domains, Routes, Secrets and certificates

A month whose usage comes to less than €1 net in all is not charged and
gets no invoice, so an Account with only a small static site pays
nothing. From €1 the whole amount is charged.

## What a Project uses now

The dashboard's Project page shows every Resource with what it uses now
of what it was given, and its instances. `oup usage` prints the same as a
table:

- CPU (the average of the last two minutes) and memory of each Postgres
  server, Service and Job, and the storage of each Postgres server and
  Bucket
- each Function's requests and CPU time over the last hour
- below each Postgres server, its Databases with their own size, its
  write-ahead log (WAL) and the rest of its storage
- with `--instances`, every running copy below its Resource, with its
  Site, its state and how often it restarted

`--json` prints what the API answers. The API has it as
`GET /v1/projects/{id}/usage`, `getUsage` in the
[SDK](/docs/reference/sdk/). It is the use right now, not what is billed.

## Paying

An Account needs a payment method before its first Resource: a card,
PayPal or SEPA Direct Debit. Usage is invoiced once a month, one invoice
per Account, broken down per Project.
