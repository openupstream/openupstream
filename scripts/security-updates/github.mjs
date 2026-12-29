// What the security-updates workflow reads from GitHub and does there,
// through the gh CLI. A failing command throws, which fails the run.
import { execFileSync, spawnSync } from 'node:child_process';

import { decideMerge, isSecurityUpdate } from './rules.mjs';

const LABEL = 'security';

export const run = (command, ...args) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
export const succeeds = (command, ...args) => spawnSync(command, args, { stdio: 'ignore' }).status === 0;
const api = (...args) => JSON.parse(run('gh', 'api', ...args));

/** With DRY_RUN=1 the run says what it would change and changes nothing. */
export const dryRun = process.env.DRY_RUN === '1';
export const change = (what, action) => {
  console.log(`${dryRun ? '[dry run] ' : ''}${what}`);
  if (!dryRun) action();
};

const PULLS = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: {field: CREATED_AT, direction: ASC}) {
      nodes {
        number title headRefOid headRefName isCrossRepository mergeable
        author { __typename login }
        labels(first: 50) { nodes { name } }
        timelineItems(itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) { filteredCount }
      }
    }
  }
}`;
const ALERTS = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    vulnerabilityAlerts(states: OPEN, first: 100, after: $endCursor) {
      nodes { dependabotUpdate { pullRequest { number } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const checksOf = (repo, sha) =>
  api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`).check_runs.map(({ name, status, conclusion }) => ({
    name,
    status,
    conclusion,
  }));

const commitsOf = (repo, number) =>
  api(`repos/${repo}/pulls/${number}/commits?per_page=100`).map((entry) => ({
    author: entry.author?.login,
    verified: entry.commit.verification.verified,
    message: entry.commit.message,
  }));

/** The open pull requests, as the rules want them, without commits and checks. */
export const openPulls = (repo) => {
  const [owner, name] = repo.split('/');
  return api('graphql', '-f', `query=${PULLS}`, '-f', `owner=${owner}`, '-f', `name=${name}`).data.repository.pullRequests.nodes.map(
    (pr) => ({
      number: pr.number,
      title: pr.title,
      head: pr.headRefOid,
      branch: pr.headRefName,
      fork: pr.isCrossRepository,
      mergeable: pr.mergeable,
      // Bots have no user of that name: a person named "dependabot" is a User.
      bot: pr.author?.__typename === 'Bot' ? pr.author.login : undefined,
      labels: pr.labels.nodes.map((label) => label.name),
      // totalCount would count every event, not only the ones asked for.
      queueRemovals: pr.timelineItems.filteredCount,
    }),
  );
};

const alertPrNumbers = (repo) => {
  const [owner, name] = repo.split('/');
  const pages = api('graphql', '--paginate', '--slurp', '-f', `query=${ALERTS}`, '-f', `owner=${owner}`, '-f', `name=${name}`);
  return pages
    .flatMap((page) => page.data.repository.vulnerabilityAlerts.nodes)
    .flatMap((alert) => alert.dependabotUpdate?.pullRequest?.number ?? []);
};

export const mergePull = (repo, pr, flags) =>
  change(`Merge #${pr.number} (${pr.title})`, () =>
    run('gh', 'pr', 'merge', String(pr.number), '-R', repo, '--match-head-commit', pr.head, ...flags),
  );

/**
 * Labels every security update and merges the ones the rules allow, at most
 * `limit`; returns how many. Without a merge queue the limit is 1: a merge
 * can put the next one, on the same lockfile, in conflict.
 */
export const mergeSecurityUpdates = ({ repo, requiredChecks, mergeFlags, limit = Infinity }) => {
  const alerts = alertPrNumbers(repo);
  const updates = openPulls(repo)
    .filter((pr) => pr.bot === 'dependabot')
    .map((pr) => ({ ...pr, commits: commitsOf(repo, pr.number) }))
    .filter((pr) => isSecurityUpdate(pr, alerts));
  if (updates.length === 0) console.log('No open security updates.');

  const mergeable = updates.filter((pr) => {
    if (!pr.labels.includes(LABEL)) {
      // `gh pr edit` asks for more than the App may read. A label that does not exist yet is created.
      change(`Label #${pr.number} "${LABEL}"`, () =>
        run('gh', 'api', `repos/${repo}/issues/${pr.number}/labels`, '-f', `labels[]=${LABEL}`),
      );
    }
    const { action, reason } = decideMerge({ ...pr, checks: checksOf(repo, pr.head) }, requiredChecks);
    console.log(`#${pr.number} ${pr.title}: ${action}, ${reason}`);
    return action === 'merge';
  });
  const merged = mergeable.slice(0, limit);
  merged.forEach((pr) => mergePull(repo, pr, mergeFlags));
  return merged.length;
};

/** Dependabot's security updates on HEAD that the tag does not hold. */
export const securityUpdatesSince = (repo, tag) =>
  JSON.parse(
    run('gh', 'pr', 'list', '-R', repo, '--state', 'merged', '--label', LABEL, '--author', 'app/dependabot', '--limit', '100', '--json', 'number,title,headRefName,mergeCommit'),
  )
    .filter(({ mergeCommit }) => mergeCommit && succeeds('git', 'merge-base', '--is-ancestor', mergeCommit.oid, 'HEAD'))
    .filter(({ mergeCommit }) => !succeeds('git', 'merge-base', '--is-ancestor', mergeCommit.oid, tag))
    .map((pr) => ({ ...pr, messages: commitsOf(repo, pr.number).map(({ message }) => message) }));

/** The newest tag `<prefix>x.y.z`, prereleases left out. */
export const newestTag = (prefix) =>
  run('git', 'tag', '--list', `${prefix}*`, '--sort=-v:refname')
    .split('\n')
    .find((tag) => /^\d+\.\d+\.\d+$/.test(tag.slice(prefix.length)));

/** Fails the run, and so sends its mail, when a tag's release did not arrive on npm within an hour. */
export const assertPublished = (tag, packageName, version) => {
  const ageSeconds = Date.now() / 1000 - Number(run('git', 'log', '-1', '--format=%ct', tag));
  const versions = JSON.parse(run('npm', 'view', packageName, 'versions', '--json'));
  const published = [versions].flat().includes(version);
  if (!published && ageSeconds > 3600) {
    throw new Error(`${tag} is tagged but ${packageName} ${version} is not on npm: look at its release workflow`);
  }
  return published;
};
