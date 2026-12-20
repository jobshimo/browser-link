// Payload weight per call and per run (BENCH.md "Payload"): bytes of what a
// call and its result put into the agent's context, repeated content, key
// sizes, context growth. Synthetic transcripts only. Namespace imports, so a
// missing export fails each test on its own.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync as readText, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import * as agent from './agent.mjs';
import { fileURLToPath } from 'node:url';
import * as cli from './cli.mjs';
import * as metrics from './metrics.mjs';
import * as payload from './payload.mjs';

const bytes = (s) => Buffer.byteLength(s, 'utf8');
const P = 'mcp__browser-link__browser_';

const use = (id, name, input = {}, extra = {}) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    ...extra,
    content: [
      {
        type: 'tool_use',
        id,
        name: name.includes('__') || name === 'ToolSearch' ? name : `${P}${name}`,
        input,
      },
    ],
  },
});
const textResult = (id, content, isError = false) => ({
  type: 'user',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }],
  },
});
const json = (id, value) => textResult(id, [{ type: 'text', text: JSON.stringify(value) }]);
const raw = (id, text) => textResult(id, [{ type: 'text', text }]);
const run = (events) => metrics.transcriptMetrics(events);

test('bytes of the arguments, the text result and the image are counted apart, in UTF-8', () => {
  const input = { selector: '#ñ' };
  const text = JSON.stringify({ ok: true, note: 'é' });
  const data = 'QUJD'.repeat(10);
  const m = run([
    use('a', 'screenshot', input),
    textResult('a', [
      { type: 'text', text },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
    ]),
  ]);
  const c = m.calls[0];
  assert.equal(c.args_bytes, bytes(JSON.stringify(input)));
  assert.ok(c.args_bytes > JSON.stringify(input).length);
  assert.equal(c.result_bytes, bytes(text));
  assert.equal(c.image_bytes, 40);
  assert.equal(m.payload.result_bytes, bytes(text));
  assert.equal(m.payload.image_bytes, 40);
  assert.equal(m.payload.args_bytes, c.args_bytes);
});

test('a plain string result counts as text; a call without a result has null result fields', () => {
  const m = run([use('a', 'state'), raw('a', 'hello'), use('b', 'state')]);
  assert.equal(m.calls[0].result_bytes, 5);
  assert.equal(m.calls[1].result_bytes, null);
  assert.equal(m.calls[1].image_bytes, null);
  assert.equal(m.calls[1].keys, null);
  assert.equal(m.calls[1].repeated_bytes, null);
  assert.equal(m.calls[1].args_bytes, 2);
  assert.equal(m.payload.result_bytes, 5);
});

test('top-level keys are sized by their serialised value; other text is counted under (text)', () => {
  const body = { ok: true, items: [1, 2, 3], name: 'x' };
  const m = run([
    use('a', 'read'),
    textResult('a', [
      { type: 'text', text: JSON.stringify(body) },
      { type: 'text', text: 'plain words' },
      { type: 'text', text: '[1,2]' },
    ]),
  ]);
  assert.deepEqual(m.calls[0].keys, {
    ok: 4,
    items: 7,
    name: 3,
    '(text)': bytes('plain words') + bytes('[1,2]'),
  });
});

test('repeated units: an identical entry counts, a changed one does not, a long string counts', () => {
  const long = 'a long visible sentence that is clearly more than forty characters';
  const entry = (ref, text) => ({ ref, tag: 'button', text });
  const first = { title: 'T', hint: long, interactive: [entry('e1', 'Save'), entry('e2', 'Next')] };
  const second = {
    title: 'T',
    hint: long,
    interactive: [entry('e1', 'Save'), entry('e2', 'Next page')],
  };
  const m = run([use('a', 'snapshot'), json('a', first), use('b', 'snapshot'), json('b', second)]);
  assert.equal(m.calls[0].repeated_bytes, 0);
  const expected = bytes(JSON.stringify(entry('e1', 'Save'))) + bytes(JSON.stringify(long));
  assert.equal(m.calls[1].repeated_bytes, expected);
  assert.equal(m.payload.repeated_bytes, expected);
  assert.equal(m.payload.by_tool['browser.snapshot'].repeated_bytes, expected);
});

