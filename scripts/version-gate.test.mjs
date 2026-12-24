// The version gate's command (scripts/version-gate.mjs): what it reports and
// its exit code, with the reads of the tree and of origin/main injected.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { VERSIONED_FILES } from './lib/versions.mjs';
import { gateProblems, main } from './version-gate.mjs';

const aligned = (version) => Object.fromEntries(VERSIONED_FILES.map((file) => [file, version]));
const changelogFor = (version, body = '- a change\n') =>
  `# Changelog\n\n## [${version}](https://github.com/example/repo/compare/v0.45.0...v${version}) (2026-01-02)\n\n${body}\n## [0.45.0](https://github.com/example/repo/compare/v0.44.0...v0.45.0) (2026-01-01)\n\n- older\n`;

/** Runs main with fake reads; returns the exit code and what was printed. */
function runMain({ versions, base, changelog }) {
  let out = '';
  let err = '';
  const code = main({
    readVersions: () => versions,
    readBaseVersion: () => base,
    readChangelog: () => {
      if (changelog instanceof Error) throw changelog;
      return changelog;
    },
    out: (s) => (out += s),
    err: (s) => (err += s),
  });
  return { code, out, err };
}

test('gateProblems is empty for an aligned, greater version with its changelog section', () => {
  const r = gateProblems({
    versions: aligned('0.46.0'),
    base: { version: '0.45.0' },
    changelog: { text: changelogFor('0.46.0') },
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.headVersion, '0.46.0');
});

test('gateProblems reports a missing changelog section together with a version not greater', () => {
  const r = gateProblems({
    versions: aligned('0.45.0'),
    base: { version: '0.45.0' },
    changelog: { text: '# Changelog\n\n## [0.44.0](https://example.com/c) (2026-01-01)\n\n- x\n' },
  });
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0], /not strictly greater than origin\/main/);
  assert.match(r.problems[1], /no section for 0\.45\.0/);
});

test('gateProblems does not read the changelog for a misaligned head', () => {
  const versions = { ...aligned('0.46.0'), 'packages/shared/package.json': '0.45.0' };
  const r = gateProblems({ versions, base: { version: '0.45.0' }, changelog: { text: '' } });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /not aligned/);
});

test('gateProblems explains an unreadable origin/main and an unreadable changelog', () => {
  const r = gateProblems({
    versions: aligned('0.46.0'),
    base: { error: new Error('bad revision') },
    changelog: { error: new Error('ENOENT') },
  });
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0], /Could not read `packages\/server\/package\.json` from origin\/main/);
  assert.match(r.problems[0], /bad revision/);
  assert.match(r.problems[1], /Could not read `packages\/server\/CHANGELOG\.md`: ENOENT/);
});

test('main exits 0 and prints the pass line when every check holds', () => {
  const r = runMain({
    versions: aligned('0.46.0'),
    base: { version: '0.45.0' },
    changelog: changelogFor('0.46.0'),
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.match(r.out, /0\.46\.0 > 0\.45\.0/);
  assert.match(r.out, /CHANGELOG\.md has a section for 0\.46\.0/);
});

test('main exits 1 with the changelog problem on stderr when the section is empty', () => {
  const r = runMain({
    versions: aligned('0.46.0'),
    base: { version: '0.45.0' },
    changelog: changelogFor('0.46.0', '### Changes\n'),
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /✘ .*section for 0\.46\.0 is empty/);
});

test('main exits 1 when the version is not greater, and names the release flow', () => {
  const r = runMain({
    versions: aligned('0.45.0'),
    base: { version: '0.45.0' },
    changelog: changelogFor('0.45.0'),
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /not strictly greater than origin\/main \(0\.45\.0\)/);
  assert.match(r.err, /pull request to staging/);
});

test('main exits 1 when the changelog cannot be read', () => {
  const r = runMain({
    versions: aligned('0.46.0'),
    base: { version: '0.45.0' },
    changelog: new Error('ENOENT: no such file'),
  });
  assert.equal(r.code, 1);
  assert.match(r.err, /Could not read `packages\/server\/CHANGELOG\.md`/);
});
