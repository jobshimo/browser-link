// How much each tool call puts into the agent's context (BENCH.md
// "Payload"): bytes of the arguments and of the result, bytes of images,
// the size of each top-level key, how much of a result the agent had
// already received, and how the context grows from turn to turn. Only sizes
// and key names leave this module, never the content of a result.

const utf8 = (s) => Buffer.byteLength(s, 'utf8');

/** A string value this long, outside an array element, is a unit of repetition. */
export const LONG_STRING = 40;
/** The key that holds the bytes of text that is not a JSON object. */
export const TEXT_KEY = '(text)';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** Bytes of the JSON of a call's input. */
export function argsBytes(input) {
  return utf8(JSON.stringify(input ?? {}) ?? '{}');
}

/**
 * The units of repetition of one text block, as their exact serialised form.
 * JSON: every array element that is an object (not descended into), and every
 * string value of 40 characters or more outside such an element. Not JSON:
 * every line of 40 characters or more.
 */
export function unitsOf(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return String(text)
      .split(/\r?\n/)
      .filter((l) => l.length >= LONG_STRING);
  }
  const units = [];
  const walk = (v) => {
    if (typeof v === 'string') {
      if (v.length >= LONG_STRING) units.push(JSON.stringify(v));
    } else if (Array.isArray(v)) {
      for (const el of v) {
        if (isObject(el)) units.push(JSON.stringify(el));
        else walk(el);
      }
    } else if (isObject(v)) {
      for (const el of Object.values(v)) walk(el);
    }
  };
  walk(value);
  return units;
}

/**
 * What one tool result weighs: the UTF-8 bytes of all its text, the bytes of
 * its base64 image data (apart), the bytes of each top-level key of the text
 * blocks that parse as a JSON object (other text counts under "(text)"), the
 * units of repetition, and the first JSON object body (in memory only).
 */
export function measureResult(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const out = {
    result_bytes: 0,
    image_bytes: 0,
    keys: {},
    units: [],
    body: undefined,
    tool_refs: [],
  };
  if (!Array.isArray(blocks)) return out;
  const addKey = (k, n) => {
    out.keys[k] = (out.keys[k] ?? 0) + n;
  };
  for (const b of blocks) {
    if (b?.type === 'image' && typeof b.source?.data === 'string') {
      out.image_bytes += utf8(b.source.data);
      continue;
    }
    if (b?.type === 'tool_reference' && typeof b.tool_name === 'string') {
      out.tool_refs.push(b.tool_name);
      continue;
    }
    if (b?.type !== 'text' || typeof b.text !== 'string') continue;
    out.result_bytes += utf8(b.text);
    out.units.push(...unitsOf(b.text));
    let value;
    try {
      value = JSON.parse(b.text);
    } catch {
      value = undefined;
    }
    if (isObject(value)) {
      out.body ??= value;
      for (const [k, v] of Object.entries(value)) addKey(k, utf8(JSON.stringify(v) ?? 'null'));
    } else {
      addKey(TEXT_KEY, utf8(b.text));
    }
  }
  return out;
}

/** A tracker of what the run has received: `repeated(units)` returns the bytes of the units seen before, then remembers them. */
export function createSeen() {
  const seen = new Set();
  return {
    repeated(units) {
      let n = 0;
      for (const u of units) if (seen.has(u)) n += utf8(u);
      for (const u of units) seen.add(u);
      return n;
    },
  };
}

/** True when a snapshot result is a diff: `added`, `removed` and `changed` are all arrays. */
export const isDiff = (body) =>
  Boolean(body) &&
  Array.isArray(body.added) &&
  Array.isArray(body.removed) &&
  Array.isArray(body.changed);

/** True when a `browser.snapshot` call passed a `since` argument. */
export const hasSince = (tool, input) =>
  tool === 'browser.snapshot' && input?.since !== undefined && input.since !== null;

/** Calls that only look at the page, for `after_action`. An evaluate is a look only when it does not act. */
export const LOOK_TOOLS = new Set(
  ['snapshot', 'screenshot', 'canvas_screenshot', 'read', 'find', 'state', 'evaluate'].map(
    (t) => `browser.${t}`,
  ),
);

/**
 * Sets `after_action` on every call: true when the previous call changed the
 * page (`isStateChanging`, the bench's own classification) and this one looks.
 */
export function markAfterAction(calls, isStateChanging) {
  calls.forEach((c, i) => {
    const look = LOOK_TOOLS.has(c.tool) && !(c.tool === 'browser.evaluate' && isStateChanging(c));
    c.after_action = i > 0 && look && isStateChanging(calls[i - 1]);
  });
}

/**
 * The tools a run's ToolSearch results referenced (unique, in order) and the
 * bytes of their definitions. `loaded_tools` is null when ToolSearch ran but
 * no result named a tool; the bytes are null when the names are null, when no
 * definition sizes are known, or when a name has no known size.
 */
