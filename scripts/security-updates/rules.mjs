// The rules of the security-updates workflow: which of Dependabot's pull
// requests may merge without a person, as pure functions. run.mjs calls
// GitHub and acts on the answers.

/** The group of security updates in .github/dependabot.yml. */
const SECURITY_GROUP = 'security';
/** After this many failed rounds in the merge queue a person has to look. */
const MAX_QUEUE_REMOVALS = 3;

const parseVersion = (text) => {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\+\S+)?$/.exec(text);
  return match ? match.slice(1).map((part) => Number(part ?? 0)) : undefined;
};

/** Negative when a is older than b; both are plain x.y.z versions. */
export const compareVersions = (a, b) => {
  const [left, right] = [parseVersion(a), parseVersion(b)];
  const index = [0, 1, 2].find((i) => left[i] !== right[i]);
  return index === undefined ? 0 : left[index] - right[index];
};

/**
 * Whether npm's and Cargo's caret range on `from` takes `to`: the leftmost
 * number that is not 0 stays (0.3.1 to 0.4.0 may break). A version that is
 * not plain x.y.z, e.g. a prerelease, is never compatible.
 */
export const isCompatible = (from, to) => {
  const [a, b] = [parseVersion(from), parseVersion(to)];
  if (!a || !b || compareVersions(from, to) > 0) return false;
  const fixed = a[0] > 0 ? 1 : a[1] > 0 ? 2 : 3;
  return a.slice(0, fixed).every((part, i) => part === b[i]);
};

export const nextPatch = (version) => {
  const parsed = /^\d+\.\d+\.\d+$/.test(version) ? parseVersion(version) : undefined;
  return parsed && `${parsed[0]}.${parsed[1]}.${parsed[2] + 1}`;
};

/** The dependencies a Dependabot commit names in its metadata block. */
export const updatedDependencies = (message) => {
  const block = /^---\nupdated-dependencies:\n([\s\S]*?)^\.\.\.$/m.exec(message)?.[1] ?? '';
  return block
    .split(/^- (?=dependency-name:)/m)
    .slice(1)
    .map((entry) => {
      const field = (name) =>
        new RegExp(`^\\s*${name}:[ \\t]*(.*)$`, 'm').exec(entry)?.[1].trim().replace(/^(["'])(.*)\1$/, '$2');
      return { name: field('dependency-name'), group: field('dependency-group') };
    });
};

/** The version changes the commit's text states for one dependency. */
const versionChanges = (message, name, isOnly) => {
  const change = /from `?([^\s`]+?)`? to `?([^\s`]+?)`?\.?$/;
  return message
    .split('\n')
    .filter(
      (line) =>
        line.startsWith(`Updates \`${name}\` from `) ||
        (isOnly && (line.startsWith(`Bumps [${name}](`) || line.startsWith(`Bumps ${name} from `))),
    )
    .map((line) => change.exec(line)?.slice(1));
};

/** Why the commit's updates need a person, or undefined when all are compatible. */
const incompatibility = (message) => {
  const names = [...new Set(updatedDependencies(message).map(({ name }) => name))];
  if (names.length === 0) return 'its commit names no updated dependencies';
  return names
    .map((name) => {
      const changes = versionChanges(message, name, names.length === 1);
      if (changes.length === 0) {
        return message.split('\n').some((line) => line.startsWith(`Removes \`${name}\``))
          ? undefined
          : `the version change of ${name} is not stated`;
      }
      const breaking = changes.find((change) => !change || !isCompatible(...change));
      return changes.includes(undefined)
        ? `the version change of ${name} cannot be read`
        : breaking && `${name} ${breaking[0]} to ${breaking[1]} may break`;
    })
    .find((reason) => reason);
};

const byDependabot = (commit) => commit.author === 'dependabot[bot]' && commit.verified;

/**
 * A security update: GitHub links it to an alert, or Dependabot put it into
 * the group that holds security updates only.
 */
export const isSecurityUpdate = (pr, alertPrNumbers) =>
  alertPrNumbers.includes(pr.number) ||
  (pr.commits.length > 0 &&
    pr.commits.every((commit) => {
      const updated = updatedDependencies(commit.message);
      return byDependabot(commit) && updated.length > 0 && updated.every(({ group }) => group === SECURITY_GROUP);
    }));

/** Why the checks of a commit do not allow a merge or release, or undefined. */
export const checksProblem = (checks, required) => {
  const passed = (check) => ['success', 'skipped', 'neutral'].includes(check.conclusion);
  const failed = checks.find((check) => check.status === 'completed' && !passed(check));
  if (failed) return { wait: false, reason: `the check ${failed.name} failed` };
  const running = checks.find((check) => check.status !== 'completed');
  if (running) return { wait: true, reason: `the check ${running.name} is not done` };
  const missing = required.find((name) => !checks.some((c) => c.name === name && c.conclusion === 'success'));
  return missing && { wait: true, reason: `the check ${missing} has not passed` };
};

/** What to do with a security update: merge it, wait, or leave it to a person. */
export const decideMerge = (pr, requiredChecks) => {
  const manual = (reason) => ({ action: 'manual', reason });
  if (pr.fork) return manual('it comes from a fork');
  if (pr.commits.length === 0 || !pr.commits.every(byDependabot)) {
    return manual('it has commits that are not Dependabot’s');
  }
  const breaking = pr.commits.map(({ message }) => incompatibility(message)).find((reason) => reason);
  if (breaking) return manual(breaking);
  if (pr.queueRemovals >= MAX_QUEUE_REMOVALS) {
    return manual(`the merge queue removed it ${pr.queueRemovals} times`);
  }
  const problem = checksProblem(pr.checks, requiredChecks);
  if (problem) return { action: problem.wait ? 'wait' : 'manual', reason: problem.reason };
  if (pr.mergeable !== 'MERGEABLE') {
    return { action: 'wait', reason: 'it does not merge cleanly now; Dependabot rebases it' };
  }
  return { action: 'merge', reason: 'compatible and all checks passed' };
};
