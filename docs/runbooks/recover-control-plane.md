# Recover the control plane's Database and the key-encryption key

**Run once, 2026-11-29, for a whole cluster lost**: a single-node dev
cluster on a Hetzner VM was deleted and a new VM recovered from the
backups and a saved key, in about 20 minutes including one failed attempt.
A Secret kept its value and two ciphertexts made before the loss, one per
version of a rotated Key, decrypted afterwards. Not run: a cluster that
stands with its platform Databases lost (steps 2 and 3) and the encrypted
file as the key's copy. Steps not proven are marked _(not run)_.

**Customers' servers, run 2026-12-08** on a three-node Hetzner cluster,
for one production server (PostgreSQL 18, two instances): its Cluster,
volumes and ObjectStore were deleted and it was created again under a
second cluster id from the first one's folder, ready after 49 s and
59 s in two rounds, with every row whose WAL segment had been archived,
then archived and took a base backup in the new folder. The manifests
came from `render-database.ts --recover-from-cluster`, the functions the
operator renders with.

**The whole path, run 2026-12-09**, in the multi-node layout: a
three-node Hetzner cluster with a
customer's Project (one production server with two instances and one
development server, both PostgreSQL 18 in the per-Database layout,
their rows written with SQL, not through the API) was deleted with its
volumes, and a new one recovered with "Recover" below. The platform's
two Databases were Ready after 91 s. The production server's Cluster
appeared 131 s after `platform.sh` started and was ready 65 s later,
with all 1500 rows, 500 of them written after its base backup, and its
owner signed in through the Pooler with the new password. The
development server started empty. Within a minute all four rows named
the new cluster, and the server had a base backup in the new folder.
`platform.sh` stopped at its last steps on that cluster, as the install
before the loss had: the function runner's second pod did not fit the
nodes' memory. The control plane and the operators were running by
then.

This runbook is for the loss that hurts every customer at once: the control
plane's Database, or the key-encryption key that makes it readable. The
Database holds every Project's Secrets, Database passwords and Keys
(ARCHITECTURE.md, "Secrets", "Keys"). A Secret can be set again by the
customer. A Key cannot: once its material is gone, everything the customer
encrypted with it is unreadable for good.

It covers the platform Project's two Databases (the control plane's and
madAuth's). Customers' servers then come back by themselves from their
own backups ("Customers' servers" below, decision 235); Buckets in Garage
have no backup.

## What a recovery needs from outside the cluster

| What | Where it is | Without it |
| --- | --- | --- |
| The backups of the platform Project's Databases | Hetzner Object Storage NBG1, `s3://<bucket>/<cluster id>/project-00000000-0000-4000-8000-000000000002/` | nothing to restore |
| The backup bucket's credentials | the AWS CLI profile `openupstream-backup` on the maintainer's machine (docs/self-hosting.md, section 4) | the backups cannot be read |
| The cluster id | the ConfigMap `openupstream-system/cluster-layout`, and the name of the folder in the bucket | found again by listing the bucket |
| **The key-encryption key** | only the Kubernetes Secret `secrets-kek` in the platform Project's namespace, until it is saved as below | **the restored Database cannot be read: every Secret and every Key of every customer is lost** |
| madAuth's signing key and webhook secret | only the Kubernetes Secret `madauth` in the same namespace | every user signs in again, API keys keep working _(not run)_ |

The key-encryption key is 32 random bytes, generated once by
`infra/dev-cluster/platform.sh`. It wraps each Project's data key, and a
data key encrypts that Project's values. That is what makes a stolen backup
of the Database worthless, and it makes our own backup just as worthless
without the key. It is in no backup, by design: a copy next to the backups
would undo the protection.

## Save the key-encryption key

Once per cluster, right after the install, and again after the key is
rotated. Two ways; one is enough, both is better.

