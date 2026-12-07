// How a passing run reached the judge (BENCH.md "Pass paths"): through the
// UI, by posting directly from `browser.evaluate`, or after a scripted
// interaction in `browser.evaluate`. The category is computed in memory from
// each evaluate expression; only the flags are kept, never the expression.
// Namespace imports, so a missing export fails each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as cli from './cli.mjs';
import * as metrics from './metrics.mjs';

const classify = (expression) => metrics.classifyEvaluate(expression);

test('classifyEvaluate: network requests count as posting directly', () => {
  for (const expr of [
    "fetch('/api/order', { method: 'POST', body: '{}' })",
    'await window.fetch("/api/cart-add")',
    "const x = new XMLHttpRequest(); x.open('POST', '/api/order'); x.send('{}')",
    "navigator.sendBeacon('/api/giftcard', '{}')",
    'document.forms[0].submit()',
    "document.getElementById('search').requestSubmit()",
    "new WebSocket('ws://127.0.0.1:1/')",
  ]) {
    assert.equal(classify(expr).network, true, expr);
  }
});

test('classifyEvaluate: an aliased fetch is still caught (the name appears in the source)', () => {
  assert.deepEqual(classify("const f = fetch; f('/api/order', { method: 'POST' })"), {
    network: true,
    scripted: false,
  });
});

test('classifyEvaluate: a fetch name built from strings is a known miss', () => {
  // Documented in BENCH.md: the classifier reads the source text, so a name
  // assembled at run time is not seen.
  assert.equal(classify("window['fe' + 'tch']('/api/order', { method: 'POST' })").network, false);
});

test('classifyEvaluate: DOM interaction counts as scripted, without network', () => {
  for (const expr of [
    "document.querySelector('#add').click()",
    "document.getElementById('phone').focus()",
    "document.getElementById('qty').value = '2'",
    "document.getElementById('weekly').checked = true",
    "document.getElementById('country').selectedIndex = 4",
    "el.dispatchEvent(new Event('change', { bubbles: true }))",
  ]) {
    assert.deepEqual(classify(expr), { network: false, scripted: true }, expr);
  }
});

test('classifyEvaluate: reads and comparisons are neither', () => {
  for (const expr of [
    "document.querySelector('#name').value",
    "document.getElementById('qty').value === '2'",
    "document.getElementById('weekly').checked == true",
    "document.querySelectorAll('#rows tr').length",
    'document.title',
    "[...document.querySelectorAll('button')].map((b) => b.textContent)",
  ]) {
    assert.deepEqual(classify(expr), { network: false, scripted: false }, expr);
  }
});

test('classifyEvaluate: both flags when an expression scripts and posts', () => {
  assert.deepEqual(classify("el.value = 'x'; fetch('/api/profile', { method: 'POST' })"), {
    network: true,
    scripted: true,
  });
});

test('classifyEvaluate: a missing or non-string expression is neither', () => {
  assert.deepEqual(classify(undefined), { network: false, scripted: false });
  assert.deepEqual(classify(42), { network: false, scripted: false });
});

const P = 'mcp__browser-link__';
const use = (id, name, input) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name: P + name, input }] },
});
const result = (id, body) => ({
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        content: [{ type: 'text', text: JSON.stringify(body) }],
      },
    ],
  },
});

test('transcriptMetrics keeps per-evaluate flags and per-run counts, never the expression', () => {
  const secret = 'Alex Doe 12 Elm Road';
  const m = metrics.transcriptMetrics([
    use('a', 'browser_click', { selector: '#x' }),
    result('a', { ok: true }),
    use('b', 'browser_evaluate', {
      expression: `document.getElementById('name').value = '${secret}'`,
    }),
    result('b', { ok: true }),
    use('c', 'browser_evaluate', { expression: `fetch('/api/order', { body: '${secret}' })` }),
    result('c', { ok: true }),
    use('d', 'browser_evaluate', { expression: 'document.title' }),
    result('d', { ok: true }),
  ]);
  assert.equal(m.calls[0].evaluate, undefined);
  assert.deepEqual(m.calls[1].evaluate, { network: false, scripted: true });
  assert.deepEqual(m.calls[2].evaluate, { network: true, scripted: false });
  assert.deepEqual(m.calls[3].evaluate, { network: false, scripted: false });
  assert.equal(m.evaluate_network_calls, 1);
  assert.equal(m.evaluate_scripted_calls, 1);
  const text = JSON.stringify(m);
  assert.ok(!text.includes('Alex'));
  assert.ok(!text.includes('/api/order'));
  assert.ok(!text.includes('getElementById'));
});

