// The `Promotion source` check: the two protected branches accept pull
// requests from one branch of this repository each.
//
//   base `main`  <- head `beta`     (the stable release)
//   base `beta`  <- head `staging`  (the pre-release)
//
// Every other pull request to `main` or `beta` fails here and is told which
// branch to target instead: ordinary work, and anything from a fork, goes to
// `staging`. A pull request to any other base is not checked and passes.
//
// Run by .github/workflows/promotion-source.yml on `pull_request_target`, so
// the workflow and this script come from the default branch of this
// repository, never from the pull request. The values arrive only through
// the environment, never interpolated into a shell script:
//   HEAD_REPO  full name (owner/name) of the head repository; empty when the
//              fork was deleted
//   BASE_REPO  full name of the base repository (this repository)
//   HEAD_REF   the head branch name, as GitHub gives it (no refs/heads/)
//   BASE_REF   the base branch name, likewise
//
// Comparison rules:
//   - repository names compare case-insensitively, as GitHub treats them;
//     a fork always has another owner, so a fork never matches;
//   - branch names compare exactly, with no trimming, no case folding and no
//     `refs/heads/` prefix accepted (git branch names are case-sensitive, and
//     GitHub sends the bare name);
//   - a missing or empty value fails.
import { pathToFileURL } from 'node:url';

/** Allowed head branch for each protected base branch. */
export const PROMOTIONS = Object.freeze({ main: 'beta', beta: 'staging' });

/** Where ordinary work goes. */
export const WORK_BRANCH = 'staging';

const text = (v) => (typeof v === 'string' ? v : '');
const has = (key) => Object.prototype.hasOwnProperty.call(PROMOTIONS, key);

function retarget(from, to) {
  return (
    `Retarget this pull request to \`${to}\`: on the pull request page, press the Edit button ` +
    `next to the title, change the base branch from \`${from}\` to \`${to}\`, and save.`
  );
}

/**
 * What keeps a pull request out of a protected branch, as messages (empty
 * when it may enter, or when its base is not protected).
 */
export function sourceProblems({ headRepo, baseRepo, headRef, baseRef } = {}) {
  const head = text(headRepo);
  const base = text(baseRepo);
  const ref = text(headRef);
  const target = text(baseRef);
  if (target === '') return ['the base branch is unknown: the source cannot be checked'];
  if (!has(target)) return [];

  const allowed = PROMOTIONS[target];
  const problems = [];
  if (head === '') {
    problems.push(
      'the head repository is unknown (the fork may have been deleted): the source cannot be checked',
    );
  }
  if (base === '') problems.push('the base repository is unknown: the source cannot be checked');
  const sameRepo = head !== '' && base !== '' && head.toLowerCase() === base.toLowerCase();
  if (head !== '' && base !== '' && !sameRepo) {
    problems.push(`this pull request comes from \`${head}\`, not from \`${base}\``);
  }
  if (ref !== allowed) {
    problems.push(`the head branch is \`${ref}\`; \`${target}\` only accepts \`${allowed}\``);
  }
  if (problems.length === 0) return [];

  // The branch to target instead: the promotion this head branch belongs to,
  // when it is a branch of this repository; ordinary work otherwise.
  const promotesTo = sameRepo ? Object.keys(PROMOTIONS).find((b) => PROMOTIONS[b] === ref) : null;
  if (promotesTo) {
    problems.push(
      `\`${ref}\` is promoted to \`${promotesTo}\` first: promote through \`${promotesTo}\`, ` +
        `then from \`${promotesTo}\` to \`${target}\`.`,
    );
    problems.push(retarget(target, promotesTo));
  } else {
    problems.push(
      `ordinary work goes to \`${WORK_BRANCH}\`: fork the repository if needed, branch from ` +
        `\`${WORK_BRANCH}\` and open the pull request against \`${WORK_BRANCH}\`.`,
    );
    problems.push(retarget(target, WORK_BRANCH));
  }
  return problems;
}

export function main(env = process.env) {
  const input = {
    headRepo: env.HEAD_REPO,
    baseRepo: env.BASE_REPO,
    headRef: env.HEAD_REF,
    baseRef: env.BASE_REF,
  };
  const problems = sourceProblems(input);
  for (const p of problems) console.error(`promotion-source: ${p}`);
  if (problems.length > 0) return 1;
  if (!has(input.baseRef)) {
    console.log(`promotion-source: does not apply to pull requests to \`${input.baseRef}\``);
  } else {
    console.log(
      `promotion-source: ok, \`${input.headRef}\` of ${input.baseRepo} may enter \`${input.baseRef}\``,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
