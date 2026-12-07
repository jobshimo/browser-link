// The public-repository content guard (scripts/content-guard.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOME_PLACEHOLDERS, isBinary, scanPaths, scanText } from './content-guard.mjs';

// Samples are assembled at runtime so this file never holds a literal address.
const ip = (...octets) => octets.join('.');
const domain = (...parts) => parts.join('.');
const mail = (user, host) => `${user}@${host}`;
const gmail = domain('gmail', 'com');

const rulesOf = (text, path = 'src/a.ts') => scanText(path, text).map((f) => f.rule);

test('private-ip flags every private range', () => {
  for (const addr of [
    ip(10, 1, 2, 3),
    ip(172, 16, 0, 9),
    ip(172, 31, 255, 1),
    ip(192, 168, 1, 20),
    ip(169, 254, 1, 1),
  ]) {
    assert.deepEqual(rulesOf(`host = "${addr}"`), ['private-ip'], addr);
  }
  assert.deepEqual(rulesOf(`cgnat ${ip(100, 64, 0, 1)} and ${ip(100, 127, 255, 254)}`), [
    'private-ip',
    'private-ip',
  ]);
});

test('private-ip reports the line, the excerpt and the rule', () => {
  const [f] = scanText('a.txt', `one\ntwo ${ip(192, 168, 0, 5)} end`);
  assert.equal(f.path, 'a.txt');
  assert.equal(f.line, 2);
  assert.equal(f.rule, 'private-ip');
  assert.match(f.excerpt, new RegExp(ip(192, 168, 0, 5).replaceAll('.', '\\.')));
});

test('private-ip allows loopback, 0.0.0.0, documentation ranges and public addresses', () => {
  for (const addr of [
    '127.0.0.1',
    '127.5.5.5',
    '0.0.0.0',
    '192.0.2.7',
    '198.51.100.7',
    '203.0.113.7',
    '172.15.0.1',
    '172.32.0.1',
    '100.63.0.1',
    '100.128.0.1',
    '8.8.8.8',
  ]) {
    assert.deepEqual(rulesOf(`ip ${addr}`), [], addr);
  }
});

test('private-ip does not match version strings or longer dotted numbers', () => {
  assert.deepEqual(rulesOf(`Chrome/118.0.5993.70 and 10.2.3 and ${ip(10, 0, 0, 0, 1)}`), []);
  assert.deepEqual(rulesOf(`v${ip(10, 1, 2, 3456)}`), []);
});

test('home-path flags real user segments in every spelling', () => {
  assert.deepEqual(rulesOf('C:\\Users\\Jane\\repos\\x'), ['home-path']);
  assert.deepEqual(rulesOf('C:/Users/Jane/repos'), ['home-path']);
  assert.deepEqual(rulesOf('"C:\\\\Users\\\\Jane\\\\x"'), ['home-path']);
  assert.deepEqual(rulesOf('/Users/jane/work'), ['home-path']);
  assert.deepEqual(rulesOf('/home/jane/work'), ['home-path']);
});

test('home-path allows placeholders', () => {
  for (const name of HOME_PLACEHOLDERS) {
    assert.deepEqual(rulesOf(`/home/${name}/x`), [], name);
  }
  assert.ok(HOME_PLACEHOLDERS.includes('runneradmin'));
  assert.deepEqual(rulesOf('C:\\Users\\<user>\\x and C:\\Users\\%USERNAME%\\x'), []);
  assert.deepEqual(rulesOf('C:\\Users\\USERNAME\\x'), []);
  assert.deepEqual(rulesOf('/home/$USER/x and /home/<name>/x'), []);
  assert.deepEqual(rulesOf('~/x and /Users/you/x'), []);
  assert.deepEqual(rulesOf('const p = `/home/u${char}/lib`;'), []);
});

