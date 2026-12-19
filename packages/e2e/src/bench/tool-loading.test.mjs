// The bench's tool-loading mode (BENCH.md "Tool loading"): `deferred` lets
// Claude Code list the browser tools by name and fetch their schemas through
// ToolSearch; `upfront` loads them all at the start, as the bench always did.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLAUDE_ENV, claudeArgs, claudeEnv, mcpPayloadSizes } from './agent.mjs';
import * as cli from './cli.mjs';
import * as metrics from './metrics.mjs';

const after = (args, flag) => args[args.indexOf(flag) + 1];
const base = { prompt: 'P', model: 'haiku', mcpConfigPath: 'm.json' };

const P = 'mcp__browser-link__';
const use = (id, name, input = {}) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const reply = (id, body) => ({
  type: 'user',
  message: {
    content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: body }] }],
  },
});
const init = (tools) => ({
  type: 'system',
  subtype: 'init',
  tools,
  mcp_servers: [{ name: 'browser-link', status: 'connected' }],
});

/** A run that fetches two schemas, then clicks twice and reads once. */
const searched = () => [
  init(['ToolSearch']),
  use('s1', 'ToolSearch', { query: 'select:mcp__browser-link__browser_click' }),
  reply('s1', 'schemas'),
  use('c1', `${P}browser_click`, { ref: 'e1' }),
  reply('c1', JSON.stringify({ ok: true, settle: { settled: true, mutation_count: 2 } })),
  use('s2', 'ToolSearch', { query: 'select:mcp__browser-link__browser_read' }),
  reply('s2', 'schemas'),
  use('r1', `${P}browser_read`, {}),
  reply('r1', JSON.stringify({ ok: true })),
  use('c2', `${P}browser_click`, { ref: 'e2' }),
  reply('c2', JSON.stringify({ ok: true, settle: { settled: true, mutation_count: 0 } })),
  { type: 'result', num_turns: 6, result: 'RESULT: DONE' },
];

test('--tool-loading defaults to deferred, takes both modes, refuses any other', () => {
  assert.equal(cli.parseOptions([], {}).toolLoading, 'deferred');
  assert.equal(cli.parseOptions(['--tool-loading', 'upfront'], {}).toolLoading, 'upfront');
  assert.equal(cli.parseOptions(['--tool-loading', 'deferred'], {}).toolLoading, 'deferred');
  assert.throws(() => cli.parseOptions(['--tool-loading', 'lazy'], {}), /--tool-loading/);
  assert.match(cli.USAGE, /--tool-loading <mode>.*deferred.*upfront/);
});

