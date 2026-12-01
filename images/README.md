# images

Dockerfiles for the images openupstream builds itself. Everything else
(Traefik, CloudNativePG and its Postgres images, Garage, cert-manager) is
used from upstream: Postgres runs CloudNativePG's `standard` image of each
major, which has pgvector (decision 216).

- `pgbouncer/` — connection pooler per database.

Images are published to `ghcr.io/openupstream/<name>`.