test('email flags real domains', () => {
  assert.deepEqual(rulesOf(`mail ${mail('jane', gmail)} now`), ['email']);
  assert.deepEqual(rulesOf(mail('jane.doe+tag', domain('corp', 'example', 'io'))), ['email']);
});

test('email allows reserved example domains and the GitHub noreply domain', () => {
  for (const addr of [
    'a@example.com',
    'a@example.org',
    'a@example.net',
    'a@mail.example',
    'a@host.test',
    'a@x.invalid',
    'a@box.localhost',
    '123+jane@users.noreply.github.com',
  ]) {
    assert.deepEqual(rulesOf(`to ${addr}`), [], addr);
  }
});

test('email does not flag npm scoped package names', () => {
  assert.deepEqual(rulesOf('npm i @jobshimo/browser-link and "@types/node": "1"'), []);
});

test('process-note flags who-decided phrases and internal labels, any case', () => {
  for (const text of [
    'Owner decision: keep it',
    "the owner's decision",
    'see slice 3',
    'Slices 12 and 13',
    'design revision B',
    'see the design section below',
    'spec v2 says',
  ]) {
    assert.deepEqual(rulesOf(`// ${text}`), ['process-note'], text);
  }
});

test('process-note leaves ordinary words alone', () => {
  assert.deepEqual(rulesOf('slice the array; Array.prototype.slice(1); slices of bread'), []);
  assert.deepEqual(rulesOf('the owner of the tab; design of the parser'), []);
});

test('process-note does not flag program codes or document paths', () => {
  assert.deepEqual(rulesOf('// keeps both transports in step'), []);
  assert.deepEqual(rulesOf('see docs/notes/a.md and PLANNING.md'), []);
});

test('suppression marker silences only the named rule on that line', () => {
  assert.deepEqual(rulesOf(`ip ${ip(10, 0, 0, 1)} // content-guard: allow private-ip`), []);
  assert.deepEqual(rulesOf(`<!-- ${mail('a', gmail)} content-guard: allow email -->`), []);
  assert.deepEqual(
    rulesOf(`${ip(10, 0, 0, 1)} ${mail('a', gmail)} # content-guard: allow private-ip`),
    ['email'],
  );
  assert.deepEqual(
    rulesOf(`${ip(10, 0, 0, 1)}\n${ip(10, 0, 0, 2)} // content-guard: allow private-ip`),
    ['private-ip'],
  );
});

test('self-exempt files may name the patterns', () => {
  const text = `${ip(10, 0, 0, 1)} ${mail('a', gmail)} /home/jane owner decision`;
  assert.deepEqual(scanText('scripts/content-guard.mjs', text), []);
  assert.deepEqual(scanText('scripts/content-guard.test.mjs', text), []);
  assert.deepEqual(scanText('AGENTS.md', text), []);
  assert.ok(scanText('README.md', text).length > 0);
});

test('isBinary detects a NUL byte', () => {
  assert.equal(isBinary(Buffer.from([0x61, 0x00, 0x62])), true);
  assert.equal(isBinary(Buffer.from('plain text')), false);
});

test('data-file flags capture and database extensions only', () => {
  for (const p of ['x/capture.har', 'data.sqlite', 'a/b/store.db', 'A/DUMP.HAR']) {
    assert.deepEqual(scanPaths([p]), [{ path: p, rule: 'data-file' }], p);
  }
  assert.deepEqual(
    scanPaths(['docs/guide.md', 'notes/plan.md', 'NOTES.md', 'packages/core/src/a.ts']),
    [],
  );
});

test('lab-output flags lab, labs, results and scratch directory segments', () => {
  for (const p of ['lab/a.json', 'x/labs/a', 'results/a.txt', 'a/scratch/b.txt']) {
    assert.deepEqual(scanPaths([p]), [{ path: p, rule: 'lab-output' }], p);
  }
  assert.deepEqual(scanPaths(['packages/e2e/src/results.mjs', 'src/laboratory/a.ts']), []);
});