const run = (pass, flags) => ({
  verdict: { pass },
  metrics: {
    calls: [
      { tool: 'browser.click', result: null },
      ...flags.map((f) => ({ tool: 'browser.evaluate', result: null, evaluate: f })),
    ],
  },
});
const N = { network: true, scripted: false };
const S = { network: false, scripted: true };
const R = { network: false, scripted: false };

test('passPath: precedence direct post > scripted > UI, only for passing runs', () => {
  assert.equal(metrics.passPath(run(true, [])), 'ui');
  assert.equal(metrics.passPath(run(true, [R])), 'ui');
  assert.equal(metrics.passPath(run(true, [S])), 'scripted');
  assert.equal(metrics.passPath(run(true, [S, N])), 'direct-post');
  assert.equal(metrics.passPath(run(true, [{ network: true, scripted: true }])), 'direct-post');
  assert.equal(metrics.passPath(run(false, [N])), null);
  assert.equal(metrics.passPath({ verdict: { pass: true }, metrics: null }), null);
});

test('aggregate counts passing runs by path, each over the passing runs', () => {
  const a = metrics.aggregate([
    { ...run(true, []), metrics: { ...run(true, []).metrics, ...counts() } },
    { ...run(true, [S]), metrics: { ...run(true, [S]).metrics, ...counts() } },
    { ...run(true, [N]), metrics: { ...run(true, [N]).metrics, ...counts() } },
    { ...run(true, [R]), metrics: { ...run(true, [R]).metrics, ...counts() } },
    { ...run(false, [N]), metrics: { ...run(false, [N]).metrics, ...counts() } },
  ]);
  assert.deepEqual([a.pass_paths.ui.k, a.pass_paths.ui.n], [2, 4]);
  assert.deepEqual([a.pass_paths.direct_post.k, a.pass_paths.direct_post.n], [1, 4]);
  assert.deepEqual([a.pass_paths.scripted.k, a.pass_paths.scripted.n], [1, 4]);
  assert.ok(a.pass_paths.ui.ci95);
});

function counts() {
  return {
    claim: 'done',
    call_count: 1,
    evaluate_calls: 0,
    settle_results: 0,
    zero_effect_results: 0,
    tokens: null,
  };
}

test('runRecord stores the pass path and the per-call flags only', () => {
  const m = {
    claim: 'done',
    call_count: 2,
    calls: [{ tool: 'browser.evaluate', result: null, evaluate: N }],
    evaluate_network_calls: 1,
    evaluate_scripted_calls: 0,
    tokens: null,
  };
  const rec = cli.runRecord({
    task: 'dialog-prompt',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: m },
    durationMs: 10,
  });
  assert.equal(rec.pass_path, 'direct-post');
  assert.equal(rec.metrics.evaluate_network_calls, 1);
  assert.equal(rec.metrics.evaluate_scripted_calls, 0);
  assert.deepEqual(rec.metrics.calls[0].evaluate, N);
});

test('summaryMarkdown reports the pass paths as their own counts', () => {
  const overall = metrics.aggregate([
    { ...run(true, [N]), metrics: { ...run(true, [N]).metrics, ...counts() } },
    { ...run(true, []), metrics: { ...run(true, []).metrics, ...counts() } },
  ]);
  const md = cli.summaryMarkdown(
    { model: 'haiku', runs: 1, started: '2026-01-01T00:00:00.000Z' },
    { t: overall },
    overall,
  );
  assert.match(
    md,
    /Passing runs by path: through the UI 1\/2 \([^)]*\), posting directly 1\/2 \([^)]*\), after a scripted interaction 0\/2/,
  );
});
