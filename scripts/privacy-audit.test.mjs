// The push guard backed by privacy-audit receipts (scripts/privacy-audit.mjs).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decide, decideStop, isPushCommand, pushTarget, receiptPath } from './privacy-audit.mjs';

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

// The guard judges the repository the push runs in, not only the session's.
describe('pushTarget', () => {
  const base = resolve(tmpdir(), 'pt-base');
  test('is the starting directory for a plain push', () => {
    assert.deepEqual(pushTarget('git push origin x', base), { dir: base });
  });
  test('composes -C options, each relative one against the previous', () => {
    assert.deepEqual(pushTarget('git -C a -C b push', base), { dir: resolve(base, 'a', 'b') });
    assert.deepEqual(pushTarget(`git -C a -C "${resolve(tmpdir(), 'abs')}" push`, base), {
      dir: resolve(tmpdir(), 'abs'),
    });
  });
  test('follows cd segments before the push', () => {
    assert.deepEqual(pushTarget('cd a && cd b && git push', base), {
      dir: resolve(base, 'a', 'b'),
    });
    assert.deepEqual(pushTarget('cd "a b" && git -C c push', base), {
      dir: resolve(base, 'a b', 'c'),
    });
  });
  test('ignores a cd that comes after the push', () => {
    assert.deepEqual(pushTarget('git push && cd a', base), { dir: base });
  });
  test('keeps the starting directory for a push hidden in a wrapper', () => {
    assert.deepEqual(pushTarget('bash -c "git push"', base), { dir: base });
  });
  test('a tilde is dynamic only at the start of a path', () => {
    const short = pushTarget('git -C C:\\Work\\SHORTN~1\\x push', 'C:\\repo', 'win32');
    assert.deepEqual(short, { dir: 'C:\\Work\\SHORTN~1\\x' });
    assert.deepEqual(pushTarget('git -C /c/PROGRA~1/x push', 'C:\\repo', 'win32'), {
      dir: 'C:\\PROGRA~1\\x',
    });
    for (const platform of ['win32', 'linux']) {
      for (const cmd of ['git -C ~/x push', 'git -C ~ push', 'cd ~user/x && git push']) {
        assert.equal(typeof pushTarget(cmd, '/base', platform).unknown, 'string', cmd);
      }
    }
  });
  test('on win32 maps the MSYS drive form to a drive path', () => {
    const cwd = 'C:\\repo';
    assert.deepEqual(pushTarget('git -C /c/Users/x push', cwd, 'win32'), { dir: 'C:\\Users\\x' });
    assert.deepEqual(pushTarget('cd /d && git push', cwd, 'win32'), { dir: 'D:\\' });
    assert.deepEqual(pushTarget('cd /d/a/b && git push', cwd, 'win32'), { dir: 'D:\\a\\b' });
  });
  test('on win32 any other POSIX-style absolute path is unknown', () => {
    for (const cmd of ['cd /tmp/x && git push', 'git -C /usr/src push', 'cd /cc/x && git push']) {
      const t = pushTarget(cmd, 'C:\\repo', 'win32');
      assert.equal(typeof t.unknown, 'string', cmd);
    }
  });
  test('on other platforms the MSYS form is left alone', () => {
    assert.deepEqual(pushTarget('git -C /c/x push', '/base', 'linux'), { dir: resolve('/c/x') });
    assert.deepEqual(pushTarget('cd /tmp/x && git push', '/base', 'linux'), {
      dir: resolve('/tmp/x'),
    });
  });
  test('cannot tell for dynamic paths, odd cd forms and --git-dir or --work-tree', () => {
    for (const cmd of [
      'cd "$HOME" && git push',
      'cd `pwd` && git push',
      'cd ~ && git push',
      'cd %CD% && git push',
      'cd * && git push',
      'cd && git push',
      'cd - && git push',
      'cd a b && git push',
      'git -C "$X" push',
      'git -C ~/r push',
      'git --git-dir=x push',
      'git --git-dir x push',
      'git --work-tree=x push',
    ]) {
      const t = pushTarget(cmd, base);
      assert.equal(typeof t.unknown, 'string', cmd);
      assert.equal(t.dir, undefined, cmd);
    }
  });
});

