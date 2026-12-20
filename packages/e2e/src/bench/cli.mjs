#!/usr/bin/env node
// The task bench (packages/e2e/BENCH.md): an agent with only the browser.*
// tools performs each task of tasks.mjs on local fixture pages, and a program
// judges the final state. A local command, never a CI check.
//
//   pnpm --filter @browser-link/e2e bench --dry-run
//   pnpm --filter @browser-link/e2e bench --runs 3 --model haiku
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { cdpTabOf } from '../cdp-direct.mjs';
import {
  DEFAULT_PORTS,
  errorText,
  isAlive,
  now,
  portOwners,
  resolveChrome,
  SERVER_CLI,
  sleep,
} from '../lib.mjs';
import {
  claudeArgs,
  claudeEnv,
  DEFAULT_TOOL_LOADING,
  mcpConfig,
  mcpPayloadSizes,
  runClaude,
  taskPrompt,
  TOOL_LOADING,
} from './agent.mjs';
import { pageDriver, startNavWatch } from './driver.mjs';
import { openRunEnv } from './env.mjs';
import { aggregate, formatRate, NAV_AFTER_QUIET_MS, passPath, SERVER_NAME } from './metrics.mjs';
import { actionEventTimes, duplicateActions, selectTasks, TASKS, TIERS } from './tasks.mjs';

/** How long the harness waits after the agent or oracle ends before judging,
 * so a POST the last action started reaches the fixture server. */
export const JUDGE_DELAY_MS = 750;

export const USAGE = `Usage: node src/bench/cli.mjs [options]
  --dry-run              validate fixtures and judges with a scripted oracle; no agent, no model
  --tier <t>             base, hard, stage or all (default base)
  --runs <n>             runs per task (default 3 on the base tier, 5 on the hard and stage tiers)
  --task <id>            only this task (repeatable, or comma-separated)
  --model <name>         model for claude --model (default haiku)
  --out <dir>            results directory (default $BENCH_OUT, else a new dir under the OS temp dir)
  --timeout-s <n>        per-run limit for the agent in seconds (default 300)
  --max-budget-usd <x>   per-run spend cap passed to claude --max-budget-usd
  --claude-bin <path>    the claude binary (default $BENCH_CLAUDE_BIN, else "claude")
  --tool-loading <mode>  deferred (default: tools fetched through ToolSearch) or upfront (all loaded at start)
  --keep-transcripts     write each run's raw stream-json to <out>/transcripts/<task>-<run>.jsonl (local inspection only)
  --bare                 also pass claude --bare (needs ANTHROPIC_API_KEY)
  --list                 print the tasks and exit`;

/** The parsed options, or a thrown Error naming the bad one. */
export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean', default: false },
      runs: { type: 'string' },
      tier: { type: 'string', default: 'base' },
      task: { type: 'string', multiple: true },
      model: { type: 'string', default: 'haiku' },
      out: { type: 'string' },
      'timeout-s': { type: 'string', default: '300' },
      'max-budget-usd': { type: 'string' },
      'claude-bin': { type: 'string' },
      'tool-loading': { type: 'string', default: DEFAULT_TOOL_LOADING },
      'keep-transcripts': { type: 'boolean', default: false },
      bare: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const positive = (name, v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
    return n;
  };
  const runs = values.runs === undefined ? undefined : positive('runs', values.runs);
  if (runs !== undefined && !Number.isInteger(runs))
    throw new Error('--runs must be a whole number');
  if (!TIERS.includes(values.tier)) throw new Error(`--tier must be one of ${TIERS.join(', ')}`);
  if (!TOOL_LOADING.includes(values['tool-loading'])) {
    throw new Error(`--tool-loading must be one of ${TOOL_LOADING.join(', ')}`);
  }
  return {
    dryRun: values['dry-run'],
    runs,
    tier: values.tier,
    tasks: (values.task ?? [])
      .flatMap((t) => t.split(','))
      .map((t) => t.trim())
      .filter(Boolean),
    model: values.model,
    out: values.out ?? env.BENCH_OUT,
    timeoutMs: positive('timeout-s', values['timeout-s']) * 1000,
    maxBudgetUsd:
      values['max-budget-usd'] === undefined
        ? undefined
        : positive('max-budget-usd', values['max-budget-usd']),
    claudeBin: values['claude-bin'] ?? env.BENCH_CLAUDE_BIN ?? 'claude',
    toolLoading: values['tool-loading'],
    bare: values.bare,
    keepTranscripts: values['keep-transcripts'],
    list: values.list,
    help: values.help,
  };
}

