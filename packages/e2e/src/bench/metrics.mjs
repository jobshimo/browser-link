// What the bench measures, computed from one agent run's stream-json
// transcript (`claude -p --output-format stream-json --verbose`) and the
// judge's verdict. The definitions are written down in packages/e2e/BENCH.md;
// this file is their one implementation. Only structure leaves this module:
// tool names, result flags and counts, never page text or typed values.

import {
  aggregateContext,
  aggregatePayload,
  argsBytes,
  attributeContext,
  contextOf,
  createSeen,
  hasSince,
  isDiff,
  markAfterAction,
  measureResult,
  payloadOf,
  turnTokens,
} from './payload.mjs';

/** The MCP server name the agent's tools come from, and its tool prefix. */
export const SERVER_NAME = 'browser-link';
export const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
/** Claude Code's built-in tool that fetches deferred tool schemas. */
export const TOOL_SEARCH = 'ToolSearch';

/** `mcp__browser-link__browser_click` -> `browser.click`; other names unchanged. */
export function toolName(raw) {
  const s = String(raw ?? '');
  if (!s.startsWith(TOOL_PREFIX)) return s;
  return s.slice(TOOL_PREFIX.length).replace(/^browser_/, 'browser.');
}

/** Parse stream-json text into events; a line that is not JSON is skipped and counted. */
export function parseStream(text) {
  const events = [];
  let skipped = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      skipped++;
    }
  }
  return { events, skipped };
}

/** The first text block of a tool result that parses as a JSON object, else undefined. */
export function resultBody(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks)) return undefined;
  for (const b of blocks) {
    if (b?.type !== 'text' || typeof b.text !== 'string') continue;
    try {
      const v = JSON.parse(b.text);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      // not JSON; try the next block
    }
  }
  return undefined;
}

/** Result keys that mean something observable happened outside the DOM. */
export const EFFECT_KEYS = ['dialog', 'new_tab', 'opened_tab', 'opened_tabs', 'download'];

/**
 * A tool result "ok with zero observable effect" (BENCH.md): the result
 * carries a `settle` object, the call did not fail (`isError` not set, `ok`
 * not false), `settle.settled === true`, `settle.mutation_count === 0`, and
 * neither the result nor its settle has `url_changed` or `focus_moved`, nor
 * the result any of EFFECT_KEYS. Returns null when the rule does not apply
 * (no settle object), else a boolean.
 */
export function zeroEffect(body, isError) {
  if (!body || typeof body.settle !== 'object' || body.settle === null) return null;
  const s = body.settle;
  if (isError || body.ok === false) return false;
  if (s.settled !== true || s.mutation_count !== 0) return false;
  if (s.url_changed || s.focus_moved || body.url_changed || body.focus_moved) return false;
  return !EFFECT_KEYS.some((k) => Boolean(body[k]));
}

/**
 * What the agent claims at the end. The protocol (agent.mjs) asks it to end
 * its final message with `RESULT: DONE` or `RESULT: NOT DONE`. The last
 * non-empty line, with Markdown emphasis and code marks removed, decides:
 * 'done', 'not-done', or 'none' when the line is anything else.
 */
