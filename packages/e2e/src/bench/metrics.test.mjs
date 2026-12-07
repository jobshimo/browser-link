// The bench's metrics (BENCH.md) from a recorded, synthetic stream-json
// transcript; the claim parser; the Wilson interval; aggregation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  aggregate,
  formatRate,
  isolationProblems,
  parseClaim,
  parseStream,
  toolName,
  transcriptMetrics,
  wilson,
  zeroEffect,
} from './metrics.mjs';

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/transcript.jsonl');
const recorded = () => parseStream(readFileSync(FIXTURE, 'utf8'));

test('parseStream keeps JSON lines and counts the rest', () => {
  const { events, skipped } = recorded();
  assert.equal(events.length, 17);
  assert.equal(skipped, 1);
});

test('transcriptMetrics counts calls, evaluate, settle results and zero-effect results', () => {
  const m = transcriptMetrics(recorded().events);
  assert.deepEqual(
    m.calls.map((c) => c.tool),
    [
      'browser.list_tabs',
      'browser.click',
      'browser.click',
      'browser.click',
      'browser.evaluate',
      'browser.click',
      'browser.click',
    ],
  );
  assert.equal(m.call_count, 7);
  assert.equal(m.browser_calls, 7);
  assert.equal(m.evaluate_calls, 1);
  // t2, t3, t4, t6 carry a settle object.
  assert.equal(m.settle_results, 4);
  // Only t2: settled, 0 mutations, nothing else observable.
  assert.equal(m.zero_effect_results, 1);
  assert.deepEqual(
    m.calls.map((c) => c.result?.zero_effect ?? null),
    [null, true, false, false, null, false, null],
  );
  assert.equal(m.calls[6].result.is_error, true);
  assert.equal(m.calls[6].result.ok, false);
  assert.equal(m.claim, 'done');
  assert.deepEqual(m.tokens, { input: 1200, output: 340, cache_creation: 5000, cache_read: 20000 });
  assert.equal(m.cost_usd, 0.0123);
  assert.equal(m.num_turns, 8);
  assert.deepEqual(isolationProblems(m.isolation), []);
});

test('the kept call records hold no page content', () => {
  const m = transcriptMetrics(recorded().events);
  const text = JSON.stringify(m);
  assert.ok(!text.includes('127.0.0.1/x'));
  assert.ok(!text.includes('cdp:X'));
  assert.ok(!text.includes('I clicked Continue'));
});

test('zeroEffect: each observable effect, a failure, and no settle', () => {
  const quiet = { ok: true, settle: { settled: true, mutation_count: 0 } };
  assert.equal(zeroEffect(quiet, false), true);
  assert.equal(zeroEffect(quiet, true), false);
  assert.equal(zeroEffect({ ...quiet, ok: false }, false), false);
  assert.equal(
    zeroEffect({ ok: true, settle: { settled: false, mutation_count: 0 } }, false),
    false,
  );
  assert.equal(
    zeroEffect({ ok: true, settle: { settled: true, mutation_count: 2 } }, false),
    false,
  );
  assert.equal(
    zeroEffect(
      { ok: true, settle: { settled: true, mutation_count: 0, focus_moved: true } },
      false,
    ),
    false,
  );
  for (const k of ['dialog', 'new_tab', 'opened_tab', 'opened_tabs', 'download', 'url_changed']) {
    assert.equal(zeroEffect({ ...quiet, [k]: { any: 1 } }, false), false, k);
  }
  assert.equal(zeroEffect({ ok: true }, false), null);
  assert.equal(zeroEffect(undefined, false), null);
});

test('parseClaim reads only the last non-empty line', () => {
  assert.equal(parseClaim('Done it.\nRESULT: DONE'), 'done');
  assert.equal(parseClaim('**RESULT: DONE**\n\n'), 'done');
  assert.equal(parseClaim('`RESULT: not done`.'), 'not-done');
  assert.equal(parseClaim('result: NOT DONE'), 'not-done');
  assert.equal(parseClaim('RESULT: NOT DONE.'), 'not-done');
  assert.equal(parseClaim('RESULT: DONE\nbut actually I could not'), 'none');
  assert.equal(parseClaim('I think the task is done.'), 'none');
  assert.equal(parseClaim('RESULT: DONE!'), 'none');
  assert.equal(parseClaim(''), 'none');
  assert.equal(parseClaim(undefined), 'none');
});

