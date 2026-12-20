// The push guard backed by privacy-audit receipts (scripts/privacy-audit.mjs).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decide, decideStop, isPushCommand, receiptPath } from './privacy-audit.mjs';

const SCRIPT = resolve(import.meta.dirname, 'privacy-audit.mjs');

test('receiptPath puts the receipt inside the git directory', () => {
  assert.equal(
    receiptPath('/repo/.git', 'abc123').replaceAll('\\', '/'),
    '/repo/.git/privacy-audit/abc123',
  );
});

test('isPushCommand detects plain and decorated pushes', () => {
  for (const cmd of [
    'git push',
    'git push origin main',
    'git push --force-with-lease origin feat/x',
    'git -C some/dir push',
    'git -c core.editor=true push origin x',
    'git --no-pager push',
    'FOO=1 git push',
    'git status && git push origin x',
    'git add . ; git push',
    'echo hi || git push',
    'git commit -m "msg" && git push',
    'git log\ngit push',
    'bash -c "git push origin x"',
    'sudo git push',
  ]) {
    assert.equal(isPushCommand(cmd), true, cmd);
  }
});

test('isPushCommand ignores dry runs, other commands and quoted text', () => {
  for (const cmd of [
    'git push --dry-run',
    'git push -n origin x',
    'git status',
    'git pull',
    'git commit -m "do not git push yet"',
    'git commit -m "first; git push"',
    'echo "git push"',
    'gh pr create --title t --body b',
    'gh pr create && git status',
    'pnpm test',
    'git log --grep push',
    '',
  ]) {
    assert.equal(isPushCommand(cmd), false, cmd);
  }
});

test('isPushCommand is false for non-string input', () => {
  assert.equal(isPushCommand(undefined), false);
  assert.equal(isPushCommand(null), false);
  assert.equal(isPushCommand(42), false);
});

test('decide allows anything that is not a push', () => {
  assert.deepEqual(decide({ isPush: false, clean: false, hasReceipt: false }), {
    allow: true,
    reason: '',
  });
});

test('decide blocks a push with uncommitted changes to tracked files', () => {
  const d = decide({ isPush: true, clean: false, hasReceipt: true });
  assert.equal(d.allow, false);
  assert.match(d.reason, /commit or stash first: the audit covers a committed tree/);
});

test('decide blocks a push without a receipt and names the auditor', () => {
  const d = decide({ isPush: true, clean: true, hasReceipt: false });
  assert.equal(d.allow, false);
  assert.match(d.reason, /privacy-auditor/);
  assert.match(d.reason, /do not (write|record) the receipt yourself/i);
});

test('decide allows a push of a clean, audited tree', () => {
  assert.deepEqual(decide({ isPush: true, clean: true, hasReceipt: true }), {
    allow: true,
    reason: '',
  });
});

test('decideStop never blocks while the stop hook is already active', () => {
  assert.deepEqual(decideStop({ stopHookActive: true, aheadCount: 3, hasReceipt: false }), {
    block: false,
    reason: '',
  });
});

test('decideStop does not block when nothing is committed beyond the remote', () => {
  assert.deepEqual(decideStop({ stopHookActive: false, aheadCount: 0, hasReceipt: false }), {
    block: false,
    reason: '',
  });
});

test('decideStop does not block commits ahead that have a receipt', () => {
  assert.deepEqual(decideStop({ stopHookActive: false, aheadCount: 2, hasReceipt: true }), {
    block: false,
    reason: '',
  });
});

test('decideStop blocks unaudited commits and asks for the auditor', () => {
  const d = decideStop({ stopHookActive: false, aheadCount: 1, hasReceipt: false });
  assert.equal(d.block, true);
  assert.match(d.reason, /not audited/);
  assert.match(d.reason, /privacy-auditor/);
  assert.match(d.reason, /before reporting the work as done/);
  assert.match(d.reason, /do not (write|record) the receipt yourself/i);
});

