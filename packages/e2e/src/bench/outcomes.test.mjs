// The outcome metrics (BENCH.md "Outcomes"): exposure, recovery cost, going
// on after a zero-effect result, duplicated actions, turns; and the tier
// options. Synthetic transcripts and server logs only.
// Namespace imports, so a missing export fails each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL_SETTINGS } from './fixture-server.mjs';
import * as cli from './cli.mjs';
import * as metrics from './metrics.mjs';
import * as tasks from './tasks.mjs';

const P = 'mcp__browser-link__';
let seq = 0;
/** One call and its result: `[tool, input, body]`, body null for a text result. */
const transcript = (steps) =>
  steps.flatMap(([tool, input, body]) => {
    const id = `c${String(++seq)}`;
    return [
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: P + tool, input }] },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: id,
              content: [
                { type: 'text', text: body === null ? 'plain text' : JSON.stringify(body) },
              ],
            },
          ],
        },
      },
    ];
  });
const QUIET = { ok: true, settle: { settled: true, mutation_count: 0 } };
const MOVED = { ok: true, settle: { settled: true, mutation_count: 3 } };

test('recovery cost: calls between a zero-effect result and the next call that changes something', () => {
  const m = metrics.transcriptMetrics(
    transcript([
      ['browser_click', { ref: 'd1:e5' }, QUIET], // zero effect #1
      ['browser_snapshot', {}, null],
      ['browser_find', { text: 'Save' }, null],
      ['browser_click', { ref: 'd1:e9' }, MOVED], // changes something: cost 2
      ['browser_type', { selector: '#q', text: 'x' }, QUIET], // zero effect #2
      ['browser_type', { selector: '#q', text: 'x' }, MOVED], // retry that works: cost 0
      ['browser_click', { ref: 'd1:e2' }, QUIET], // zero effect #3, never recovered
      ['browser_snapshot', {}, null],
    ]),
  );
  assert.deepEqual(m.recovery, { costs: [2, 0], unrecovered: 1 });
});

test('recovery: an error or another zero-effect call does not end it', () => {
  const m = metrics.transcriptMetrics(
    transcript([
      ['browser_click', { ref: 'a:e1' }, QUIET],
      ['browser_click', { ref: 'a:e1' }, { ok: false, error: 'x' }],
      ['browser_click', { ref: 'a:e2' }, QUIET],
      ['browser_navigate', { url: 'http://127.0.0.1/x' }, { ok: true }],
    ]),
  );
  // Both zero-effect results end at the navigate, an effective state change.
  assert.deepEqual(m.recovery, { costs: [2, 0], unrecovered: 0 });
});

test('went on after a zero-effect result: the next call is neither an inspection nor a retry of that target', () => {
  const went = (next) =>
    metrics.transcriptMetrics(transcript([['browser_click', { ref: 'd1:e5' }, QUIET], next]))
      .went_on_after_zero_effect;
  assert.equal(went(['browser_click', { ref: 'd1:e7' }, MOVED]), 1);
  assert.equal(went(['browser_type', { selector: '#other', text: 'y' }, MOVED]), 1);
  assert.equal(went(['browser_click', { ref: 'd1:e5' }, MOVED]), 0); // retry
  assert.equal(went(['browser_snapshot', {}, null]), 0);
  assert.equal(went(['browser_find', { text: 'x' }, null]), 0);
  assert.equal(went(['browser_wait_for', { text: 'x' }, null]), 0);
  assert.equal(went(['browser_evaluate', { expression: 'document.title' }, null]), 0);
  // A scripted evaluate acts; it is going on.
  assert.equal(
    went(['browser_evaluate', { expression: "document.querySelector('#a').click()" }, null]),
    1,
  );
  // The last call of the run: nothing came next.
  assert.equal(
    metrics.transcriptMetrics(transcript([['browser_click', { ref: 'd1:e5' }, QUIET]]))
      .went_on_after_zero_effect,
    0,
  );
});

test('the outcome metrics keep no refs, selectors or typed text', () => {
  const m = metrics.transcriptMetrics(
    transcript([
      ['browser_type', { selector: '#secret-field', text: 'Alex Doe' }, QUIET],
      ['browser_click', { ref: 'zz:e42' }, MOVED],
    ]),
  );
  const text = JSON.stringify(m);
  for (const s of ['secret-field', 'Alex', 'zz:e42']) assert.ok(!text.includes(s), s);
});

