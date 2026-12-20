// Pure decisions of the CI version gate (scripts/version-gate.mjs owns the
// I/O and the exit code). The gate runs on pull requests to main, which are
// releases. The contract, in plain words:
//   1. All files in VERSIONED_FILES carry the same version.
//   2. That version is plain MAJOR.MINOR.PATCH and strictly greater than
//      the server version on origin/main.
//   3. packages/server/CHANGELOG.md has exactly one section for that version
//      (changelogSectionProblem below).
//
// evaluateGate runs checks 1 and 2 in that order and stops at the first
// failure, so `reasons` holds at most one entry. Each reason has a stable
// `code` and the human-readable `message` the gate prints.

import { VERSIONED_FILES, checkAlignment, compareSemver, parseSemver } from './versions.mjs';

/**
 * @param {{ versions: Record<string, string>, baseVersion: string | undefined | null }} input
 *   `versions` maps each versioned file to its version on the PR head;
 *   `baseVersion` is the server version on the base branch, or nullish
 *   when it could not be read.
 * @returns {{ ok: boolean, reasons: { code: string, message: string }[], headVersion: string | null }}
 */
export function evaluateGate({ versions, baseVersion }) {
  const failWith = (code, message, headVersion = null) => ({
    ok: false,
    reasons: [{ code, message }],
    headVersion,
  });

  const alignment = checkAlignment(versions);
  if (!alignment.aligned) {
    const lines = Object.entries(versions)
      .map(([file, version]) => `  ${version}  ${file}`)
      .join('\n');
    return failWith(
      'misaligned',
      `Version fields are not aligned across the monorepo:\n${lines}\n\n` +
        `A pull request to main must set ALL of these to the same number.\n` +
        `Run \`pnpm run release -- <patch|minor|major>\` on staging to do it correctly,\n` +
        `or edit each file by hand.`,
    );
  }

  const headVersion = alignment.version;
  const headSemver = parseSemver(headVersion);
  if (!headSemver) {
    return failWith(
      'head-not-semver',
      `Version "${headVersion}" is not semver MAJOR.MINOR.PATCH.`,
      headVersion,
    );
  }

  if (baseVersion === undefined || baseVersion === null) {
    return failWith('base-missing', 'No base version to compare against.', headVersion);
  }
  const baseSemver = parseSemver(baseVersion);
  if (!baseSemver) {
    return failWith(
      'base-not-semver',
      `Version "${baseVersion}" on origin/main is not semver MAJOR.MINOR.PATCH.`,
      headVersion,
    );
  }

  if (compareSemver(headSemver, baseSemver) <= 0) {
    return failWith(
      'not-greater',
      `Version on this PR (${headVersion}) is not strictly greater than origin/main (${baseVersion}).\n\n` +
        `Every pull request to main is a release and must carry a new version.\n` +
        `Prepare it in a pull request to staging: \`pnpm run release -- <patch|minor|major>\`\n` +
        `on a clean staging, or bump the ${VERSIONED_FILES.length} versioned files by hand.`,
      headVersion,
    );
  }

  return { ok: true, reasons: [], headVersion };
}

export const CHANGELOG_FILE = 'packages/server/CHANGELOG.md';

const SECTION_HEADING = /^## \[([^\]]*)\]/;

/** `text` with every regular-expression metacharacter escaped, so it matches itself. */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What is wrong with the changelog section for `version`, or null when it is
 * sound. The file needs exactly one heading `## [<version>](<compare-url>) (YYYY-MM-DD)`
 * and, before the next `## [` heading (or the end of the file), at least one
 * line that is neither blank nor a heading: a `### Changes` heading alone is
 * not content.
 *
 * @param {string} text the whole changelog
 * @param {string} version the version of the pull request
 * @returns {{ code: string, message: string } | null}
 */
export function changelogSectionProblem(text, version) {
  const expected = `\`## [${version}](<compare-url>) (YYYY-MM-DD)\``;
  const lines = String(text).split(/\r?\n/);
  const headings = [];
  lines.forEach((line, index) => {
    const m = SECTION_HEADING.exec(line);
    if (m) headings.push({ index, version: m[1] });
  });
  const own = headings.filter((h) => h.version === version);
  if (own.length === 0) {
    return {
      code: 'changelog-missing-section',
      message:
        `${CHANGELOG_FILE} has no section for ${version}.\n` +
        `Add one at the top: a heading ${expected} followed by the changes of this release.`,
    };
  }
  if (own.length > 1) {
    return {
      code: 'changelog-duplicate-section',
      message: `${CHANGELOG_FILE} has ${own.length} sections for ${version}; keep exactly one.`,
    };
  }
  const { index } = own[0];
  const heading = lines[index];
  const escaped = escapeRegExp(version);
  const wellFormed = new RegExp(
    `^## \\[${escaped}\\]\\([^()\\s]+\\) \\(\\d{4}-\\d{2}-\\d{2}\\)\\s*$`,
  );
  if (!wellFormed.test(heading)) {
    return {
      code: 'changelog-bad-heading',
      message: `${CHANGELOG_FILE}: the heading "${heading}" is not in the format: expected ${expected}.`,
    };
  }
  const next = headings.find((h) => h.index > index);
  const body = lines.slice(index + 1, next ? next.index : lines.length);
  if (!body.some((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))) {
    return {
      code: 'changelog-empty-section',
      message:
        `${CHANGELOG_FILE}: the section for ${version} is empty.\n` +
        `Write at least one line describing the changes before the next \`## [\` heading.`,
    };
  }
  return null;
}
