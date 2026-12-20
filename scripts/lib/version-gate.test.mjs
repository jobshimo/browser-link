import { test } from 'node:test';
import assert from 'node:assert/strict';

import { VERSIONED_FILES } from './versions.mjs';
import { changelogSectionProblem, evaluateGate } from './version-gate.mjs';

const aligned = (version) => Object.fromEntries(VERSIONED_FILES.map((file) => [file, version]));
const codes = (result) => result.reasons.map((reason) => reason.code);

test('evaluateGate passes when aligned and strictly greater than the base', () => {
  const result = evaluateGate({ versions: aligned('0.46.0'), baseVersion: '0.45.0' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.headVersion, '0.46.0');
});

test('evaluateGate fails when the version equals the base', () => {
  const result = evaluateGate({ versions: aligned('0.45.0'), baseVersion: '0.45.0' });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['not-greater']);
  assert.match(
    result.reasons[0].message,
    /\(0\.45\.0\) is not strictly greater than origin\/main \(0\.45\.0\)/,
  );
});

test('evaluateGate fails when the version is lower than the base', () => {
  const result = evaluateGate({ versions: aligned('0.44.9'), baseVersion: '0.45.0' });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['not-greater']);
});

test('evaluateGate fails when the versioned files are misaligned', () => {
  const versions = { ...aligned('0.46.0'), 'packages/shared/package.json': '0.45.0' };
  const result = evaluateGate({ versions, baseVersion: '0.45.0' });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['misaligned']);
  assert.match(result.reasons[0].message, /not aligned/);
  assert.match(result.reasons[0].message, /0\.45\.0 {2}packages\/shared\/package\.json/);
});

test('evaluateGate fails on a prerelease head version', () => {
  const result = evaluateGate({ versions: aligned('1.0.0-rc.1'), baseVersion: '0.45.0' });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['head-not-semver']);
});

test('evaluateGate fails on a non-semver base version', () => {
  const result = evaluateGate({ versions: aligned('0.46.0'), baseVersion: '0.45.0-beta' });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['base-not-semver']);
});

test('evaluateGate reports a missing base only after the head checks pass', () => {
  const missing = evaluateGate({ versions: aligned('0.46.0'), baseVersion: undefined });
  assert.deepEqual(codes(missing), ['base-missing']);
  const misaligned = { ...aligned('0.46.0'), 'package.json': '0.1.0' };
  assert.deepEqual(codes(evaluateGate({ versions: misaligned, baseVersion: undefined })), [
    'misaligned',
  ]);
});

const section = (version, body = '### Changes\n\n- something changed\n') =>
  `## [${version}](https://github.com/example/repo/compare/v0.0.1...v${version}) (2026-01-02)\n\n${body}`;
const changelog = (...sections) => `# Changelog\n\n${sections.join('\n')}`;

test('changelogSectionProblem passes for one well-formed section with content', () => {
  assert.equal(
    changelogSectionProblem(changelog(section('0.46.0'), section('0.45.0')), '0.46.0'),
    null,
  );
  // The section may be the last one in the file, and CRLF line endings are read.
  const crlf = changelog(section('0.46.0')).replace(/\n/g, '\r\n');
  assert.equal(changelogSectionProblem(crlf, '0.46.0'), null);
});

test('changelogSectionProblem fails when the version has no section', () => {
  const problem = changelogSectionProblem(changelog(section('0.45.0')), '0.46.0');
  assert.equal(problem.code, 'changelog-missing-section');
  assert.match(problem.message, /packages\/server\/CHANGELOG\.md has no section for 0\.46\.0/);
  assert.match(problem.message, /## \[0\.46\.0\]\(<compare-url>\) \(YYYY-MM-DD\)/);
  // A version that only starts like the one asked for is another version.
  assert.equal(
    changelogSectionProblem(changelog(section('0.46.01')), '0.46.0').code,
    'changelog-missing-section',
  );
});

test('changelogSectionProblem reads regular-expression characters in the version literally', () => {
  // The heading is matched as written: the version is text, not a pattern.
  for (const odd of ['1.4.(90)', '1.4.90\\d', '1.4.(90', '1.4.9+']) {
    const own = `## [${odd}](https://github.com/example/repo/compare/v0.0.1...v1) (2026-01-02)\n\n- a change\n`;
    assert.equal(changelogSectionProblem(changelog(own), odd), null, odd);
  }
  // The section of the real version is not the section of a text that merely matches as a pattern.
  const real = changelog(section('1.4.90'));
  assert.equal(changelogSectionProblem(real, '1.4.(90)').code, 'changelog-missing-section');
  assert.equal(changelogSectionProblem(real, '1.4.90\\d').code, 'changelog-missing-section');
});

test('changelogSectionProblem fails on two sections for the same version', () => {
  const problem = changelogSectionProblem(
    changelog(section('0.46.0'), section('0.46.0')),
    '0.46.0',
  );
  assert.equal(problem.code, 'changelog-duplicate-section');
  assert.match(problem.message, /2 sections for 0\.46\.0/);
});

test('changelogSectionProblem fails on a heading without the compare link or the date', () => {
  for (const heading of [
    '## [0.46.0] (2026-01-02)',
    '## [0.46.0](https://github.com/example/repo/compare/v0.45.0...v0.46.0)',
    '## [0.46.0](https://github.com/example/repo/compare/v0.45.0...v0.46.0) (2 Jan 2026)',
    '## [0.46.0]() (2026-01-02)',
  ]) {
    const problem = changelogSectionProblem(`# Changelog\n\n${heading}\n\n- a change\n`, '0.46.0');
    assert.equal(problem?.code, 'changelog-bad-heading', heading);
    assert.match(problem.message, /expected `## \[0\.46\.0\]\(<compare-url>\) \(YYYY-MM-DD\)`/);
    assert.ok(problem.message.includes(heading), heading);
  }
});

test('changelogSectionProblem fails on a section with no content line before the next one', () => {
  for (const body of ['', '\n\n', '### Changes\n\n', '   \n### Fixes\n']) {
    const problem = changelogSectionProblem(
      changelog(section('0.46.0', body), section('0.45.0')),
      '0.46.0',
    );
    assert.equal(problem?.code, 'changelog-empty-section', JSON.stringify(body));
    assert.match(problem.message, /section for 0\.46\.0 is empty/);
  }
  // Empty at the end of the file too.
  assert.equal(
    changelogSectionProblem(changelog(section('0.46.0', '\n')), '0.46.0').code,
    'changelog-empty-section',
  );
});
