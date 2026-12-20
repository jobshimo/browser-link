import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  RELEASE_BASE_BRANCH,
  buildReleasePrBody,
  releaseDoneInstructions,
} from './release-text.mjs';

// Character classes keep these literals out of the repository-wide grep
// that asserts no script or workflow mentions them.
const FORBIDDEN_PUBLISH = /(pnpm|npm) publi[s]h/;
const FORBIDDEN_FINALIZE = /release-finali[z]e/;
const FORBIDDEN = new RegExp(`${FORBIDDEN_PUBLISH.source}|${FORBIDDEN_FINALIZE.source}`);

const entry = '## [0.46.0] (2026-11-09)\n\n### Features\n\n* something\n';

test('the release is prepared in a pull request to staging', () => {
  assert.equal(RELEASE_BASE_BRANCH, 'staging');
});

test('the release PR body states that merging it into staging publishes nothing, and what follows', () => {
  const body = buildReleasePrBody({ version: '0.46.0', changelogEntry: entry });
  assert.match(body, /^Prepare release `v0\.46\.0`\./);
  assert.match(body, /Merging this pull request into `staging` publishes nothing\./);
  assert.match(
    body,
    /pull request from `staging` to `beta`, then from `beta` to `main`, each merged with a merge commit/,
  );
  assert.match(body, /The merge into `main` runs the `ci` workflow on `main`/);
  assert.match(body, /smoke-tests the npm tarball/);
  assert.match(body, /creates the tag `v0\.46\.0` and the GitHub Release/);
  assert.match(body, /publishes `@jobshimo\/browser-link@0\.46\.0` to npm with OIDC provenance/);
  assert.match(body, /Nothing is manual after the merge into `main`\./);
  assert.ok(body.endsWith(entry), 'the changelog entry closes the body');
});

test('the release PR body mentions no manual publish and no finalize workflow', () => {
  const body = buildReleasePrBody({ version: '0.46.0', changelogEntry: entry });
  assert.doesNotMatch(body, FORBIDDEN_PUBLISH);
  assert.doesNotMatch(body, FORBIDDEN_FINALIZE);
  assert.doesNotMatch(body, /remains manual/i);
});

test('the final instructions list the release steps after the preparation pull request', () => {
  const text = releaseDoneInstructions('0.46.0').join('\n');
  assert.match(text, /Release preparation pull request opened for v0\.46\.0 against staging\./);
  assert.match(text, /^1\. .*pull request from staging to beta/m);
  assert.match(text, /^2\. .*pull request from beta to main/m);
  assert.match(text, /^3\. .*pull request from main to staging/m);
  assert.match(text, /merge commit, never squash or rebase/);
  assert.match(text, /publishes to npm/);
  assert.match(text, /experimental/);
  assert.doesNotMatch(text, FORBIDDEN);
});