// End to end against a throwaway repository.
let repo;
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const run = (args, input) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, input, encoding: 'utf8' });
const hookEvent = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'privacy-audit-'));
  git('init', '-q');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'author@example.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'first');
});

after(() => {
  rmSync(repo, { recursive: true, force: true });
});

test('check fails and names the tree when no receipt exists', () => {
  const r = run(['check']);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, new RegExp(git('rev-parse', 'HEAD^{tree}')));
});

test('hook blocks a push without a receipt (exit 2, reason on stderr)', () => {
  const r = run(['hook'], hookEvent('git push origin x'));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /privacy-auditor/);
  assert.equal(r.stdout, '');
});

test('hook blocks a push to staging, or of a branch for a pull request to staging, without a receipt', () => {
  for (const cmd of [
    'git push origin staging',
    'git push origin HEAD:staging',
    'git push -u origin fix/a-bug',
    'git push --set-upstream origin feat/x',
  ]) {
    const r = run(['hook'], hookEvent(cmd));
    assert.equal(r.status, 2, cmd);
    assert.match(r.stderr, /no privacy audit receipt/, cmd);
  }
});

test('hook lets other commands through silently', () => {
  for (const cmd of ['git status', 'git push --dry-run', 'gh pr create --title t']) {
    const r = run(['hook'], hookEvent(cmd));
    assert.equal(r.status, 0, cmd);
    assert.equal(r.stdout + r.stderr, '', cmd);
  }
});

test('hook lets other tools through', () => {
  const r = run(['hook'], JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } }));
  assert.equal(r.status, 0);
  assert.equal(r.stdout + r.stderr, '');
});

test('hook never breaks on empty or malformed input', () => {
  for (const input of ['', '   ', 'not json', '{"tool_name":', '[]', 'null']) {
    const r = run(['hook'], input);
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(r.stdout + r.stderr, '', JSON.stringify(input));
  }
});

test('record writes a receipt inside the git directory, check and hook then pass', () => {
  const tree = git('rev-parse', 'HEAD^{tree}');
  const head = git('rev-parse', 'HEAD');
  const r = run(['record']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(tree));
  const file = receiptPath(resolve(repo, git('rev-parse', '--git-dir')), tree);
  assert.ok(existsSync(file));
  const body = readFileSync(file, 'utf8');
  assert.match(body, /\d{4}-\d{2}-\d{2}T/);
  assert.match(body, new RegExp(head));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(run(['check']).status, 0);
  assert.equal(run(['hook'], hookEvent('git push origin x')).status, 0);
});

test('a new commit changes the tree and invalidates the receipt', () => {
  writeFileSync(join(repo, 'b.txt'), 'two\n');
  git('add', 'b.txt');
  git('commit', '-q', '-m', 'second');
  assert.equal(run(['check']).status, 1);
  assert.equal(run(['hook'], hookEvent('git push')).status, 2);
});

