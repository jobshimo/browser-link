// Outcomes by family (BENCH.md "Families"): `type` (type calls and the type
// steps of flows) and `other` (every other result with a settle object,
// flow non-type steps included), with the combined totals kept.
// Namespace imports, so a missing export fails each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as cli from './cli.mjs';
import * as metrics from './metrics.mjs';

const P = 'mcp__browser-link__';
let seq = 0;
const transcript = (steps) =>
  steps.flatMap(([tool, input, body]) => {
    const id = `f${String(++seq)}`;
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
              content: [{ type: 'text', text: JSON.stringify(body) }],
            },
          ],
        },
      },
    ];
  });
const QUIET = { ok: true, settle: { settled: true, mutation_count: 0 } };
const MOVED = { ok: true, settle: { settled: true, mutation_count: 2 } };

const MIXED = [
  ['browser_type', { selector: '#email', text: 'x' }, QUIET], // 0: type, quiet
  ['browser_click', { ref: 'a:e1' }, MOVED], // 1: other
  ['browser_click', { ref: 'a:e2' }, QUIET], // 2: other, quiet
  ['browser_snapshot', {}, { ok: true }], // 3: no family
  [
    'browser_flow',
    {
      steps: [
        { type: { selector: '#q', text: 'y' } },
        { click: { selector: '#go' } },
        { find: { text: 'z' } },
      ],
    },
    { ok: true, steps_completed: 3, results: [QUIET, MOVED, { ok: true }] },
  ], // 4: a quiet type step and a click step that moved
  ['browser_press', { key: 'Enter' }, MOVED], // 5: other
];

test('each result is in one family; flow steps are classified one by one', () => {
  const m = metrics.transcriptMetrics(transcript(MIXED));
  assert.deepEqual(
    m.calls.map((c) => c.family ?? null),
    ['type', 'other', 'other', null, null, 'other'],
  );
  assert.deepEqual(m.calls[4].steps, [
    { kind: 'type', has_settle: true, zero_effect: true },
    { kind: 'click', has_settle: true, zero_effect: false },
    { kind: 'find', has_settle: false, zero_effect: null },
  ]);
  assert.deepEqual(m.families.type.settle_results, 2);
  assert.deepEqual(m.families.type.zero_effect_results, 2);
  assert.deepEqual(m.families.other.settle_results, 4);
  assert.deepEqual(m.families.other.zero_effect_results, 1);
  // Combined totals are the sum of the two families.
  assert.equal(m.settle_results, 6);
  assert.equal(m.zero_effect_results, 3);
});

test('recovery and going on, by family and combined', () => {
  const m = metrics.transcriptMetrics(transcript(MIXED));
  // type #0 -> the click at 1 changes something: 0. type step in flow 4 -> press at 5: 0.
  assert.deepEqual(m.families.type.recovery, { costs: [0, 0], unrecovered: 0 });
  // click #2 -> snapshot, then flow 4, effective through its click step: 1.
  assert.deepEqual(m.families.other.recovery, { costs: [1], unrecovered: 0 });
  assert.deepEqual(m.recovery, { costs: [0, 1, 0], unrecovered: 0 });
  // type #0 then a click on another target; the flow's quiet type step then a press: both went on.
  // click #2 then a snapshot: an inspection.
  assert.equal(m.families.type.went_on, 2);
  assert.equal(m.families.other.went_on, 0);
  assert.equal(m.went_on_after_zero_effect, 2);
});

test('a flow whose action steps are all quiet does not end a recovery', () => {
  const m = metrics.transcriptMetrics(
    transcript([
      ['browser_click', { ref: 'a:e1' }, QUIET],
      [
        'browser_flow',
        { steps: [{ click: { selector: '#x' } }] },
        { ok: true, steps_completed: 1, results: [QUIET] },
      ],
      ['browser_press', { key: 'Enter' }, MOVED],
    ]),
  );
  assert.deepEqual(m.families.other.recovery, { costs: [1, 0], unrecovered: 0 });
  assert.equal(m.families.type.zero_effect_results, 0);
});