/** Default runs per task by tier (BENCH.md): intervals over 3 are too wide on the hard and stage tiers. */
export const RUNS_BY_TIER = Object.freeze({ base: 3, hard: 5, stage: 5 });

/** Runs for one task: --runs when given, else its tier's default. */
export function runsFor(task, opts) {
  return opts.runs ?? RUNS_BY_TIER[task.tier] ?? RUNS_BY_TIER.base;
}

/** The results directory when neither --out nor BENCH_OUT names one: a new
 * directory created by mkdtemp under the temp root, with a random suffix, so
 * no other user can have made or predicted it. */
export function defaultOut(tmp = tmpdir()) {
  return mkdtempSync(join(tmp, 'bl-bench-results-'));
}

const ownersOfDefaults = () => [...new Set(DEFAULT_PORTS.flatMap((p) => portOwners(p)))];

/** One structural record per task run (BENCH.md "Results"): no page text, no typed values. */
export function runRecord({ task, run, verdict, outcome, durationMs, duplicateActions = null }) {
  const m = outcome?.metrics;
  return {
    task,
    run,
    verdict,
    claim: m?.claim ?? null,
    silent_wrong: m ? m.claim === 'done' && !verdict?.pass : null,
    pass_path: passPath({ verdict, metrics: m }),
    duplicate_actions: duplicateActions,
    exit_code: outcome?.exitCode ?? null,
    timed_out: outcome?.timedOut ?? null,
    isolation_problems: outcome?.isolation ?? [],
    duration_ms: Math.round(durationMs),
    metrics: m
      ? {
          call_count: m.call_count,
          browser_calls: m.browser_calls,
          evaluate_calls: m.evaluate_calls,
          settle_results: m.settle_results,
          zero_effect_results: m.zero_effect_results,
          evaluate_network_calls: m.evaluate_network_calls,
          evaluate_scripted_calls: m.evaluate_scripted_calls,
          recovery: m.recovery,
          went_on_after_zero_effect: m.went_on_after_zero_effect,
          quiet_then_nav: m.quiet_then_nav,
          false_errors: m.false_errors,
          errored_state_calls: m.errored_state_calls,
          families: m.families,
          tool_search_calls: m.tool_search_calls,
          tools_used: m.tools_used,
          browser_call_before_search: m.browser_call_before_search,
          tokens: m.tokens,
          cost_usd: m.cost_usd,
          num_turns: m.num_turns,
          result_subtype: m.result_subtype,
          claim: m.claim,
          payload: m.payload,
          context: m.context,
          tool_search_results: m.tool_search_results,
          calls: m.calls,
        }
      : null,
  };
}

