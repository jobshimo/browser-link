// Audit receipts and the push guard.
//
// An independent audit (see .claude/agents/privacy-auditor.md) records a
// receipt for the exact tree it covered. The guard refuses a `git push` when
// the tree about to be pushed has no receipt, so nothing leaves the machine
// unaudited. Receipts live inside the git directory, never in the working
// tree, so they cannot be committed.
//
// Usage: node scripts/privacy-audit.mjs <record|check|hook|stop>
//   record write the receipt for HEAD^{tree} (refuses with uncommitted
//           changes to tracked files). Only the auditor runs this, and only
//           after a PASS verdict.
//   check   exit 0 when a receipt for HEAD^{tree} exists, 1 otherwise.
//   hook    Claude Code PreToolUse hook: reads the event JSON from stdin and
//           exits 2 (reason on stderr) to block a push without a receipt, and
//           a push when the repository state cannot be read (not a
//           repository, git failing, no commit); exits 0 with no output in
//           every other case, malformed input included. It judges the
//           repository the push runs in: the session's directory, moved by
//           `cd <path>` segments before the push and by `git -C <path>`
//           options (relative paths compose in order). When that directory
//           cannot be worked out (a path with `$`, a backtick, `%` or
//           `*`, or starting with `~`; `cd` without exactly one path or with `-`; `--git-dir` or
//           `--work-tree`) the push is blocked. So is a command line with a
//           push that sets `GIT_DIR`/`GIT_WORK_TREE`, opens a subshell or
//           group, or uses `pushd`/`popd`, and a push in a wrapper (`bash -c`,
//           `env`, ...) whose text also has `cd`, `-C`, `pushd`, `--git-dir` or
//           `--work-tree`; other wrapped pushes are judged where the command
//           line has got to.
//   stop    Claude Code Stop hook: exits 2 (reason on stderr) when the work
//           ends with commits that are in none of origin/staging, origin/beta,
//           origin/main and origin/HEAD (those that exist) and no receipt for
//           HEAD^{tree}.
//           Fails open (exit 0, no output) on any error, missing remote or bad input,
//           and when the hook is already active, so it never loops.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Where the receipt for a tree is kept: `<gitDir>/privacy-audit/<treeSha>`. */
export function receiptPath(gitDir, treeSha) {
  return join(gitDir, 'privacy-audit', treeSha);
}

/** Same length as `text`, with the inside of quoted strings blanked out. */
function maskQuotes(text) {
  let quote = null;
  let out = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += 'x';
      }
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      out += ch;
    }
  }
  return out;
}

/** Splits a command line on `&&`, `||`, `;`, `|`, `&` and newlines outside quotes. */
function splitSegments(command) {
  const masked = maskQuotes(command);
  const segments = [];
  let start = 0;
  for (const m of masked.matchAll(/&&|\|\||[;|&\n]/g)) {
    segments.push(command.slice(start, m.index));
    start = m.index + m[0].length;
  }
  segments.push(command.slice(start));
  return segments.map((s) => s.trim()).filter(Boolean);
}

/** Whitespace-separated words of a segment, quotes removed. */
function words(segment) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of segment.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const WRAPPERS = new Set(['bash', 'sh', 'zsh', 'sudo', 'env', 'xargs', 'eval', 'exec', 'command']);

function isPushSegment(segment) {
  const w = words(segment);
  let i = 0;
  while (i < w.length && /^[A-Za-z_]\w*=/.test(w[i])) i++;
  if (w[i] !== 'git') {
    // A wrapper may hide the command inside a string: when unsure, block.
    return WRAPPERS.has(w[i]) && /\bgit\b[^]*\bpush\b/.test(segment);
  }
  i++;
  while (i < w.length && w[i].startsWith('-')) {
    i += GIT_OPTIONS_WITH_VALUE.has(w[i]) ? 2 : 1;
  }
  // `(git push)`: the closing parenthesis of a subshell sticks to the last word.
  if (w[i]?.replace(/\)+$/, '') !== 'push') return false;
  return !w.slice(i + 1).some((a) => a === '--dry-run' || a === '-n');
}

/** True when a shell command line runs `git push` (dry runs excluded). */
export function isPushCommand(command) {
  if (typeof command !== 'string') return false;
  return splitSegments(command).some(isPushSegment);
}