test('repeated units: strings inside an element are not separate units; only earlier results count', () => {
  const long = 'x'.repeat(50);
  const el = { ref: 'e1', text: long };
  const m = run([
    use('a', 'find'),
    json('a', { list: [el, el], more: long }),
    use('b', 'find'),
    json('b', { list: [el] }),
  ]);
  // Inside one result nothing repeats; the first result is all new.
  assert.equal(m.calls[0].repeated_bytes, 0);
  assert.equal(m.calls[1].repeated_bytes, bytes(JSON.stringify(el)));
});

test('repeated units in a result that is not JSON: lines of 40 characters or more', () => {
  const line = 'L'.repeat(45);
  const m = run([
    use('a', 'read'),
    raw('a', `short\n${line}`),
    use('b', 'read'),
    raw('b', `${line}\nother\n`),
  ]);
  assert.equal(m.calls[1].repeated_bytes, 45);
  assert.deepEqual(m.calls[1].keys, { '(text)': bytes(`${line}\nother\n`) });
});

test('since and diff: a snapshot with since is counted, a diff result is told from a full one', () => {
  const m = run([
    use('a', 'snapshot', {}),
    json('a', { interactive: [] }),
    use('b', 'snapshot', { since: 'd:s1' }),
    json('b', { added: [], removed: [], changed: [] }),
    use('c', 'snapshot', { since: 'd:s2' }),
    json('c', { interactive: [], since: 'd:s2', since_status: 'evicted' }),
    use('d', 'read', { since: 'x' }),
    json('d', { value: 1 }),
  ]);
  assert.deepEqual(
    m.calls.map((c) => [c.since, c.diff]),
    [
      [false, false],
      [true, true],
      [true, false],
      [false, false],
    ],
  );
});

test('since and diff are null on a snapshot without a result and absent on other tools', () => {
  const m = run([use('a', 'snapshot', { since: 'd:s1' })]);
  assert.equal(m.calls[0].since, true);
  assert.equal(m.calls[0].diff, null);
});

test('after_action: a look right after a state-changing call counts, others do not', () => {
  const ev = (id, tool, input) => [use(id, tool, input), json(id, { ok: true })];
  const m = run([
    ...ev('a', 'snapshot'), // first call: no action before
    ...ev('b', 'click'),
    ...ev('c', 'snapshot'), // look after click
    ...ev('d', 'read'), // look after a look
    ...ev('e', 'navigate'),
    ...ev('f', 'evaluate', { expression: '1+1' }), // plain evaluate is a look
    ...ev('g', 'scroll'), // an inspection in the bench: not a look
    ...ev('h', 'type'),
    ...ev('i', 'wait_for'), // not in the list of looks
    ...ev('j', 'flow', { steps: [{ click: {} }] }),
    ...ev('k', 'state'),
  ]);
  assert.deepEqual(
    m.calls.map((c) => c.after_action),
    [false, false, true, false, false, true, false, false, false, false, true],
  );
  assert.equal(m.payload.after_action.calls, 3);
  assert.equal(m.payload.after_action.bytes, 3 * bytes('{"ok":true}'));
});

test('ToolSearch results are kept apart from the browser calls and their totals', () => {
  const schema = 'S'.repeat(300);
  const m = run([
    use('s', 'ToolSearch', { query: 'select:browser.click' }),
    raw('s', schema),
    use('a', 'click'),
    json('a', { ok: true }),
  ]);
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.tool_search_results, [
    {
      args_bytes: bytes(JSON.stringify({ query: 'select:browser.click' })),
      result_bytes: 300,
      image_bytes: 0,
      tools: [],
      turn: null,
      context_delta_tokens: null,
    },
  ]);
  assert.equal(m.payload.result_bytes, bytes('{"ok":true}'));
  assert.deepEqual(m.payload.tool_search, {
    calls: 1,
    loaded_tools: null,
    loaded_definition_bytes: null,
    args_bytes: bytes(JSON.stringify({ query: 'select:browser.click' })),
    result_bytes: 300,
    image_bytes: 0,
  });
  assert.equal(m.payload.by_tool['browser.click'].calls, 1);
  assert.equal(m.payload.by_tool.ToolSearch, undefined);
});

test('per tool: calls, result bytes, repeated bytes and the largest result', () => {
  const m = run([
    use('a', 'find'),
    raw('a', 'x'.repeat(50)),
    use('b', 'find'),
    raw('b', 'x'.repeat(50)),
    use('c', 'find'),
    raw('c', 'y'),
  ]);
  assert.deepEqual(m.payload.by_tool['browser.find'], {
    calls: 3,
    result_bytes: 101,
    repeated_bytes: 50,
    max_result_bytes: 50,
  });
});

