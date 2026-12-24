// User-facing text of scripts/release.mjs, kept pure so it is unit-tested.
//
// It must describe the real flow. A release is prepared in a pull request to
// staging (version bump and changelog section); merging that publishes
// nothing. Then staging is promoted to beta, and beta to main, each by a pull
// request merged with a merge commit. The merge into main runs the `ci`
// workflow, whose `release` job smoke-tests the npm tarball, creates the tag
// and the GitHub Release, and publishes to npm with OIDC provenance. A pull
// request from main to staging then brings the release merge commit back.

const PACKAGE_NAME = '@jobshimo/browser-link';

/** The branch a release is prepared on, and the base of its pull request. */
export const RELEASE_BASE_BRANCH = 'staging';

/** Body of the release preparation PR opened by scripts/release.mjs. */
export function buildReleasePrBody({ version, changelogEntry }) {
  return [
    `Prepare release \`v${version}\`.`,
    '',
    `Merging this pull request into \`${RELEASE_BASE_BRANCH}\` publishes nothing.`,
    `The release follows as a pull request from \`${RELEASE_BASE_BRANCH}\` to \`beta\`, then from \`beta\` to \`main\`, each merged with a merge commit.`,
    'The merge into `main` runs the `ci` workflow on `main`. After the CI matrix passes, its `release` job:',
    `- smoke-tests the npm tarball (\`node scripts/smoke-tarball.mjs\`);`,
    `- creates the tag \`v${version}\` and the GitHub Release with the notes below;`,
    `- publishes \`${PACKAGE_NAME}@${version}\` to npm with OIDC provenance.`,
    '',
    'Nothing is manual after the merge into `main`.',
    '',
    '---',
    '',
    changelogEntry,
  ].join('\n');
}

/** Closing lines scripts/release.mjs prints once the PR is open. */
export function releaseDoneInstructions(version) {
  return [
    `Release preparation pull request opened for v${version} against ${RELEASE_BASE_BRANCH}.`,
    `Merge it into ${RELEASE_BASE_BRANCH} once the checks pass, then, in order, each with a merge commit, never squash or rebase:`,
    `1. Open a pull request from ${RELEASE_BASE_BRANCH} to beta and merge it. beta is the experimental pre-release.`,
    '2. Open a pull request from beta to main and merge it. The merge runs the `release` job in ci.yml,',
    '   which smoke-tests the tarball, creates the tag and GitHub Release, and publishes to npm.',
    `3. Open a pull request from main to ${RELEASE_BASE_BRANCH} and merge it, so ${RELEASE_BASE_BRANCH} contains the release merge commit.`,
  ];
}