/** A path the guard cannot resolve on its own: the shell would expand it. */
const DYNAMIC_PATH = /[$`%*]|^~/;

/**
 * `path` resolved against `dir`, or null when the guard cannot know where it
 * points. On win32 the agent's shell is Git Bash: `/c/x` is `C:/x`, and any
 * other POSIX-style absolute path maps somewhere the guard cannot see.
 */
function resolveStep(dir, path, platform) {
  if (platform !== 'win32') return resolve(dir, path);
  const drive = /^\/([A-Za-z])(\/|$)/.exec(path);
  if (drive) return win32.resolve(dir, `${drive[1].toUpperCase()}:/${path.slice(drive[0].length)}`);
  if (path.startsWith('/')) return null;
  return win32.resolve(dir, path);
}

const MOVES_OR_NAMES_REPO = /(?:^|[\s"'])(?:-C|cd|pushd)(?=[\s"']|$)|--git-dir|--work-tree/;

/**
 * Why the repository a push runs in cannot be worked out from the shape of the
 * command line, or '' when it can be tried. The shell is not emulated: these
 * forms are refused instead.
 */
function unresolvableShape(command, segments) {
  if (/GIT_(DIR|WORK_TREE)/i.test(command)) return 'GIT_DIR or GIT_WORK_TREE in the command line';
  for (const segment of segments) {
    if (/^[({]/.test(segment)) return 'a subshell or group around the push';
    const first = words(segment)[0];
    if (first === 'pushd' || first === 'popd') return `${first} in the command line`;
    if (!isPushSegment(segment)) continue;
    const w = words(segment);
    let i = 0;
    while (i < w.length && /^[A-Za-z_]\w*=/.test(w[i])) i++;
    if (w[i] !== 'git' && MOVES_OR_NAMES_REPO.test(segment)) {
      return 'a push in a wrapper that also changes directory or names a repository';
    }
  }
  return '';
}

/**
 * The directory a push in `command` runs in, starting from `cwd`: `{ dir }`,
 * or `{ unknown: reason }` when the guard cannot tell. Segments are read in
 * order: a `cd <path>` moves the directory; at the first push segment each
 * `git -C <path>` moves it again, composing like git does. A push hidden in a
 * wrapper is judged where the command line has got to by then. A command line
 * with a push is `unknown` when it sets `GIT_DIR`/`GIT_WORK_TREE` anywhere,
 * opens a subshell or group, or uses `pushd`/`popd`; so is a push in a wrapper
 * whose segment also moves directory or names a repository.
 */
export function pushTarget(command, cwd, platform = process.platform) {
  const segments = splitSegments(command);
  if (segments.some(isPushSegment)) {
    const hidden = unresolvableShape(command, segments);
    if (hidden) return { unknown: hidden };
  }
  let dir = cwd;
  for (const segment of segments) {
    const w = words(segment);
    if (!isPushSegment(segment)) {
      if (w[0] !== 'cd') continue;
      if (w.length !== 2 || w[1] === '-' || DYNAMIC_PATH.test(w[1])) {
        return { unknown: `cd with a path the guard cannot resolve (${segment})` };
      }
      dir = resolveStep(dir, w[1], platform);
      if (dir === null) return { unknown: `cd with a POSIX-style path (${w[1]})` };
      continue;
    }
    let i = 0;
    while (i < w.length && /^[A-Za-z_]\w*=/.test(w[i])) i++;
    if (w[i] !== 'git') return { dir };
    for (i++; i < w.length && w[i].startsWith('-'); i += GIT_OPTIONS_WITH_VALUE.has(w[i]) ? 2 : 1) {
      if (/^--(git-dir|work-tree)(=|$)/.test(w[i])) {
        return { unknown: `${w[i].split('=')[0]} among git's options` };
      }
      if (w[i] === '-C') {
        const path = w[i + 1];
        if (path === undefined || DYNAMIC_PATH.test(path)) {
          return { unknown: `-C with a path the guard cannot resolve (${path ?? 'none'})` };
        }
        dir = resolveStep(dir, path, platform);
        if (dir === null) return { unknown: `-C with a POSIX-style path (${path})` };
      }
    }
    return { dir };
  }
  return { dir };
}

/** The guard's verdict: `{ allow, reason }`. */
export function decide({ isPush, clean, hasReceipt }) {
  if (!isPush) return { allow: true, reason: '' };
  if (!clean) {
    return {
      allow: false,
      reason:
        'push blocked: commit or stash first: the audit covers a committed tree, and tracked files have uncommitted changes.',
    };
  }
  if (!hasReceipt) {
    return {
      allow: false,
      reason:
        'push blocked: the tree being pushed has no privacy audit receipt. Run the privacy-auditor agent ' +
        '(a fresh, separate session with .claude/agents/privacy-auditor.md as its instructions) on this exact ' +
        'tree; it records the receipt itself on a PASS. Do not write the receipt yourself.',
    };
  }
  return { allow: true, reason: '' };
}

/**
 * The stop hook's verdict: `{ block, reason }`. Asks for an audit when a piece
 * of work ends with commits that were never audited.
 */