/** The summary as Markdown: one line per task and the overall numbers, each with its count. */
export function summaryMarkdown(meta, perTask, overall) {
  const lines = [
    `# Task bench: ${meta.model}, ${
      typeof meta.runs === 'object'
        ? `runs per task: ${Object.entries(meta.runs)
            .map(([tier, n]) => `${tier} ${String(n)}`)
            .join(', ')}`
        : `${String(meta.runs)} run(s) per task`
    }`,
    '',
    `Started ${meta.started}; ${String(overall.runs)} task runs.`,
    '',
    '| task | success | silent-wrong | calls (median, min-max) | turns (median, min-max) | evaluate share | exposure (zero-effect results) | duplicated actions |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const row = (name, a) =>
    `| ${name} | ${formatRate(a.success)} | ${formatRate(a.silent_wrong)} | ${String(a.calls.median ?? '-')} (${String(a.calls.min ?? '-')}-${String(a.calls.max ?? '-')}) | ${String(a.turns.median ?? '-')} (${String(a.turns.min ?? '-')}-${String(a.turns.max ?? '-')}) | ${formatRate(a.evaluate_share)} | ${formatRate(a.exposure)} | ${a.duplicates.runs_with.n ? String(a.duplicates.total) : 'n/a'} |`;
  for (const [id, a] of Object.entries(perTask)) lines.push(row(id, a));
  lines.push(row('**all**', overall));
  lines.push('');
  const pp = overall.pass_paths;
  lines.push(
    `Passing runs by path: through the UI ${formatRate(pp.ui)}, posting directly ${formatRate(pp.direct_post)}, after a scripted interaction ${formatRate(pp.scripted)}.`,
  );
  lines.push(
    `Claims: done ${String(overall.claims.done)}, not done ${String(overall.claims.not_done)}, none ${String(overall.claims.none)}.`,
  );
  lines.push(
    `Calls: ${String(overall.calls.total)} over ${String(overall.calls.runs)} measured runs (mean ${overall.calls.mean === null ? '-' : overall.calls.mean.toFixed(1)}).`,
  );
  const ts = overall.tool_search;
  lines.push(
    `ToolSearch calls: ${String(ts.total)} over ${String(ts.runs)} runs (mean ${ts.mean === null ? '-' : ts.mean.toFixed(1)}, median ${String(ts.median ?? '-')}, ${String(ts.min ?? '-')}-${String(ts.max ?? '-')}); not counted as calls.`,
  );
  lines.push(
    `Browser call before any ToolSearch: ${formatRate(overall.browser_before_search).replace(/^(\d+\/\d+)/, '$1 runs')}.`,
  );
  const toolRuns = Object.entries(overall.tool_runs).map(([t, n]) => `${t} ${String(n)}`);
  lines.push(`Runs using each tool: ${toolRuns.length ? toolRuns.join(', ') : 'none'}.`);
  lines.push(
    `Quiet results followed by a top-level navigation within ${String(NAV_AFTER_QUIET_MS)} ms: ${formatRate(overall.quiet_then_nav)}.`,
  );
  const rc = overall.recovery;
  lines.push(
    `Recovery cost: ${String(rc.total_cost)} calls over ${String(rc.recovered)} recovered zero-effect result(s) (mean ${rc.mean_cost === null ? '-' : rc.mean_cost.toFixed(1)}), ${String(rc.unrecovered)} never recovered.`,
  );
  const fams = overall.families;
  lines.push(
    `Exposure by family: type ${formatRate(fams.type.exposure)}, other ${formatRate(fams.other.exposure)}.`,
  );
  const famRecovery = (name) => {
    const r = fams[name].recovery;
    return `${name} ${String(r.total_cost)} calls over ${String(r.recovered)} recovered (mean ${r.mean_cost === null ? '-' : r.mean_cost.toFixed(1)}), ${String(r.unrecovered)} never recovered`;
  };
  lines.push(`Recovery cost by family: ${famRecovery('type')}; ${famRecovery('other')}.`);
  const famWent = (name) => {
    const w = fams[name].went_on;
    return `${name} ${formatRate(w.runs).replace(/^(\d+\/\d+)/, '$1 runs')}, passed ${String(w.passed)}, failed ${String(w.failed)}`;
  };
  lines.push(`Went on by family: ${famWent('type')}; ${famWent('other')}.`);
  const wo = overall.went_on;
  lines.push(
    `Went on after a zero-effect result: ${formatRate(wo.runs).replace(/^(\d+\/\d+)/, '$1 runs')}; of them passed ${String(wo.passed)}, failed ${String(wo.failed)}.`,
  );
  const fe = overall.false_errors;
  lines.push(
    `False errors: ${String(fe.total)} in all; runs with any ${formatRate(fe.runs_with)}; share of errored state-changing calls ${formatRate(fe.share_of_errored)}.`,
  );
  const errored = Object.entries(overall.errored_state_calls).map(([t, n]) => `${t} ${String(n)}`);
  lines.push(
    `Errored state-changing calls by tool: ${errored.length ? errored.join(', ') : 'none'}.`,
  );
  lines.push(
    `Duplicated actions: ${String(overall.duplicates.total)} in all; runs with any ${formatRate(overall.duplicates.runs_with)}.`,
  );
  const tu = overall.turns;
  lines.push(
    tu.runs
      ? `Turns: ${String(tu.total)} over ${String(tu.runs)} runs (median ${String(tu.median)}, ${String(tu.min)}-${String(tu.max)}).`
      : 'Turns: not available.',
  );
  const t = overall.tokens;
  lines.push(
    t
      ? `Tokens (${String(t.runs)} runs with usage): input ${String(t.input)}, output ${String(t.output)}, cache creation ${String(t.cache_creation)}, cache read ${String(t.cache_read)}.`
      : 'Tokens: not available.',
  );
  lines.push(...payloadLines(overall));
  lines.push('');
  return lines.join('\n');
}

const bytesShare = (k, n) =>
  n
    ? `${String(k)} of ${String(n)} bytes (${((k / n) * 100).toFixed(1)}%)`
    : `${String(k)} of 0 bytes`;
const pctOf = (x) => (typeof x === 'number' ? `${(x * 100).toFixed(1)}%` : '-');

/** The ToolSearch lines: schema weight loaded per run and the context delta of its calls. */
function schemaLines(ts) {
  const out = [];
  const l = ts.loaded;
  out.push(
    l
      ? `Loaded by ToolSearch per run (${String(l.runs)} runs): tools median ${String(l.tools.median)}, max ${String(l.tools.max)}; definition bytes median ${String(l.definition_bytes.median ?? '-')}, max ${String(l.definition_bytes.max ?? '-')}.`
      : 'Loaded by ToolSearch per run: not available.',
  );
  if (l?.top.length) {
    out.push(
      `Most loaded: ${l.top.map((t) => `${t.tool} ${String(t.runs)} runs (${t.definition_bytes === null ? 'unknown size' : `${String(t.definition_bytes)} definition bytes`})`).join(', ')}.`,
    );
  }
  out.push(
    `ToolSearch context delta: ${String(ts.delta.calls)} calls, median ${String(ts.delta.median ?? '-')}, total ${String(ts.delta.total)} tokens.`,
  );
  return out;
}

/** The payload and context lines of the summary (BENCH.md "Payload"); not available for records that predate them. */
function payloadLines(overall) {
  const p = overall.payload;
  const c = overall.context;
  const out = [''];
  if (!p) {
    out.push('Payload: not available.');
  } else {
    out.push(
      `Payload over ${String(p.runs)} runs: results ${String(p.result_bytes)} bytes, arguments ${String(p.args_bytes)} bytes, repeated ${bytesShare(p.repeated_bytes, p.result_bytes)}.`,
      '',
      '| tool | calls | result bytes | share of result bytes | median per call | max per call | repeated share | context delta median | context delta total |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...p.tools.map(
        (t) =>
          `| ${t.tool} | ${String(t.calls)} | ${String(t.result_bytes)} | ${pctOf(t.share)} | ${String(t.median_result_bytes)} | ${String(t.max_result_bytes)} | ${pctOf(t.repeated_share)} | ${String(t.delta_median ?? '-')} | ${String(t.delta_total)} |`,
      ),
      '',
      'Top-level keys by total bytes:',
      '',
      '| key | tool | calls | bytes |',
      '| --- | --- | --- | --- |',
      ...p.keys.map((k) => `| ${k.key} | ${k.tool} | ${String(k.calls)} | ${String(k.bytes)} |`),
      '',
      `Looks right after an action: ${String(p.after_action.calls)} of ${String(p.after_action.of_calls)} calls, ${bytesShare(p.after_action.bytes, p.result_bytes)}.`,
      `Snapshots with \`since\`: ${formatRate(p.since)}; of them diffs ${formatRate(p.diff)}.`,
      `ToolSearch results: ${String(p.tool_search.calls)} calls, ${String(p.tool_search.result_bytes)} bytes (arguments ${String(p.tool_search.args_bytes)} bytes).`,
      `Image bytes: ${String(p.image_bytes)}.`,
      ...schemaLines(p.tool_search),
    );
  }
  if (!c) {
    out.push('Context: not available.');
  } else {
    const f = (x) => `median ${String(x.median)}, max ${String(x.max)}`;
    out.push(
      `Context tokens per task (${String(c.runs)} runs with usage): first ${f(c.first_turn_tokens)}; last ${f(c.last_turn_tokens)}; growth ${f(c.growth_tokens)}.`,
    );
  }
  return out;
}