const assistant = (id, usage, text = 'hi') => ({
  type: 'assistant',
  message: {
    id,
    role: 'assistant',
    content: [{ type: 'text', text }],
    ...(usage ? { usage } : {}),
  },
});
const usage = (i, r, c) => ({
  input_tokens: i,
  cache_read_input_tokens: r,
  cache_creation_input_tokens: c,
  output_tokens: 9,
});

test('context: turns from assistant usage, a message id seen again counts once', () => {
  const m = run([
    assistant('m1', usage(10, 1000, 200)),
    assistant('m1', usage(10, 1000, 200)),
    assistant('m2', usage(5, 2000, 300)),
    assistant('m3', usage(2, 1500, 100)),
    { type: 'result', subtype: 'success', result: '' },
  ]);
  assert.deepEqual(m.context, {
    turns: 3,
    first_turn_tokens: 1210,
    last_turn_tokens: 1602,
    max_turn_tokens: 2305,
    growth_tokens: 392,
    series: [1210, 2305, 1602],
  });
});

test('context: null, never zero, when no assistant event carries usage', () => {
  const m = run([assistant('m1', undefined), assistant('m2', undefined)]);
  assert.deepEqual(m.context, {
    turns: null,
    first_turn_tokens: null,
    last_turn_tokens: null,
    max_turn_tokens: null,
    growth_tokens: null,
    series: null,
  });
});

test('the kept record holds sizes and key names, not the content', () => {
  const secret = 'Zq9-private-looking-text-that-must-not-leak';
  const m = run([
    use('a', 'read', { name: secret }),
    json('a', { body: secret }),
    use('s', 'ToolSearch', { query: secret }),
    raw('s', secret),
  ]);
  const text = JSON.stringify([m.calls, m.payload, m.context, m.tool_search_results]);
  assert.ok(!text.includes('Zq9'));
});

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/transcript.jsonl');

test('the sample transcript keeps every metric it had before the payload fields', () => {
  const m = metrics.transcriptMetrics(metrics.parseStream(readFileSync(FIXTURE, 'utf8')).events);
  const { calls, payload: p, context, tool_search_results: ts, ...rest } = m;
  assert.ok(p && context && Array.isArray(ts));
  const added = [
    'args_bytes',
    'result_bytes',
    'image_bytes',
    'keys',
    'repeated_bytes',
    'since',
    'diff',
    'after_action',
    'turn',
    'context_delta_tokens',
  ];
  const old = calls.map((c) =>
    Object.fromEntries(Object.entries(c).filter(([k]) => !added.includes(k))),
  );
  const flags = (over) => ({
    is_error: false,
    ok: true,
    has_settle: false,
    settled: null,
    mutation_count: null,
    zero_effect: null,
    ...over,
  });
  const quiet = (n, zero, settled = true) =>
    flags({ has_settle: true, settled, mutation_count: n, zero_effect: zero });
  const call = (tool, result, family, evaluate) => ({
    tool,
    result,
    ...(evaluate ? { evaluate } : {}),
    family,
    nav_after_result_ms: null,
    nav_during: null,
    false_error: null,
  });
  assert.deepEqual(old, [
    call('browser.list_tabs', flags({}), null),
    call('browser.click', quiet(0, true), 'other'),
    call('browser.click', quiet(4, false), 'other'),
    call('browser.click', quiet(0, false), 'other'),
    call('browser.evaluate', flags({}), null, { network: false, scripted: false }),
    call('browser.click', quiet(0, false, false), 'other'),
    call('browser.click', flags({ is_error: true, ok: false }), null),
  ]);
  assert.deepEqual(rest, {
    recovery: { costs: [0], unrecovered: 0 },
    went_on_after_zero_effect: 1,
    families: {
      type: {
        settle_results: 0,
        zero_effect_results: 0,
        recovery: { costs: [], unrecovered: 0 },
        went_on: 0,
      },
      other: {
        settle_results: 4,
        zero_effect_results: 1,
        recovery: { costs: [0], unrecovered: 0 },
        went_on: 1,
      },
    },
    quiet_then_nav: null,
    false_errors: null,
    errored_state_calls: { 'browser.click': 1 },
    call_count: 7,
    browser_calls: 7,
    tool_search_calls: 0,
    tools_used: ['browser.click', 'browser.evaluate', 'browser.list_tabs'],
    browser_call_before_search: true,
    evaluate_calls: 1,
    evaluate_network_calls: 0,
    evaluate_scripted_calls: 0,
    settle_results: 4,
    zero_effect_results: 1,
    claim: 'done',
    tokens: { input: 1200, output: 340, cache_creation: 5000, cache_read: 20000 },
    cost_usd: 0.0123,
    num_turns: 8,
    result_subtype: 'success',
    isolation: {
      init_seen: true,
      unexpected_tools: [],
      mcp_servers: [{ name: 'browser-link', status: 'connected' }],
      hook_events: 0,
    },
  });
});

