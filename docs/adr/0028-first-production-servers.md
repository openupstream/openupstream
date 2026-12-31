# ADR-0028: The first production servers are VPSs

Date: 2026-12-31
Status: accepted; amends ADR-0002 (the providers and places of the three
Sites; three Sites at three providers stay)

## Context

ADR-0002 places production on two dedicated servers with 64 GB (Hetzner
Falkenstein, OVHcloud Limburg) and a VM at netcup, about €150–165 a month,
from when the first customer arrives (decision 33). The OVHcloud server
waited for stock in Limburg without a date (decision 119). What has to run
first is ProjectMatch and perhaps one small customer.

Measured on the Incus dev cluster in December 2026 with the platform and
ProjectMatch on it: the pods of the two compute nodes request 6.0 and
6.5 GiB, and ProjectMatch's scraper takes another 3 GiB and 2 CPUs for about
a minute every hour. Two nodes with 16 GB carry that, with room for a small
customer, not for many.

The platform's images and the pinned gVisor are x86_64 only, which rules out
the cheaper ARM offers.

## Decision

Production starts on three VPSs, still one Site per provider, all in
Germany, with 1-month terms:

| Site id | Server | Role |
| --- | --- | --- |
| `site-1` | netcup VPS 2000 G12.5 (x86), Nuremberg: 8 vCPU, 16 GB, 256 GB SSD | compute Site, default Home site |
| `site-2` | IP-Projects Linux SSD vServer L G2, Frankfurt: 8 shared vCPU, 16 GB, 160 GB SSD | compute Site |
| `site-3` | Hetzner Cloud cx23, Falkenstein: 2 vCPU, 4 GB, 40 GB | quorum only: etcd, Garage zone, one of three Lokis |

- **Neutral Site ids.** A Site id is permanent (ADR-0007) and these
  providers are not: a Site moves to a dedicated server by adding the new
  node to it and taking the old one out. The place is the Site's
  description, which can change (ADR-0009).
- **Two unformatted partitions on each compute server**, since a VPS has one
  virtual disk: about 60 GB for the volume group `openupstream`, 4 GB for
  encrypted swap, the rest for the system, images and Garage. The
  provider's storage has the redundancy that decision 118's RAID 1 gives a
  dedicated server.
- **Dedicated servers come back** when the compute nodes' requests stay
  above about 12 GiB, or a customer needs a Database larger than what is
  left. Decision 1's reasoning on the price of memory holds from there.

## Consequences

- Any one provider can still fail without stopping writes.
- vCPUs are shared: CPU guarantees (decision 151) hold between our pods, not
  against the provider's other customers. `steal` in node-exporter shows it.
- A compute Site is now in Nuremberg, where the backup bucket is. Until
  the bucket is elsewhere, one event in Nuremberg could take a
  Database's instance and its backups, though not the other instance in
  Frankfurt (ARCHITECTURE.md, Open question 55).
- netcup throttles a server to 200 Mbit/s once it averages more than 2 TB in
  24 hours.
- Not checked yet: the round-trip time Nuremberg–Frankfurt, which
  `setup-nodes.sh` prints and warns about above 10 ms; whether IP-Projects
  signs a data processing agreement (Art. 28 GDPR) and allows hosting
  others' applications. Its [data protection page](https://www.ip-projects.de/de/company/data-protection)
  covers its website only and names no such agreement. Without one, no
  customer's data may go there. Falkenstein's stock: if there is none, the
  third server goes to Nuremberg, and then a failure of that city takes two
  of three votes.
- The subprocessors become netcup, IP-Projects and Hetzner. The website, its
  docs and README.md still name Falkenstein and Limburg: they change when
  the servers run, before the first customer.
- Rejected: waiting for dedicated servers (four times the price before any
  revenue, and no stock); all three at Hetzner Cloud (one provider holds
  every vote); Leaseweb, Alwyzon, FREAKHOSTING and AVORO, looked at the same
  week.