function loadedOf(toolSearch, definitionBytes) {
  if (!toolSearch.length) return { loaded_tools: [], loaded_definition_bytes: 0 };
  const names = [...new Set(toolSearch.flatMap((r) => r.tools ?? []))];
  if (!names.length) return { loaded_tools: null, loaded_definition_bytes: null };
  const sizes = names.map((n) => definitionBytes?.[n]);
  const known = sizes.every((x) => typeof x === 'number');
  return { loaded_tools: names, loaded_definition_bytes: known ? sum(sizes) : null };
}

/**
 * Sets `context_delta_tokens` on every call (browser and ToolSearch): the
 * context of the turn after the one that issued it minus the context of the
 * issuing turn (`call.turn`); null for a call of the last turn or without a turn.
 * Calls issued in one turn share one delta.
 */
export function attributeContext(calls, series) {
  for (const c of calls) {
    const a = series[c.turn];
    const b = series[c.turn + 1];
    c.context_delta_tokens =
      typeof c.turn === 'number' && a !== undefined && b !== undefined ? b - a : null;
  }
}

/** The per-run `payload` object from the calls (browser tools) and the ToolSearch results. */
export function payloadOf(calls, toolSearch, definitionBytes) {
  const browser = calls.filter((c) => c.tool.startsWith('browser.'));
  const n = (v) => (typeof v === 'number' ? v : 0);
  const byTool = {};
  for (const c of browser) {
    const t = (byTool[c.tool] ??= {
      calls: 0,
      result_bytes: 0,
      repeated_bytes: 0,
      max_result_bytes: 0,
    });
    t.calls++;
    t.result_bytes += n(c.result_bytes);
    t.repeated_bytes += n(c.repeated_bytes);
    t.max_result_bytes = Math.max(t.max_result_bytes, n(c.result_bytes));
  }
  const looks = browser.filter((c) => c.after_action);
  return {
    result_bytes: sum(browser.map((c) => n(c.result_bytes))),
    args_bytes: sum(browser.map((c) => n(c.args_bytes))),
    image_bytes: sum(browser.map((c) => n(c.image_bytes))),
    repeated_bytes: sum(browser.map((c) => n(c.repeated_bytes))),
    tool_search: {
      ...loadedOf(toolSearch, definitionBytes),
      calls: toolSearch.length,
      args_bytes: sum(toolSearch.map((c) => n(c.args_bytes))),
      result_bytes: sum(toolSearch.map((c) => n(c.result_bytes))),
      image_bytes: sum(toolSearch.map((c) => n(c.image_bytes))),
    },
    after_action: { calls: looks.length, bytes: sum(looks.map((c) => n(c.result_bytes))) },
    by_tool: Object.fromEntries(Object.entries(byTool).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/**
 * The tokens the model read on one turn: input, cache read and cache
 * creation. Null when the usage object has none of them as a number.
 */
export function turnTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const parts = [
    usage.input_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens,
  ];
  if (!parts.some((p) => typeof p === 'number')) return null;
  return sum(parts.map((p) => (typeof p === 'number' ? p : 0)));
}

/** The per-run `context` object from the tokens of each turn; every field null without usage. */
export function contextOf(turns) {
  if (!turns.length) {
    return {
      turns: null,
      first_turn_tokens: null,
      last_turn_tokens: null,
      max_turn_tokens: null,
      growth_tokens: null,
      series: null,
    };
  }
  const first = turns[0];
  const last = turns[turns.length - 1];
  return {
    turns: turns.length,
    first_turn_tokens: first,
    last_turn_tokens: last,
    max_turn_tokens: Math.max(...turns),
    growth_tokens: last - first,
    series: [...turns],
  };
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Number of ranked keys kept in the summary. */
export const TOP_KEYS = 20;

/**
 * The payload part of the summary over run records (`{ metrics }` with a
 * `calls` list and a `payload`). Runs without a `payload` (older records) are
 * left out; null when no run has one. `rate` builds a `{ k, n, ... }` object.
 */
export function aggregatePayload(measured, rate, definitionBytes) {
  const runs = measured.filter((r) => r.metrics?.payload);
  if (!runs.length) return null;
  const calls = runs.flatMap((r) =>
    (r.metrics.calls ?? []).filter(
      (c) => String(c.tool).startsWith('browser.') && typeof c.result_bytes === 'number',
    ),
  );
  const total = sum(calls.map((c) => c.result_bytes));
  const share = (k, of) => (of ? k / of : null);
  const byTool = new Map();
  for (const c of calls) byTool.set(c.tool, [...(byTool.get(c.tool) ?? []), c]);
  const tools = [...byTool.entries()]
    .map(([tool, cs]) => {
      const sizes = cs.map((c) => c.result_bytes);
      const resultBytes = sum(sizes);
      const repeated = sum(cs.map((c) => c.repeated_bytes ?? 0));
      const deltas = cs.map((c) => c.context_delta_tokens).filter((d) => typeof d === 'number');
      return {
        tool,
        calls: cs.length,
        result_bytes: resultBytes,
        share: share(resultBytes, total),
        median_result_bytes: median(sizes),
        max_result_bytes: Math.max(...sizes),
        repeated_bytes: repeated,
        repeated_share: share(repeated, resultBytes),
        delta_calls: deltas.length,
        delta_median: median(deltas),
        delta_total: sum(deltas),
      };
    })
    .sort((a, b) => b.result_bytes - a.result_bytes || (a.tool < b.tool ? -1 : 1));
  const keyTotals = new Map();
  for (const c of calls) {
    for (const [key, bytes] of Object.entries(c.keys ?? {})) {
      const id = `${c.tool}\u0000${key}`;
      const e = keyTotals.get(id) ?? { key, tool: c.tool, bytes: 0, calls: 0 };
      e.bytes += bytes;
      e.calls++;
      keyTotals.set(id, e);
    }
  }
  const keys = [...keyTotals.values()]
    .sort((a, b) => b.bytes - a.bytes || (a.key < b.key ? -1 : 1))
    .slice(0, TOP_KEYS);
  const snapshots = calls.filter((c) => c.tool === 'browser.snapshot');
  const sinceCalls = snapshots.filter((c) => c.since === true);
  const looks = calls.filter((c) => c.after_action === true);
  const p = (r) => r.metrics.payload;
  return {
    runs: runs.length,
    result_bytes: total,
    args_bytes: sum(runs.map((r) => p(r).args_bytes ?? 0)),
    image_bytes: sum(runs.map((r) => p(r).image_bytes ?? 0)),
    repeated_bytes: sum(runs.map((r) => p(r).repeated_bytes ?? 0)),
    tools,
    keys,
    after_action: {
      calls: looks.length,
      of_calls: calls.length,
      bytes: sum(looks.map((c) => c.result_bytes)),
      share: share(sum(looks.map((c) => c.result_bytes)), total),
    },
    since: rate(sinceCalls.length, snapshots.length),
    diff: rate(sinceCalls.filter((c) => c.diff === true).length, sinceCalls.length),
    tool_search: {
      calls: sum(runs.map((r) => p(r).tool_search?.calls ?? 0)),
      args_bytes: sum(runs.map((r) => p(r).tool_search?.args_bytes ?? 0)),
      result_bytes: sum(runs.map((r) => p(r).tool_search?.result_bytes ?? 0)),
      loaded: loadedStats(runs, definitionBytes),
      delta: deltaStats(runs.flatMap((r) => r.metrics.tool_search_results ?? [])),
    },
  };
}

const spread = (xs) => ({ median: median(xs), max: xs.length ? Math.max(...xs) : null });

/** Median and max of the tools and definition bytes ToolSearch loaded per run, and the tools loaded in most runs; null when no run could read them. */
function loadedStats(runs, definitionBytes) {
  const loaded = runs
    .map((r) => r.metrics.payload.tool_search)
    .filter((t) => Array.isArray(t?.loaded_tools));
  if (!loaded.length) return null;
  const sizes = loaded.map((t) => t.loaded_definition_bytes).filter((x) => typeof x === 'number');
  const counts = new Map();
  for (const t of loaded) for (const n of t.loaded_tools) counts.set(n, (counts.get(n) ?? 0) + 1);
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP_KEYS)
    .map(([tool, n]) => ({
      tool,
      runs: n,
      definition_bytes: typeof definitionBytes?.[tool] === 'number' ? definitionBytes[tool] : null,
    }));
  return {
    runs: loaded.length,
    tools: spread(loaded.map((t) => t.loaded_tools.length)),
    definition_bytes: spread(sizes),
    top,
  };
}

/** Calls, median and total context delta of the entries that have one. */
function deltaStats(entries) {
  const d = entries.map((e) => e.context_delta_tokens).filter((x) => typeof x === 'number');
  return { calls: d.length, median: median(d), total: sum(d) };
}

/** The context part of the summary: median and max of first, last and growth per task run; null without usage. */
export function aggregateContext(measured) {
  const ctx = measured
    .map((r) => r.metrics?.context)
    .filter((c) => c && typeof c.first_turn_tokens === 'number');
  if (!ctx.length) return null;
  const stat = (field) => {
    const xs = ctx.map((c) => c[field]).filter((x) => typeof x === 'number');
    return { median: median(xs), max: Math.max(...xs) };
  };
  return {
    runs: ctx.length,
    first_turn_tokens: stat('first_turn_tokens'),
    last_turn_tokens: stat('last_turn_tokens'),
    growth_tokens: stat('growth_tokens'),
  };
}
