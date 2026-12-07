// Content guard for a public repository: fails when a tracked file carries
// the kind of content that must never be committed (private network
// addresses, personal home paths, real e-mail addresses, notes about who
// decided something, captured data).
// The rules are generic patterns only; see AGENTS.md for what to write
// instead.
//
// Usage: node scripts/content-guard.mjs [--json]
// Reads every file listed by `git ls-files`. Output: one line per finding,
// `path:line  rule-id  excerpt`, then a count. Exit 0 when clean, 1 when
// there is any finding, 2 on a usage or I/O error.
//
// A line that contains `content-guard: allow <rule-id>` (in any comment
// syntax) is not reported for that rule. Use it only where a test genuinely
// needs the literal.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** User segments of a home path that are placeholders, not a real person. */
export const HOME_PLACEHOLDERS = [
  'you',
  'me',
  'user',
  'username',
  'x',
  'u',
  'test',
  'runner',
  'runneradmin',
  'real',
  'name',
  'someone',
  '<user>',
  '<name>',
  '%USERNAME%',
  '$USER',
  '~',
];

/** Files that must name the patterns, so the text rules skip them. */
const SELF_EXEMPT = new Set([
  'scripts/content-guard.mjs',
  'scripts/content-guard.test.mjs',
  'AGENTS.md',
]);

/** Tracked files never read (generated, huge, no prose). */
const SKIPPED = new Set(['pnpm-lock.yaml']);

export const MESSAGES = {
  'private-ip':
    'use a documentation address (192.0.2.x, 198.51.100.x, 203.0.113.x) or 127.0.0.1, never a real private address',
  'home-path': 'use a placeholder such as <user> instead of a real home directory',
  email: 'use an address at example.com, never a real one',
  'process-note': 'say what the code does; leave out who decided and internal labels',
  'data-file': 'this file does not belong in the public repository: untrack it',
  'lab-output': 'experiment or lab output does not belong in the repository: untrack it',
};

const PRIVATE_V4 = ([a, b]) =>
  a === 10 ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 168) ||
  (a === 169 && b === 254) ||
  (a === 100 && b >= 64 && b <= 127);

const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)/g;
const HOME =
  /(?:[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)|(?<![\w.-])\/Users\/|(?<![\w.-])\/home\/)([^\\/\s"'`:;,)]+)/g;
const EMAIL =
  /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g;
const RESERVED_HOST = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
const PROCESS_NOTE =
  /owner decision|owner's decision|\bslices? \d+\b|design revision|design section|spec v\d/i;
const ALLOW = /content-guard: allow ([a-z-]+)/g;

const PLACEHOLDERS = new Set(HOME_PLACEHOLDERS.map((p) => p.toLowerCase()));

/** The ids of the rules a single line violates (each at most once per hit). */
function lineRules(line) {
  const hits = [];
  for (const m of line.matchAll(IPV4)) {
    const octets = m.slice(1).map(Number);
    if (octets.every((n) => n <= 255) && PRIVATE_V4(octets)) hits.push('private-ip');
  }
  for (const m of line.matchAll(HOME)) {
    // `${...}` is a template slot filled at run time, not a person.
    if (!PLACEHOLDERS.has(m[1].toLowerCase()) && !m[1].includes('${')) hits.push('home-path');
  }
  for (const m of line.matchAll(EMAIL)) {
    const domain = m[1].toLowerCase();
    if (domain === 'users.noreply.github.com' || RESERVED_HOST.test(domain)) continue;
    hits.push('email');
  }
  if (PROCESS_NOTE.test(line)) hits.push('process-note');
  return hits;
}

/** Findings of one file's text: `[{ path, line, rule, excerpt }]`. */
export function scanText(path, text) {
  if (SELF_EXEMPT.has(path.replaceAll('\\', '/'))) return [];
  const findings = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const allowed = new Set([...line.matchAll(ALLOW)].map((m) => m[1]));
    for (const rule of lineRules(line)) {
      if (allowed.has(rule)) continue;
      findings.push({ path, line: i + 1, rule, excerpt: line.trim().slice(0, 80) });
    }
  });
  return findings;
}

const DATA_EXT = /\.(har|sqlite|db)$/i;
const LAB_SEGMENTS = new Set(['lab', 'labs', 'results', 'scratch']);

/** Findings of the tracked paths themselves: `[{ path, rule }]`. */
export function scanPaths(paths) {
  const findings = [];
  for (const raw of paths) {
    const path = raw.replaceAll('\\', '/');
    const segments = path.split('/');
    const name = segments[segments.length - 1];
    if (DATA_EXT.test(name)) {
      findings.push({ path: raw, rule: 'data-file' });
    }
    if (segments.slice(0, -1).some((s) => LAB_SEGMENTS.has(s))) {
      findings.push({ path: raw, rule: 'lab-output' });
    }
  }
  return findings;
}

/** True when the bytes look binary (a NUL byte). */
export function isBinary(buffer) {
  return buffer.includes(0);
}

function trackedFiles(cwd) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd, maxBuffer: 64 * 1024 * 1024 });
  return out.toString('utf8').split('\0').filter(Boolean);
}

export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const json = argv.includes('--json');
  const unknown = argv.filter((a) => a !== '--json');
  if (unknown.length > 0) {
    console.error(`content-guard: unknown argument ${unknown[0]} (usage: content-guard [--json])`);
    return 2;
  }
  let paths;
  try {
    paths = trackedFiles(cwd);
  } catch (err) {
    console.error(`content-guard: cannot list tracked files: ${err.message}`);
    return 2;
  }
  const findings = scanPaths(paths).map((f) => ({ ...f, line: 0, excerpt: '' }));
  for (const path of paths) {
    if (SKIPPED.has(path)) continue;
    let buffer;
    try {
      buffer = readFileSync(`${cwd}/${path}`);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      console.error(`content-guard: cannot read ${path}: ${err.message}`);
      return 2;
    }
    if (isBinary(buffer)) continue;
    findings.push(...scanText(path, buffer.toString('utf8')));
  }
  if (json) {
    console.log(JSON.stringify(findings, null, 2));
  } else {
    for (const f of findings) {
      const where = f.line ? `${f.path}:${f.line}` : f.path;
      console.log(`${where}  ${f.rule}  ${f.excerpt}`.trimEnd());
    }
    const rules = [...new Set(findings.map((f) => f.rule))];
    for (const rule of rules) console.error(`content-guard: ${rule}: ${MESSAGES[rule]}`);
    console.log(`content-guard: ${findings.length} finding(s)`);
  }
  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
