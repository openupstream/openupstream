// Merges Dependabot's compatible security updates and releases the npm
// packages they affect (ARCHITECTURE.md, decision 238). Run every hour by
// .github/workflows/security-updates.yml on main; each run does the next
// step it can and leaves the rest to the next one, so it keeps no state.
//
//   DRY_RUN=1 node scripts/security-updates/run.mjs    says what it would do
import { readFileSync, writeFileSync } from 'node:fs';

import {
  assertPublished,
  change,
  checksOf,
  mergePull,
  mergeSecurityUpdates,
  newestTag,
  openPulls,
  run,
  securityUpdatesSince,
} from './github.mjs';
import { affecting, rangeIsPublished, releaseStep } from './release.mjs';
import { checksProblem } from './rules.mjs';

const repo = process.env.GITHUB_REPOSITORY ?? 'openupstream/openupstream';
// The jobs the ruleset "main merge queue" requires (decision 184).
const requiredChecks = ['build', 'typecheck', 'test', 'function-runner'];
const packages = [
  { dir: 'sdk', versionFile: 'sdk/src/index.ts', constant: 'SDK_VERSION' },
  { dir: 'cli', versionFile: 'cli/src/version.ts', constant: 'CLI_VERSION' },
];

const manifest = (dir) => JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
const npmName = (dir) => manifest(dir).name;
const branchPrefix = (dir) => `security-release/${dir}-`;

const runtimeDependencies = (dir) => {
  const names = (node) =>
    Object.entries(node.dependencies ?? {}).flatMap(([name, child]) => [name, ...names(child)]);
  const tree = JSON.parse(run('npm', 'ls', '-w', dir, '--omit=dev', '--all', '--json', '--package-lock-only'));
  return [...new Set(names(tree))];
};

const tagHead = (dir, version) => {
  const tag = `${dir}-v${version}`;
  change(`Tag HEAD ${tag}, which starts its release workflow`, () => {
    run('git', 'tag', tag);
    run('git', 'push', 'origin', `refs/tags/${tag}`);
  });
};

const raise = ({ dir, versionFile, constant }, version, updates) =>
  change(`Open a pull request that raises ${dir} to ${version}`, () => {
    const branch = `${branchPrefix(dir)}${version}`;
    const title = `Release ${dir} ${version} with security updates`;
    run('git', 'switch', '-C', branch);
    run('npm', 'version', version, '-w', dir, '--no-git-tag-version', '--workspaces-update=false');
    run('npm', 'install', '--package-lock-only', '--ignore-scripts');
    const source = readFileSync(versionFile, 'utf8');
    writeFileSync(versionFile, source.replace(new RegExp(`(${constant} = ')[^']+'`), `$1${version}'`));
    run('git', 'commit', '--all', '--message', title);
    run('git', 'push', '--force', 'origin', `HEAD:refs/heads/${branch}`);
    const body = [
      `Releases ${npmName(dir)} ${version}, for the security updates merged since the last release:`,
      '',
      ...updates.map((pr) => `- #${pr.number}`),
      '',
      'Opened, merged and tagged by the workflow `security-updates.yml` (decision 238).',
    ].join('\n');
    run('gh', 'pr', 'create', '-R', repo, '--base', 'main', '--head', branch, '--title', title, '--body', body);
    run('git', 'switch', '--detach', 'origin/main');
  });

/** Queues a release pull request this workflow opened, once its checks passed. */
const mergeReleasePull = (pr) => {
  const problem =
    checksProblem(checksOf(repo, pr.head), requiredChecks) ??
    (pr.queueRemovals >= 3 ? { wait: false, reason: 'the merge queue removed it 3 times' } : undefined) ??
    // UNKNOWN: GitHub is still working it out, e.g. after a push to main.
    (pr.mergeable === 'UNKNOWN' ? { wait: true, reason: 'GitHub has not checked for conflicts yet' } : undefined) ??
    (pr.mergeable === 'MERGEABLE' ? undefined : { wait: false, reason: 'it does not merge cleanly' });
  console.log(`#${pr.number} ${pr.title}: ${problem ? problem.reason : 'all checks passed'}`);
  if (!problem) mergePull(repo, pr, []);
  else if (!problem.wait) throw new Error(`The release pull request #${pr.number} needs a person: ${problem.reason}`);
};

const release = () => {
  const headProblem = checksProblem(
    checksOf(repo, run('git', 'rev-parse', 'HEAD')).filter(({ name }) => requiredChecks.includes(name)),
    requiredChecks,
  );
  if (headProblem) return console.log(`No release now: on main, ${headProblem.reason}.`);

  const releasePulls = openPulls(repo).filter((pr) => pr.bot && pr.bot === process.env.APP_SLUG && !pr.fork);
  const [sdk, cli] = packages.map((entry) => {
    const releasedTag = newestTag(`${entry.dir}-v`);
    const releasedVersion = releasedTag.slice(`${entry.dir}-v`.length);
    const updates = affecting(securityUpdatesSince(repo, releasedTag), runtimeDependencies(entry.dir));
    return {
      ...entry,
      version: manifest(entry.dir).version,
      releasedVersion,
      updates,
      published: assertPublished(releasedTag, npmName(entry.dir), releasedVersion),
      pull: releasePulls.find(({ branch }) => branch.startsWith(branchPrefix(entry.dir))),
    };
  });
  const sdkVersions = [JSON.parse(run('npm', 'view', npmName('sdk'), 'versions', '--json'))].flat();
  const sdkReady = rangeIsPublished(manifest('cli').dependencies[npmName('sdk')], sdkVersions);

  const act = (entry) => {
    const { dir, version, releasedVersion, updates, pull } = entry;
    if (pull) return mergeReleasePull(pull);
    const next = releaseStep({ version, releasedVersion, needed: updates.length > 0, sdkReady: dir === 'sdk' || sdkReady });
    if (next.step === 'none') return console.log(`${dir}: no security update since ${releasedVersion} affects it.`);
    if (next.step === 'manual') throw new Error(`${dir} needs a release by hand: ${next.reason}`);
    if (next.step === 'tag') return tagHead(dir, next.version);
    if (next.step === 'raise') return raise(entry, next.version, updates);
    // The CLI installs with the SDK from npm, which does not have it yet.
    const sdkIsNew = newestTag('sdk-v') !== `sdk-v${sdk.version}`;
    return sdkIsNew
      ? tagHead('sdk', sdk.version)
      : console.log(`cli waits for ${npmName('sdk')} ${sdk.version} on npm.`);
  };
  act(sdk);
  act(cli);
};

const merged = mergeSecurityUpdates({ repo, requiredChecks, mergeFlags: [] });
// Updates that merge together are released together, by a later run.
if (merged > 0) console.log('No release in this run: updates are on their way to main.');
else release();
