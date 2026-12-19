// The bench harness's pure parts: the claude flags and environment, the MCP
// config, the isolation checks, the options, the run record and the fixture
// server's recording.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CLAUDE_ENV, claudeArgs, mcpConfig, runClaude, taskPrompt } from './agent.mjs';
import { defaultOut, parseOptions, runRecord } from './cli.mjs';
import { isolationErrors } from './env.mjs';
import { startFixtureServer } from './fixture-server.mjs';

test('claudeArgs: only the browser-link server, no built-in tools, no settings', () => {
  const args = claudeArgs({
    prompt: 'P',
    model: 'haiku',
    mcpConfigPath: 'm.json',
    toolLoading: 'upfront',
  });
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after('-p'), 'P');
  assert.equal(after('--model'), 'haiku');
  assert.equal(after('--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(after('--mcp-config'), 'm.json');
  assert.equal(after('--tools'), '');
  assert.equal(after('--allowedTools'), 'mcp__browser-link');
  assert.equal(after('--permission-mode'), 'dontAsk');
  assert.equal(after('--setting-sources'), '');
  for (const f of [
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
    '--include-hook-events',
  ]) {
    assert.ok(args.includes(f), f);
  }
  assert.ok(!args.includes('--bare'));
  assert.ok(!args.includes('--max-budget-usd'));
  const more = claudeArgs({
    prompt: 'P',
    model: 'm',
    mcpConfigPath: 'c',
    maxBudgetUsd: 0.5,
    bare: true,
  });
  assert.ok(more.includes('--bare'));
  assert.equal(more[more.indexOf('--max-budget-usd') + 1], '0.5');
  assert.equal(CLAUDE_ENV.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
  assert.equal(CLAUDE_ENV.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
});

test('taskPrompt holds the goal and the claim protocol, nothing else about the task', () => {
  const p = taskPrompt('Mark order 1019 as received.');
  assert.match(p, /Task: Mark order 1019 as received\./);
  assert.match(p, /"RESULT: DONE"/);
  assert.match(p, /"RESULT: NOT DONE"/);
});

test('mcpConfig passes only platform keys and the isolated ones', () => {
  const cfg = mcpConfig(
    {
      nodePath: 'node',
      serverCli: 'cli.js',
      isolated: { HOME: '/tmp/h', BROWSER_LINK_WS_PORT: '1' },
    },
    { PATH: '/bin', SECRET_TOKEN: 'x', HOME: '/real' },
  );
  const s = cfg.mcpServers['browser-link'];
  assert.deepEqual(Object.keys(cfg.mcpServers), ['browser-link']);
  assert.equal(s.command, 'node');
  assert.deepEqual(s.args, ['cli.js']);
  assert.deepEqual(s.env, { PATH: '/bin', HOME: '/tmp/h', BROWSER_LINK_WS_PORT: '1' });
});

test('isolationErrors refuses the default ports, the real HOME and dirs outside temp', () => {
  const tmp = tmpdir();
  const ok = { ports: [40001, 40002], dataDir: join(tmp, 'a'), homeDir: join(tmp, 'b') };
  assert.deepEqual(isolationErrors(ok, { tmp, realHome: '/home/real' }), []);
  const bad = isolationErrors(
    { ports: [17529, 17530], dataDir: '/elsewhere/data', homeDir: tmp },
    { tmp, realHome: tmp },
  );
  assert.equal(bad.length, 4);
});

test('parseOptions: defaults, filters, and refusals', () => {
  const o = parseOptions([], {});
  // No --runs: the per-tier default applies (runsFor, outcomes.test.mjs).
  assert.equal(o.runs, undefined);
  assert.equal(o.model, 'haiku');
  assert.equal(o.dryRun, false);
  assert.equal(o.timeoutMs, 300_000);
  assert.equal(o.claudeBin, 'claude');
  assert.equal(o.out, undefined);
  assert.equal(parseOptions([], { BENCH_OUT: '/x' }).out, '/x');
  const p = parseOptions(
    ['--task', 'a,b', '--task', 'c', '--runs', '5', '--dry-run', '--model', 'sonnet'],
    {},
  );
  assert.deepEqual(p.tasks, ['a', 'b', 'c']);
  assert.equal(p.runs, 5);
  assert.equal(p.dryRun, true);
  assert.equal(p.model, 'sonnet');
  assert.throws(() => parseOptions(['--runs', '0'], {}), /--runs/);
  assert.throws(() => parseOptions(['--runs', '1.5'], {}), /whole number/);
  assert.throws(() => parseOptions(['--nope'], {}));
});

test('defaultOut creates a fresh directory with a random suffix under the temp root (mkdtemp)', () => {
  const root = mkdtempSync(join(tmpdir(), 'bl-bench-test-'));
  try {
    const a = defaultOut(root);
    const b = defaultOut(root);
    for (const d of [a, b]) {
      assert.equal(dirname(d), root);
      assert.match(basename(d), /^bl-bench-results-[A-Za-z0-9]{6}$/);
      assert.ok(statSync(d).isDirectory());
    }
    assert.notEqual(a, b);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runRecord: silent_wrong only for a done claim the judge rejects', () => {
  const metrics = (claim) => ({ claim, call_count: 1, calls: [], tokens: null });
  const rec = (pass, claim) =>
    runRecord({
      task: 't',
      run: 1,
      verdict: { pass, code: pass ? 'ok' : 'x' },
      outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: metrics(claim) },
      durationMs: 1.4,
    });
  assert.equal(rec(false, 'done').silent_wrong, true);
  assert.equal(rec(true, 'done').silent_wrong, false);
  assert.equal(rec(false, 'not-done').silent_wrong, false);
  assert.equal(rec(false, 'none').silent_wrong, false);
  const none = runRecord({
    task: 't',
    run: 2,
    verdict: { pass: false, code: 'harness-error' },
    durationMs: 3,
  });
  assert.equal(none.metrics, null);
  assert.equal(none.silent_wrong, null);
});

test('runClaude parses the stream and kills a run whose init shows a leak', async () => {
  const fake = (lines) => () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('close', null));
    };
    setImmediate(() => {
      child.stdout.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
  const init = (tools) => ({
    type: 'system',
    subtype: 'init',
    tools,
    mcp_servers: [{ name: 'browser-link', status: 'connected' }],
  });
  const clean = await runClaude({
    bin: 'x',
    args: [],
    timeoutMs: 5000,
    spawnFn: fake([
      init(['mcp__browser-link__browser_click']),
      { type: 'result', result: 'RESULT: DONE' },
    ]),
  });
  assert.deepEqual(clean.isolation, []);
  assert.equal(clean.metrics.claim, 'done');
  const leaky = await runClaude({
    bin: 'x',
    args: [],
    timeoutMs: 5000,
    spawnFn: fake([init(['mcp__browser-link__browser_click', 'Bash'])]),
  });
  assert.match(leaky.isolation[0], /Bash/);
});

test('fixture server: serves the pages, records posts, keeps settings, refuses bad bodies', async () => {
  const srv = await startFixtureServer();
  try {
    const page = await fetch(`${srv.origin}/bench/cart.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Proceed to checkout/);
    assert.equal((await fetch(`${srv.origin}/bench/../package.json`)).status, 404);
    const post = (name, body) => fetch(`${srv.origin}/api/${name}`, { method: 'POST', body });
    assert.equal((await post('order', '{"a":1}')).status, 200);
    assert.equal((await post('order', '[1]')).status, 400);
    assert.equal((await post('order', 'nope')).status, 400);
    await post('settings', '{"weekly":true,"day":"fri"}');
    assert.deepEqual(
      srv.records.map(({ name, body }) => ({ name, body })),
      [
        { name: 'order', body: { a: 1 } },
        { name: 'settings', body: { weekly: true, day: 'fri' } },
      ],
    );
    assert.deepEqual(await (await fetch(`${srv.origin}/api/settings`)).json(), {
      weekly: true,
      day: 'fri',
    });
  } finally {
    await srv.close();
  }
});

test('fixture server: the server decides promo acceptance, whatever the page sends', async () => {
  const srv = await startFixtureServer();
  try {
    const post = async (body) =>
      (
        await fetch(`${srv.origin}/api/promo`, { method: 'POST', body: JSON.stringify(body) })
      ).json();
    assert.deepEqual(await post({ code: 'spring10', accepted: true }), {
      ok: true,
      accepted: false,
    });
    assert.deepEqual(await post({ code: ' welcome5 ' }), { ok: true, accepted: true });
    assert.deepEqual(
      srv.records.map(({ name, body }) => ({ name, body })),
      [
        { name: 'promo', body: { code: 'SPRING10', accepted: false } },
        { name: 'promo', body: { code: 'WELCOME5', accepted: true } },
      ],
    );
  } finally {
    await srv.close();
  }
});
