# AGENTS.md

Guidance for agents working in this repository. Human contributors: see
CONTRIBUTING.md. The repository layout is in README.md.

## Communication

- Keep responses concise and technical — avoid filler, hedging, and restating
  what the user already knows.
- When a change can reasonably be implemented in more than one way, ask the
  user which approach they prefer before writing code.
- Ask clarifying questions whenever requirements, scope, or expected behavior
  are ambiguous — don't guess silently.
- **Make sure the user understands the consequences of each choice before
  they answer.** For every option of a non-trivial decision (simple yes/no
  confirmations stay short), state what it changes and what it costs or
  rules out (migration effort, irreversibility, price, performance,
  maintenance, user-visible behavior). Name your recommendation and why.
  - **Offer an "Explain in more detail" option** alongside the answers, so
    the user can ask for a deeper explanation instead of having to pick an
    answer or type one. In Claude Code, ask with AskUserQuestion, not the
    next-step box, whose two buttons leave no room for it. If the question
    tool's option limit is already used by real alternatives, keep the
    alternatives and say in the question that answering "explain" asks for
    more detail. When chosen, explain the trade-offs in depth, then ask the
    question again.
  - **Where it helps the decision, research first how similar products or
    libraries solve it** (other cloud providers, Kubernetes operators,
    established open-source projects, platform conventions) and summarize
    the relevant approaches with links in the question. Skip this for
    project-internal choices where no outside comparison exists.
- After completing a task, recommend one concrete next step, usually the next
  item in the build order in `ARCHITECTURE.md` or a follow-up the task turned
  up.

### Working independently

When the maintainer says "work independently" or "implement this
independently", follow the skill `work-independently`
(`.claude/skills/work-independently/SKILL.md`) for that task: research each
open question and decide it yourself instead of asking, merge the pull
request after your review, test on a cluster of the branch's own if needed,
and end with a summary of every decision taken. The rules above about
asking do not apply to that task, except for the steps the skill reserves
for the maintainer. Never work this way unasked.

## Design docs are canonical

- `ARCHITECTURE.md` and `docs/scope.md` are the source of truth for the v1
  design. Any change to the design updates them in the same commit. Never
  leave a decision recorded only in an ADR, an issue or a chat.
- **Before finishing any task, re-read the sections of `ARCHITECTURE.md`,
  `docs/scope.md` and the READMEs that touch the change and update them.** A
  change without a matching docs update is incomplete work. Never leave the
  docs describing behavior that no longer exists.
- The "Decisions" table in `ARCHITECTURE.md` is the index of all decisions.
  Every new decision gets a row there, whether or not it also gets an ADR; a
  row with an ADR links to it.
- Questions that are not decided yet go in the "Open questions" section of
  `ARCHITECTURE.md`, not in the Decisions table.
- If a change contradicts an existing decision, say so explicitly instead of
  silently overriding it.

## Decision records (ADRs)

- Live in `docs/adr/`, named `NNNN-slug.md`, numbered sequentially from the
  highest existing number.
- Use the template in `docs/adr/README.md` (Date, Status, Context, Decision,
  Consequences). Never delete an ADR; a superseded one gets
  `Status: superseded by ADR-NNNN`.
- Write an ADR when the reasoning no longer fits in one row of the table.

## Glossary

`GLOSSARY.md` at the repository root holds the domain language (account,
project, routing table, …). Terms only, no implementation details. Use these
terms consistently in code, docs and issues.

## Workflow

- **When asked to implement a GitHub issue, always create a separate branch
  first** (e.g. `issue-<number>-short-description`) and do the work there —
  never commit the implementation directly to `main`.
- **Avoid stacking when possible — base every PR on `main`.** Only genuinely
  dependent changes need stacking. (Stacked PRs combined with squash merges
  force rebases and force-pushes of the child branches; for a dependent
  sequence, prefer merging each PR before starting the next one on fresh
  `main`.)
