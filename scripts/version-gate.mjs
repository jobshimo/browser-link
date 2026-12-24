#!/usr/bin/env node
//
// CI gate for pull requests to main. Every pull request to main is a release,
// so it fails unless:
//   1. All five files in `VERSIONED_FILES` carry the same version.
//   2. That version is strictly greater than the one on origin/main.
//   3. packages/server/CHANGELOG.md has exactly one section for that version,
//      `## [x.y.z](<compare-url>) (YYYY-MM-DD)`, with at least one content
//      line before the next `## [` heading.
// Pull requests to staging do not bump the version, and this gate does not
// run for them. Invoked from `.github/workflows/version-gate.yml`.
//
// The decisions live in ./lib/version-gate.mjs (pure, unit-tested);
// `gateProblems` combines them and `main` only reads the tree, prints
// progress and returns the exit code (both tested in version-gate.test.mjs).
//
// Preconditions on the runner:
//   - `origin/main` is fetched (use `fetch-depth: 0` in checkout, or fetch
//     main explicitly before invoking this script).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  REPO_ROOT,
  SERVER_PACKAGE_FILE,
  VERSIONED_FILES,
  readAllVersions,
} from './lib/versions.mjs';
import { CHANGELOG_FILE, changelogSectionProblem, evaluateGate } from './lib/version-gate.mjs';

/** Server version on origin/main, or the error that prevented reading it. */
export function readMainServerVersion() {
  try {
    const json = execFileSync('git', ['show', `origin/main:${SERVER_PACKAGE_FILE}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { version: JSON.parse(json).version };
  } catch (err) {
    return { error: err };
  }
}

/**
 * Every problem of a pull request to main, as messages (empty when it passes).
 *
 * @param {{
 *   versions: Record<string, string>,
 *   base: { version?: string, error?: Error },
 *   changelog: { text?: string, error?: Error },
 * }} input
 * @returns {{ problems: string[], headVersion: string | null }}
 */
export function gateProblems({ versions, base, changelog }) {
  const result = evaluateGate({ versions, baseVersion: base.version });
  const problems = [];
  const reason = result.reasons[0];
  if (reason) {
    if (reason.code === 'base-missing' && base.error) {
      problems.push(
        `Could not read \`${SERVER_PACKAGE_FILE}\` from origin/main.\n` +
          `The checkout must fetch main (use \`fetch-depth: 0\` or fetch it explicitly).\n` +
          `Underlying error: ${base.error.message}`,
      );
    } else {
      problems.push(reason.message);
    }
  }
  // The changelog is checked for any aligned, well-formed head version, so
  // one run reports a missing bump and a missing section together.
  const headOk = reason?.code !== 'misaligned' && reason?.code !== 'head-not-semver';
  if (headOk && result.headVersion) {
    if (changelog.error) {
      problems.push(`Could not read \`${CHANGELOG_FILE}\`: ${changelog.error.message}`);
    } else {
      const problem = changelogSectionProblem(changelog.text ?? '', result.headVersion);
      if (problem) problems.push(problem.message);
    }
  }
  return { problems, headVersion: result.headVersion };
}

function readChangelogFile() {
  return readFileSync(join(REPO_ROOT, CHANGELOG_FILE), 'utf8');
}

const defaultIo = {
  readVersions: () => readAllVersions(),
  readBaseVersion: readMainServerVersion,
  readChangelog: readChangelogFile,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

/** Runs the gate; returns the exit code (0 pass, 1 fail). */
export function main(io = defaultIo) {
  const info = (msg) => io.out(`  ${msg}\n`);
  const step = (msg) => io.out(`\n→ ${msg}\n`);

  step('Read versions on this pull request');
  const versions = io.readVersions();
  for (const [f, v] of Object.entries(versions)) info(`${v}  ${f}`);

  const base = io.readBaseVersion();
  if (base.version) info(`origin/main version: ${base.version}`);
  let changelog;
  try {
    changelog = { text: io.readChangelog() };
  } catch (error) {
    changelog = { error };
  }

  step('Check alignment, the version against origin/main, and the changelog section');
  const { problems, headVersion } = gateProblems({ versions, base, changelog });
  if (problems.length > 0) {
    for (const p of problems) io.err(`\n✘ ${p}\n`);
    io.err('\n');
    return 1;
  }

  step('Pass');
  info(
    `${headVersion} > ${base.version} and all ${VERSIONED_FILES.length} versioned files are aligned.`,
  );
  info(`${CHANGELOG_FILE} has a section for ${headVersion}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
