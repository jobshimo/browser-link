import type { ActivityFlag, ActivityInput, ActivityTransport } from './types.js';
import type { AgentCaller } from '../tools/tab-claims.js';
import { categorise } from '../errors/categories.js';
import { SensitiveFieldError } from './sensitive-field-error.js';

/**
 * Turn one tool dispatch into a trail row.
 *
 * This module exists so the dispatcher wrapper stays four lines. Knowing that
 * `type`'s interesting text is `args.text` while `evaluate`'s is
 * `args.expression` is knowledge about the TOOL SURFACE, and it belongs next
 * to the trail that consumes it — not smeared through a 30-arm switch whose
 * job is routing.
 */

/** Which argument carries the CSS selector, per tool. Tools absent from the
 * map simply record no selector. */
const SELECTOR_ARG: Readonly<Record<string, string | undefined>> = {
  'browser.click': 'selector',
  'browser.type': 'selector',
  'browser.press': 'selector',
  'browser.select': 'selector',
  'browser.wait_for': 'selector',
  'browser.snapshot': 'within_selector',
  'browser.canvas_screenshot': 'selector',
  'browser.screenshot': 'selector',
  'browser.download': 'selector',
  // The structural mode's rows selector; a read by name or id has none.
  'browser.read': 'rows',
};

/**
 * Which argument carries the free text worth keeping, per tool.
 *
 * Only tools whose payload actually reconstructs the action appear here. A
 * `browser.snapshot`'s `max_interactive` is a knob, not a payload; recording
 * knobs would bury the three fields that matter (what was typed, what was
 * evaluated, where it navigated) under noise.
 */
const PAYLOAD_ARG: Readonly<Record<string, string | undefined>> = {
  'browser.type': 'text',
  'browser.find': 'text',
  'browser.evaluate': 'expression',
  'browser.press': 'key',
  'browser.download': 'url',
};