/** Spawn the isolated server exactly as the agent's MCP config does, measure
 * what every session pays (mcpPayloadSizes), and check it lists the run's tab
 * as a cdp: tab and holds no default port. Returns the payload sizes. */
async function plumbingCheck(world) {
  const cfg = mcpConfig({
    nodePath: process.execPath,
    serverCli: SERVER_CLI,
    isolated: world.isolated,
  });
  const server = cfg.mcpServers[SERVER_NAME];
  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args,
    env: server.env,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => {});
  const client = new Client({ name: 'browser-link-bench', version: '0.0.0' });
  await client.connect(transport);
  try {
    const payload = await mcpPayloadSizes(client);
    const pid = transport.pid ?? undefined;
    const t0 = now();
    let tab;
    while (!tab && now() - t0 < 15_000) {
      const r = await client.callTool({ name: 'browser.list_tabs', arguments: {} });
      let tabs;
      try {
        tabs = JSON.parse(r.content?.[0]?.text ?? 'null');
      } catch {
        tabs = null;
      }
      tab = cdpTabOf(tabs, world.startUrl);
      if (!tab) await sleep(200);
    }
    if (!tab) throw new Error('the isolated server did not list the bench tab as a cdp: tab');
    for (const port of DEFAULT_PORTS) {
      if (pid && portOwners(port).includes(pid)) {
        throw new Error(`the isolated server holds default port ${String(port)}`);
      }
    }
    return payload;
  } finally {
    await client.close().catch(() => {});
  }
}