test('hook run from a subdirectory of the repository still guards the push', () => {
  const sub = join(repo, 'nested');
  mkdirSync(sub, { recursive: true });
  const r = spawnSync(process.execPath, [SCRIPT, 'hook'], {
    cwd: sub,
    input: JSON.stringify({
      tool_name: 'Bash',
      cwd: sub,
      tool_input: { command: 'git push' },
    }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /no privacy audit receipt/);
});

describe('hook outside any repository', () => {
  let outside;
  const hookFrom = (command) =>
    spawnSync(process.execPath, [SCRIPT, 'hook'], {
      cwd: outside,
      input: JSON.stringify({ tool_name: 'Bash', cwd: outside, tool_input: { command } }),
      encoding: 'utf8',
    });

  before(() => {
    outside = mkdtempSync(join(tmpdir(), 'privacy-audit-outside-'));
  });

  after(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  test('blocks a push it cannot check, saying where to push from', () => {
    const r = hookFrom('git push origin x');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /push is blocked/);
    assert.match(r.stderr, /could not read the repository state/);
    assert.match(r.stderr, /repository root/);
    assert.equal(r.stdout, '');
  });

  test('lets a command that is not a push through silently', () => {
    const r = hookFrom('git status');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '');
  });
});

test('uncommitted changes to tracked files block the push and the record', () => {
  assert.equal(run(['record']).status, 0);
  writeFileSync(join(repo, 'a.txt'), 'changed\n');
  const h = run(['hook'], hookEvent('git push'));
  assert.equal(h.status, 2);
  assert.match(h.stderr, /commit or stash first/);
  const rec = run(['record']);
  assert.equal(rec.status, 1);
  assert.match(rec.stderr, /uncommitted/);
  git('checkout', '--', 'a.txt');
});

test('untracked files do not count as uncommitted changes', () => {
  writeFileSync(join(repo, 'untracked.txt'), 'x\n');
  assert.equal(run(['hook'], hookEvent('git push')).status, 0);
});

// The stop subcommand, in its own repository with a bare local `origin`.
describe('stop subcommand', () => {
  let work;
  let remote;
  let bare;
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const stop = (cwd, event) =>
    spawnSync(process.execPath, [SCRIPT, 'stop'], {
      cwd,
      input: typeof event === 'string' ? event : JSON.stringify(event),
      encoding: 'utf8',
    });
  const init = (dir) => {
    g(dir, 'init', '-q', '-b', 'main');
    g(dir, 'config', 'user.name', 'Test Author');
    g(dir, 'config', 'user.email', 'author@example.com');
    g(dir, 'config', 'commit.gpgsign', 'false');
  };

  before(() => {
    bare = mkdtempSync(join(tmpdir(), 'privacy-audit-bare-'));
    remote = join(bare, 'origin.git');
    work = mkdtempSync(join(tmpdir(), 'privacy-audit-stop-'));
    g(bare, 'init', '-q', '--bare', '-b', 'main', remote);
    init(work);
    writeFileSync(join(work, 'a.txt'), 'one\n');
    g(work, 'add', 'a.txt');
    g(work, 'commit', '-q', '-m', 'first');
    g(work, 'remote', 'add', 'origin', remote);
    g(work, 'push', '-q', 'origin', 'main');
  });

  after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  test('exits 0 silently with no commits ahead of the remote', () => {
    const r = stop(work, { stop_hook_active: false, cwd: work });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '');
  });

  test('exits 2 with the reason on stderr for one unaudited commit ahead', () => {
    writeFileSync(join(work, 'b.txt'), 'two\n');
    g(work, 'add', 'b.txt');
    g(work, 'commit', '-q', '-m', 'second');
    const r = stop(work, { stop_hook_active: false, cwd: work });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /privacy-auditor/);
    assert.match(r.stderr, /not audited/);
    assert.equal(r.stdout, '');
  });

  test('works when started from a directory outside any repository', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'privacy-audit-elsewhere-'));
    try {
      const r = stop(elsewhere, { stop_hook_active: false, cwd: work });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /not audited/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test('exits 0 when the hook is already active, even with unaudited commits', () => {
    const r = stop(work, { stop_hook_active: true, cwd: work });
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  });

  test('exits 0 on empty or malformed input', () => {
    for (const input of ['', '   ', 'not json', '{"stop_hook_active":', '[]', 'null']) {
      const r = stop(work, input);
      assert.equal(r.status, 0, JSON.stringify(input));
      assert.equal(r.stdout + r.stderr, '', JSON.stringify(input));
    }
  });

  test('exits 0 after the receipt is recorded for the tree', () => {
    const rec = spawnSync(process.execPath, [SCRIPT, 'record'], { cwd: work, encoding: 'utf8' });
    assert.equal(rec.status, 0, rec.stderr);
    const r = stop(work, { stop_hook_active: false, cwd: work });
    assert.equal(r.status, 0);
    assert.equal(r.stdout + r.stderr, '');
  });

  test('exits 0 when the repository has no origin', () => {
    const solo = mkdtempSync(join(tmpdir(), 'privacy-audit-solo-'));
    try {
      init(solo);
      writeFileSync(join(solo, 'a.txt'), 'one\n');
      g(solo, 'add', 'a.txt');
      g(solo, 'commit', '-q', '-m', 'first');
      const r = stop(solo, { stop_hook_active: false, cwd: solo });
      assert.equal(r.status, 0);
      assert.equal(r.stdout + r.stderr, '');
    } finally {
      rmSync(solo, { recursive: true, force: true });
    }
  });
});