// Aggregation and summary ---------------------------------------------------

const withPayload = (events) => ({ verdict: { pass: true }, metrics: run(events) });
const twoSnapshots = () =>
  withPayload([
    use('a', 'click'),
    json('a', { ok: true }),
    use('b', 'snapshot'),
    json('b', { interactive: [{ ref: 'e1', text: 'one' }], note: 'n'.repeat(60) }),
    use('c', 'snapshot', { since: 'd:s1' }),
    json('c', { added: [], removed: [], changed: [] }),
    use('d', 'snapshot'),
    json('d', { interactive: [{ ref: 'e1', text: 'one' }], note: 'n'.repeat(60) }),
    assistant('m1', usage(1, 100, 10)),
    assistant('m2', usage(1, 300, 10)),
  ]);

test('aggregate: per tool table, keys, looks after an action, since, ToolSearch, context', () => {
  const a = metrics.aggregate([twoSnapshots(), twoSnapshots()]);
  const p = a.payload;
  const snap = p.tools.find((t) => t.tool === 'browser.snapshot');
  assert.equal(snap.calls, 6);
  assert.ok(snap.result_bytes > 0 && snap.share > 0 && snap.share < 1);
  assert.ok(snap.max_result_bytes >= snap.median_result_bytes);
  assert.ok(snap.repeated_bytes > 0 && snap.repeated_share > 0);
  assert.deepEqual(
    p.tools.map((t) => t.result_bytes),
    [...p.tools.map((t) => t.result_bytes)].sort((x, y) => y - x),
  );
  assert.deepEqual(
    p.keys.find((k) => k.key === 'interactive' && k.tool === 'browser.snapshot').calls,
    4,
  );
  assert.equal(p.after_action.calls, 2);
  assert.ok(p.after_action.share > 0);
  assert.deepEqual([p.since.k, p.since.n], [2, 6]);
  assert.deepEqual([p.diff.k, p.diff.n], [2, 2]);
  assert.equal(p.tool_search.result_bytes, 0);
  assert.equal(p.image_bytes, 0);
  assert.deepEqual(a.context, {
    runs: 2,
    first_turn_tokens: { median: 111, max: 111 },
    last_turn_tokens: { median: 311, max: 311 },
    growth_tokens: { median: 200, max: 200 },
  });
});

test('old run records without the payload fields still summarise, as not available', () => {
  const old = {
    verdict: { pass: true },
    metrics: {
      claim: 'done',
      call_count: 1,
      evaluate_calls: 0,
      settle_results: 0,
      zero_effect_results: 0,
      calls: [{ tool: 'browser.click', result: null }],
    },
  };
  const a = metrics.aggregate([old]);
  assert.equal(a.payload, null);
  assert.equal(a.context, null);
  const md = cli.summaryMarkdown({ model: 'm', runs: 1, started: 'x' }, { t: a }, a);
  assert.match(md, /Payload: not available\./);
  assert.match(md, /Context: not available\./);
  // A mix: only the runs that have the fields are counted.
  const mixed = metrics.aggregate([old, twoSnapshots()]);
  assert.equal(mixed.payload.runs, 1);
});

test('runRecord keeps the payload fields; the summary prints the tables', () => {
  const r = twoSnapshots();
  const rec = cli.runRecord({
    task: 't',
    run: 1,
    verdict: r.verdict,
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: r.metrics },
    durationMs: 1,
  });
  assert.deepEqual(rec.metrics.payload, r.metrics.payload);
  assert.deepEqual(rec.metrics.context, r.metrics.context);
  assert.deepEqual(rec.metrics.tool_search_results, r.metrics.tool_search_results);
  const a = metrics.aggregate([r]);
  const md = cli.summaryMarkdown({ model: 'm', runs: 1, started: 'x' }, { t: a }, a);
  assert.match(md, /\| tool \| calls \| result bytes \| share of result bytes/);
  assert.match(md, /\| browser\.snapshot \| 3 \|/);
  assert.match(md, /Looks right after an action: 1 of 4 calls, \d+ of \d+ bytes/);
  assert.match(md, /Snapshots with `since`: 1\/3 \(/);
  assert.match(md, /ToolSearch results: 0 calls, 0 bytes/);
  assert.match(md, /Image bytes: 0\./);
  assert.match(md, /Top-level keys by total bytes/);
  assert.match(
    md,
    /Context tokens per task \(1 runs with usage\): first median 111, max 111; last median 311, max 311; growth median 200/,
  );
});

