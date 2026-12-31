---
name: work-independently
description: Work on a change from start to merged pull request without asking the maintainer questions along the way. Use when the maintainer says "work independently", "implement this independently", "do this on your own" or similar. Never apply it unasked.
---

# Work independently

The maintainer asked you to carry the change you are working on to a merged pull request on your own. Everything in `AGENTS.md` still applies (branch, canonical design docs, checks, pull request, code review, running what you changed), with the changes below. The mode covers this task only; the next task is back to normal unless the maintainer says so again.

## Decide instead of asking

Where `AGENTS.md` tells you to ask (more than one way to implement, unclear requirements, review recommendations that need a decision), do not ask. For each such question:

1. **Research it.** Read `ARCHITECTURE.md` (the Decisions table and Open questions), `docs/scope.md`, the ADRs, the code and its history, and where an outside comparison exists, how others solve it (other cloud providers, Kubernetes operators, established open-source projects).
2. **Question what is there.** Do not take the existing implementation or an earlier decision as given. Ask whether it is still the best design for the architecture as a whole; if it is not and changing it belongs to this change, change it.
3. **Pick the best answer and go on.** Judge from the architecture's point of view: the customers' isolation and data first, then simplicity, cost to operate, and how hard the choice is to undo.
4. **Record the decision where this repository keeps decisions**: a row in the Decisions table of `ARCHITECTURE.md` with the alternatives and the why, an ADR when the reasoning does not fit a row, and the docs changed in the same commit. A decision that contradicts an earlier one says so in its row, and the earlier row gets a note pointing to it. Also list the decisions in the pull request description, under "Decisions".

Overturning an earlier decision is allowed, but it must be the first entry in the summary, with what the old decision was and why it no longer holds.

## Merging

After the code review (`/code-review medium --comment` or higher) you may add the pull request to the merge queue yourself (`gh pr merge <PR#>`), once all of these hold:

- every review finding is fixed or answered in its thread,
- CI is green and you ran `npm run build`, `npm run typecheck` and `npm test`,
- the branch merges cleanly with `main`,
- you ran what you changed, locally or on a cluster (below).

Check that it merged (`gh pr view <PR#> --json state`): a pull request that fails in the queue stays open and is yours to fix. For a sequence of dependent changes, merge each before starting the next on fresh `main`.

## Testing on a cluster

A Hetzner dev cluster within the daily test budget needs no go-ahead (`AGENTS.md`, "Work outside the repository"); being asked to work independently is also the maintainer's agreement to a load test. Use a cluster only when the change cannot be checked well enough locally.

- **A branch's own cluster:** `NAME=pr-<number> ./up.sh` in `infra/dev-cluster-hetzner` (`issue-<number>` before a pull request exists), then the install command it prints. Before creating one, list the dev clusters (`hcloud server list --selector openupstream=dev -o columns=name,age,labels`): one that is older than a day and not yours goes into the summary, and you leave it alone. Delete yours (`./down.sh`) as soon as the test is done and before the summary, also when the test failed. It bills by the hour, from the test budget of €1 a day (decision 261): reserve what the test needs (`HOURS`, 2 by default), extend the hours before they end (`./budget.sh extend 1`), since a job deletes the cluster 15 minutes after them (decision 263), and when `up.sh` refuses, test locally or put the cluster test in the summary as not done.
- **A load test:** `INCUS_REMOTE=<the host's remote> ./load-test-cluster.sh up pr-<number>` in `infra/dev-cluster-incus` (its README, "Load tests", has the commands with the domains), only when the change is about performance or capacity. It stops the long-lived cluster and its apps, so keep it within the lease's 3 hours, and always finish with `down`. When the lease is held, wait with `WAIT_MINUTES` or do other work first.
- **The Incus dev cluster itself** takes `main` only. After your pull request merged, you may update it when the change needs to be seen there ("Update" in `infra/dev-cluster-incus/README.md`): the latest `origin/main`, every setting the install was given, a snapshot first when the update has a migration. Check the platform and one app (`projectmatch-test`) afterwards.

## What still needs the maintainer

Stop and ask before any of these, even in this mode:

- anything in "The maintainer does it" of `AGENTS.md`: accounts, credentials, API keys, passwords, payment, accepting terms,
- web consoles (bunny.net, the registrar, Hetzner, AWS, npm) and DNS outside what the dev cluster scripts write,
- spending beyond the daily test budget (a higher `BUDGET_EUR`), and anything on production servers,
- a release: publishing a package, a version tag,
- new issues, and comments outside this pull request (the repository is public),
- deleting or restoring a snapshot of the Incus dev cluster, deleting that cluster, and touching another session's cluster or an unexpired lease,
- killing a process that occupies a port.

If such a step blocks the change, finish everything else first and put the step in the summary.

## Summary at the end

Close with one message to the maintainer:

1. What was built and the merged pull request(s).
2. **Every decision you took**: question, choice, reason in one line each, with its number in the Decisions table. Overturned earlier decisions first.
3. What ran on which cluster, what it cost (`down.sh` prints it), that your test cluster is deleted and the host lease released (check both), and any dev cluster you found running.
4. What is not done or not verified, and the steps that need the maintainer.
5. One concrete next step, as `AGENTS.md` asks after every task.
