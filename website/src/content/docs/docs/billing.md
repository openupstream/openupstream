---
title: Usage and billing
description: The billed units (memory, CPU, storage, egress, and a Function's requests and CPU time), what each Resource is billed for, and how to see what a Project uses now.
---

:::note
The hosted service does not invoice yet, and unit prices are not published.
This page describes how usage is counted.
:::

## Units

| Unit | What is counted |
| --- | --- |
| Memory, in GB-hours | The memory you configured, for as long as the Resource exists or runs. A Postgres server's memory has its own price, one for production and one for development servers; it includes the standby and the CPU. |
| CPU, in CPU-hours | The CPU you configured for a Service or Job, for as long as its containers run. Its CPU burst sets how far a container may use idle cores of its server beyond that: not at all, up to twice or up to four times it. Each choice has its own price per CPU-hour; what a container uses beyond its CPU is not counted. |
| Storage, in GB-hours | A Postgres server's configured storage, at its own price for production and for development servers (the standby's copy and the backups included); what a Bucket holds. |
| Egress, in GB | Bytes sent to the internet in HTTP responses, for your Domains and Buckets. |
| Function requests, in millions | Every request a Function answers, whatever its outcome: an answer, a failure, a used-up CPU budget or a timeout. |
| Function CPU time, in millions of ms | The milliseconds a Function's code runs, counted in 1 ms ticks; waiting on the network costs at most one tick per wait. Its memory and wall time are included. |

A GB is 2^30 bytes.

## Per Resource

| Resource | Billed by |
| --- | --- |
| Database | through its Postgres server: memory (its CPU included), storage, each at the price of its tier |
| Bucket | storage, egress |
| Static site | through its Bucket |
| Service | memory, CPU, egress |
| Job | memory and CPU for the time its Runs take |
| Front Function | requests, CPU time, egress (its responses, as for any Route) |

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
