// The `Promotion source` check (scripts/promotion-source.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PROMOTIONS, main, sourceProblems } from './promotion-source.mjs';

const REPO = 'example-owner/browser-link';
const FORK = 'someone-else/browser-link';
const HOW = /press the Edit button next to the title/;
const retargetTo = (branch) => new RegExp(`Retarget this pull request to \`${branch}\``);

const pr = (over) => ({ headRepo: REPO, baseRepo: REPO, ...over });
const textOf = (over) => sourceProblems(pr(over)).join('\n');

/** Runs main with an environment; returns the exit code and what was printed. */
function runMain(env) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    return { code: main(env), out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origError;
  }
}

test('the table allows main from beta and beta from staging, nothing else', () => {
  assert.deepEqual(PROMOTIONS, { main: 'beta', beta: 'staging' });
});

test('beta of this repository may enter main', () => {
  assert.deepEqual(sourceProblems(pr({ baseRef: 'main', headRef: 'beta' })), []);
});

test('staging of this repository may enter beta', () => {
  assert.deepEqual(sourceProblems(pr({ baseRef: 'beta', headRef: 'staging' })), []);
});

test('staging to main fails and says to promote through beta', () => {
  const text = textOf({ baseRef: 'main', headRef: 'staging' });
  assert.match(text, /the head branch is `staging`; `main` only accepts `beta`/);
  assert.match(text, /promote through `beta`/);
  assert.match(text, retargetTo('beta'));
  assert.match(text, /change the base branch from `main` to `beta`/);
  assert.match(text, HOW);
});

test('main to beta fails, and is sent to staging', () => {
  const text = textOf({ baseRef: 'beta', headRef: 'main' });
  assert.match(text, /the head branch is `main`; `beta` only accepts `staging`/);
  assert.match(text, retargetTo('staging'));
});

test('ordinary work to main or beta is told to retarget to staging', () => {
  for (const baseRef of ['main', 'beta']) {
    const text = textOf({ baseRef, headRef: 'feat/x' });
    assert.match(text, /ordinary work goes to `staging`/, baseRef);
    assert.match(text, retargetTo('staging'), baseRef);
    assert.match(text, new RegExp(`change the base branch from \`${baseRef}\` to \`staging\``));
    assert.match(text, HOW, baseRef);
  }
});

test('a fork never passes, even from a branch named beta or staging', () => {
  for (const [baseRef, headRef] of [
    ['main', 'beta'],
    ['beta', 'staging'],
    ['main', 'staging'],
    ['beta', 'feat/x'],
  ]) {
    const text = sourceProblems({ headRepo: FORK, baseRepo: REPO, headRef, baseRef }).join('\n');
    assert.match(
      text,
      /comes from `someone-else\/browser-link`, not from `example-owner\/browser-link`/,
      `${headRef} -> ${baseRef}`,
    );
    // A fork's work always goes to staging.
    assert.match(text, retargetTo('staging'), `${headRef} -> ${baseRef}`);
  }
});

test('any other base is not checked', () => {
  for (const baseRef of ['staging', 'feat/x']) {
    assert.deepEqual(sourceProblems({ headRepo: FORK, baseRepo: REPO, headRef: 'x', baseRef }), []);
  }
});

test('repository names compare without case, as GitHub names do', () => {
  assert.deepEqual(
    sourceProblems({
      headRepo: 'Example-Owner/Browser-Link',
      baseRepo: REPO,
      headRef: 'beta',
      baseRef: 'main',
    }),
    [],
  );
});

test('branch names compare exactly: no case folding, no trimming, no refs/heads/ prefix', () => {
  for (const headRef of ['Beta', 'beta ', ' beta', 'refs/heads/beta', 'beta2']) {
    assert.ok(sourceProblems(pr({ baseRef: 'main', headRef })).length >= 1, headRef);
  }
  for (const headRef of ['Staging', 'staging ', 'refs/heads/staging']) {
    assert.ok(sourceProblems(pr({ baseRef: 'beta', headRef })).length >= 1, headRef);
  }
  // A base that only looks like a protected one is another branch: not checked.
  for (const baseRef of ['Main', 'refs/heads/main', 'beta ']) {
    assert.deepEqual(sourceProblems(pr({ baseRef, headRef: 'feat/x' })), [], baseRef);
  }
});

test('missing or empty values fail', () => {
  const cases = [
    { headRepo: '', baseRepo: REPO, headRef: 'beta', baseRef: 'main' },
    { headRepo: null, baseRepo: REPO, headRef: 'beta', baseRef: 'main' },
    { headRepo: undefined, baseRepo: REPO, headRef: 'staging', baseRef: 'beta' },
    { headRepo: REPO, baseRepo: '', headRef: 'beta', baseRef: 'main' },
    { headRepo: REPO, baseRepo: REPO, headRef: '', baseRef: 'main' },
    { headRepo: REPO, baseRepo: REPO, headRef: undefined, baseRef: 'beta' },
    { headRepo: REPO, baseRepo: REPO, headRef: 'beta', baseRef: '' },
    { headRepo: REPO, baseRepo: REPO, headRef: 'beta', baseRef: undefined },
    {},
  ];
  for (const c of cases) assert.ok(sourceProblems(c).length >= 1, JSON.stringify(c));
  assert.match(
    sourceProblems({ headRepo: '', baseRepo: REPO, headRef: 'beta', baseRef: 'main' }).join('\n'),
    /head repository is unknown/,
  );
  assert.match(
    sourceProblems({ headRepo: REPO, baseRepo: REPO, headRef: 'beta' }).join('\n'),
    /base branch is unknown/,
  );
});

test('main exits 0 for an allowed promotion', () => {
  const r = runMain({ HEAD_REPO: REPO, BASE_REPO: REPO, HEAD_REF: 'staging', BASE_REF: 'beta' });
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.match(r.out, /promotion-source: ok, `staging` of .* may enter `beta`/);
});

test('main exits 0 and says the check does not apply for another base', () => {
  const r = runMain({ HEAD_REPO: FORK, BASE_REPO: REPO, HEAD_REF: 'feat/x', BASE_REF: 'staging' });
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.match(r.out, /promotion-source: does not apply to pull requests to `staging`/);
});

test('main exits 1 with every problem on stderr otherwise', () => {
  const fork = runMain({ HEAD_REPO: FORK, BASE_REPO: REPO, HEAD_REF: 'beta', BASE_REF: 'main' });
  assert.equal(fork.code, 1);
  assert.match(fork.err, /^promotion-source: /m);
  assert.match(fork.err, /comes from `someone-else\/browser-link`/);
  assert.match(fork.err, retargetTo('staging'));
  assert.match(fork.err, HOW);

  const empty = runMain({});
  assert.equal(empty.code, 1);
  assert.match(empty.err, /base branch is unknown/);
});