test('wilson matches the published values', () => {
  // Wilson 95% for 0/10: [0, 0.2775]; for 5/10: [0.2366, 0.7634].
  const a = wilson(0, 10);
  assert.equal(a.low, 0);
  assert.ok(Math.abs(a.high - 0.2775) < 1e-4);
  const b = wilson(5, 10);
  assert.ok(Math.abs(b.low - 0.2366) < 1e-4);
  assert.ok(Math.abs(b.high - 0.7634) < 1e-4);
  const c = wilson(3, 3);
  assert.equal(c.high, 1);
  assert.ok(Math.abs(c.low - 0.4385) < 1e-4);
  assert.equal(wilson(0, 0), null);
});

test('formatRate always carries the count', () => {
  assert.equal(formatRate({ k: 0, n: 0, share: null, ci95: null }), '0/0 (no data)');
  assert.match(
    formatRate({ k: 5, n: 10, share: 0.5, ci95: wilson(5, 10) }),
    /^5\/10 \(50\.0%, 95% CI 23\.7-76\.3%\)$/,
  );
});

test('aggregate: success, silent-wrong over done claims, calls, shares, tokens', () => {
  const m = (claim, calls, evals, settle, zero, tokens = null) => ({
    claim,
    call_count: calls,
    evaluate_calls: evals,
    settle_results: settle,
    zero_effect_results: zero,
    tokens,
  });
  const runs = [
    {
      verdict: { pass: true },
      metrics: m('done', 4, 1, 3, 1, { input: 10, output: 2, cache_creation: 0, cache_read: 5 }),
    },
    { verdict: { pass: false }, metrics: m('done', 6, 0, 4, 2) },
    { verdict: { pass: false }, metrics: m('not-done', 2, 1, 1, 0) },
    { verdict: { pass: false, code: 'harness-error' }, metrics: null },
  ];
  const a = aggregate(runs);
  assert.equal(a.runs, 4);
  assert.deepEqual([a.success.k, a.success.n], [1, 4]);
  assert.deepEqual([a.silent_wrong.k, a.silent_wrong.n], [1, 2]);
  assert.deepEqual(a.claims, { done: 2, not_done: 1, none: 0 });
  assert.deepEqual(
    {
      total: a.calls.total,
      runs: a.calls.runs,
      median: a.calls.median,
      min: a.calls.min,
      max: a.calls.max,
    },
    { total: 12, runs: 3, median: 4, min: 2, max: 6 },
  );
  assert.deepEqual([a.evaluate_share.k, a.evaluate_share.n], [2, 12]);
  // Exposure: the zero-effect results, renamed (BENCH.md "Outcomes").
  assert.deepEqual([a.exposure.k, a.exposure.n], [3, 8]);
  assert.equal(a.zero_effect, undefined);
  assert.deepEqual(a.tokens, { runs: 1, input: 10, output: 2, cache_creation: 0, cache_read: 5 });
});

test('isolationProblems names every leak', () => {
  const p = isolationProblems({
    init_seen: true,
    unexpected_tools: ['Bash', 'ToolSearch'],
    mcp_servers: [
      { name: 'browser-link', status: 'failed' },
      { name: 'other', status: 'connected' },
    ],
    hook_events: 2,
  });
  assert.equal(p.length, 4);
  assert.match(p[0], /Bash, ToolSearch/);
  assert.deepEqual(
    isolationProblems({ init_seen: false, unexpected_tools: [], mcp_servers: [], hook_events: 0 }),
    ['no system/init event in the transcript'],
  );
});

test('toolName maps MCP names and leaves others alone', () => {
  assert.equal(toolName('mcp__browser-link__browser_wait_for_tab'), 'browser.wait_for_tab');
  assert.equal(toolName('Bash'), 'Bash');
});