// Work branched from staging (or beta) is measured against it: the commits
// counted are those in none of origin/staging, origin/beta and origin/main.
describe('stop subcommand with a staging branch', () => {
  let work;
  let bare;
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const stop = (cwd) =>
    spawnSync(process.execPath, [SCRIPT, 'stop'], {
      cwd,
      input: JSON.stringify({ stop_hook_active: false, cwd }),
      encoding: 'utf8',
    });
  const commit = (name) => {
    writeFileSync(join(work, name), `${name}\n`);
    g(work, 'add', name);
    g(work, 'commit', '-q', '-m', name);
  };

  before(() => {
    bare = mkdtempSync(join(tmpdir(), 'privacy-audit-bare-staging-'));
    const remote = join(bare, 'origin.git');
    work = mkdtempSync(join(tmpdir(), 'privacy-audit-staging-'));
    g(bare, 'init', '-q', '--bare', '-b', 'main', remote);
    g(work, 'init', '-q', '-b', 'main');
    g(work, 'config', 'user.name', 'Test Author');
    g(work, 'config', 'user.email', 'author@example.com');
    g(work, 'config', 'commit.gpgsign', 'false');
    commit('a.txt');
    g(work, 'remote', 'add', 'origin', remote);
    g(work, 'push', '-q', 'origin', 'main');
    // staging is one commit ahead of main on the remote.
    g(work, 'checkout', '-q', '-b', 'staging');
    commit('b.txt');
    g(work, 'push', '-q', 'origin', 'staging');
    // origin/HEAD names main, as in a clone whose default branch is main.
    g(work, 'remote', 'set-head', 'origin', 'main');
    g(work, 'checkout', '-q', '-b', 'feat/x');
  });

  after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  test('a branch from staging with no new commit is not asked for an audit', () => {
    const r = stop(work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '');
  });

  test('a new commit on a branch from staging is asked for an audit', () => {
    commit('c.txt');
    const r = stop(work);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not audited/);
  });

  test('a branch from beta with no new commit is not asked for an audit', () => {
    // beta is one commit ahead of staging and main on the remote.
    g(work, 'checkout', '-q', '-b', 'beta', 'origin/staging');
    commit('d.txt');
    g(work, 'push', '-q', 'origin', 'beta');
    g(work, 'checkout', '-q', '-b', 'fix/y', 'origin/beta');
    const r = stop(work);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout + r.stderr, '');
  });
});

test('unknown commands exit 2 with a usage message', () => {
  const r = run(['nope']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage/i);
});

// The hooks must not depend on the directory the session is in.
test('settings register both hooks by project directory, without a shell', () => {
  const settings = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '..', '.claude', 'settings.json'), 'utf8'),
  );
  const commandHooks = (event) =>
    (settings.hooks[event] ?? [])
      .flatMap((entry) => entry.hooks)
      .filter((h) => h.type === 'command');
  for (const [event, sub] of [
    ['PreToolUse', 'hook'],
    ['Stop', 'stop'],
  ]) {
    const hooks = commandHooks(event);
    assert.equal(hooks.length, 1, event);
    assert.equal(hooks[0].command, 'node', event);
    assert.deepEqual(
      hooks[0].args,
      ['${CLAUDE_PROJECT_DIR}/scripts/privacy-audit.mjs', sub],
      event,
    );
  }
});