- **`main` takes pull requests only through GitHub's merge queue**
  (decision 184). `gh pr merge <PR#>` adds the pull request to the queue
  (through the repository's "Allow auto-merge" setting, which is on). The
  queue runs CI on it on top of `main` and of the ones queued before it
  and squash-merges it if that passes; a pull request that fails there is
  removed from the queue and stays open. Check that it merged
  (`gh pr view <PR#> --json state`) before building on it.
- **Every completed change — not just GitHub issues — ends with a pull request
  that is then reviewed.** Once the change is done: push the branch
  (`git push -u`), open a PR with `gh pr create`, then run the code review as
  described below. Reference the issue it implements in the PR description,
  if any.
- **Make GitHub close the issue automatically when the PR merges:** include a
  closing keyword — `Fixes #<issue>`, `Closes #<issue>` or
  `Resolves #<issue>` — in **both** the PR description and the commit
  message. Plain references like "see #10" do **not** auto-close.
- **Check for merge conflicts with `main` and fix them without being asked.**
  Before opening a PR, and again whenever you return to an open one, run
  `git fetch origin` and check the branch merges cleanly
  (`gh pr view <PR#> --json mergeable`, or attempt `git merge origin/main`).
  On a conflict, merge `origin/main` into the branch and resolve it — adopt
  the conventions `main` introduced in the meantime, don't just splice the
  textual halves together. Re-run the checks after the merge, then push.
- **Then review the pull request as a real GitHub code review**, not just a
  summary comment. In Claude Code run `/code-review medium --comment`, which
  posts each finding as an inline review comment anchored to the exact file
  and line; other agents post the same kind of review with
  `gh api repos/openupstream/openupstream/pulls/<PR#>/reviews`.
  Address any findings before considering the work done.
  - **Keep review feedback concise:** one sentence per finding — state the
    problem and its impact, no preamble. Only report real issues; no "looks
    good" filler comments.
  - **Always at least `medium`.** Use `high` (up to `max`) only when broad
    coverage matters more than noise. Do not use `low` — it misses too much
    for reviews that gate merging.
- **The repository is public.** PRs and review comments from this workflow
  are expected; create issues, or comment anywhere else, only with the
  maintainer's go-ahead.
- **After implementing a change, run what you changed and check that it works
  without errors.** Exercise the changed flow (API call, CLI command, page),
  and watch the server log and the browser console — don't just check that
  the processes start.
  - **Stop the dev servers when you are done testing**, so the ports are free
    for the next agent session.
  - **If a port is already in use, do not kill the occupying process on your
    own** — it may belong to another still-running agent session. Ask the
    user first.
- **Check for missing Kubernetes permissions.** Locally you run with an admin
  kubeconfig, which is broader than the ServiceAccounts the control plane and
  operators run as in the cluster — a call that works locally can still fail
  with `Forbidden` when deployed. For every new or changed Kubernetes object
  the control plane or an operator reads or writes, verify that its Role or
  ClusterRole grants it.

## Work outside the repository

Cloud consoles, DNS, accounts, credentials, CLI calls against live
services: anything that changes the world outside this repository. A
throwaway Hetzner dev cluster is the exception: the maintainer has approved
up to €1 a day for them (decision 261), so create one, run the tests on it
and destroy it without asking.

- **The test budget** covers only clusters made by
  `infra/dev-cluster-hetzner/up.sh`, all sessions together. The script
  reserves the planned hours (`HOURS`, 2 by default, about €0.20 each) and
  refuses what does not fit; never create Hetzner servers past it with
  `hcloud`, edit its ledger, or raise `BUDGET_EUR` without the maintainer's
  go-ahead for that run. A test that needs longer takes
  `./budget.sh extend <hours>` before its hours end: 15 minutes after them a
  job on the maintainer's Mac deletes the cluster (decision 263). When it refuses, wait for the next day or
  ask. Name the cost `down.sh` prints in your summary. Everything else that
  costs money still needs a go-ahead.

- **A branch gets a cluster of its own** (decision 208), so sessions that
  work at the same time never share one: a Hetzner dev cluster named after
  the pull request (`NAME=pr-<number> ./up.sh` in
  `infra/dev-cluster-hetzner`, `issue-<number>` before a pull request
  exists; its README, "A cluster per branch"). It bills by the hour:
  delete it (`./down.sh`, from the checkout that made it) as soon as the
  test is done, and never leave one running at the end of a session.
  Delete only your own.
- **A load test runs on the Incus host, with the host to itself**:
  `infra/dev-cluster-incus/load-test-cluster.sh up pr-<number>` takes the
  host lease, stops the long-lived cluster and creates the test's own
  (its README, "Load tests"). Its apps are down meanwhile, so keep the
  test short and always finish with `down` (with the domains it was
  installed on, or `SKIP_DNS=1`), also after a failure. When
  the lease is held, wait (`WAIT_MINUTES`) or do other work first; never
  release or clean up another holder's lease before it has expired.

- **You can do it** (a CLI or API call with access already on the
  machine): say in one or two sentences what you will run and what it
  changes, then ask the maintainer for the go-ahead before running it.
- **You can do it in the maintainer's browser** (in Claude Code: Claude in
  Chrome, with their sign-ins): a setting in a web console (bunny.net, the
  domain registrar, Hetzner, AWS, npm), or creating something inside an
  account they are signed in to, such as an organization. Do not hand over
  click-by-click steps: say in one sentence what you will do there and ask
  for it with a button to confirm (in Claude Code: the next-step box, or
  AskUserQuestion), then do it once they click.
- **The maintainer does it**: creating new logins, users or accounts with
  a provider, typing passwords, two-factor codes or payment details,
  creating credentials and API keys, accepting terms, anything that handles
  a secret. Give the exact commands to paste in the same message, without
  being asked. Pipe a secret straight into where it is kept (a CLI profile,
  a file with `chmod 600`), so it never shows on screen or passes through
  the agent. A step that waits on them in the middle of your work (a
  sign-in or two-factor prompt in a terminal or browser) is theirs; the
  rest of the task stays yours.
- **The Incus dev cluster (`incus.dev.openupstream.com`) is deployed from
  `main` only** (decision 176): it is long-lived and runs apps
  (`projectmatch-test`). Never deploy a branch, an unmerged commit or a
  checkout with uncommitted changes to it, with the scripts or with
  `kubectl`: merge the pull request first, then follow "Update" in
  `infra/dev-cluster-incus/README.md`, which also names the one kubeconfig
  to use, with the latest `origin/main`, never an older commit. The
  install scripts refuse anything else there. While a load test holds the
  host lease the cluster is stopped: wait for it to end. A branch is tried
  on a cluster of its own, as above.
- Afterwards, check the result yourself with a read-only call (`dig`, a
  `get` or `list` command) and record setup that others will repeat in
  `docs/self-hosting.md`.

## Coding guidelines

- Prefer immutable variables and pure functions.
- Prefer a result type with a success and an error case over exceptions.
- Avoid try-catch blocks for branching. Prefer to check whether something
  exists over handling exceptions.
- GitHub Actions: pin every action to a full commit SHA, with its version
  in a comment (`uses: actions/checkout@<sha> # v4.4.0`). Dependabot
  (`.github/dependabot.yml`) proposes the updates.

## Testing

Before considering a task done, run what CI runs at the repo root (Node 24,
npm workspaces): `npm run build`, `npm run typecheck` and `npm test`. Every
change that alters behavior comes with a test.

## Commits

- Imperative mood, summary under 72 characters, body if the why is not
  obvious from the diff.
- Do not amend commits; create a new commit instead.