describe('hook judges the repository the push runs in', () => {
  let a;
  let b;
  const mk = (name) => {
    const dir = mkdtempSync(join(tmpdir(), `privacy-audit-${name}-`));
    const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    g('init', '-q');
    g('config', 'user.name', 'Test Author');
    g('config', 'user.email', 'author@example.com');
    g('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    g('add', 'a.txt');
    g('commit', '-q', '-m', 'first');
    return dir;
  };
  const hookIn = (cwd, command) =>
    spawnSync(process.execPath, [SCRIPT, 'hook'], {
      cwd,
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }),
      encoding: 'utf8',
    });

  before(() => {
    a = mk('a');
    b = mk('b');
    const rec = spawnSync(process.execPath, [SCRIPT, 'record'], { cwd: b, encoding: 'utf8' });
    assert.equal(rec.status, 0, rec.stderr);
  });
  after(() => {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  });

  test('git -C <audited repository> from an unaudited one is allowed', () => {
    const r = hookIn(a, `git -C "${b}" push`);
    assert.equal(r.status, 0, r.stderr);
  });
  test('git -C <unaudited repository> from an audited one is blocked', () => {
    const r = hookIn(b, `git -C "${a}" push`);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no privacy audit receipt/);
  });
  test('cd <unaudited repository> && push from an audited one is blocked', () => {
    const r = hookIn(b, `cd "${a}" && git push origin x`);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no privacy audit receipt/);
  });
  test('cd <audited repository> && push from an unaudited one is allowed', () => {
    const r = hookIn(a, `cd "${b}" && git push`);
    assert.equal(r.status, 0, r.stderr);
  });
  test('relative paths resolve against the session directory and compose', () => {
    const parent = resolve(a, '..');
    assert.equal(resolve(b, '..'), parent);
    const nameA = a.slice(parent.length + 1);
    const nameB = b.slice(parent.length + 1);
    assert.equal(hookIn(parent, `git -C "${nameB}" push`).status, 0);
    const r = hookIn(parent, `cd "${nameA}" && git -C . push`);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no privacy audit receipt/);
  });
  test('a path the guard cannot resolve blocks and says so', () => {
    for (const cmd of ['cd "$HOME" && git push', 'git --git-dir=x push']) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /cannot tell which repository the push runs in/, cmd);
    }
  });
  test('a plain push is judged by the session repository', () => {
    assert.equal(hookIn(b, 'git push').status, 0);
    assert.equal(hookIn(a, 'git push').status, 2);
  });
  test('a target that is not a repository is blocked naming that directory', () => {
    const r = hookIn(b, `git -C "${tmpdir()}" push`);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes(resolve(tmpdir())), r.stderr);
  });
  test('GIT_DIR or GIT_WORK_TREE anywhere in a command line with a push blocks it', () => {
    for (const cmd of [
      `GIT_DIR="${a}/.git" git push`,
      `GIT_WORK_TREE="${a}" git push`,
      `env GIT_DIR="${a}/.git" git push`,
      `export GIT_DIR="${a}/.git"; git push`,
      `export GIT_WORK_TREE="${a}"; git push`,
      `set GIT_DIR=${a}/.git & git push`,
      `$env:GIT_DIR="${a}/.git"; git push`,
    ]) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /cannot tell which repository the push runs in/, cmd);
    }
  });
  test('a subshell or group around a push blocks it', () => {
    for (const cmd of [`(cd "${a}" && git push)`, `{ cd "${a}"; git push; }`]) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /cannot tell which repository the push runs in/, cmd);
    }
  });
  test('pushd or popd before a push blocks it', () => {
    for (const cmd of [`pushd "${a}" && git push`, 'popd && git push']) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /cannot tell which repository the push runs in/, cmd);
    }
  });
  test('a push in a wrapper that also moves directory or names a repository blocks', () => {
    for (const cmd of [
      `bash -c "cd '${a}' && git push"`,
      `bash -c "git -C '${a}' push"`,
      `sh -c "pushd '${a}'; git push"`,
      `bash -c "git --git-dir='${a}/.git' push"`,
      `eval "git --work-tree='${a}' push"`,
    ]) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /cannot tell which repository the push runs in/, cmd);
    }
  });
  test('a plain push in a wrapper is still judged by the session repository', () => {
    assert.equal(hookIn(b, 'bash -c "git push"').status, 0);
    assert.equal(hookIn(a, 'bash -c "git push"').status, 2);
  });
  test('commands that are not pushes pass silently whatever they contain', () => {
    for (const cmd of ['(cd x && ls)', 'pushd x && ls', 'GIT_DIR=x git status']) {
      const r = hookIn(b, cmd);
      assert.equal(r.status, 0, cmd);
      assert.equal(r.stdout + r.stderr, '', cmd);
    }
  });
  test('commands that are not pushes pass silently whatever the cd', () => {
    const r = hookIn(b, 'cd "$HOME" && ls');
    assert.equal(r.status, 0);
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
