// When a security update reaches npm as a release, as pure functions:
// decision 238 in ARCHITECTURE.md.
import { compareVersions, isCompatible, nextPatch, updatedDependencies } from './rules.mjs';

/** The merged updates that change what the package installs with. */
export const affecting = (updates, runtimeDependencies) =>
  updates.filter(
    ({ headRefName, messages }) =>
      // A crate may have an npm package's name.
      headRefName.startsWith('dependabot/npm_and_yarn/') &&
      messages.flatMap(updatedDependencies).some(({ name }) => runtimeDependencies.includes(name)),
  );

/** Whether npm has a version that the caret range takes. */
export const rangeIsPublished = (range, published) =>
  published.some((version) => isCompatible(range.replace(/^\^/, ''), version));

/**
 * The next step of a package's release. A version on main that has no tag
 * yet is released as it is; otherwise a pull request raises the patch first.
 */
export const releaseStep = ({ version, releasedVersion, needed, sdkReady }) => {
  if (!needed) return { step: 'none' };
  const next = nextPatch(version);
  if (!next) return { step: 'manual', reason: `${version} is not a plain version` };
  if (compareVersions(version, releasedVersion) < 0) {
    return { step: 'manual', reason: `main has ${version}, older than the released ${releasedVersion}` };
  }
  if (compareVersions(version, releasedVersion) === 0) return { step: 'raise', version: next };
  return sdkReady ? { step: 'tag', version } : { step: 'sdk-first', version };
};
