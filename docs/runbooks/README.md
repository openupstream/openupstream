Operational runbooks. Each one is written the first time the procedure is done
for real, or before as a draft marked as such, which the first run fills in.

- [failover-test.md](failover-test.md): switch a whole compute Site off, check
  that writes continue, then fail back.
- [restore-from-backup.md](restore-from-backup.md): restore a Database to a
  point in time from Hetzner Object Storage.
- [node-maintenance.md](node-maintenance.md): take one node out for a k3s
  upgrade, operating system updates or a repair, and back, without
  downtime for customers (first run 2026-11-28, without the update
  itself).
- [recover-control-plane.md](recover-control-plane.md): save the
  key-encryption key outside the cluster, and get the control plane's
  Database and that key back after losing them (first run 2026-11-29,
  a whole single-node cluster lost).

Planned: bootstrap, add-node, rotate-secrets.