test('upfront keeps --tools "" and ENABLE_TOOL_SEARCH=false', () => {
  const args = claudeArgs({ ...base, toolLoading: 'upfront' });
  assert.equal(after(args, '--tools'), '');
  assert.equal(after(args, '--allowedTools'), 'mcp__browser-link');
  const env = claudeEnv('upfront', { KEEP: 'x', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' });
  assert.equal(env.ENABLE_TOOL_SEARCH, 'false');
  assert.equal(env.KEEP, 'x');
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
  assert.equal(CLAUDE_ENV.ENABLE_TOOL_SEARCH, 'false');
  // Isolation: ToolSearch stays a leak, as before.
  const leak = metrics.transcriptMetrics([init(['ToolSearch', `${P}browser_click`])]);
  const problems = metrics.isolationProblems(leak.isolation, { toolLoading: 'upfront' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /ToolSearch/);
});

test('deferred passes only ToolSearch and leaves no tool-search or betas variable', () => {
  const args = claudeArgs({ ...base, toolLoading: 'deferred' });
  assert.equal(after(args, '--tools'), 'ToolSearch');
  assert.equal(after(args, '--allowedTools'), 'mcp__browser-link,ToolSearch');
  assert.equal(after(claudeArgs(base), '--allowedTools'), 'mcp__browser-link,ToolSearch');
  assert.equal(after(claudeArgs(base), '--tools'), 'ToolSearch');
  const caller = {
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    KEEP: 'x',
  };
  const env = claudeEnv('deferred', caller);
  assert.ok(!('ENABLE_TOOL_SEARCH' in env));
  assert.ok(!('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS' in env));
  assert.equal(env.KEEP, 'x');
  assert.equal(env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, '1');
  // The caller's own object is not touched.
  assert.equal(caller.ENABLE_TOOL_SEARCH, 'false');
  // Windows environments are case-insensitive: a differently cased name goes too.
  assert.ok(!('Enable_Tool_Search' in claudeEnv('deferred', { Enable_Tool_Search: 'false' })));
});

test('deferred allows ToolSearch in init and any other outside tool is a leak', () => {
  const ok = (tools) =>
    metrics.isolationProblems(metrics.transcriptMetrics([init(tools)]).isolation, {
      toolLoading: 'deferred',
    });
  assert.deepEqual(ok(['ToolSearch']), []);
  assert.deepEqual(ok(['ToolSearch', `${P}browser_click`]), []);
  assert.deepEqual(ok([`${P}browser_click`]), []);
  const bad = ok(['ToolSearch', 'Bash']);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /Bash/);
  assert.doesNotMatch(bad[0], /ToolSearch/);
});

test('ToolSearch calls are counted apart and never enter the browser metrics', () => {
  const m = metrics.transcriptMetrics(searched());
  assert.equal(m.tool_search_calls, 2);
  assert.deepEqual(m.tools_used, ['browser.click', 'browser.read']);
  assert.equal(m.browser_call_before_search, false);
  assert.equal(m.call_count, 3);
  assert.equal(m.browser_calls, 3);
  assert.deepEqual(
    m.calls.map((c) => c.tool),
    ['browser.click', 'browser.read', 'browser.click'],
  );
  assert.equal(m.settle_results, 2);
  assert.equal(m.zero_effect_results, 1);
  assert.ok(!JSON.stringify(m).includes('select:'));

  const early = metrics.transcriptMetrics([
    use('c1', `${P}browser_click`, {}),
    use('s1', 'ToolSearch', { query: 'q' }),
  ]);
  assert.equal(early.browser_call_before_search, true);
  const none = metrics.transcriptMetrics([use('s1', 'ToolSearch', { query: 'q' })]);
  assert.equal(none.browser_call_before_search, null);
  assert.deepEqual(none.tools_used, []);

  // The summary: ToolSearch apart from calls, and which tools were ever loaded.
  const run = (events, pass = true) => ({
    task: 't',
    verdict: { pass },
    metrics: metrics.transcriptMetrics(events),
  });
  const runs = [run(searched()), run([use('c1', `${P}browser_click`, {})]), run([])];
  const a = metrics.aggregate(runs);
  assert.deepEqual(
    [a.tool_search.total, a.tool_search.runs, a.tool_search.min, a.tool_search.max],
    [2, 3, 0, 2],
  );
  assert.equal(a.tool_search.mean, 2 / 3);
  assert.equal(a.tool_search.median, 0);
  assert.deepEqual([a.calls.total, a.calls.runs], [4, 3]);
  assert.deepEqual([a.browser_before_search.k, a.browser_before_search.n], [1, 2]);
  assert.deepEqual(a.tool_runs, { 'browser.click': 2, 'browser.read': 1 });

  const rec = cli.runRecord({
    task: 't',
    run: 1,
    verdict: { pass: true, code: 'ok' },
    outcome: { exitCode: 0, timedOut: false, isolation: [], metrics: runs[0].metrics },
    durationMs: 1,
  });
  assert.equal(rec.metrics.tool_search_calls, 2);
  assert.deepEqual(rec.metrics.tools_used, ['browser.click', 'browser.read']);
  assert.equal(rec.metrics.browser_call_before_search, false);
  const md = cli.summaryMarkdown({ model: 'haiku', runs: 3, started: 'x' }, { t: a }, a);
  assert.match(md, /ToolSearch calls: 2 over 3 runs \(mean 0\.7, median 0, 0-2\)/);
  assert.match(md, /Browser call before any ToolSearch: 1\/2 runs/);
  assert.match(md, /Runs using each tool: browser\.click 2, browser\.read 1\./);
});

test('meta records the mode; the session payload records the instructions length', async () => {
  const client = {
    listTools: async () => ({ tools: [{ name: 'a' }] }),
    getInstructions: () => 'héllo',
  };
  const p = await mcpPayloadSizes(client);
  assert.equal(p.instructions_chars, 5);
  assert.equal(p.instructions_bytes, 6);
  assert.equal(p.tools_count, 1);
  assert.equal(p.tokens, null);
  const opts = cli.parseOptions(['--tool-loading', 'upfront'], {});
  assert.equal(cli.baseMeta(opts, [{ id: 'a' }], 'claude x').tool_loading, 'upfront');
  assert.equal(
    cli.baseMeta(cli.parseOptions([], {}), [{ id: 'a' }], 'claude x').tool_loading,
    'deferred',
  );
});

test('a transcript without ToolSearch gives the same existing metrics as before', () => {
  const text = readFileSync(
    join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/transcript.jsonl'),
    'utf8',
  );
  const events = metrics.parseStream(text).events;
  const m = metrics.transcriptMetrics(events);
  assert.equal(m.call_count, 7);
  assert.equal(m.browser_calls, 7);
  assert.equal(m.settle_results, 4);
  assert.equal(m.zero_effect_results, 1);
  assert.equal(m.tool_search_calls, 0);
  assert.equal(m.browser_call_before_search, true);
  assert.deepEqual(m.tools_used, ['browser.click', 'browser.evaluate', 'browser.list_tabs']);
  assert.deepEqual(metrics.isolationProblems(m.isolation), []);
  assert.deepEqual(metrics.isolationProblems(m.isolation, { toolLoading: 'deferred' }), []);
  const a = metrics.aggregate([{ task: 't', verdict: { pass: true }, metrics: m }]);
  assert.equal(a.calls.total, 7);
  assert.equal(a.tool_search.total, 0);
});
