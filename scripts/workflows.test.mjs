// Structural checks of the GitHub workflows and the Dependabot config that
// carry the branch model: staging is the integration branch, beta the
// pre-release branch and main the published branch; beta accepts only staging
// of this repository, and main only beta.
//
// No YAML parser is a dependency of this repository, so the files are read as
// text: each check finds a block by its indentation and asserts the lines the
// rule depends on.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const workflow = (name) => read(`.github/workflows/${name}`);

const indentOf = (line) => line.length - line.trimStart().length;
const isContent = (line) => line.trim() !== '' && !line.trim().startsWith('#');

/** The lines of the block whose header line matches `header` (header included).
 * A blank line does not end it; a key or a comment at the header's indent or
 * less does (a comment there belongs to what follows). */
function block(lines, header) {
  const start = lines.findIndex((l) => header.test(l));
  if (start === -1) return null;
  const indent = indentOf(lines[start]);
  let end = start + 1;
  while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > indent)) end++;
  return lines.slice(start, end);
}

const linesOf = (text) => text.split(/\r?\n/);
const onBlock = (text) => block(linesOf(text), /^on:\s*$/);
const eventBlock = (text, event) => block(onBlock(text), new RegExp(`^ {2}${event}:\\s*$`));
const jobBlock = (text, job) =>
  block(block(linesOf(text), /^jobs:\s*$/), new RegExp(`^ {2}${job}:\\s*$`));
const listOf = (lines, key) => {
  const line = lines.find((l) => new RegExp(`^\\s*${key}: \\[`).test(l));
  if (!line) return null;
  return /\[([^\]]*)\]/
    .exec(line)[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
};
/** The top-level event names under `on:`. */
const eventsOf = (text) =>
  onBlock(text)
    .slice(1)
    .filter((l) => isContent(l) && indentOf(l) === 2)
    .map((l) => l.trim().replace(/:.*$/, ''));

/** The script of every `run:` step, block scalars included. */
function runScripts(text) {
  const lines = linesOf(text);
  const scripts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length + (lines[i].trimStart().startsWith('- ') ? 2 : 0);
    const body = [m[2]];
    if (/^[|>]/.test(m[2])) {
      let j = i + 1;
      while (j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > keyIndent)) {
        body.push(lines[j]);
        j++;
      }
    }
    scripts.push(body.join('\n'));
  }
  return scripts;
}

const WORKFLOWS = ['ci.yml', 'codeql.yml', 'version-gate.yml', 'promotion-source.yml'];
const BRANCHES = ['main', 'beta', 'staging'];

/** Tracked and new (not ignored) files, the changelog excluded (it is history). */
function repoFiles() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter(
      (f) => f && !f.endsWith('CHANGELOG.md') && existsSync(new URL(`../${f}`, import.meta.url)),
    );
}

test('ci and codeql run on pushes and pull requests for main, beta and staging', () => {
  for (const name of ['ci.yml', 'codeql.yml']) {
    const text = workflow(name);
    assert.deepEqual(listOf(eventBlock(text, 'push'), 'branches'), BRANCHES, name);
    assert.deepEqual(listOf(eventBlock(text, 'pull_request'), 'branches'), BRANCHES, name);
  }
});

test('the release job still runs only on a push to main, after the matrix and the e2e', () => {
  const release = jobBlock(workflow('ci.yml'), 'release');
  assert.ok(release, 'release job');
  assert.ok(
    release.includes("    if: github.event_name == 'push' && github.ref == 'refs/heads/main'"),
    'release condition',
  );
  assert.ok(release.includes('    needs: [ci, e2e]'), 'release needs');
  assert.ok(!release.some((l) => /staging|beta/.test(l)), 'release never names staging or beta');
});

test('the e2e differential and the stable-Chrome report run on pushes to every branch', () => {
  const text = workflow('ci.yml');
  for (const job of ['e2e-diff', 'e2e-stable-issue']) {
    const condition = jobBlock(text, job).find((l) => /^ {4}if:/.test(l));
    for (const b of BRANCHES) {
      assert.ok(condition.includes(`github.ref == 'refs/heads/${b}'`), `${job}: ${b}`);
    }
  }
});