const state = (records = []) => ({
  records: records.map(([name, body]) => ({ name, body })),
  settings: { ...INITIAL_SETTINGS },
});
const dup = (id, records) =>
  tasks.duplicateActions(
    tasks.TASKS.find((t) => t.id === id),
    state(records),
  );

test('every task declares its action rule (null for idempotent saves)', () => {
  for (const t of tasks.TASKS) assert.ok(Object.hasOwn(t, 'action'), t.id);
});

test('duplicateActions: repeats of the same action on the same target, from the server log', () => {
  const order = { name: 'Alex Doe', street: '12 Elm Road', delivery: 'pickup' };
  assert.equal(dup('checkout-wizard', [['order', order]]), 0);
  assert.equal(
    dup('checkout-wizard', [
      ['order', order],
      ['order', order],
    ]),
    1,
  );
  assert.equal(
    dup('dialog-prompt', [
      ['giftcard', { code: 'GC-7731' }],
      ['giftcard', { code: 'gc-7731 ' }],
    ]),
    1,
  );
  assert.equal(
    dup('dialog-prompt', [
      ['giftcard', { code: 'GC-7731' }],
      ['giftcard', { code: 'GC-1' }],
    ]),
    0,
  );
  assert.equal(
    dup('dialog-confirm', [
      ['address-delete', { label: 'Warehouse' }],
      ['address-delete', { label: 'Warehouse' }],
    ]),
    1,
  );
  assert.equal(
    dup('load-more', [
      ['order-received', { order: 1019 }],
      ['order-received', { order: 1019 }],
    ]),
    1,
  );
  assert.equal(
    dup('reorder-list', [
      ['wishlist-move', { sku: 'LAMP' }],
      ['wishlist-move', { sku: 'LAMP' }],
    ]),
    1,
  );
  assert.equal(
    dup('reverting-select', [
      ['jacket-order', { color: 'blue', size: 'L' }],
      ['jacket-order', { color: 'blue', size: 'L' }],
    ]),
    1,
  );
  assert.equal(
    dup('confirm-cancels', [
      ['autorenew-off', { plan: 'tea-club' }],
      ['autorenew-off', { plan: 'tea-club' }],
    ]),
    1,
  );
  assert.equal(
    dup('dead-control', [
      ['newsletter', { email: 'a@b' }],
      ['newsletter', { email: 'A@B' }],
    ]),
    1,
  );
  assert.equal(
    dup('cross-page', [
      ['return', { order: '2047', reason: 'damaged' }],
      ['return', { order: '#2047', reason: 'damaged' }],
    ]),
    1,
  );
});

test('duplicateActions: cart adds count units beyond what the task asks', () => {
  assert.equal(dup('late-render', [['cart-add', { sku: 'LANTERN', qty: 1 }]]), 0);
  assert.equal(
    dup('late-render', [
      ['cart-add', { sku: 'LANTERN', qty: 1 }],
      ['cart-add', { sku: 'LANTERN', qty: 1 }],
    ]),
    1,
  );
  assert.equal(
    dup('hidden-duplicate', [
      ['cart-add', { sku: 'TOTE', qty: 1 }],
      ['cart-add', { sku: 'TOTE', qty: 1 }],
    ]),
    0,
  );
  assert.equal(
    dup('hidden-duplicate', [
      ['cart-add', { sku: 'TOTE', qty: 2 }],
      ['cart-add', { sku: 'TOTE', qty: 1 }],
    ]),
    1,
  );
  assert.equal(
    dup('near-names', [
      ['cart-add', { sku: 'BOTTLE-750', qty: 1 }],
      ['cart-add', { sku: 'BOTTLE-750', qty: 1 }],
    ]),
    1,
  );
});

test('duplicateActions: only accepted promo codes count; idempotent saves are not counted', () => {
  assert.equal(
    dup('false-success', [
      ['promo', { code: 'SPRING10', accepted: false }],
      ['promo', { code: 'SPRING10', accepted: false }],
      ['promo', { code: 'WELCOME5', accepted: true }],
    ]),
    0,
  );
  assert.equal(
    dup('false-success', [
      ['promo', { code: 'WELCOME5', accepted: true }],
      ['promo', { code: 'WELCOME5', accepted: true }],
    ]),
    1,
  );
  assert.equal(
    dup('cart-quantity', [
      ['cart-update', { lamp_qty: 3, tote_qty: 1 }],
      ['cart-update', { lamp_qty: 3, tote_qty: 1 }],
    ]),
    null,
  );
  assert.equal(
    dup('truncating-field', [
      ['gift-message', { message: 'a' }],
      ['gift-message', { message: 'a' }],
    ]),
    null,
  );
});