test('payload helpers: unitsOf and sizes', () => {
  const units = payload.unitsOf(JSON.stringify({ a: [{ x: 1 }, 'short', 'q'.repeat(40)], b: 's' }));
  assert.deepEqual(units, [JSON.stringify({ x: 1 }), JSON.stringify('q'.repeat(40))]);
  assert.deepEqual(payload.unitsOf('one\n' + 'z'.repeat(40)), ['z'.repeat(40)]);
});

// Schema weight, turn series, kept transcripts ------------------------------

const ref = (name) => ({ type: 'tool_reference', tool_name: `${P}${name}` });
const DEFS = { 'browser.click': 100, 'browser.read': 50, 'browser.find': 7 };

test('ToolSearch results that are tool references give the loaded tools and their definition bytes', () => {
  const events = [
    use('s1', 'ToolSearch', { query: 'a' }),
    textResult('s1', [ref('click'), ref('read')]),
    use('s2', 'ToolSearch', { query: 'b' }),
    textResult('s2', [ref('read'), { type: 'text', text: 'ok' }]),
  ];
  const m = metrics.transcriptMetrics(events, { definitionBytes: DEFS });
  assert.deepEqual(m.tool_search_results[0].tools, ['browser.click', 'browser.read']);
  assert.deepEqual(m.payload.tool_search.loaded_tools, ['browser.click', 'browser.read']);
  assert.equal(m.payload.tool_search.loaded_definition_bytes, 150);
  assert.equal(m.payload.tool_search.result_bytes, 2);
});

test('loaded definition bytes are null when the names cannot be read or are unknown', () => {
  const none = metrics.transcriptMetrics(
    [use('s', 'ToolSearch'), raw('s', 'plain text'), use('a', 'click'), json('a', {})],
    { definitionBytes: DEFS },
  );
  assert.equal(none.payload.tool_search.loaded_tools, null);
  assert.equal(none.payload.tool_search.loaded_definition_bytes, null);
  const events = [use('s', 'ToolSearch'), textResult('s', [ref('click')])];
  const noMap = metrics.transcriptMetrics(events);
  assert.deepEqual(noMap.payload.tool_search.loaded_tools, ['browser.click']);
  assert.equal(noMap.payload.tool_search.loaded_definition_bytes, null);
  const unknown = metrics.transcriptMetrics(events, { definitionBytes: { 'browser.read': 1 } });
  assert.equal(unknown.payload.tool_search.loaded_definition_bytes, null);
  const upfront = run([use('a', 'click'), json('a', {})]);
  assert.deepEqual(upfront.payload.tool_search.loaded_tools, []);
  assert.equal(upfront.payload.tool_search.loaded_definition_bytes, 0);
});

test('mcpPayloadSizes keeps the UTF-8 bytes of each tool definition by name', async () => {
  const tools = [{ name: 'browser.a', description: 'é' }, { name: 'browser.b' }];
  const sizes = await agent.mcpPayloadSizes({ listTools: async () => ({ tools }) });
  assert.deepEqual(sizes.tool_definition_bytes, {
    'browser.a': bytes(JSON.stringify(tools[0])),
    'browser.b': bytes(JSON.stringify(tools[1])),
  });
});

test('the turn series, the issuing turn of each call and the context delta', () => {
  const asst = (id, usageObj, block) => ({
    type: 'assistant',
    message: { id, role: 'assistant', usage: usageObj, content: [block] },
  });
  const tu = (id, name) => ({ type: 'tool_use', id, name: `${P}${name}`, input: {} });
  const m = run([
    asst('m1', usage(0, 100, 0), tu('a', 'read')),
    asst('m1', usage(0, 100, 0), tu('b', 'find')),
    json('a', { v: 1 }),
    json('b', { v: 2 }),
    asst('m2', usage(0, 250, 0), { type: 'tool_use', id: 's', name: 'ToolSearch', input: {} }),
    raw('s', 'x'),
    asst('m3', usage(0, 260, 0), tu('c', 'read')),
    json('c', { v: 3 }),
  ]);
  assert.deepEqual(m.context.series, [100, 250, 260]);
  assert.deepEqual(
    m.calls.map((c) => [c.turn, c.context_delta_tokens]),
    [
      [0, 150],
      [0, 150],
      [2, null],
    ],
  );
  assert.deepEqual(
    [m.tool_search_results[0].turn, m.tool_search_results[0].context_delta_tokens],
    [1, 10],
  );
});