function readString(args: unknown, key: string): string | null {
  if (typeof args !== 'object' || args === null) return null;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** `browser.flow` has no single payload argument — its substance is the step
 * list. Its row stores the step KINDS only (`"5 steps: find → click → type"`):
 * the steps run inside the flow runner and get no rows of their own, so
 * nothing a `type` step typed reaches the trail. */
function summariseFlow(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null;
  const steps = (args as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return null;
  const kinds = steps
    .map((step) =>
      typeof step === 'object' && step !== null ? Object.keys(step as object)[0] : null,
    )
    .filter((k): k is string => typeof k === 'string');
  if (kinds.length === 0) return `${steps.length} steps`;
  return `${steps.length} steps: ${kinds.join(' → ')}`;
}

/**
 * What the trail stores in `payload` instead of the typed text or key of a
 * `browser.type` / `browser.press` whose executor reported
 * `sensitive_field: true` (a password field, or an `autocomplete` token
 * the page uses for passwords, one-time codes or card numbers). Fixed, so a
 * reader can tell "redacted at record time" from "payloads were off" (null).
 */
export const SENSITIVE_PAYLOAD_MARKER = '[sensitive field]';

/**
 * What a hidden row stores in place of the value when its `type` / `press`
 * never said whether the field was sensitive: it failed before the field
 * was found (a stale ref, a selector that matched nothing, a dropped tab, a
 * bridge timeout), or the executor reports no field type (an older
 * extension). Under the hide setting such a value may be a password, so it
 * is hidden; the marker says why without claiming the field was sensitive.
 */
export const UNIDENTIFIED_FIELD_MARKER = '[field not identified]';

/** The tools whose result can carry `sensitive_field` (a select reads its
 * own `autocomplete`, the rule of type). */
const FIELD_INPUT_TOOLS: ReadonlySet<string> = new Set([
  'browser.type',
  'browser.press',
  'browser.select',
]);

/** What a `browser.select` asked for: its `value` or
 * `label` as sent, or `index N`. The select's payload, like a type's text. */
function selectChoiceOf(args: unknown): string | null {
  const text = readString(args, 'value') ?? readString(args, 'label');
  if (text !== null) return text;
  const index =
    typeof args === 'object' && args !== null ? (args as { index?: unknown }).index : undefined;
  return typeof index === 'number' ? `index ${String(index)}` : null;
}

/** Where a `browser.navigate` went: its url as sent, or `history <action>`
 * for a move through the tab's history, never a url. */
function navigatePayloadOf(args: unknown): string | null {
  const url = readString(args, 'url');
  if (url !== null) return url;
  const history = readString(args, 'history');
  return history === null ? null : `history ${history}`;
}

/** The edges a `browser.scroll` `to` names instead of an element. */
const SCROLL_EDGES: ReadonlySet<string> = new Set(['top', 'bottom']);
/** An observer element ref (`<doc_tag>:e<N>`): not a selector, so the trail
 * keeps it out of the selector column, as it does for every ref target. */
const REF_SHAPE = /^[a-z0-9]{1,16}:e[0-9]+$/;

/** The selector a `browser.scroll` acted on: its `within`
 * container when given, else a `to` that names an element; never an edge
 * or a ref. */
function scrollSelectorOf(args: unknown): string | null {
  const target = readString(args, 'within') ?? readString(args, 'to');
  if (target === null || SCROLL_EDGES.has(target) || REF_SHAPE.test(target)) return null;
  return target;
}

/** What a `browser.scroll` did, beyond its selector: the edge it went to,
 * or the pixels of `by` (`by x 0, y 300`). */
function scrollMoveOf(args: unknown): string | null {
  const to = readString(args, 'to');
  if (to !== null) return SCROLL_EDGES.has(to) ? to : null;
  const by = typeof args === 'object' && args !== null ? (args as { by?: unknown }).by : undefined;
  if (typeof by !== 'object' || by === null) return null;
  const axis = (v: unknown): number => (typeof v === 'number' ? v : 0);
  const { x, y } = by as { x?: unknown; y?: unknown };
  return `by x ${String(axis(x))}, y ${String(axis(y))}`;
}

export function extractSelector(tool: string, args: unknown): string | null {
  if (tool === 'browser.scroll') return scrollSelectorOf(args);
  const key = SELECTOR_ARG[tool];
  return key === undefined ? null : readString(args, key);
}

export function extractPayload(tool: string, args: unknown): string | null {
  if (tool === 'browser.flow') return summariseFlow(args);
  if (tool === 'browser.navigate') return navigatePayloadOf(args);
  if (tool === 'browser.select') return selectChoiceOf(args);
  if (tool === 'browser.scroll') return scrollMoveOf(args);
  const key = PAYLOAD_ARG[tool];
  return key === undefined ? null : readString(args, key);
}

/** The browser-link tab id the call targeted, when it takes one. */
export function extractTabId(args: unknown): string | null {
  return readString(args, 'tab_id');
}

/** Tools whose flow id is minted by the dispatcher and only reaches the
 * trail through the result they return. */
const FLOW_ID_FROM_RESULT: ReadonlySet<string> = new Set(['browser.flow']);

/** Flow id: the one a `flow_status` / `flow_cancel` call addresses in its
 * args, else (for `browser.flow`, which carries none) the one the dispatcher
 * minted and stamped on the result. */
export function extractFlowId(args: unknown, tool?: string, result?: unknown): string | null {
  const fromArgs = readString(args, 'flow_id');
  if (fromArgs !== null || tool === undefined || !FLOW_ID_FROM_RESULT.has(tool)) return fromArgs;
  return readString(resultData(result), 'flow_id');
}

/** `cdp:`-prefixed ids are the cdp-direct transport; everything else reached
 * the page through the extension. Mirrors `isCdpTabId` without importing it,
 * so the trail keeps working if that predicate ever gains transport-selection
 * side effects. */
export function transportFor(tabId: string | null): ActivityTransport | null {
  if (tabId === null) return null;
  return tabId.startsWith('cdp:') ? 'cdp' : 'extension';
}

/** Self-declared label first, binary as the fallback. `agent_id` alone is a
 * uuid nobody can read; the point of this column is that a human scanning an
 * exported trail can tell Claude Code from OpenCode at a glance. */
export function agentNameFor(caller: AgentCaller | undefined): string | null {
  if (!caller) return null;
  if (caller.label && caller.label.length > 0) return caller.label;
  return caller.binary && caller.binary.length > 0 ? caller.binary : null;
}

export interface BuildRowInput {
  tool: string;
  args: unknown;
  caller?: AgentCaller;
  durationMs: number;
  error?: unknown;
  /** False when `activity.record-payloads` is off: the row is still written,
   * with its shape intact, minus the free text. A sensitive field stores
   * `SENSITIVE_PAYLOAD_MARKER` either way. */
  recordPayloads: boolean;
  /** The resolved tool response, when the call did not throw. Read only to
   * classify `flag`, to measure `resultBytes` and to see whether a
   * `type` / `press` acted on a sensitive field; never stored. */
  result?: unknown;
  /** IPC session uuid of the caller; `'primary'` when absent. */
  agentId?: string | null;
  /** URL and title of the tab the call addressed, read after the call by
   * the dispatcher (only it sees the tab table). Absent: both null. */
  page?: { url: string | null; title: string | null };
  /** The `activity.hide-sensitive` setting. Hide
   * (anything but `false`): a `type` / `press` row whose field was
   * sensitive, or never identified, stores its marker in `payload` and has
   * the value removed from every other column (`hideValueEverywhere`).
   * `false`: such a row is stored like any other row, nothing hidden. */
  hideSensitive?: boolean;
}

/* ---------------------------------------------------------- flags ------
 *
 * A trail of bare `ok`/`error` loses the most useful evidence: calls that
 * RESOLVED but did not do what was asked (`wait_for` matched nothing, a flow
 * ran out of time, a click landed on another element). `classifyFlag` names
 * that friction, and the well-known thrown failures, with a closed enum so a
 * report can GROUP BY it instead of regexing error text.
 */

/** Tools whose resolved result is worth parsing. Everything else (snapshots,
 * screenshots, list_tabs) can be large and never carries a friction signal,
 * so it is not JSON-parsed on the hot path. */
const RESULT_TOOLS: ReadonlySet<string> = new Set([
  'browser.click',
  'browser.type',
  'browser.press',
  'browser.select',
  'browser.scroll',
  'browser.drag',
  'browser.find',
  'browser.wait_for',
  'browser.flow',
  'browser.download',
]);

/** The data object of a resolved result: the raw object, or the JSON in the
 * first text block of a non-error MCP envelope. Null for anything else. */
function resultData(result: unknown): unknown {
  if (!isMcpResponse(result)) return result;
  if ((result as { isError?: unknown }).isError === true) return null;
  const text = firstText(result);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** True only when a `type` / `press` executor said the field it acted on is
 * one the page declares sensitive: `sensitive_field: true` on its result, or
 * a `SensitiveFieldError` when it failed after acting on that field. An
 * executor that reports nothing (an older extension, a failed probe, a plain
 * error) is false: the row is stored as before. */
export function reportsSensitiveField(tool: string, result: unknown, error?: unknown): boolean {
  return fieldVerdict(tool, result, error) === 'sensitive';
}

/** What a `type` / `press` said about the field it acted on: `sensitive`
 * (`sensitive_field: true`, or a `SensitiveFieldError`), `plain`
 * (`sensitive_field: false` on its result), or `unknown` (it threw a plain
 * error, which the executor also does before it ever reaches the field, or
 * answered without the flag). Null for every other tool. */
export function fieldVerdict(
  tool: string,
  result: unknown,
  error?: unknown,
): 'sensitive' | 'plain' | 'unknown' | null {
  if (!FIELD_INPUT_TOOLS.has(tool)) return null;
  if (error instanceof SensitiveFieldError) return 'sensitive';
  if (error !== undefined) return 'unknown';
  const data = resultData(result);
  const flag =
    typeof data === 'object' && data !== null
      ? (data as { sensitive_field?: unknown }).sensitive_field
      : undefined;
  if (flag === true) return 'sensitive';
  return flag === false ? 'plain' : 'unknown';
}

/** Thrown (or `isError`) messages, through the default rules of the shared
 * error-category table (`errors/categories.ts`, the same table the map
 * learner reads with its own overrides). */
function flagFromMessage(message: string): ActivityFlag | null {
  return categorise(message);
}

/** The first text block of an MCP response, or null when it is not one. */
function firstText(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const block: unknown = content[0];
  if (typeof block !== 'object' || block === null) return null;
  const text = (block as { text?: unknown }).text;
  return typeof text === 'string' ? text : null;
}

function isMcpResponse(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    Array.isArray((result as { content?: unknown }).content)
  );
}

function flagFromData(tool: string, data: unknown): ActivityFlag | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (tool === 'browser.flow' && d.stopped_by === 'timeout') return 'flow-timeout';
  if (tool === 'browser.download' && (d.state === 'timeout' || d.state === 'interrupted')) {
    return 'download-timeout';
  }
  if (d.matched === false) {
    if (d.reason === 'not-found') return 'not-found';
    if (d.reason === 'multiple-matches') return 'multiple-matches';
    if (d.reason === 'ref-stale') return 'ref-stale';
    return 'unmatched';
  }
  // The click builder reports `hit_element` ONLY when the click lands on an
  // element that is neither the target nor inside it (`buildClickResolveJs`),
  // so its presence on a resolved call is the mismatch itself.
  if (typeof d.hit_element === 'string' && d.hit_element.length > 0) return 'hit-mismatch';
  const settle = d.settle;
  if (typeof settle === 'object' && settle !== null) {
    if ((settle as { settled?: unknown }).settled === false) return 'unsettled';
  }
  return null;
}

/**
 * Classify one call. `error` is the thrown value (undefined on success);
 * `result` is the resolved response — an MCP `{ content: [...] }` envelope as
 * `dispatchBrowserTool` returns it, or a raw result object. Total and
 * throw-free: anything unreadable is simply "no flag".
 */
export function classifyFlag(
  tool: string,
  _args: unknown,
  result: unknown,
  error: unknown,
): ActivityFlag | null {
  try {
    if (error !== undefined) return flagFromMessage(errorMessage(error));
    if (isMcpResponse(result)) {
      const text = firstText(result);
      if (text === null) return null;
      if ((result as { isError?: unknown }).isError === true) return flagFromMessage(text);
      if (!RESULT_TOOLS.has(tool)) return null;
      return flagFromData(tool, JSON.parse(text) as unknown);
    }
    return flagFromData(tool, result);
  } catch {
    return null;
  }
}

/** Assemble the row. Deliberately total — every branch returns something
 * storable, because a tool call that produced a row we could not describe is
 * still a tool call that happened. */
export function buildRow({
  tool,
  args,
  caller,
  durationMs,
  error,
  recordPayloads,
  result,
  agentId,
  page,
  hideSensitive,
}: BuildRowInput): ActivityInput {
  const tabId = extractTabId(args);
  const row: ActivityInput = {
    tool,
    tabId,
    transport: transportFor(tabId),
    // The dispatcher passes them: only it can see the tab table, which keeps
    // this module free of bridge deps.
    url: page?.url ?? null,
    title: page?.title ?? null,
    agent: agentNameFor(caller),
    agentPid: caller?.pid ?? null,
    selector: extractSelector(tool, args),
    payload: recordPayloads ? extractPayload(tool, args) : null,
    outcome: error === undefined ? 'ok' : 'error',
    error: error === undefined ? null : errorMessage(error),
    durationMs,
    flowId: extractFlowId(args, tool, result),
    flag: classifyFlag(tool, args, result, error),
    agentId: agentId ?? 'primary',
    resultBytes: error === undefined ? serializedBytes(result) : null,
  };
  // Hidden in every column, or stored like any row.
  if (hideSensitive === false) return row;
  const verdict = fieldVerdict(tool, result, error);
  if (verdict === 'sensitive') {
    return hideValueEverywhere(row, secretOf(tool, args), SENSITIVE_PAYLOAD_MARKER, recordPayloads);
  }
  if (verdict === 'unknown') {
    return hideValueEverywhere(
      row,
      secretOf(tool, args),
      UNIDENTIFIED_FIELD_MARKER,
      recordPayloads,
    );
  }
  return row;
}

/**
 * A typed value shorter than this is never searched for as a substring. Text
 * of one to three characters ("a", "ok", "123") occurs by coincidence in
 * almost any url, title or error message, and replacing every occurrence
 * mangles unrelated text (`https://example.com` becomes
 * `https://ex[field not identified]mple.com`) without proving anything was
 * hidden. For such a value the free-text columns that could echo it are
 * replaced whole instead.
 */
const MIN_SEARCHABLE_SECRET_LENGTH = 4;

/** The value to look for in the other columns: the text a `type` typed. A
 * `press` sends one key, at most one character of a value, and a single
 * character is found by coincidence in almost any text (the `x` of
 * "expectation"), so its key is hidden in `payload` only. */
function secretOf(tool: string, args: unknown): string | null {
  if (tool === 'browser.type') return readString(args, 'text');
  // A select's value or label as sent: hidden in every column like typed text.
  if (tool === 'browser.select') return readString(args, 'value') ?? readString(args, 'label');
  return null;
}

/**
 * A row marked sensitive hides the value in EVERY column
 * where it can appear. `payload` is the marker (with payloads off, only the
 * sensitive marker is kept, as it is not a payload; the not-identified one
 * becomes null, as before the setting); `url` loses its
 * query string and fragment (a form sent by GET puts every field there, in
 * encodings no list can cover); then the value is replaced by the marker
 * wherever it still appears in `url`, `title`, `selector` and `error`,
 * ignoring case, also URL-encoded (component and path forms), form-encoded,
 * JSON-escaped and in either Unicode normalization form. A value shorter than
 * `MIN_SEARCHABLE_SECRET_LENGTH` is not searched for: `title` and `error`
 * become the marker whole. Every other column holds no free text.
 */
function hideValueEverywhere(
  row: ActivityInput,
  secret: string | null,
  marker: string,
  recordPayloads: boolean,
): ActivityInput {
  const short = secret !== null && secret.length < MIN_SEARCHABLE_SECRET_LENGTH;
  const scrub = (text: string | null): string | null =>
    text === null || secret === null || short ? text : replaceValue(text, secret, marker);
  const whole = (text: string | null): string | null => (text === null ? null : marker);
  return {
    ...row,
    // The sensitive marker is not a payload: it tells the user a sensitive field was typed,
    // so it stays with payloads off (1.0.0). "Not identified" is stored as null there.
    payload: recordPayloads || marker === SENSITIVE_PAYLOAD_MARKER ? marker : null,
    url: row.url === null ? null : scrub(withoutQuery(row.url)),
    title: short ? whole(row.title) : scrub(row.title),
    selector: scrub(row.selector),
    error: short ? whole(row.error) : scrub(row.error),
  };
}

/** `url` cut at its query string or fragment, whichever comes first. */
function withoutQuery(url: string): string {
  return url.split(/[?#]/, 1)[0];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every case-insensitive occurrence of `secret`, as typed or in the
 * encodings a URL, a form or a JSON string give it, replaced in one pass. */
function replaceValue(text: string, secret: string, marker: string): string {
  if (secret.length === 0) return text;
  const forms = new Set<string>();
  // A page may hold the text in either Unicode normalization form (a title
  // typed on one platform, echoed by a server that normalizes the other way).
  for (const variant of new Set([secret, secret.normalize('NFC'), secret.normalize('NFD')])) {
    forms.add(variant);
    forms.add(JSON.stringify(variant).slice(1, -1));
    try {
      const encoded = encodeURIComponent(variant);
      forms.add(encoded);
      forms.add(encoded.replace(/%20/g, '+'));
      // The way a browser writes it inside a URL path: `@`, `!` and `:` stay.
      forms.add(encodeURI(variant));
    } catch {
      // A lone surrogate has no URL form; the literal forms above still apply.
    }
  }
  const pattern = new RegExp(
    [...forms]
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|'),
    'gi',
  );
  return text.replace(pattern, () => marker);
}

/**
 * Size in bytes of `value` serialised as JSON (UTF-8): what a result costs on
 * the wire before the MCP envelope. `undefined` (a tool that returned
 * nothing) is 0; a value JSON cannot serialise (a cycle, a BigInt) is null,
 * because a guessed size would be worse than none. Never throws.
 */
export function serializedBytes(value: unknown): number | null {
  try {
    const text = JSON.stringify(value) as string | undefined;
    return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
  } catch {
    return null;
  }
}

/** `buildRow` with the arguments split out — the signature the dispatcher's
 * `writeTrail` calls. `meta` is `BuildRowInput` minus `args`, so a caller on
 * the previous shape (no `result`, no `agentId`) keeps compiling. */
export function buildActivityRow(args: unknown, meta: Omit<BuildRowInput, 'args'>): ActivityInput {
  return buildRow({ ...meta, args });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}