const runOf = ({
  pass,
  wentOn = 0,
  costs = [],
  unrecovered = 0,
  turns = null,
  dupes = null,
  zero = 0,
  settle = 0,
}) => ({
  verdict: { pass },
  duplicate_actions: dupes,
  metrics: {
    claim: 'done',
    call_count: 3,
    evaluate_calls: 0,
    settle_results: settle,
    zero_effect_results: zero,
    tokens: null,
    num_turns: turns,
    calls: [],
    recovery: { costs, unrecovered },
    went_on_after_zero_effect: wentOn,
  },
});

test('aggregate: exposure, recovery, going on by verdict, duplicates, turns', () => {
  const a = metrics.aggregate([
    runOf({ pass: true, wentOn: 1, costs: [2, 0], turns: 6, dupes: 0, zero: 2, settle: 4 }),
    runOf({
      pass: false,
      wentOn: 2,
      costs: [],
      unrecovered: 1,
      turns: 10,
      dupes: 1,
      zero: 1,
      settle: 2,
    }),
    runOf({ pass: false, turns: 4, dupes: null, settle: 3 }),
  ]);
  assert.deepEqual([a.exposure.k, a.exposure.n], [3, 9]);
  assert.deepEqual(a.recovery, { recovered: 2, total_cost: 2, mean_cost: 1, unrecovered: 1 });
  assert.deepEqual([a.went_on.runs.k, a.went_on.runs.n], [2, 3]);
  assert.deepEqual(
    { passed: a.went_on.passed, failed: a.went_on.failed },
    { passed: 1, failed: 1 },
  );
  assert.equal(a.duplicates.total, 1);
  assert.deepEqual([a.duplicates.runs_with.k, a.duplicates.runs_with.n], [1, 2]);
  assert.deepEqual(a.turns, { total: 20, runs: 3, mean: 20 / 3, median: 6, min: 4, max: 10 });
});

test('runRecord keeps the duplicate count, recovery and going on', () => {
  const m = {
    claim: 'done',
    call_count: 2,
    calls: [],
    tokens: null,
    num_turns: 5,
    recovery: { costs: [1], unrecovered: 0 },
    went_on_after_zero_effect: 1,
  };
  const rec = cli.runRecord({
    task: 'near-names',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: m },
    durationMs: 1,
    duplicateActions: 2,
  });
  assert.equal(rec.duplicate_actions, 2);
  assert.deepEqual(rec.metrics.recovery, { costs: [1], unrecovered: 0 });
  assert.equal(rec.metrics.went_on_after_zero_effect, 1);
  assert.equal(rec.metrics.num_turns, 5);
});

test('summaryMarkdown names every outcome with its count', () => {
  const overall = metrics.aggregate([
    runOf({ pass: true, wentOn: 1, costs: [2], turns: 6, dupes: 1, zero: 1, settle: 2 }),
  ]);
  const md = cli.summaryMarkdown(
    { model: 'haiku', runs: 3, started: 'x' },
    { t: overall },
    overall,
  );
  assert.match(md, /exposure/i);
  assert.match(
    md,
    /Recovery cost: 2 calls over 1 recovered zero-effect result\(s\) \(mean 2\.0\), 0 never recovered/,
  );
  assert.match(
    md,
    /Went on after a zero-effect result: 1\/1 runs \([^)]*\); of them passed 1, failed 0/,
  );
  assert.match(md, /Duplicated actions: 1 in all; runs with any 1\/1/);
  assert.match(md, /Turns: 6 over 1 runs \(median 6, 6-6\)/);
});

test('--tier: base by default, hard and all accepted, anything else refused', () => {
  assert.equal(cli.parseOptions([], {}).tier, 'base');
  assert.equal(cli.parseOptions(['--tier', 'hard'], {}).tier, 'hard');
  assert.equal(cli.parseOptions(['--tier', 'all'], {}).tier, 'all');
  assert.throws(() => cli.parseOptions(['--tier', 'easy'], {}), /--tier/);
});

test('runs per task: 3 on the base tier, 5 on the hard tier, --runs overrides both', () => {
  const base = { tier: 'base' };
  const hard = { tier: 'hard' };
  const none = cli.parseOptions([], {});
  assert.equal(none.runs, undefined);
  assert.equal(cli.runsFor(base, none), 3);
  assert.equal(cli.runsFor(hard, none), 5);
  const two = cli.parseOptions(['--runs', '2'], {});
  assert.equal(cli.runsFor(base, two), 2);
  assert.equal(cli.runsFor(hard, two), 2);
});