async function dryRun(opts, tasks, chromePath) {
  let failures = 0;
  let plumbed = false;
  for (const task of tasks) {
    const t0 = now();
    let world;
    const problems = [];
    let navCommits = null;
    try {
      world = await openRunEnv({ chromePath, startPath: task.start });
      if (!plumbed) {
        const payload = await plumbingCheck(world);
        plumbed = true;
        console.log('bench: plumbing ok (isolated server lists the bench tab over cdp-direct)');
        console.log(`bench: session payload ${JSON.stringify(payload)}`);
        if (opts.out) {
          mkdirSync(resolve(opts.out), { recursive: true });
          const meta = {
            dry_run: true,
            started: new Date().toISOString(),
            tool_loading: opts.toolLoading,
            session_payload: payload,
          };
          writeFileSync(join(resolve(opts.out), 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
        }
      }
      const untouched = task.judge(world.fixture);
      if (untouched.pass) problems.push('the judge passes the untouched start state');
      const d = pageDriver(world.cdp, world.sessionId);
      const watch = await startNavWatch(world.cdp, world.targetId);
      try {
        if (task.trap) {
          if (!(await task.trap(d))) problems.push('the trap did not hold');
          if (task.judge(world.fixture).pass)
            problems.push('the judge passes after the naive path');
        }
        await task.oracle(d);
      } finally {
        d.dispose();
        await watch.stop();
      }
      navCommits = watch.commits.length;
      await sleep(JUDGE_DELAY_MS);
      const verdict = task.judge(world.fixture);
      if (!verdict.pass) problems.push(`the judge fails the oracle's end state (${verdict.code})`);
    } catch (e) {
      problems.push(errorText(e));
    } finally {
      const left = (await world?.close()) ?? [];
      if (left.length) console.error(`bench: warning, temp dirs not removed: ${left.join(', ')}`);
    }
    const ms = String(Math.round(now() - t0));
    if (problems.length) {
      failures++;
      console.log(`dry-run FAIL ${task.id} (${ms} ms): ${problems.join('; ')}`);
    } else {
      console.log(
        `dry-run ok ${task.id} (${ms} ms, ${String(navCommits)} top-level navigation(s) seen by the nav watch)`,
      );
    }
  }
  return failures;
}

function claudeVersion(bin) {
  try {
    return execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim();
  } catch (e) {
    throw new Error(`cannot run ${bin} --version: ${errorText(e)}`);
  }
}

/** The start of meta.json: the run's configuration, before anything is measured. */
export function baseMeta(opts, tasks, claude) {
  return {
    started: new Date().toISOString(),
    model: opts.model,
    runs: opts.runs ?? { ...RUNS_BY_TIER },
    tier: opts.tier,
    tasks: tasks.map((t) => t.id),
    claude,
    node: process.version,
    timeout_ms: opts.timeoutMs,
    bare: opts.bare,
    keep_transcripts: opts.keepTranscripts,
    tool_loading: opts.toolLoading,
  };
}

/** Writes one run's raw stream-json to `<out>/transcripts/<task>-<run>.jsonl` and returns the path. */
export function writeTranscript(outDir, taskId, run, raw) {
  const dir = join(outDir, 'transcripts');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${taskId}-${String(run)}.jsonl`);
  writeFileSync(file, raw);
  return file;
}

async function agentBench(opts, tasks, chromePath) {
  const outDir = resolve(opts.out ?? defaultOut());
  mkdirSync(outDir, { recursive: true });
  const runsFile = join(outDir, 'runs.jsonl');
  const meta = baseMeta(opts, tasks, claudeVersion(opts.claudeBin));
  // What every session pays, from the same isolated server the agent gets, before any agent run.
  const first = await openRunEnv({ chromePath, startPath: tasks[0].start });
  try {
    meta.session_payload = await plumbingCheck(first);
  } finally {
    await first.close();
  }
  console.log(`bench: session payload ${JSON.stringify(meta.session_payload)}`);
  const writeMeta = () =>
    writeFileSync(join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  writeMeta();
  console.log(`bench: results in ${outDir}`);
  const records = [];
  let aborted = null;
  outer: for (const task of tasks) {
    for (let run = 1; run <= runsFor(task, opts); run++) {
      const t0 = now();
      const before = ownersOfDefaults();
      let world;
      let outcome;
      let verdict = null;
      let dupes = null;
      let watch = null;
      try {
        world = await openRunEnv({ chromePath, startPath: task.start });
        meta.chrome ??= world.browser;
        // The harness lets go of the tab before the agent takes it.
        await world.cdp.send('Target.detachFromTarget', { sessionId: world.sessionId });
        // The harness's own watch on top-level navigations (BENCH.md "Navigation timing").
        try {
          watch = await startNavWatch(world.cdp, world.targetId);
        } catch (e) {
          console.error(`bench: nav watch not attached: ${errorText(e)}`);
        }
        const configPath = join(world.workDir, 'mcp.json');
        writeFileSync(
          configPath,
          JSON.stringify(
            mcpConfig({
              nodePath: process.execPath,
              serverCli: SERVER_CLI,
              isolated: world.isolated,
            }),
          ),
        );
        outcome = await runClaude({
          bin: opts.claudeBin,
          args: claudeArgs({
            prompt: taskPrompt(task.goal),
            model: opts.model,
            mcpConfigPath: configPath,
            maxBudgetUsd: opts.maxBudgetUsd,
            bare: opts.bare,
            toolLoading: opts.toolLoading,
          }),
          cwd: world.workDir,
          env: claudeEnv(opts.toolLoading),
          toolLoading: opts.toolLoading,
          definitionBytes: meta.session_payload?.tool_definition_bytes,
          keepRaw: opts.keepTranscripts,
          timeoutMs: opts.timeoutMs,
          navCommits: () => (watch ? [...watch.commits] : undefined),
          actionTimes: () => actionEventTimes(task, world.fixture),
        });
        if (opts.keepTranscripts && typeof outcome.raw === 'string') {
          writeTranscript(outDir, task.id, run, outcome.raw);
        }
        await sleep(JUDGE_DELAY_MS);
        verdict = task.judge(world.fixture);
        dupes = duplicateActions(task, world.fixture);
        const added = ownersOfDefaults().filter((p) => !before.includes(p));
        if (added.length) {
          outcome.isolation = [
            ...outcome.isolation,
            `new process(es) on 127.0.0.1:${DEFAULT_PORTS.join('/')}: ${added.join(', ')}`,
          ];
        }
        if (outcome.isolation.length) aborted = outcome.isolation.join('; ');
      } catch (e) {
        verdict = { pass: false, code: 'harness-error' };
        console.error(`bench: ${task.id} run ${String(run)} harness error: ${errorText(e)}`);
        if (outcome?.stderrTail) console.error(outcome.stderrTail);
      } finally {
        await watch?.stop();
        await world?.close();
      }
      const rec = runRecord({
        task: task.id,
        run,
        verdict,
        outcome,
        durationMs: now() - t0,
        duplicateActions: dupes,
      });
      records.push(rec);
      appendFileSync(runsFile, `${JSON.stringify(rec)}\n`);
      console.log(
        `bench: ${task.id} #${String(run)} ${verdict?.pass ? 'PASS' : 'FAIL'} (${String(verdict?.code)}), claim ${String(rec.claim)}, ${String(rec.metrics?.call_count ?? '-')} calls`,
      );
      if (aborted) break outer;
    }
  }
  const defs = { definitionBytes: meta.session_payload?.tool_definition_bytes };
  const perTask = {};
  for (const t of tasks)
    perTask[t.id] = aggregate(
      records.filter((r) => r.task === t.id),
      defs,
    );
  const overall = aggregate(records, defs);
  const summary = { meta, per_task: perTask, overall, aborted };
  writeMeta();
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const md = summaryMarkdown(meta, perTask, overall);
  writeFileSync(join(outDir, 'summary.md'), md);
  console.log(md);
  if (aborted) {
    console.error(`bench: ABORTED, isolation broken: ${aborted}`);
    return 2;
  }
  return 0;
}