export function decideStop({ stopHookActive, aheadCount, hasReceipt }) {
  if (stopHookActive || aheadCount <= 0 || hasReceipt) return { block: false, reason: '' };
  return {
    block: true,
    reason:
      'this work has commits that were not audited: run the privacy-auditor agent on them now ' +
      '(a fresh, separate session with .claude/agents/privacy-auditor.md as its instructions), ' +
      'before reporting the work as done. It records the receipt itself on a PASS. ' +
      'Do not write the receipt yourself.',
  };
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** Repository state needed by the commands; throws when not a repository with a commit. */
function repoState(cwd) {
  const gitDir = resolve(cwd, git(['rev-parse', '--git-dir'], cwd));
  const head = git(['rev-parse', 'HEAD'], cwd);
  const tree = git(['rev-parse', 'HEAD^{tree}'], cwd);
  const clean = git(['status', '--porcelain', '--untracked-files=no'], cwd) === '';
  return { gitDir, head, tree, clean, hasReceipt: existsSync(receiptPath(gitDir, tree)) };
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function runHook(cwd, input) {
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    return 0;
  }
  if (!event || event.tool_name !== 'Bash') return 0;
  const command = event.tool_input?.command;
  if (!isPushCommand(command)) return 0;
  const target = pushTarget(command, typeof event.cwd === 'string' ? event.cwd : cwd);
  if (target.unknown !== undefined) {
    console.error(
      `privacy-audit: push is blocked: the guard cannot tell which repository the push runs in (${target.unknown}); run git push from the repository, or with a plain -C <path>.`,
    );
    return 2;
  }
  const dir = target.dir;
  let state;
  try {
    state = repoState(dir);
  } catch {
    console.error(
      `privacy-audit: push is blocked: the guard could not read the repository state in ${dir}; run the push from the repository root.`,
    );
    return 2;
  }
  const verdict = decide({ isPush: true, clean: state.clean, hasReceipt: state.hasReceipt });
  if (verdict.allow) return 0;
  console.error(`${verdict.reason} (tree ${state.tree})`);
  return 2;
}

/**
 * Commits on HEAD that are on none of the remote branches work starts from:
 * `origin/staging` (the integration branch), `origin/beta` (the pre-release
 * branch), `origin/main` (the published branch) and `origin/HEAD`, using
 * the ones that exist. Work branched from staging is so measured against
 * staging. Throws when none exists.
 */
function commitsAhead(cwd) {
  const bases = ['origin/staging', 'origin/beta', 'origin/main', 'origin/HEAD'].filter((ref) => {
    try {
      git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
      return true;
    } catch {
      return false;
    }
  });
  if (bases.length === 0) throw new Error('no remote branch to compare with');
  return Number.parseInt(git(['rev-list', '--count', 'HEAD', '--not', ...bases], cwd), 10);
}

function runStop(cwd, input) {
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    return 0;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return 0;
  try {
    const dir = typeof event.cwd === 'string' ? event.cwd : cwd;
    const aheadCount = commitsAhead(dir);
    if (!Number.isFinite(aheadCount)) return 0;
    const { hasReceipt } = repoState(dir);
    const verdict = decideStop({
      stopHookActive: event.stop_hook_active === true,
      aheadCount,
      hasReceipt,
    });
    if (!verdict.block) return 0;
    console.error(verdict.reason);
    return 2;
  } catch {
    return 0;
  }
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const [cmd] = argv;
  if (cmd === 'hook') return runHook(cwd, readStdin());
  if (cmd === 'stop') return runStop(cwd, readStdin());
  if (cmd !== 'record' && cmd !== 'check') {
    console.error('usage: privacy-audit <record|check|hook|stop>');
    return 2;
  }
  let state;
  try {
    state = repoState(cwd);
  } catch (err) {
    console.error(`privacy-audit: cannot read the repository state: ${err.message}`);
    return 2;
  }
  if (cmd === 'check') {
    if (state.hasReceipt) {
      console.log(`privacy-audit: receipt found for tree ${state.tree}`);
      return 0;
    }
    console.log(`privacy-audit: no receipt for tree ${state.tree}`);
    return 1;
  }
  if (!state.clean) {
    console.error(
      'privacy-audit: refusing to record: tracked files have uncommitted changes; commit or stash first.',
    );
    return 1;
  }
  const file = receiptPath(state.gitDir, state.tree);
  mkdirSync(join(state.gitDir, 'privacy-audit'), { recursive: true });
  const time = new Date().toISOString();
  writeFileSync(file, `${time}\n${state.head}\n`, 'utf8');
  console.log(
    `privacy-audit: receipt recorded for tree ${state.tree} at ${time} (HEAD ${state.head})`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