test('turn is null when the issuing message has no usage', () => {
  const m = run([use('a', 'read'), json('a', {})]);
  assert.equal(m.calls[0].turn, null);
  assert.equal(m.calls[0].context_delta_tokens, null);
});

test('aggregate: loaded tools per run, the most loaded tools, and the delta per tool', () => {
  const mk = (names, delta) => ({
    verdict: { pass: true },
    metrics: {
      ...run([use('a', 'read'), json('a', { v: 1 })]),
      payload: {
        result_bytes: 1,
        args_bytes: 0,
        image_bytes: 0,
        repeated_bytes: 0,
        tool_search: {
          calls: 1,
          args_bytes: 0,
          result_bytes: 0,
          image_bytes: 0,
          loaded_tools: names,
          loaded_definition_bytes: names.reduce((a, n) => a + DEFS[n], 0),
        },
        after_action: { calls: 0, bytes: 0 },
        by_tool: {},
      },
      tool_search_results: [{ tools: names, turn: 0, context_delta_tokens: delta }],
      calls: [
        {
          tool: 'browser.read',
          result_bytes: 10,
          keys: {},
          repeated_bytes: 0,
          context_delta_tokens: delta,
        },
        {
          tool: 'browser.read',
          result_bytes: 20,
          keys: {},
          repeated_bytes: 0,
          context_delta_tokens: null,
        },
      ],
    },
  });
  const a = metrics.aggregate(
    [mk(['browser.click', 'browser.read'], 400), mk(['browser.read'], 200)],
    {
      definitionBytes: DEFS,
    },
  );
  const ts = a.payload.tool_search;
  assert.deepEqual(ts.loaded.tools, { median: 1.5, max: 2 });
  assert.deepEqual(ts.loaded.definition_bytes, { median: 100, max: 150 });
  assert.deepEqual(ts.loaded.top, [
    { tool: 'browser.read', runs: 2, definition_bytes: 50 },
    { tool: 'browser.click', runs: 1, definition_bytes: 100 },
  ]);
  assert.deepEqual(ts.delta, { calls: 2, median: 300, total: 600 });
  const read = a.payload.tools.find((t) => t.tool === 'browser.read');
  assert.deepEqual([read.delta_calls, read.delta_median, read.delta_total], [2, 300, 600]);
  const md = cli.summaryMarkdown({ model: 'm', runs: 1, started: 'x' }, { t: a }, a);
  assert.match(
    md,
    /Loaded by ToolSearch per run \(2 runs\): tools median 1\.5, max 2; definition bytes median 100, max 150\./,
  );
  assert.match(
    md,
    /Most loaded: browser\.read 2 runs \(50 definition bytes\), browser\.click 1 runs \(100 definition bytes\)\./,
  );
  assert.match(md, /ToolSearch context delta: 2 calls, median 300, total 600 tokens\./);
  assert.match(
    md,
    /\| tool \| calls \| result bytes \|[^\n]*context delta median \| context delta total \|/,
  );
});

test('--keep-transcripts is off by default and keeps the raw stream when given', async () => {
  assert.equal(cli.parseOptions([], {}).keepTranscripts, false);
  assert.equal(cli.parseOptions(['--keep-transcripts'], {}).keepTranscripts, true);
  assert.match(cli.USAGE, /--keep-transcripts/);
  const lines = '{"type":"result","result":"RESULT: DONE"}\nnot json\n';
  const fake = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.write(lines);
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
  const kept = await agent.runClaude({
    bin: 'x',
    args: [],
    timeoutMs: 5000,
    spawnFn: fake,
    keepRaw: true,
  });
  assert.equal(kept.raw, lines);
  const off = await agent.runClaude({ bin: 'x', args: [], timeoutMs: 5000, spawnFn: fake });
  assert.equal(off.raw, undefined);
  const dir = mkdtempSync(join(tmpdir(), 'bl-payload-test-'));
  try {
    const file = cli.writeTranscript(dir, 'task-a', 2, lines);
    assert.equal(file, join(dir, 'transcripts', 'task-a-2.jsonl'));
    assert.equal(readText(file, 'utf8'), lines);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