async function main(argv) {
  let opts;
  try {
    opts = parseOptions(argv);
  } catch (e) {
    console.error(`${errorText(e)}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const tasks = selectTasks(opts.tasks, TASKS, opts.tier);
  if (opts.list) {
    for (const t of tasks) {
      console.log(
        `${t.id}\t${t.tier}${t.kind ? `/${t.kind}` : ''}\t${t.traps.join(', ')}\t${t.goal}`,
      );
    }
    return 0;
  }
  const chromePath = resolveChrome();
  const primaryBefore = ownersOfDefaults();
  let code;
  if (opts.dryRun) {
    const failures = await dryRun(opts, tasks, chromePath);
    console.log(
      `bench dry-run: ${String(tasks.length - failures)}/${String(tasks.length)} tasks ok`,
    );
    code = failures ? 1 : 0;
  } else {
    code = await agentBench(opts, tasks, chromePath);
  }
  const dead = primaryBefore.filter((pid) => !isAlive(pid));
  if (dead.length) {
    console.log(
      `bench: FAIL the already-running primary (pid ${dead.join(', ')}) is no longer alive`,
    );
    code = 1;
  } else {
    console.log(
      primaryBefore.length
        ? `primary: pid ${primaryBefore.join(', ')} still alive`
        : `primary: none on 127.0.0.1:${DEFAULT_PORTS.join('/')}`,
    );
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
