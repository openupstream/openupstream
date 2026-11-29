# Recover the control plane's Database and the key-encryption key

**Draft, written 2026-11-29: nothing here has been run from start to
end.** The steps under "Recover" are what the code and the other runbooks
say should work; each step not yet proven is marked _(not run)_. The first
run on a throwaway cluster fills them in.

This runbook is for the loss that hurts every customer at once: the control
plane's Database, or the key-encryption key that makes it readable. The
Database holds every Project's Secrets, Database passwords and Keys
(ARCHITECTURE.md, "Secrets", "Keys"). A Secret can be set again by the
customer. A Key cannot: once its material is gone, everything the customer
encrypted with it is unreadable for good.

It covers the platform Project's two Databases (the control plane's and
madAuth's). Customers' Databases are restored one by one
([restore-from-backup.md](restore-from-backup.md)); Buckets in Garage have
no backup.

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
when, and the key no more. Run locally 2026-11-29, not yet on a cluster.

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
  "Recover", starting at step 2.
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

From a password manager entry instead _(not run)_: this reads the two
lines from the terminal, so the key is in no file and not in the shell's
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
bootstrapped from its old archive. No script renders that yet; the
manifests are edited by hand.

Both Databases are created again, also when only one is lost, and to the
same target time: madAuth's holds the users that the control plane's rows
point at. Take a time shortly before the loss that both archives reach
_(not run: how to read the newest archived WAL's time of each)_.

1. **A new cluster** (whole cluster lost only). Do not run
   `install-multi-node.sh` or `install-single-node.sh` to the end: their
   last step is `platform.sh`, which would generate a new key-encryption
   key and empty Databases. Run what the script does before that line,
   then `operators.sh`, `ingress.sh`, `garage.sh` and `monitoring.sh` one
   by one (`infra/dev-cluster/README.md`) _(not run)_, without setting
   `CLUSTER_ID` to the old id: the new cluster gets a new id and with it an empty folder in the
   bucket, which the Databases' WAL archiving needs. Note the old id, the
   folder under `s3://<bucket>/` that holds the lost cluster's backups.
   Then "Put the key-encryption key back". If a copy of the Secret
   `madauth` exists, put it back the same way. The reconcile that would
   copy the backup credentials into the Project's namespace has not run
   yet, so copy them by hand _(not run)_:

   ```bash
   kubectl -n openupstream-system get secret backup-s3 -o json | jq '{apiVersion, kind, type, data, metadata: {name: .metadata.name, namespace: "project-00000000-0000-4000-8000-000000000002"}}' | kubectl apply -f -
   ```

2. **Stop what writes** (cluster stands only). Scale the control plane and
   madAuth to 0, so nothing writes rows that the restore then drops:

   ```bash
   kubectl -n project-00000000-0000-4000-8000-000000000002 scale deployment/control-plane deployment/madauth --replicas=0
   ```

   _(not run)_ What the operators do while the control plane is away, and
   what they do afterwards with objects whose rows the restore lost (a
   Database or Service created in the last seconds), is not known. Check
   before starting them again, and write it down here.

3. **Move the old archive aside** (cluster stands only). A Database
   created again under its old id would archive into its old folder, and
   Barman refuses a folder that is not empty. Delete both Clusters, the
   healthy one too (it is created again from its archive, to the same
   time as the other), then move the Project's folder _(not run)_:

   ```bash
   aws --profile openupstream-backup --endpoint-url https://nbg1.your-objectstorage.com s3 mv --recursive s3://<bucket>/<cluster id>/project-00000000-0000-4000-8000-000000000002/ s3://<bucket>/<cluster id>-lost-<date>/project-00000000-0000-4000-8000-000000000002/
   ```

   From here on `<old id>` is `<cluster id>-lost-<date>`.

4. **Render the two Databases** as the install would, from `operators/`,
   with the platform Project as `project.json`, each Database's row as
   `database.json` (`platformRows` in `sdk/src/internal.ts`) and the
   cluster's `config.json`:

   ```bash
   npx tsx scripts/render-database.ts project.json database.json config.json > database.yaml
   ```

5. **Edit each `database.yaml` by hand** _(not run)_:

   - Add a second `ObjectStore`, a copy of the rendered one, named
     `db-<database id>-origin`, with
     `destinationPath: s3://<bucket>/<old id>/project-00000000-0000-4000-8000-000000000002`.
   - In the `Cluster`, replace `spec.bootstrap` and add the source:

     ```yaml
     bootstrap:
       recovery:
         source: origin
         recoveryTarget: {targetTime: "<target time, RFC 3339 with a zone>"}
     externalClusters:
       - name: origin
         plugin:
           name: barman-cloud.cloudnative-pg.io
           parameters:
             barmanObjectName: db-<database id>-origin
             serverName: db-<database id>
     ```

     The same target time in both files. Without `recoveryTarget` each
     restore replays its whole archive, and the two Databases end at
     different times.

6. **Apply and wait**, as in `restore-from-backup.md`, with the operators'
   field manager so the Databases operator can take the objects over:

   ```bash
   kubectl apply --server-side --field-manager=openupstream-operators -f database.yaml
   ```

   ```bash
   kubectl -n project-00000000-0000-4000-8000-000000000002 wait cluster/db-00000000-0000-4000-8000-000000000003 cluster/db-00000000-0000-4000-8000-000000000004 --for=condition=Ready --timeout=30m
   ```

7. **Start the platform.** On a new cluster run `platform.sh`: its
   reconcile finds the two Clusters and leaves their data, and it finds
   `secrets-kek` and generates none _(not run: that the reconcile accepts a
   Cluster born from a recovery under a fixed id, and that the `app`
   user's password in the restored data matches the Secret
   `db-…000003-app` the control plane reads)_. On a standing cluster scale
   the two Deployments back to what they had (2, or 1 on a single node).

## Check

- The control plane starts and its log shows no decryption error.
- `kubectl -n project-00000000-0000-4000-8000-000000000002 get secret secrets-kek -o jsonpath='{.data.SECRETS_KEK_ID}' | base64 -d`
  prints the id that the wrapped data keys name
  (`select distinct kek_id from project_data_keys` in the control plane's
  Database) _(not run: check the table and column name)_.
- A Secret set before the loss reaches a container with its old value.
- **A ciphertext made before the loss decrypts**: the demo app `keys`, or
  any Service with a `decrypt` grant. This is the check that the Keys
  survived; do not skip it.
- `ContinuousArchiving` is `True` on both Clusters, and their WAL lands
  under the cluster's own id, not under `<old id>`.
- Sign-in works, and an API key from before the loss is accepted.

Afterwards: remove the two `-origin` ObjectStores once a base backup of
each recovered Database exists, and keep the `<old id>` folder for the
backup retention window.

## Not covered yet

- A script that renders the recovery manifests (steps 4 and 5).
- Writes of the last seconds before the loss (Open question 39).
- The backups are in one bucket at one provider (Open question 40).
- Rotating the key-encryption key: the data keys record their key's id so
  it can be done, but nothing does it yet (planned runbook
  `rotate-secrets`).