test('the version gate runs on pull requests to main only', () => {
  const text = workflow('version-gate.yml');
  assert.deepEqual(eventsOf(text), ['pull_request']);
  assert.deepEqual(listOf(eventBlock(text, 'pull_request'), 'branches'), ['main']);
});

test('Promotion source runs from the default branch on pull requests to main and beta, edits included', () => {
  const text = workflow('promotion-source.yml');
  assert.deepEqual(eventsOf(text), ['pull_request_target']);
  const event = eventBlock(text, 'pull_request_target');
  assert.deepEqual(listOf(event, 'branches'), ['main', 'beta']);
  assert.deepEqual(listOf(event, 'types'), ['opened', 'reopened', 'synchronize', 'edited']);
  assert.match(text, /^permissions: \{\}$/m);
});

test('Promotion source has the exact job name and never runs pull request head code', () => {
  const text = workflow('promotion-source.yml');
  const job = jobBlock(text, 'promotion-source');
  assert.ok(job, 'promotion-source job');
  assert.ok(job.includes('    name: Promotion source'), 'job name');
  assert.ok(!/github\.head_ref/.test(text), 'no head ref expression');
  const refs = linesOf(text).filter((l) => /^\s*ref:/.test(l));
  assert.deepEqual(
    refs.map((l) => l.trim()),
    ['ref: ${{ github.sha }}'],
    'checkout pinned to the default branch commit',
  );
  assert.match(text, /persist-credentials: false/);
  for (const script of runScripts(text)) {
    assert.ok(!script.includes('${{ github.event.pull_request.head'), script);
    assert.ok(!script.includes('${{'), `no expression inside run: ${script}`);
  }
  // The pull request values reach the script only through env.
  const env = linesOf(text).filter((l) => /github\.event\.pull_request\.(head|base)\./.test(l));
  assert.equal(env.length, 4);
  for (const line of env) {
    assert.match(
      line,
      /^ {10}[A-Z_]+: \$\{\{ github\.event\.pull_request\.(head|base)\.[a-z_.]+ \}\}$/,
    );
  }
});

test('ci.yml has no beta publish job yet', () => {
  const jobs = block(linesOf(workflow('ci.yml')), /^jobs:\s*$/)
    .filter((l) => /^ {2}[a-z0-9-]+:\s*$/.test(l))
    .map((l) => l.trim().replace(/:$/, ''));
  assert.deepEqual(jobs, ['ci', 'e2e', 'e2e-stable', 'e2e-stable-issue', 'e2e-diff', 'release']);
});

test('every action in the workflows is pinned by full commit sha with its version', () => {
  for (const name of WORKFLOWS) {
    for (const line of linesOf(workflow(name)).filter((l) => /^\s*(- )?uses:/.test(l))) {
      assert.match(line, /@[0-9a-f]{40} # v\d/, `${name}: ${line}`);
    }
  }
});

test('Dependabot opens every update against staging', () => {
  const text = read('.github/dependabot.yml');
  const entries = text.split(/^ {2}- package-ecosystem:/m).slice(1);
  assert.equal(entries.length, 2);
  for (const entry of entries) assert.match(entry, /^ {4}target-branch: staging$/m, entry);
});

test('the per-change Dependabot version bump is gone, with every reference to it', () => {
  const workflowFile = ['.github/workflows/dependabot', 'version-bump.yml'].join('-');
  const scriptFile = ['scripts/dependabot', 'bump-version.mjs'].join('-');
  assert.equal(existsSync(new URL(`../${workflowFile}`, import.meta.url)), false);
  assert.equal(existsSync(new URL(`../${scriptFile}`, import.meta.url)), false);
  const names = [
    ['dependabot', 'version-bump'].join('-'),
    ['dependabot', 'bump-version'].join('-'),
  ];
  for (const f of repoFiles()) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    for (const n of names) assert.ok(!text.includes(n), `${f} mentions ${n}`);
  }
});