**In the dashboard** (decision 180). An admin (madAuth's role `admin`)
sees "To do: save the key-encryption key" on every page until one admin
has done it. On the Platform page the task shows the key and its SHA-256:
save both as one entry in a password manager, the key as the two lines the
Copy button gives (`SECRETS_KEK_ID=…` and `SECRETS_KEK=…`), then enter the
SHA-256 to confirm. From then on the dashboard shows who saved the key and
when, and the key no more, also after a recovery.

**As an encrypted file**, for a copy outside the password manager. The
maintainer runs this, since it handles a secret. Needs `age`
(`brew install age`), `jq` and the cluster's `KUBECONFIG`. The commands
below name the copy after the cluster's id:

```bash
CLUSTER_ID=$(kubectl -n openupstream-system get configmap cluster-layout -o jsonpath='{.data.clusterId}')
```

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 get secret secrets-kek -o json | jq '.data | map_values(@base64d)' | age -p -o ~/secrets-kek-$CLUSTER_ID.age && chmod 600 ~/secrets-kek-$CLUSTER_ID.age
```

`age` asks for a passphrase. The file holds `SECRETS_KEK_ID` and
`SECRETS_KEK` and is useless without the passphrase.

- Keep the passphrase in a password manager, never next to the file.
- Keep the file in two places that are neither this cluster nor the backup
  bucket's provider, e.g. another provider's storage and a USB stick.
- A second person should be able to reach both. With one holder, the
  installation depends on that person.

Check that the copy opens; this prints only the key's id:

```bash
age -d ~/secrets-kek-$CLUSTER_ID.age | jq -r .SECRETS_KEK_ID
```

### Check the copy against the cluster

Monthly, and before any planned work on the cluster. Both commands print a
SHA-256 of the key, not the key; the two must be equal.

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 get secret secrets-kek -o jsonpath='{.data.SECRETS_KEK}' | base64 -d | shasum -a 256
```

```bash
age -d ~/secrets-kek-$CLUSTER_ID.age | jq -j .SECRETS_KEK | shasum -a 256
```

It is the SHA-256 the dashboard's task showed: compare it with the one in
the password manager entry too.

## Which case

- **One instance or one Site is lost.** Nothing to recover: the standby in
  the other compute Site takes over ([failover-test.md](failover-test.md)).
- **Only `secrets-kek` is lost** (deleted by mistake, the Databases are
  fine): "Put the key-encryption key back", then restart the control plane.
- **Both instances of a platform Database are lost, the cluster stands**:
  "Recover", starting at step 2 _(not run)_.
- **The whole cluster is lost**: "Recover", from step 1.

What is lost in the last two cases: the writes of the last seconds before
the loss, which had reached neither the standby nor the archive
(replication and archiving are asynchronous, decision 4). A Key created or
rotated in those seconds is gone, with what it encrypted.

## Put the key-encryption key back

Before the control plane starts. `platform.sh` generates a new key only when
the Secret is missing, so putting the old one back first is what keeps the
install from making a key that reads nothing. On a new cluster set
`CLUSTER_ID` by hand to the lost cluster's id, which the copy is named
after.

```bash
kubectl create namespace project-00000000-0000-4000-8000-000000000002 --dry-run=client -o yaml | kubectl apply -f -
```

```bash
age -d ~/secrets-kek-$CLUSTER_ID.age | jq '{apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: {name: "secrets-kek", namespace: "project-00000000-0000-4000-8000-000000000002"}, stringData: .}' | kubectl apply -f -
```

From a password manager entry instead (run in the drill, with the entry
the dashboard's task gave): this reads the two lines from the terminal, so the key is in no file and not in the shell's
history. Paste them, then press Ctrl-D.

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 create secret generic secrets-kek --from-env-file=/dev/stdin
```

Then compare the checksums as above.

## Recover

The platform Project's Databases have fixed ids
(`db-00000000-0000-4000-8000-000000000003` the control plane's,
`…000004` madAuth's), and the control plane's manifest names the first.
`restore-from-backup.md` and `render-database.ts --restore-from` make a
Database with a new id and refuse to restore one into its own id, so they
do not fit here. Instead each Database is created again under its own id,
bootstrapped from its folder under the lost cluster's id:
`operators/scripts/render-platform-recovery.ts` renders that.

Both Databases are created again, also when only one is lost: madAuth's
holds the users that the control plane's rows point at.

1. **A new cluster** (whole cluster lost only). Set up the nodes as
   before, with the same Site ids: the platform's rows name them as Home
   sites (`SITE=…` for `k3s-single-node.sh`). Do not run
   `install-multi-node.sh` or `install-single-node.sh`: their last step is
   `platform.sh`, which would generate a new key-encryption key and empty
   Databases. Run what they do before it, from `infra/dev-cluster`, with
   `KUBECONFIG` and the domains set as for the install, and without
   `CLUSTER_ID`: the new cluster gets a new id and with it an empty folder
   in the bucket, which the Databases' WAL archiving needs.

   ```bash
   bash -c 'set -euo pipefail; source ./lib.sh; check_sites single-node; record_layout single-node'
   ```

   (`multi-node` for that layout), then `./operators.sh`, `./ingress.sh`,
   `./garage.sh` and `./monitoring.sh`. Note the lost cluster's id, the
   folder under `s3://<bucket>/` that holds its backups.

   Then "Put the key-encryption key back". If a copy of the Secret
   `madauth` exists, put it back the same way (done on 2026-12-09; that
   sessions survive it was not checked); without it
   `platform.sh` generates a new one and every user signs in again.
   The reconcile that would copy the backup credentials into the
   Project's namespace has not run yet, so copy them by hand:

   ```bash
   kubectl -n openupstream-system get secret backup-s3 -o json | jq '{apiVersion, kind, type, data, metadata: {name: .metadata.name, namespace: "project-00000000-0000-4000-8000-000000000002"}}' | kubectl apply -f -
   ```

2. **Stop what writes** (cluster stands only, _not run_). Scale the
   control plane and madAuth to 0, so nothing writes rows that the restore
   then drops:

   ```bash
   kubectl -n project-00000000-0000-4000-8000-000000000002 scale deployment/control-plane deployment/madauth --replicas=0
   ```

3. **Move the old archive aside** (cluster stands only, _not run_). A
   Database created again under its old id would archive into its old
   folder, and Barman refuses a folder that is not empty. Delete both
   Clusters, the healthy one too, then move the Project's folder:

   ```bash
   aws --profile openupstream-backup --endpoint-url https://nbg1.your-objectstorage.com s3 mv --recursive s3://<bucket>/<cluster id>/project-00000000-0000-4000-8000-000000000002/ s3://<bucket>/<cluster id>-lost-<date>/project-00000000-0000-4000-8000-000000000002/
   ```

   From here on the lost cluster's id is `<cluster id>-lost-<date>`.

4. **Render the two Databases.** The cluster's Database settings, from
   `infra/dev-cluster`:

   ```bash
   bash -c 'source ./lib.sh; load_layout; database_config' > config.json
   ```

   Then from `operators/`, with the default Site's id and the lost
   cluster's id:

   ```bash
   npx tsx scripts/render-platform-recovery.ts config.json --home-site <site id> --from-cluster <lost cluster id> > recovery.yaml
   ```

   Add `--billing` on an installation with a billing service
   (`BILLING_CALLERS` set), whose Database is the platform Project's
   third _(not run)_; wait for its Cluster too in step 5.

   That replays each archive to its end, which is what a recovery after a
   loss wants. `--target-time <RFC 3339 with a zone>` stops earlier, to go
   back before data was damaged. Postgres refuses a target later than the
   last transaction in the archive ("recovery ended before configured
   recovery target was reached"): in the drill a target 7 seconds after it
   left both Clusters "unrecoverable". After a failed attempt, delete both
   Clusters and apply again.

5. **Apply and wait**, with the operators' field manager so the Databases
   operator can take the objects over:

   ```bash
   kubectl apply --server-side --field-manager=openupstream-operators -f recovery.yaml
   ```

   ```bash
   kubectl -n project-00000000-0000-4000-8000-000000000002 wait cluster/db-00000000-0000-4000-8000-000000000003 cluster/db-00000000-0000-4000-8000-000000000004 --for=condition=Ready --timeout=30m
   ```

   Two small Databases were Ready after 39 seconds.

6. **Start the platform.** On a new cluster run `platform.sh` with the
   settings of the install: its reconcile takes the two Clusters over and
   leaves their data, it finds `secrets-kek` and generates none, and the
   control plane connects with the `app` password the restored data holds.
   On a standing cluster scale the two Deployments back to what they had
   (2, or 1 on a single node) _(not run)_.

## What comes back, and what does not

- From the control plane's Database: Accounts, Projects, Secrets, Keys
  with all their versions, grants, the Keys' call records, Account tokens
  (one from before the loss was accepted), and that the key-encryption key
  was saved.
- From madAuth's Database: the users and their passwords. Without the
  Secret `madauth` their sessions end and they sign in again.
- The operators create every Project's Services, Jobs and Secrets again
  from the rows, within a minute or two.
- Customers' production servers, each under its id with its data up to
  the end of its archive ("Customers' servers" below). A development
  server has no backups and comes back empty.
- Buckets in Garage have no backup and are gone.

## Customers' servers

Nothing to run (decision 235). Each server's row names the cluster whose
folder holds its archive; the restored rows name the lost cluster, so the
Databases operator creates every production server again under its id
from `s3://<bucket>/<lost cluster id>/project-<id>/db-<id>/`, replayed to
its end, as soon as the control plane answers in step 6 (about two
minutes after `platform.sh` started in the drill, and ready a minute
later). Writes whose
WAL segment was not archived yet are lost: up to 5 minutes on a quiet
server (CloudNativePG's `archive_timeout`), less on a busy one. In the
drill's first round 500 rows written seconds before the loss were gone;
in the second, with their segment archived, all came back. A server
archives into the new cluster's folder from then on, and its first base
backup there starts right away. Its Services start at once and cannot
connect until it is ready.

Watch them come back; a recovering Cluster has an ObjectStore
`db-<id>-origin` next to it:

```bash
kubectl get clusters.postgresql.cnpg.io -A
```

```bash
kubectl -n project-00000000-0000-4000-8000-000000000002 logs deploy/control-plane | grep 'server recovered from a lost cluster'
```

A development server is logged as `development server started empty
after a cluster loss` instead.

- **A server that does not become ready** has no usable base backup in
  the lost folder (created shortly before the loss, or its backups
  failed): its recovery pod fails again and again
  (`kubectl -n project-<id> get pods`, the `-full-recovery` pod's log),
  and after about a minute the Cluster's phase reads "Cluster is
  unrecoverable and needs manual intervention" (seen in the drill with
  an empty folder).
  It is never replaced by an empty server by itself. Tell the customer
  first; then, to start it empty, clear the cluster on its row and
  delete the Cluster, which the operator creates again without the
  recovery:

  ```bash
  kubectl -n project-00000000-0000-4000-8000-000000000002 exec -it "$(kubectl -n project-00000000-0000-4000-8000-000000000002 get pods -l cnpg.io/cluster=db-00000000-0000-4000-8000-000000000003,cnpg.io/instanceRole=primary -o name)" -c postgres -- psql app -c "update postgres_servers set archive_cluster_id = null where id = '<server id>'"
  ```

  ```bash
  kubectl -n project-<project id> delete cluster db-<server id>
  ```

- **By hand**, for one server, or to stop at a time before data was
  damaged: `operators/scripts/render-database.ts project.json
  database.json config.json --recover-from-cluster <lost cluster id>
  [--target-time <RFC 3339 with a zone>]`, applied as in step 5, before
  the operator creates the Cluster.
- **A cluster lost again before a recovered server's first base backup
  in it** (minutes after the recovery): the row names that cluster, whose
  folder has no base backup, so the server does not become ready, while
  the folder of the cluster before it still holds its data up to the
  first loss. Recover it by hand from that folder, as above.
- **Rows from before decision 235** name no cluster until the cleanup
  pass has seen their server ready once. A backup of the rows from
  before that recovers those servers empty, as it did before.
- Afterwards: remove the `-origin` ObjectStores once each recovered
  server has a base backup of its own
  (`kubectl get objectstores.barmancloud.cnpg.io -A`), and delete the
  lost cluster's folder from the bucket after the backup retention
  window: nothing else deletes it.
- Not possible after the loss: a restore through the API to a time
  before it, or of a server deleted before it. Those archives are in the
  lost cluster's folder; `render-database.ts --recover-from-cluster`
  with `--target-time` reaches them by hand for a server that still has
  its row.

## Check

All of these held in the drill.

- The control plane starts and its log shows no decryption error.
- `kubectl -n project-00000000-0000-4000-8000-000000000002 get secret secrets-kek -o jsonpath='{.data.SECRETS_KEK_ID}' | base64 -d`
  prints the id that the wrapped data keys name
  (`select distinct kek_id from project_data_keys` in the control plane's
  Database).
- A Secret set before the loss reaches a container with its old value.
- **A ciphertext made before the loss decrypts**: the demo app `keys`, or
  any Service or Job with a `decrypt` grant. This is the check that the
  Keys survived; do not skip it.
- `ContinuousArchiving` is `True` on both Clusters, and their base backups
  and WAL land under the cluster's own id, not under the lost one's.
- Sign-in works with a password from before the loss, and an Account token
  from before the loss is accepted.

Afterwards _(not run)_: remove the two `-origin` ObjectStores once a base
backup of each recovered Database exists, and keep the lost cluster's
folder for the backup retention window.

## Not covered yet

- A switch of the install scripts that stops before `platform.sh`, in
  place of the `bash -c` line in step 1.
- A cluster that stands with its platform Databases lost (steps 2 and 3),
  and what the operators do meanwhile.
- Writes of the last seconds before the loss (Open question 39).
- The backups are in one bucket at one provider (Open question 40).
- Rotating the key-encryption key: the data keys record their key's id so
  it can be done, but nothing does it yet (planned runbook
  `rotate-secrets`).
