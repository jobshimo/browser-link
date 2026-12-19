// Navigation timing per call and the size of what every session pays
// (BENCH.md "Navigation timing" and "Session payload"). Synthetic events,
// times and CDP messages only. Namespace imports, so a missing export fails
// each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as agent from './agent.mjs';
import * as cli from './cli.mjs';
import * as driver from './driver.mjs';
import * as metrics from './metrics.mjs';

const call = (tool, started_at, result_at, evaluate) => ({
  tool,
  started_at,
  result_at,
  ...(evaluate ? { evaluate } : {}),
});

test('attributeNavigations: a commit after a result and before the next call goes to that call', () => {
  const out = metrics.attributeNavigations(
    [call('browser.click', 0, 100), call('browser.snapshot', 900, 950)],
    [500],
  );
  assert.deepEqual(out, [
    { nav_after_result_ms: 400, nav_during: false },
    { nav_after_result_ms: null, nav_during: false },
  ]);
});

test("attributeNavigations: a commit during a state-changing call is that call's own", () => {
  const out = metrics.attributeNavigations(
    [call('browser.click', 0, 100), call('browser.navigate', 200, 600)],
    [450],
  );
  assert.deepEqual(out, [
    { nav_after_result_ms: null, nav_during: false },
    { nav_after_result_ms: null, nav_during: true },
  ]);
});

test('attributeNavigations: a commit during an inspection is a late effect of the call before', () => {
  const out = metrics.attributeNavigations(
    [call('browser.click', 0, 100), call('browser.snapshot', 1000, 1400)],
    [1200],
  );
  assert.deepEqual(out[0], { nav_after_result_ms: 1100, nav_during: false });
  assert.deepEqual(out[1], { nav_after_result_ms: null, nav_during: false });
});

test('attributeNavigations: a scripted evaluate is state-changing; only the first commit after a result counts', () => {
  const scripted = { network: false, scripted: true };
  const during = metrics.attributeNavigations(
    [call('browser.click', 0, 100), call('browser.evaluate', 200, 300, scripted)],
    [250],
  );
  assert.equal(during[1].nav_during, true);
  assert.equal(during[0].nav_after_result_ms, null);
  const twice = metrics.attributeNavigations([call('browser.click', 0, 100)], [300, 700]);
  assert.equal(twice[0].nav_after_result_ms, 200);
});

test('attributeNavigations: commits before any result, and no commits, attribute nothing', () => {
  assert.deepEqual(metrics.attributeNavigations([call('browser.snapshot', 50, 80)], [10]), [
    { nav_after_result_ms: null, nav_during: false },
  ]);
  assert.deepEqual(metrics.attributeNavigations([call('browser.click', 0, 100)], []), [
    { nav_after_result_ms: null, nav_during: false },
  ]);
});

const P = 'mcp__browser-link__';
const QUIET = { ok: true, settle: { settled: true, mutation_count: 0 } };
/** Events with their arrival times: each call's tool_use at `start`, its result at `end`. */
function timed(steps) {
  const events = [];
  const times = [];
  steps.forEach(([tool, input, body, start, end], i) => {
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
            content: [{ type: 'text', text: JSON.stringify(body) }],
          },
        ],
      },
    });
    times.push(end);
  });
  return { events, times };
}

test('transcriptMetrics with times and commits: per-call nav fields and quiet results followed by a navigation', () => {
  const { events, times } = timed([
    ['browser_click', { ref: 'a:e1' }, QUIET, 0, 100], // quiet, navigation 700 ms later
    ['browser_snapshot', {}, { ok: true }, 2000, 2100],
    ['browser_click', { ref: 'a:e2' }, QUIET, 3000, 3100], // quiet, navigation 9 s later
    ['browser_snapshot', {}, { ok: true }, 12_500, 12_600],
  ]);
  const m = metrics.transcriptMetrics(events, { times, commits: [800, 12_100] });
  assert.deepEqual(
    m.calls.map((c) => c.nav_after_result_ms),
    [700, null, 9000, null],
  );
  assert.deepEqual(
    m.calls.map((c) => c.nav_during),
    [false, false, false, false],
  );
  // Within NAV_AFTER_QUIET_MS (5000): only the first quiet result.
  assert.equal(metrics.NAV_AFTER_QUIET_MS, 5000);
  assert.equal(m.quiet_then_nav, 1);
  const text = JSON.stringify(m);
  assert.ok(!text.includes('started_at') && !text.includes('result_at'), 'no absolute times kept');
});

test('transcriptMetrics without timing: nav fields and the count are null, not zero', () => {
  const { events } = timed([['browser_click', { ref: 'a:e1' }, QUIET, 0, 100]]);
  const m = metrics.transcriptMetrics(events);
  assert.equal(m.calls[0].nav_after_result_ms, null);
  assert.equal(m.calls[0].nav_during, null);
  assert.equal(m.quiet_then_nav, null);
});