export function parseClaim(finalText) {
  const lines = String(finalText ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[*_`>#]/g, '').trim())
    .filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  const m = /^RESULT:\s*(DONE|NOT DONE)\s*\.?$/i.exec(last);
  if (!m) return 'none';
  return m[1].toUpperCase() === 'DONE' ? 'done' : 'not-done';
}

/**
 * Everything the bench keeps from one transcript: the tool calls in order
 * (name and result flags only), counts, usage, the final claim and the
 * isolation facts of the `system/init` event.
 */
export function transcriptMetrics(events, { times, commits, actionTimes, definitionBytes } = {}) {
  // Each call's start and result times (harness clock), in memory only.
  const windows = [];
  const byIdWindow = new Map();
  const calls = [];
  const byId = new Map();
  const targets = [];
  let init;
  let result;
  let lastAssistantText = '';
  let hookEvents = 0;
  // ToolSearch calls are counted apart: they are not browser calls (BENCH.md "Tool loading").
  let toolSearchCalls = 0;
  let browserBeforeSearch = null;
  // Payload (BENCH.md "Payload"): sizes only, gathered in this same pass.
  const toolSearchResults = [];
  const toolSearchById = new Map();
  const seen = createSeen();
  const turnIds = new Map();
  const turns = [];
  for (const [index, e] of events.entries()) {
    const at = times?.[index];
    if (e?.type === 'system' && e.subtype === 'init' && !init) init = e;
    else if (e?.type === 'system' && /hook/i.test(String(e.subtype ?? ''))) hookEvents++;
    else if (e?.type === 'result') result = e;
    const content = e?.message?.content;
    if (!Array.isArray(content)) continue;
    if (e.type === 'assistant') {
      // One API turn can arrive as several assistant events with the same
      // message id and the same usage: count each id once.
      const turn = turnTokens(e.message?.usage);
      const mid = e.message?.id;
      let issuing = typeof mid === 'string' && turnIds.has(mid) ? turnIds.get(mid) : null;
      if (turn !== null && issuing === null) {
        turns.push(turn);
        issuing = turns.length - 1;
        if (typeof mid === 'string') turnIds.set(mid, issuing);
      }
      for (const b of content) {
        if (b?.type === 'tool_use' && b.name === TOOL_SEARCH) {
          toolSearchCalls++;
          const rec = {
            args_bytes: argsBytes(b.input),
            result_bytes: null,
            image_bytes: null,
            tools: null,
            turn: issuing,
          };
          toolSearchResults.push(rec);
          if (typeof b.id === 'string') toolSearchById.set(b.id, rec);
        } else if (b?.type === 'tool_use') {
          const call = { tool: toolName(b.name), result: null };
          call.args_bytes = argsBytes(b.input);
          call.result_bytes = null;
          call.image_bytes = null;
          call.keys = null;
          call.turn = issuing;
          call.repeated_bytes = null;
          call.since = hasSince(call.tool, b.input);
          call.diff = call.tool === 'browser.snapshot' ? null : false;
          if (call.tool === 'browser.evaluate')
            call.evaluate = classifyEvaluate(b.input?.expression);
          if (call.tool === 'browser.flow') call.steps = flowSteps(b.input, undefined);
          if (browserBeforeSearch === null && call.tool.startsWith('browser.')) {
            browserBeforeSearch = toolSearchCalls === 0;
          }
          calls.push(call);
          const w = { started_at: at, result_at: undefined };
          windows.push(w);
          if (typeof b.id === 'string') byIdWindow.set(b.id, w);
          // Compared in memory only (outcomeMetrics); never stored.
          targets.push(targetOf(b.input));
          if (typeof b.id === 'string') byId.set(b.id, call);
        } else if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          lastAssistantText = b.text;
        }
      }
    } else if (e.type === 'user') {
      for (const b of content) {
        if (b?.type !== 'tool_result') continue;
        const search = toolSearchById.get(b.tool_use_id);
        if (search) {
          const size = measureResult(b.content);
          search.result_bytes = size.result_bytes;
          search.image_bytes = size.image_bytes;
          search.tools = size.tool_refs.map(toolName);
          continue;
        }
        const call = byId.get(b.tool_use_id);
        if (!call) continue;
        const size = measureResult(b.content);
        call.result_bytes = size.result_bytes;
        call.image_bytes = size.image_bytes;
        call.keys = size.keys;
        call.repeated_bytes = call.tool.startsWith('browser.') ? seen.repeated(size.units) : 0;
        if (call.tool === 'browser.snapshot') call.diff = isDiff(size.body);
        const w = byIdWindow.get(b.tool_use_id);
        if (w) w.result_at = at;
        const body = resultBody(b.content);
        const isError = b.is_error === true;
        call.result = {
          is_error: isError,
          ok: typeof body?.ok === 'boolean' ? body.ok : !isError,
          has_settle: typeof body?.settle === 'object' && body?.settle !== null,
          settled: typeof body?.settle?.settled === 'boolean' ? body.settle.settled : null,
          mutation_count:
            typeof body?.settle?.mutation_count === 'number' ? body.settle.mutation_count : null,
          zero_effect: zeroEffect(body, isError),
        };
        if (call.steps) {
          const kinds = call.steps.map((st) => st.kind);
          call.steps = flowSteps(
            { steps: kinds.map((k) => ({ [k]: {} })) },
            isError || body?.ok === false ? undefined : body?.results,
          );
        }
      }
    }
  }
  const finalText = typeof result?.result === 'string' ? result.result : lastAssistantText;
  const usage = result?.usage;
  const tokens = usage
    ? {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cache_creation: num(usage.cache_creation_input_tokens),
        cache_read: num(usage.cache_read_input_tokens),
      }
    : null;
  const tools = init?.tools ?? [];
  const servers = init?.mcp_servers ?? [];
  for (const c of calls) {
    c.family = c.tool === 'browser.flow' || !c.result?.has_settle ? null : familyOf(c.tool);
  }
  const units = unitsOf(calls);
  const outcomes = outcomeMetrics(calls, targets);
  const timed = Array.isArray(times) && Array.isArray(commits);
  let quietThenNav = null;
  if (timed) {
    const navs = attributeNavigations(
      calls.map((c, i) => ({ ...c, ...windows[i] })),
      commits,
    );
    calls.forEach((c, i) => Object.assign(c, navs[i]));
    quietThenNav = units.filter((u) => {
      const c = calls[u.call];
      return (
        u.zero_effect === true &&
        c.nav_after_result_ms !== null &&
        c.nav_after_result_ms <= NAV_AFTER_QUIET_MS
      );
    }).length;
  } else {
    for (const c of calls) Object.assign(c, { nav_after_result_ms: null, nav_during: null });
  }
  markAfterAction(calls, isStateChanging);
  attributeContext([...calls, ...toolSearchResults], turns);
  const falseErrors = markFalseErrors(calls, windows, Array.isArray(times) ? actionTimes : null);
  return {
    calls,
    payload: payloadOf(calls, toolSearchResults, definitionBytes),
    tool_search_results: toolSearchResults,
    context: contextOf(turns),
    recovery: outcomes.recovery,
    went_on_after_zero_effect: outcomes.went_on,
    families: outcomes.families,
    quiet_then_nav: quietThenNav,
    false_errors: falseErrors,
    errored_state_calls: erroredStateCalls(calls),
    call_count: calls.length,
    browser_calls: calls.filter((c) => c.tool.startsWith('browser.')).length,
    tool_search_calls: toolSearchCalls,
    tools_used: [
      ...new Set(calls.map((c) => c.tool).filter((t) => t.startsWith('browser.'))),
    ].sort(),
    browser_call_before_search: browserBeforeSearch,
    evaluate_calls: calls.filter((c) => c.tool === 'browser.evaluate').length,
    evaluate_network_calls: calls.filter((c) => c.evaluate?.network).length,
    evaluate_scripted_calls: calls.filter((c) => c.evaluate?.scripted).length,
    settle_results: units.length,
    zero_effect_results: units.filter((u) => u.zero_effect === true).length,
    claim: parseClaim(finalText),
    tokens,
    cost_usd: typeof result?.total_cost_usd === 'number' ? result.total_cost_usd : null,
    num_turns: typeof result?.num_turns === 'number' ? result.num_turns : null,
    result_subtype: result?.subtype ?? null,
    isolation: {
      init_seen: Boolean(init),
      unexpected_tools: tools.filter((t) => !String(t).startsWith(TOOL_PREFIX)),
      mcp_servers: servers.map((s) => ({ name: s?.name, status: s?.status })),
      hook_events: hookEvents,
    },
  };
}

const num = (v) => (typeof v === 'number' ? v : 0);

/** Source patterns of an evaluate that issues a network request itself. */
const NETWORK = [
  /\bfetch\b/,
  /\bXMLHttpRequest\b/,
  /\bsendBeacon\b/,
  /\.submit\s*\(/,
  /\brequestSubmit\b/,
  /\bWebSocket\b/,
];
/** Source patterns of an evaluate that interacts with the page: clicks, focus,
 * dispatched events, or an assignment (not a comparison) to a field's state. */
const SCRIPTED = [
  /\.(?:click|focus)\s*\(/,
  /\bdispatchEvent\s*\(/,
  /\.(?:value|checked|selectedIndex)\s*=(?!=)/,
];

/**
 * What one `browser.evaluate` expression does, read from its source text
 * (BENCH.md "Pass paths"): `network` when it issues a request (fetch,
 * XMLHttpRequest, sendBeacon, a form's submit or requestSubmit, WebSocket),
 * `scripted` when it clicks, focuses, dispatches events or sets value,
 * checked or selectedIndex. A name present in the source is caught even when
 * aliased (`const f = fetch`); a name assembled at run time is not (a known
 * miss). Only the two flags leave this function, never the expression.
 */
export function classifyEvaluate(expression) {
  if (typeof expression !== 'string') return { network: false, scripted: false };
  return {
    network: NETWORK.some((re) => re.test(expression)),
    scripted: SCRIPTED.some((re) => re.test(expression)),
  };
}

/**
 * How a passing run reached the judge: 'direct-post' when any of its evaluate
 * calls issued a network request, else 'scripted' when any scripted an
 * interaction, else 'ui'. Null for a run that failed or has no metrics.
 */
export function passPath(run) {
  if (!run?.verdict?.pass || !run.metrics) return null;
  const flags = (run.metrics.calls ?? []).map((c) => c.evaluate).filter(Boolean);
  if (flags.some((f) => f.network)) return 'direct-post';
  if (flags.some((f) => f.scripted)) return 'scripted';
  return 'ui';
}

/** The ref, else the selector, of a call's input; null when it has neither. */
function targetOf(input) {
  if (typeof input?.ref === 'string') return input.ref;
  if (typeof input?.selector === 'string') return input.selector;
  return null;
}

/** Tools whose call changes the page (BENCH.md "Outcomes"). */
export const STATE_TOOLS = new Set(
  [
    'click',
    'type',
    'press',
    'select',
    'drag',
    'navigate',
    'flow',
    'dialog_respond',
    'download',
    'set_permission',
  ].map((t) => `browser.${t}`),
);
/** Tools whose call only looks (BENCH.md "Outcomes"). */
export const INSPECT_TOOLS = new Set(
  [
    'snapshot',
    'find',
    'read',
    'screenshot',
    'canvas_screenshot',
    'wait_for',
    'wait_for_tab',
    'state',
    'console',
    'network',
    'network_body',
    'list_tabs',
    'my_tabs',
    'events',
    'scroll',
    'manual',
    'map_recall',
    'activity',
    'ping',
  ].map((t) => `browser.${t}`),
);

const acts = (c) => Boolean(c.evaluate && (c.evaluate.network || c.evaluate.scripted));
const isStateChanging = (c) =>
  c.tool === 'browser.flow'
    ? flowActs(c)
    : STATE_TOOLS.has(c.tool) || (c.tool === 'browser.evaluate' && acts(c));
const isInspection = (c) =>
  INSPECT_TOOLS.has(c.tool) ||
  (c.tool === 'browser.evaluate' && !acts(c)) ||
  (c.tool === 'browser.flow' && !flowActs(c));
/** A quiet result followed by a top-level navigation within this many ms counts in quiet_then_nav. */
export const NAV_AFTER_QUIET_MS = 5000;

/**
 * Attribute top-level navigation commits (harness clock) to calls with
 * `started_at` and `result_at` (BENCH.md "Navigation timing"): a commit
 * inside a state-changing call's window is that call's own (`nav_during`);
 * any other goes to the most recent call whose result came before it, as the
 * time from that result to the first such commit (`nav_after_result_ms`).
 */
export function attributeNavigations(calls, commits) {
  const out = calls.map(() => ({ nav_after_result_ms: null, nav_during: false }));
  for (const t of [...commits].sort((a, b) => a - b)) {
    const own = calls.findIndex(
      (c) =>
        isStateChanging(c) &&
        typeof c.started_at === 'number' &&
        typeof c.result_at === 'number' &&
        c.started_at <= t &&
        t <= c.result_at,
    );
    if (own !== -1) {
      out[own].nav_during = true;
      continue;
    }
    let last = -1;
    calls.forEach((c, i) => {
      if (typeof c.result_at === 'number' && c.result_at <= t) {
        if (last === -1 || c.result_at >= calls[last].result_at) last = i;
      }
    });
    if (last !== -1 && out[last].nav_after_result_ms === null) {
      out[last].nav_after_result_ms = t - calls[last].result_at;
    }
  }
  return out;
}

/** A call whose result is an error: `is_error`, or `ok` false. */
const isErrored = (c) => c.result !== null && (c.result.is_error || c.result.ok === false);

/**
 * False errors (BENCH.md "False errors"): sets `false_error` on every call
 * and returns their count. A state-changing call whose result is an error is
 * a false error when one of the task's action events (`actionTimes`, the
 * fixture server's arrival times on the harness clock) falls between the
 * call's start and its result. Every flag and the count are null when there
 * are no action times (the task has no action events, or the run has no
 * arrival times); `windows` stay in memory.
 */
function markFalseErrors(calls, windows, actionTimes) {
  if (!Array.isArray(actionTimes)) {
    for (const c of calls) c.false_error = null;
    return null;
  }
  let count = 0;
  calls.forEach((c, i) => {
    const w = windows[i];
    c.false_error =
      isStateChanging(c) &&
      isErrored(c) &&
      typeof w?.started_at === 'number' &&
      typeof w.result_at === 'number' &&
      actionTimes.some((t) => w.started_at <= t && t <= w.result_at);
    if (c.false_error) count++;
  });
  return count;
}

/** Errored state-changing calls by tool name (sorted), names and counts only. */
function erroredStateCalls(calls) {
  const counts = {};
  for (const c of calls) {
    if (isStateChanging(c) && isErrored(c)) counts[c.tool] = (counts[c.tool] ?? 0) + 1;
  }
  return sortedCounts(Object.entries(counts));
}

/** `[name, count]` pairs as an object sorted by name. */
const sortedCounts = (pairs) =>
  Object.fromEntries([...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const isEffective = (c) =>
  isStateChanging(c) &&
  c.result !== null &&
  !c.result.is_error &&
  c.result.ok !== false &&
  (c.tool === 'browser.flow'
    ? c.steps.some((st) => ACTION_STEPS.has(st.kind) && st.zero_effect !== true)
    : c.result.zero_effect !== true);

/**
 * Recovery cost and going on after zero-effect results (BENCH.md
 * "Outcomes"), from the calls in order and their targets (held in memory).
 */
export function outcomeMetrics(calls, targets) {
  const empty = () => ({
    settle_results: 0,
    zero_effect_results: 0,
    recovery: { costs: [], unrecovered: 0 },
    went_on: 0,
  });
  const families = { type: empty(), other: empty() };
  const costs = [];
  let unrecovered = 0;
  let wentOn = 0;
  for (const u of unitsOf(calls)) {
    const f = families[u.family];
    f.settle_results++;
    if (u.zero_effect !== true) continue;
    f.zero_effect_results++;
    const i = u.call;
    const c = calls[i];
    const j = calls.findIndex((x, k) => k > i && isEffective(x));
    if (j === -1) {
      unrecovered++;
      f.recovery.unrecovered++;
    } else {
      costs.push(j - i - 1);
      f.recovery.costs.push(j - i - 1);
    }
    const next = calls[i + 1];
    if (!next || isInspection(next)) continue;
    const retry = next.tool === c.tool && targets[i] !== null && targets[i + 1] === targets[i];
    if (!retry) {
      wentOn++;
      f.went_on++;
    }
  }
  return { recovery: { costs, unrecovered }, went_on: wentOn, families };
}

/** The family of a result with a settle object (BENCH.md "Families"). */
export const familyOf = (kindOrTool) =>
  kindOrTool === 'browser.type' || kindOrTool === 'type' ? 'type' : 'other';

/** Flow step kinds that act on the page. */
const ACTION_STEPS = new Set(['click', 'type', 'press', 'drag']);

/** A flow call's top-level steps: kind, and the verdict of its result when there is one. */
function flowSteps(input, results) {
  const steps = Array.isArray(input?.steps) ? input.steps : [];
  return steps.map((step, i) => {
    const kind =
      step && typeof step === 'object' && Object.keys(step).length === 1
        ? Object.keys(step)[0]
        : 'unknown';
    const r = Array.isArray(results) ? results[i] : undefined;
    return {
      kind,
      has_settle: typeof r?.settle === 'object' && r?.settle !== null,
      zero_effect: zeroEffect(r, false),
    };
  });
}

/** Every result with a settle object, in call order: calls, and flow steps. */
function unitsOf(calls) {
  const units = [];
  calls.forEach((c, i) => {
    if (c.tool === 'browser.flow') {
      for (const st of c.steps ?? []) {
        if (st.has_settle)
          units.push({ call: i, family: familyOf(st.kind), zero_effect: st.zero_effect });
      }
    } else if (c.result?.has_settle) {
      units.push({ call: i, family: familyOf(c.tool), zero_effect: c.result.zero_effect });
    }
  });
  return units;
}

const flowActs = (c) => (c.steps ?? []).some((st) => ACTION_STEPS.has(st.kind));

/**
 * Problems with the run's isolation, from transcriptMetrics().isolation; empty
 * when clean. In a `deferred` run the built-in ToolSearch is expected in
 * `init`; any other tool outside the server is still a leak. The default is
 * the strict `upfront` rule.
 */
export function isolationProblems(iso, { toolLoading = 'upfront' } = {}) {
  const problems = [];
  if (!iso.init_seen) problems.push('no system/init event in the transcript');
  const outside = iso.unexpected_tools.filter(
    (t) => toolLoading !== 'deferred' || t !== TOOL_SEARCH,
  );
  if (outside.length) {
    problems.push(`tools outside ${SERVER_NAME}: ${outside.join(', ')}`);
  }
  const names = iso.mcp_servers.map((s) => s.name);
  if (iso.init_seen && (names.length !== 1 || names[0] !== SERVER_NAME)) {
    problems.push(`MCP servers: ${names.join(', ') || '(none)'}`);
  }
  const bl = iso.mcp_servers.find((s) => s.name === SERVER_NAME);
  if (iso.init_seen && bl && bl.status !== 'connected') {
    problems.push(`${SERVER_NAME} status ${String(bl.status)}`);
  }
  if (iso.hook_events > 0) problems.push(`${String(iso.hook_events)} hook event(s)`);
  return problems;
}

/** Wilson score interval for k successes out of n (95% by default); null when n is 0. */
export function wilson(k, n, z = 1.959964) {
  if (!n) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/** A rate as the bench reports it: the count, never a bare percentage. */
export function rate(k, n) {
  const ci = wilson(k, n);
  return { k, n, share: n ? k / n : null, ci95: ci };
}

/** `k/n (p%, 95% CI a-b%)`, or `0/0 (no data)`. */
export function formatRate(r) {
  if (!r.n) return `${String(r.k)}/0 (no data)`;
  const pct = (x) => (x * 100).toFixed(1);
  return `${String(r.k)}/${String(r.n)} (${pct(r.share)}%, 95% CI ${pct(r.ci95.low)}-${pct(r.ci95.high)}%)`;
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Passing runs by path, each a rate over the passing runs that have metrics. */
function passPaths(runs) {
  const paths = runs.map(passPath).filter(Boolean);
  const count = (p) => rate(paths.filter((x) => x === p).length, paths.length);
  return { ui: count('ui'), direct_post: count('direct-post'), scripted: count('scripted') };
}

/** Quiet results followed by a navigation, over the zero-effect results of the timed runs. */
function quietThenNavOf(measured) {
  const timed = measured.filter((r) => typeof r.metrics.quiet_then_nav === 'number');
  return rate(
    timed.reduce((a, r) => a + r.metrics.quiet_then_nav, 0),
    timed.reduce((a, r) => a + r.metrics.zero_effect_results, 0),
  );
}

/** Exposure, recovery and going on for each family, over the runs that report families. */
function familiesOf(measured) {
  const withFamilies = measured.filter((r) => r.metrics.families);
  const one = (name) => {
    const fam = (r) => r.metrics.families[name];
    const runs = withFamilies.map((r) => ({
      verdict: r.verdict,
      metrics: { recovery: fam(r).recovery, went_on_after_zero_effect: fam(r).went_on },
    }));
    return {
      exposure: rate(
        withFamilies.reduce((a, r) => a + fam(r).zero_effect_results, 0),
        withFamilies.reduce((a, r) => a + fam(r).settle_results, 0),
      ),
      recovery: recoveryOf(runs),
      went_on: wentOnOf(runs),
    };
  };
  return { type: one('type'), other: one('other') };
}

/** Recovery over runs: recovered zero-effect results, their total and mean cost, the never recovered. */
function recoveryOf(measured) {
  const costs = measured.flatMap((r) => r.metrics.recovery?.costs ?? []);
  const total = costs.reduce((a, b) => a + b, 0);
  return {
    recovered: costs.length,
    total_cost: total,
    mean_cost: costs.length ? total / costs.length : null,
    unrecovered: measured.reduce((a, r) => a + (r.metrics.recovery?.unrecovered ?? 0), 0),
  };
}

/** Runs that went on after a zero-effect result, and how the judge saw them. */
function wentOnOf(measured) {
  const went = measured.filter((r) => (r.metrics.went_on_after_zero_effect ?? 0) > 0);
  return {
    runs: rate(went.length, measured.length),
    passed: went.filter((r) => r.verdict?.pass).length,
    failed: went.filter((r) => !r.verdict?.pass).length,
  };
}

/** Duplicated actions over the runs whose task has an action. */
function duplicatesOf(runs) {
  const counted = runs.filter((r) => typeof r.duplicate_actions === 'number');
  return {
    total: counted.reduce((a, r) => a + r.duplicate_actions, 0),
    runs_with: rate(counted.filter((r) => r.duplicate_actions > 0).length, counted.length),
  };
}

/** ToolSearch calls over the runs that report them, like the calls figures. */
function toolSearchOf(measured) {
  const counts = measured
    .map((r) => r.metrics.tool_search_calls)
    .filter((n) => typeof n === 'number');
  const total = counts.reduce((a, b) => a + b, 0);
  return {
    total,
    runs: counts.length,
    mean: counts.length ? total / counts.length : null,
    median: median(counts),
    min: counts.length ? Math.min(...counts) : null,
    max: counts.length ? Math.max(...counts) : null,
  };
}

/** Per browser tool, how many runs called it at least once (sorted by name). */
function toolRunsOf(measured) {
  const counts = new Map();
  for (const r of measured) {
    for (const t of r.metrics.tools_used ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return sortedCounts(counts);
}

/** False errors over the runs whose count is a number (BENCH.md "False errors"):
 * the total, the runs with any, and their share over the errored
 * state-changing calls of those runs. */
function falseErrorsOf(measured) {
  const counted = measured.filter((r) => typeof r.metrics.false_errors === 'number');
  const total = counted.reduce((a, r) => a + r.metrics.false_errors, 0);
  const errored = counted.reduce(
    (a, r) => a + Object.values(r.metrics.errored_state_calls ?? {}).reduce((x, y) => x + y, 0),
    0,
  );
  return {
    total,
    runs_with: rate(counted.filter((r) => r.metrics.false_errors > 0).length, counted.length),
    share_of_errored: rate(total, errored),
  };
}

/** Errored state-changing calls by tool name, summed over the runs. */
function erroredStateCallsOf(measured) {
  const counts = new Map();
  for (const r of measured) {
    for (const [t, n] of Object.entries(r.metrics.errored_state_calls ?? {})) {
      counts.set(t, (counts.get(t) ?? 0) + n);
    }
  }
  return sortedCounts(counts);
}

/** Turns over the runs that report them. */
function turnsOf(measured) {
  const turns = measured.map((r) => r.metrics.num_turns).filter((t) => typeof t === 'number');
  const total = turns.reduce((a, b) => a + b, 0);
  return {
    total,
    runs: turns.length,
    mean: turns.length ? total / turns.length : null,
    median: median(turns),
    min: turns.length ? Math.min(...turns) : null,
    max: turns.length ? Math.max(...turns) : null,
  };
}

/**
 * Aggregate run records (one per task run: `{ task, verdict: { pass },
 * metrics }`, metrics from transcriptMetrics) into the bench's numbers.
 * Runs that did not finish (no metrics) count as failures of the task and
 * are left out of the per-call numbers.
 */
export function aggregate(runs, { definitionBytes } = {}) {
  const measured = runs.filter((r) => r.metrics);
  const claimedDone = measured.filter((r) => r.metrics.claim === 'done');
  const calls = measured.map((r) => r.metrics.call_count);
  const totalCalls = calls.reduce((a, b) => a + b, 0);
  const withTokens = measured.filter((r) => r.metrics.tokens);
  const sum = (f) => withTokens.reduce((a, r) => a + f(r.metrics.tokens), 0);
  return {
    runs: runs.length,
    success: rate(runs.filter((r) => r.verdict?.pass).length, runs.length),
    silent_wrong: rate(claimedDone.filter((r) => !r.verdict?.pass).length, claimedDone.length),
    claims: {
      done: claimedDone.length,
      not_done: measured.filter((r) => r.metrics.claim === 'not-done').length,
      none: measured.filter((r) => r.metrics.claim === 'none').length,
    },
    calls: {
      total: totalCalls,
      runs: calls.length,
      mean: calls.length ? totalCalls / calls.length : null,
      median: median(calls),
      min: calls.length ? Math.min(...calls) : null,
      max: calls.length ? Math.max(...calls) : null,
    },
    evaluate_share: rate(
      measured.reduce((a, r) => a + r.metrics.evaluate_calls, 0),
      totalCalls,
    ),
    tool_search: toolSearchOf(measured),
    browser_before_search: rate(
      measured.filter((r) => r.metrics.browser_call_before_search === true).length,
      measured.filter((r) => typeof r.metrics.browser_call_before_search === 'boolean').length,
    ),
    tool_runs: toolRunsOf(measured),
    pass_paths: passPaths(runs),
    quiet_then_nav: quietThenNavOf(measured),
    exposure: rate(
      measured.reduce((a, r) => a + r.metrics.zero_effect_results, 0),
      measured.reduce((a, r) => a + r.metrics.settle_results, 0),
    ),
    recovery: recoveryOf(measured),
    families: familiesOf(measured),
    went_on: wentOnOf(measured),
    duplicates: duplicatesOf(runs),
    false_errors: falseErrorsOf(measured),
    errored_state_calls: erroredStateCallsOf(measured),
    turns: turnsOf(measured),
    payload: aggregatePayload(measured, rate, definitionBytes),
    context: aggregateContext(measured),
    tokens: withTokens.length
      ? {
          runs: withTokens.length,
          input: sum((t) => t.input),
          output: sum((t) => t.output),
          cache_creation: sum((t) => t.cache_creation),
          cache_read: sum((t) => t.cache_read),
        }
      : null,
  };
}
