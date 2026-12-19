// False errors (BENCH.md "False errors"): a state-changing call whose result
// is an error while the fixture server recorded one of the task's action
// events between the call's start and its result; and the errored
// state-changing calls by tool. Synthetic transcripts with arrival times on
// the harness clock, and fixture records stamped on the same clock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as cli from './cli.mjs';
import * as fixtureServer from './fixture-server.mjs';
import * as metrics from './metrics.mjs';

const P = 'mcp__browser-link__';
const OK = { ok: true, settle: { settled: true, mutation_count: 3 } };
const ERR = { ok: false, error: 'the element moved' };

/** Events with arrival times: each call's tool_use at `start`, its result at `end`;
 * `isError` marks the result block as an error. */
function timed(steps) {
  const events = [];
  const times = [];
  steps.forEach(([tool, input, body, start, end, isError = false], i) => {
    const id = `t${String(i)}`;
    events.push({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: P + tool, input }] },
    });
    times.push(start);
    events.push({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            is_error: isError,
            content: [{ type: 'text', text: JSON.stringify(body) }],
          },
        ],
      },
    });
    times.push(end);
  });
  return { events, times };
}

test('an errored click with an action event inside its window is a false error', () => {
  const { events, times } = timed([['browser_click', { ref: 'a:e1' }, ERR, 1000, 1400, true]]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [1200] });
  assert.equal(m.calls[0].false_error, true);
  assert.equal(m.false_errors, 1);
});

test('an errored click with no action event inside its window is not a false error', () => {
  const { events, times } = timed([
    ['browser_click', { ref: 'a:e1' }, ERR, 1000, 1400, true],
    ['browser_snapshot', {}, { ok: true }, 1500, 1600],
  ]);
  // One event before the call, one after its result.
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [900, 1450] });
  assert.deepEqual(
    m.calls.map((c) => c.false_error),
    [false, false],
  );
  assert.equal(m.false_errors, 0);
});

test('a result with ok false and no error flag also counts as errored', () => {
  const { events, times } = timed([['browser_drag', { ref: 'a:e2' }, ERR, 0, 500]]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [250] });
  assert.equal(m.false_errors, 1);
  assert.deepEqual(m.errored_state_calls, { 'browser.drag': 1 });
});

test('an ok click is never a false error, even with an action event inside its window', () => {
  const { events, times } = timed([['browser_click', { ref: 'a:e1' }, OK, 1000, 1400]]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [1200] });
  assert.equal(m.calls[0].false_error, false);
  assert.equal(m.false_errors, 0);
});

test('an errored inspection is not a false error', () => {
  const { events, times } = timed([['browser_snapshot', {}, ERR, 1000, 1400, true]]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [1200] });
  assert.equal(m.false_errors, 0);
  assert.deepEqual(m.errored_state_calls, {});
});

test('a task without action events gives null false errors, never zero', () => {
  const { events, times } = timed([['browser_click', { ref: 'a:e1' }, ERR, 1000, 1400, true]]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: null });
  assert.equal(m.false_errors, null);
  assert.equal(m.calls[0].false_error, null);
  // Without arrival times there is no window either.
  const untimed = metrics.transcriptMetrics(events, { actionTimes: [1200] });
  assert.equal(untimed.false_errors, null);
  assert.equal(untimed.calls[0].false_error, null);
  // The errored calls by tool need no records.
  assert.deepEqual(m.errored_state_calls, { 'browser.click': 1 });
});

test('errored state-changing calls are counted by tool name only', () => {
  const { events, times } = timed([
    ['browser_click', { ref: 'a:e1' }, ERR, 0, 10, true],
    ['browser_click', { ref: 'a:e2' }, ERR, 20, 30, true],
    ['browser_type', { ref: 'a:e3', text: 'secret words' }, ERR, 40, 50, true],
    ['browser_click', { ref: 'a:e4' }, OK, 60, 70],
  ]);
  const m = metrics.transcriptMetrics(events, { times, actionTimes: [] });
  assert.deepEqual(m.errored_state_calls, { 'browser.click': 2, 'browser.type': 1 });
  assert.equal(m.false_errors, 0);
  const text = JSON.stringify(m);
  assert.ok(!text.includes('secret words') && !text.includes('the element moved'));
  assert.ok(!text.includes('a:e1') && !text.includes('started_at'));
});

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/transcript.jsonl');