test('aggregate: quiet results followed by a navigation, over the zero-effect results of timed runs', () => {
  const run = (zero, qtn) => ({
    verdict: { pass: true },
    duplicate_actions: null,
    metrics: {
      claim: 'done',
      call_count: 1,
      evaluate_calls: 0,
      settle_results: zero,
      zero_effect_results: zero,
      tokens: null,
      num_turns: null,
      calls: [],
      quiet_then_nav: qtn,
    },
  });
  const a = metrics.aggregate([run(3, 1), run(2, 2), run(4, null)]);
  assert.deepEqual([a.quiet_then_nav.k, a.quiet_then_nav.n], [3, 5]);
});

test('runRecord and summaryMarkdown carry the navigation count', () => {
  const m = { claim: 'done', call_count: 1, calls: [], tokens: null, quiet_then_nav: 2 };
  const rec = cli.runRecord({
    task: 't',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: m },
    durationMs: 1,
  });
  assert.equal(rec.metrics.quiet_then_nav, 2);
  const overall = metrics.aggregate([
    {
      verdict: { pass: true },
      duplicate_actions: null,
      metrics: { ...m, evaluate_calls: 0, settle_results: 4, zero_effect_results: 4, num_turns: 3 },
    },
  ]);
  const md = cli.summaryMarkdown(
    { model: 'haiku', runs: 3, started: 'x' },
    { t: overall },
    overall,
  );
  assert.match(md, /Quiet results followed by a top-level navigation within 5000 ms: 2\/4 \(/);
});

/** A fake CDP connection: `send` answers attach with a session id; messages are dispatched on `ws`. */
function fakeCdp() {
  const sent = [];
  const ws = new EventTarget();
  return {
    sent,
    ws,
    async send(method, params, sessionId) {
      sent.push({ method, params, sessionId });
      if (method === 'Target.attachToTarget') return { sessionId: 'watch-1' };
      return {};
    },
    emit(message) {
      const ev = new Event('message');
      ev.data = JSON.stringify(message);
      ws.dispatchEvent(ev);
    },
  };
}

test('startNavWatch records top-level commits of its own session only, with the harness clock', async () => {
  const cdp = fakeCdp();
  let clock = 1000;
  const watch = await driver.startNavWatch(cdp, 'TARGET', { now: () => clock });
  assert.deepEqual(
    cdp.sent.map((s) => s.method),
    ['Target.attachToTarget', 'Page.enable'],
  );
  assert.equal(cdp.sent[0].params.targetId, 'TARGET');
  const nav = (sessionId, parentId) => ({
    method: 'Page.frameNavigated',
    sessionId,
    params: {
      frame: { id: 'f', url: 'http://127.0.0.1/secret-path', ...(parentId ? { parentId } : {}) },
    },
  });
  cdp.emit(nav('watch-1'));
  clock = 1500;
  cdp.emit(nav('watch-1', 'parent')); // a child frame: ignored
  cdp.emit(nav('other-session')); // another session: ignored
  clock = 2000;
  cdp.emit(nav('watch-1'));
  assert.deepEqual(watch.commits, [1000, 2000]);
  assert.ok(!JSON.stringify(watch.commits).includes('secret'), 'no URLs kept');
  await watch.stop();
  cdp.emit(nav('watch-1'));
  assert.deepEqual(watch.commits, [1000, 2000]);
  assert.equal(cdp.sent.at(-1).method, 'Target.detachFromTarget');
});

test('mcpPayloadSizes: tools/list over every page and the instructions, in UTF-8 bytes', async () => {
  const pages = [
    { tools: [{ name: 'browser.a', description: 'é' }], nextCursor: 'p2' },
    { tools: [{ name: 'browser.b', description: 'x' }] },
  ];
  const cursors = [];
  const client = {
    async listTools(params) {
      cursors.push(params?.cursor);
      return params?.cursor === 'p2' ? pages[1] : pages[0];
    },
    getInstructions: () => 'ünïcode',
  };
  const sizes = await agent.mcpPayloadSizes(client);
  assert.deepEqual(cursors, [undefined, 'p2']);
  const toolsJson = JSON.stringify([...pages[0].tools, ...pages[1].tools]);
  assert.deepEqual(sizes, {
    tools_count: 2,
    tools_bytes: Buffer.byteLength(toolsJson, 'utf8'),
    tool_definition_bytes: {
      'browser.a': Buffer.byteLength(JSON.stringify(pages[0].tools[0]), 'utf8'),
      'browser.b': Buffer.byteLength(JSON.stringify(pages[1].tools[0]), 'utf8'),
    },
    instructions_bytes: Buffer.byteLength('ünïcode', 'utf8'),
    instructions_chars: 7,
    tokens: null,
  });
  const none = await agent.mcpPayloadSizes({
    listTools: async () => ({ tools: [] }),
    getInstructions: () => undefined,
  });
  assert.equal(none.instructions_bytes, 0);
});
