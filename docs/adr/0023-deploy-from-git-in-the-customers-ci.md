# ADR-0023: Deploy from a Git repository in the customer's CI

Date: 2026-12-01
Status: accepted

## Context

Every platform openupstream is compared with deploys from a Git
repository. Render, Railway, Heroku and Koyeb connect to GitHub through an
app of theirs, build on their own machines (BuildKit for a Dockerfile, or
buildpacks, Nixpacks or Railpack without one) and push to a registry they
run ([Render: Docker](https://render.com/docs/docker),
[native runtimes](https://render.com/docs/native-runtimes)). Fly.io builds
on a remote builder per organization, also from a GitHub Actions workflow
that runs `flyctl deploy` with a token in a secret
([Fly.io: continuous deployment with GitHub Actions](https://fly.io/docs/launch/continuous-deployment-with-github-actions/)).
Google Cloud Run builds with Cloud Build (`gcloud run deploy --source`).
Kamal builds on the developer's machine or in CI and pushes to any
registry. openupstream only runs an image someone else built and pushed
(decision 15: no registry of our own, no builds from source), so a
newcomer has to write a CI workflow that builds, pushes and deploys before
their first deploy.

Building on the platform would mean, before anything is deployed:

- running customers' builds, which execute their code with what a
  Dockerfile's `RUN` needs, on shared nodes: BuildKit wants user
  namespaces or privileges that gVisor (decision 11) restricts, and a
  build pulls whatever the Dockerfile names;
- a registry of ours (on Garage, so in three Sites), with access per
  Project, garbage collection, metering and a price per GB;
- a GitHub App and webhooks, and the same for GitLab, with their
  installation tokens stored;
- build minutes metered and billed, build caches stored, build logs kept.

Each is a product to operate. None is needed for the gap the comparison
shows: deploying a commit without writing the workflow by hand.

## Decision

The image is built where the code is, in the customer's CI, and
openupstream publishes what does it there:

- **A GitHub Action**, `openupstream/openupstream/actions/deploy`, in this
  repository and versioned by its commit SHA. It builds the repository's
  Dockerfile with BuildKit (`docker/build-push-action`), pushes the image
  to a registry of the customer's, by default
  `ghcr.io/<owner>/<repository>` (lowercased) with the workflow's own
  `GITHUB_TOKEN`, tags it with the commit SHA and labels it with its
  source and revision, then deploys `<repository>:<sha>@<digest>` to the
  Services and Jobs it names through `oup`. The control plane resolves
  that reference to the same digest (decision 15), so what runs is
  exactly what was built, whatever later happens to the tag.
- **Configuration stays out of CI.** The action only changes the image. A
  Service or Job is created and configured once with `oup` or the
  dashboard (port, size, Secrets, Databases, pre-deploy Job), and the
  action refuses a name that does not exist before it builds, so a
  misspelt name neither creates a Job running the image's default command
  nor costs a build.
- **Jobs first, then Services**, each one waited for, stopping at the
  first that fails: a Service's pre-deploy Job (decision 173) then runs
  the new image, which is the order `oup` asks for.
- **Without Services and Jobs it only builds and pushes**, and gives the
  pinned image as its output, for a workflow that deploys it to several
  Projects in later jobs.
- **Pull credentials are the customer's choice**: a public package needs
  none; a private one needs a long-lived read-only token the platform
  stores (decision 15), passed as `pull-username` and `pull-password`. The
  `GITHUB_TOKEN` cannot be that token: it expires with the run, and the
  platform pulls again on every restart and move to another Site. GHCR
  takes a classic personal access token with `read:packages` for that.
- **It authenticates with an Account token** (decision 144) in a secret,
  `OUP_API_KEY`, until the OIDC trust rules of decision 145 are built;
  then the action exchanges the run's ID token and stores no secret.
  (Built since: decision 234, [ADR-0024](0024-trust-rules-for-ci.md), the
  action's `token-id`.)
- **It installs `@openupstream/cli` at a version pinned in the action**,
  from npm with provenance (decision 80); the action's own dependencies
  are pinned by SHA and updated by Dependabot.
- **GitLab CI and other systems** get a documented job of the same steps
  (build, push, `oup service deploy --image <ref>@<digest>`), not a
  template of ours yet.
- **Dockerfile only.** A repository without one is not built; buildpacks
  or Railpack in the action are a later option (Open question 49).

## Consequences

- Nothing new runs on the platform: no customer code executes at build
  time on our nodes, no registry, no build minutes to bill. Decision 15
  stands; this records how its "build from source" alternative is met
  instead.
- The customer needs a registry. GHCR comes with every GitHub repository
  and the action uses it with no setup beyond `packages: write`; a private
  package still needs a token for pulls, which is the one manual step left
  and what a platform builder with its own registry would remove.
- Builds use the customer's CI minutes, not ours, and are as fast as
  their runners and the GitHub Actions cache make them.
- A push that starts two runs can deploy them out of order. The
  documented workflow uses a `concurrency` group per Project, which the
  action cannot set for its caller.
- The action is used from this repository's path, not from the GitHub
  Marketplace, which lists only actions at the root of a repository of
  their own. Moving it there later is a new repository and a changed
  `uses:` line for every customer.
- Undoing it costs nothing: it is a client of the public API, like `oup`.
  A platform builder can be added later next to it (Open question 49).