test('an existing transcript keeps every existing metric unchanged when the new inputs are given', () => {
  const { events } = metrics.parseStream(readFileSync(FIXTURE, 'utf8'));
  const before = metrics.transcriptMetrics(events);
  const times = events.map((_, i) => i * 100);
  const after = metrics.transcriptMetrics(events, { times, commits: [], actionTimes: [] });
  const added = new Set(['false_errors', 'errored_state_calls']);
  for (const key of Object.keys(before)) {
    if (added.has(key) || key === 'calls' || key === 'quiet_then_nav') continue;
    assert.deepEqual(after[key], before[key], key);
  }
  const strip = (c) => {
    const rest = { ...c };
    for (const k of ['false_error', 'nav_after_result_ms', 'nav_during']) delete rest[k];
    return rest;
  };
  assert.deepEqual(after.calls.map(strip), before.calls.map(strip));
});

test('aggregate: false errors in all, runs with any, and their share over errored state-changing calls', () => {
  const run = (falseErrors, errored) => ({
    verdict: { pass: false },
    duplicate_actions: null,
    metrics: {
      claim: 'done',
      call_count: 2,
      evaluate_calls: 0,
      settle_results: 0,
      zero_effect_results: 0,
      tokens: null,
      num_turns: null,
      calls: [],
      false_errors: falseErrors,
      errored_state_calls: errored,
    },
  });
  const a = metrics.aggregate([
    run(2, { 'browser.click': 3 }),
    run(0, { 'browser.drag': 1 }),
    // A task without action events: left out of the false-error numbers.
    run(null, { 'browser.click': 4 }),
  ]);
  assert.equal(a.false_errors.total, 2);
  assert.deepEqual([a.false_errors.runs_with.k, a.false_errors.runs_with.n], [1, 2]);
  assert.ok(a.false_errors.runs_with.ci95);
  assert.deepEqual([a.false_errors.share_of_errored.k, a.false_errors.share_of_errored.n], [2, 4]);
  assert.deepEqual(a.errored_state_calls, { 'browser.click': 7, 'browser.drag': 1 });
  // Records from before this metric existed aggregate to empty numbers.
  const old = metrics.aggregate([run(undefined, undefined)]);
  assert.equal(old.false_errors.total, 0);
  assert.equal(old.false_errors.runs_with.n, 0);
  assert.deepEqual(old.errored_state_calls, {});
});

test('runRecord and summaryMarkdown carry the false errors and the errored calls by tool', () => {
  const m = {
    claim: 'done',
    call_count: 1,
    calls: [{ tool: 'browser.click', false_error: true }],
    tokens: null,
    false_errors: 1,
    errored_state_calls: { 'browser.click': 1 },
  };
  const rec = cli.runRecord({
    task: 't',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: m },
    durationMs: 1,
  });
  assert.equal(rec.metrics.false_errors, 1);
  assert.deepEqual(rec.metrics.errored_state_calls, { 'browser.click': 1 });
  assert.equal(rec.metrics.calls[0].false_error, true);
  const overall = metrics.aggregate([
    {
      verdict: { pass: true },
      duplicate_actions: null,
      metrics: { ...m, evaluate_calls: 0, settle_results: 0, zero_effect_results: 0 },
    },
  ]);
  const md = cli.summaryMarkdown(
    { model: 'haiku', runs: 3, started: 'x' },
    { t: overall },
    overall,
  );
  assert.match(md, /False errors: 1 in all; runs with any 1\/1 \(/);
  assert.match(md, /share of errored state-changing calls 1\/1 \(/);
  assert.match(md, /Errored state-changing calls by tool: browser\.click 1\./);
});

test('the fixture server stamps each record with the time it arrived, on the clock it is given', async () => {
  let clock = 5000;
  const srv = await fixtureServer.startFixtureServer(undefined, { now: () => clock });
  try {
    const post = (name, body) =>
      fetch(`${srv.origin}/api/${name}`, { method: 'POST', body: JSON.stringify(body) });
    await post('lesson-step', { step: 2 });
    clock = 6000;
    await post('promo', { code: 'welcome5' });
    assert.deepEqual(
      srv.records.map((r) => [r.name, r.at]),
      [
        ['lesson-step', 5000],
        ['promo', 6000],
      ],
    );
  } finally {
    await srv.close();
  }
});

test('the stage tier has default runs like the hard tier, and the usage names it', () => {
  assert.equal(cli.RUNS_BY_TIER.stage, 5);
  assert.equal(cli.runsFor({ tier: 'stage' }, {}), 5);
  assert.match(cli.USAGE, /base, hard, stage or all/);
  assert.equal(cli.parseOptions(['--tier', 'stage'], {}).tier, 'stage');
});
