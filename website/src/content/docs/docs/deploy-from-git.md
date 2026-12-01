---
title: Deploy from Git
description: Build your repository's Dockerfile and deploy every push to your Services and Jobs, with the openupstream GitHub Action or a GitLab CI job.
---

openupstream runs images; it does not build them. The image is built where
your code is, in your own CI, and deployed from there: on GitHub with our
GitHub Action, elsewhere with three commands. Each push to your branch
then builds the image, pushes it to your registry, tagged with the commit,
and deploys exactly that image to your Services and Jobs.

## GitHub Actions

### 1. Create the Service once

The action changes only the image. Create each Service and Job it deploys
to yourself, with its port, size, Secrets and Databases, from an image you
already have (any public image will do for the first deploy):

```sh
oup service deploy web --image nginx --port 8080 --secret SESSION_KEY --database main
```

Later changes to the configuration also go through `oup` or the
dashboard; the action keeps them.

### 2. Create a token that trusts the repository

```sh
oup token create github-deploy --developer --github acme/shop --branch main
```

This [Account token](/docs/concepts/) has no secret and does not expire:
it trusts the runs of `acme/shop` on `main`, which exchange their GitHub
ID token for a secret valid 15 minutes. It prints the token's id, which is
not a secret; put it into the workflow as `token-id`. Add `--environment
production` to trust only jobs in that GitHub environment, so its
protection rules (reviewers, branches) hold before a deploy. Without
`--branch` or `--environment` every workflow of the repository may
deploy, including `pull_request_target` ones that run code from forks. The
repository owner's numeric id is kept too: if the account were deleted and
its name registered by someone else, their runs would match nothing.
`oup token trust github-deploy --github acme/shop --branch release`
changes the rule, `oup token delete github-deploy` ends it.

A token with a secret works as well: `oup token create github-deploy
--developer --expires 90d | gh secret set OUP_API_KEY`, then `api-key: ${{
secrets.OUP_API_KEY }}` in place of `token-id`. Roll it before it expires.

### 3. Add the workflow

`.github/workflows/deploy.yml`:

```yaml
name: Deploy
on:
  push:
    branches: [main]

# One deploy at a time: a later push waits instead of racing an earlier one.
concurrency: deploy-production

jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      packages: write # pushes the image to GHCR
      id-token: write # the ID token token-id is exchanged for
    steps:
      - uses: actions/checkout@v7
      - uses: openupstream/openupstream/actions/deploy@main
        with:
          token-id: 7f0c2a9e-4b1d-4c8e-9a51-2d6f3e8b1c40 # from oup token create
          project: production
          services: web
```

It builds the `Dockerfile` at the repository's root, pushes it as
`ghcr.io/<owner>/<repository>:<commit>`, checks that `web` exists, and
deploys the image pinned by its digest, so what runs is exactly what was
built. It waits until the Service runs the new version and fails the
workflow if it does not, as `oup service deploy` does. Pin the action to a
commit of `main` instead of `@main` if you want each change to it to
reach you as a pull request (Dependabot proposes them).

### 4. Let the platform pull the image

A package GitHub creates on the first push is private. The platform pulls
the image on every restart and every move to another Site, long after the
workflow's own token has expired, so give it one of these:

- **Make the package public**, if the code may be seen anyway: on GitHub,
  the package's settings, *Change visibility*. Nothing else is needed.
- **Give it a token that can read the package**: a personal access token
  (classic) with only `read:packages`, from an account that can read it,
  stored as a secret and passed to the action. The platform stores it
  encrypted and sends it only to that registry.

```yaml
        with:
          token-id: 7f0c2a9e-4b1d-4c8e-9a51-2d6f3e8b1c40
          project: production
          services: web
          pull-username: acme-deploy
          pull-password: ${{ secrets.GHCR_READ_TOKEN }}
```

## What the action does