test('a failed flow keeps its step kinds, with no step verdicts', () => {
  const m = metrics.transcriptMetrics(
    transcript([
      [
        'browser_flow',
        {
          steps: [
            { type: { selector: '#a', text: 'secret words' } },
            { click: { selector: '#b' } },
          ],
        },
        { ok: false, failed_step: 1, step_kind: 'click', steps_completed: 1, error: 'x' },
      ],
    ]),
  );
  assert.deepEqual(m.calls[0].steps, [
    { kind: 'type', has_settle: false, zero_effect: null },
    { kind: 'click', has_settle: false, zero_effect: null },
  ]);
  assert.ok(!JSON.stringify(m).includes('secret words'));
});

const fam = (settle, zero, costs, unrecovered, wentOn) => ({
  settle_results: settle,
  zero_effect_results: zero,
  recovery: { costs, unrecovered },
  went_on: wentOn,
});
const runOf = (pass, type, other) => ({
  verdict: { pass },
  duplicate_actions: null,
  metrics: {
    claim: 'done',
    call_count: 2,
    evaluate_calls: 0,
    settle_results: type.settle_results + other.settle_results,
    zero_effect_results: type.zero_effect_results + other.zero_effect_results,
    tokens: null,
    num_turns: 2,
    calls: [],
    recovery: {
      costs: [...type.recovery.costs, ...other.recovery.costs],
      unrecovered: type.recovery.unrecovered + other.recovery.unrecovered,
    },
    went_on_after_zero_effect: type.went_on + other.went_on,
    families: { type, other },
  },
});

test('aggregate reports each family and keeps the combined totals', () => {
  const a = metrics.aggregate([
    runOf(true, fam(2, 2, [3, 1], 0, 1), fam(4, 0, [], 0, 0)),
    runOf(false, fam(1, 0, [], 0, 0), fam(3, 2, [2], 1, 1)),
  ]);
  assert.deepEqual([a.families.type.exposure.k, a.families.type.exposure.n], [2, 3]);
  assert.deepEqual([a.families.other.exposure.k, a.families.other.exposure.n], [2, 7]);
  assert.deepEqual(a.families.type.recovery, {
    recovered: 2,
    total_cost: 4,
    mean_cost: 2,
    unrecovered: 0,
  });
  assert.deepEqual(a.families.other.recovery, {
    recovered: 1,
    total_cost: 2,
    mean_cost: 2,
    unrecovered: 1,
  });
  assert.deepEqual([a.families.type.went_on.runs.k, a.families.type.went_on.runs.n], [1, 2]);
  assert.deepEqual(
    { p: a.families.type.went_on.passed, f: a.families.type.went_on.failed },
    { p: 1, f: 0 },
  );
  assert.deepEqual(
    { p: a.families.other.went_on.passed, f: a.families.other.went_on.failed },
    { p: 0, f: 1 },
  );
  // Combined, unchanged in meaning.
  assert.deepEqual([a.exposure.k, a.exposure.n], [4, 10]);
  assert.deepEqual(a.recovery, { recovered: 3, total_cost: 6, mean_cost: 2, unrecovered: 1 });
  assert.deepEqual([a.went_on.runs.k, a.went_on.runs.n], [2, 2]);
});

test('runRecord keeps the families; summaryMarkdown reports them next to the totals', () => {
  const r = runOf(true, fam(2, 1, [3], 0, 1), fam(4, 1, [], 1, 0));
  const rec = cli.runRecord({
    task: 't',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: r.metrics },
    durationMs: 1,
  });
  assert.deepEqual(rec.metrics.families, r.metrics.families);
  const overall = metrics.aggregate([r]);
  const md = cli.summaryMarkdown(
    { model: 'haiku', runs: 3, started: 'x' },
    { t: overall },
    overall,
  );
  assert.match(md, /Exposure by family: type 1\/2 \([^)]*\), other 1\/4 \([^)]*\)\./);
  assert.match(
    md,
    /Recovery cost by family: type 3 calls over 1 recovered \(mean 3\.0\), 0 never recovered; other 0 calls over 0 recovered \(mean -\), 1 never recovered\./,
  );
  assert.match(
    md,
    /Went on by family: type 1\/1 runs \([^)]*\), passed 1, failed 0; other 0\/1 runs \([^)]*\), passed 0, failed 0\./,
  );
  // The combined lines stay.
  assert.match(md, /Recovery cost: 3 calls over 1 recovered zero-effect result\(s\)/);
});