| Input | Default | Meaning |
| --- | --- | --- |
| `token-id` | | The id of an Account token that trusts this repository. The job needs `id-token: write`. Needed to deploy, or `api-key`. |
| `api-key` | | An Account token's secret or an API key, from a secret, in place of `token-id`. |
| `project` | | Name or id of the Project. Needed to deploy. |
| `services` | | Services to deploy to, separated by spaces, commas or new lines. |
| `jobs` | | Jobs to deploy to. They are deployed before the Services. |
| `image` | `ghcr.io/<owner>/<repository>` | The repository to push to, without a tag, lowercased. |
| `context` | `.` | The build context. |
| `file` | `<context>/Dockerfile` | The Dockerfile. |
| `target` | | The Dockerfile stage to build. |
| `build-args` | | Build arguments, one `NAME=value` per line. |
| `registry-username`, `registry-password` | the run's actor and `GITHUB_TOKEN` | Who pushes. Set both for another registry; an empty password skips the login. |
| `pull-username`, `pull-password` | | What the platform pulls a private image with, both or neither. Left out, a Service keeps the credentials it has for that registry. |
| `wait` | `true` | `false` returns once each one is deploying. |
| `cache` | `true` | Cache build layers in the GitHub Actions cache. |
| `api-url` | the hosted service | The API of an installation of your own. |
| `cli-version` | the one tested with the action | The `oup` version it deploys with. |

Its outputs are `image`, `<repository>:<commit>@<digest>`, and `digest`.

- **Names are checked before the build.** A Service or Job that does not
  exist fails the workflow in seconds, and nothing is built or created.
- **Jobs go first.** A Service whose pre-deploy Job runs your migrations
  (see [Services](/docs/services/)) names that Job in `jobs`, so the
  migration runs the new image before the Service rolls out:

  ```yaml
          jobs: migrate
          services: web worker
  ```

- **It stops at the first that fails.** The ones after it keep running
  what they ran before.
- **Without `services` and `jobs` it only builds and pushes.** Deploy the
  `image` output to other Projects in later jobs, for example staging
  first and production after an approval, with `oup service deploy web
  --image <image>`.
- **Only a Dockerfile is built.** A repository without one needs one, for
  example from your framework's documentation.

## GitLab CI and others

Any CI that can build an image does the same with three commands: build
and push, read the digest, deploy it. In GitLab CI on GitLab.com, a token
that trusts the project (`oup token create gitlab-deploy --developer
--gitlab acme/shop --branch main`) needs no stored secret: GitLab gives the
job an ID token for openupstream, which `oup` 0.17.0 or later exchanges
when `OUP_ACCOUNT_TOKEN_ID` is set. The image goes to the project's own
registry:

```yaml
deploy:
  image: node:24-alpine
  services: [docker:27-dind]
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  resource_group: production
  id_tokens:
    OUP_ID_TOKEN:
      aud: https://console.openupstream.com
  variables:
    OUP_PROJECT: production
    OUP_ACCOUNT_TOKEN_ID: 7f0c2a9e-4b1d-4c8e-9a51-2d6f3e8b1c40
    DOCKER_HOST: tcp://docker:2375
    DOCKER_TLS_CERTDIR: ''
  script:
    - apk add --no-cache docker-cli
    - npm install --global @openupstream/cli
    - docker login -u "$CI_REGISTRY_USER" -p "$CI_REGISTRY_PASSWORD" "$CI_REGISTRY"
    - docker build -t "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA" .
    - docker push "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA"
    - digest=$(docker inspect --format '{{index .RepoDigests 0}}' "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA" | cut -d@ -f2)
    - oup service deploy web --image "$CI_REGISTRY_IMAGE:$CI_COMMIT_SHA@$digest"
```

A self-managed GitLab, or any other CI, uses a token with a secret
instead, in a masked variable `OUP_API_KEY`.

For a private GitLab registry, create a deploy token with
`read_registry` and pass it once:
`printf %s "$DEPLOY_TOKEN" | oup service deploy web --image … --registry-user <token user> --registry-password-stdin`.

`oup` needs Node.js 24 or later, which the `node:24-alpine` image has.
