// GENERATED from packages/core/src/flow/flow-failure.ts. Do not edit.
/**
 * The bounded `failure` of a failed flow and the byte bound of its recovery
 * snapshot.
 *
 * `failure` says why the step failed in fields the agent can act on: what
 * the step asked for (an echo of its own params), what the step itself saw
 * (find's near misses and candidates, a click's blocker, a failed expect's
 * observation, a wait's elapsed time) and the same error class the step's
 * measurement record gets. It is built once here, for both transports,
 * from what the step already computed: no new page scan. It is never stored:
 * `summarizeFlow` reads only `error`, so the flow history and the detached
 * record never see it.
 */
import type { ErrorClass } from '../support/error-class.js';
import type { ExpectFailure, SelectorState } from '../support/expect.js';
import type { FindStepResult } from '../support/action-results.js';
import { utf8ByteLength } from '../support/utf8.js';

/** Serialized ceiling of one `failure`, in UTF-8 bytes. */
export const MAX_FLOW_FAILURE_BYTES = 2_048;

/** Characters kept of any one string in a `failure` or a recovery snapshot
 * before an ellipsis. */
export const MAX_FLOW_FAILURE_STRING = 200;

/** Serialized ceiling of a recovery snapshot, in UTF-8 bytes. */
export const MAX_RECOVERY_SNAPSHOT_BYTES = 4_096;

/** The `on_failure` values: build the recovery snapshot on any failure the
 * page can still answer (`snapshot`), or never (`none`). Absent means the
 * per-kind default (`snapshotByDefault`). */
export const ON_FAILURE_VALUES = ['snapshot', 'none'] as const;
export type OnFailure = (typeof ON_FAILURE_VALUES)[number];

export function isOnFailure(value: unknown): value is OnFailure {
  return (ON_FAILURE_VALUES as readonly unknown[]).includes(value);
}

/** One element the agent can act on next: find's candidates and near misses. */
export interface FlowFailureCandidate {
  selector: string;
  ref?: string;
  text: string;
  tag?: string;
  role?: string;
}

/** An echo of the step params the agent sent, nothing else. A type step's
 * `text` is not echoed: it may be a secret, and the agent already has it. */
export interface FlowFailureExpected {
  selector?: string;
  ref?: string;
  text?: string;
  role?: string;
  exact?: boolean;
  key?: string;
  condition?: string;
  /** A read_list step's `rows` selector. */
  rows?: string;
  /** The `expect` conditions the step set. */
  expect?: string[];
}

/** What the step itself observed. */
export interface FlowFailureFound {
  /** Matches seen: 0 for not-found, n for multiple-matches. */
  count?: number;
  candidates?: FlowFailureCandidate[];
  /** Candidates left out: by the page's own cut, or by the byte bound. */
  more?: number;
  /** find's role-exclusion message, a click's `blocker:` / `hit_element:`
   * descriptor, a ref that went away during a wait. */
  note?: string;
  elapsed_ms?: number;
  /** A failed expect: the condition keys that did not hold. */
  unmet?: string[];
  /** A failed expect: they already held before the action. */
  held_before?: true;
  /** A failed expect of `url_changed`: the page's URL. */
  url?: string;
  /** A failed expect of a selector condition. */
  selector_state?: SelectorState;
  /** A failed expect reached after the action ran: it was dispatched. */
  action_dispatched?: true;
}

export interface FlowFailureInfo {
  /** The kind of the step that failed; inside a repeat, the inner step's.
   * `none` for a flow-level validation failure, `unknown` for a step of no
   * known kind. */
  kind: string;
  /** The value the step's `flow_steps` record gets as `error_class`. */
  class: ErrorClass;
  expected: FlowFailureExpected;
  found?: FlowFailureFound;
  /** Inside a repeat: the iteration and the inner step's index, 0-based. */
  iteration?: number;
  inner?: number;
}

function cut(value: string, max = MAX_FLOW_FAILURE_STRING): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function jsonBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The `expected` echo of a raw step's params (untrusted: only string and
 * boolean fields of the known names are read). */
export function expectedOf(kind: string, raw: unknown): FlowFailureExpected {
  if (typeof raw !== 'object' || raw === null) return {};
  const p = raw as Record<string, unknown>;
  const out: FlowFailureExpected = {};
  const selector = str(p.selector);
  const ref = str(p.ref);
  if (kind === 'find') {
    const text = str(p.text);
    const role = str(p.role);
    if (text !== undefined) out.text = text;
    if (role !== undefined) out.role = role;
    if (typeof p.exact === 'boolean') out.exact = p.exact;
    return out;
  }
  if (kind === 'read_list') {
    const rows = str(p.rows);
    if (rows !== undefined) out.rows = rows;
    return out;
  }
  if (kind !== 'click' && kind !== 'type' && kind !== 'press' && kind !== 'wait_for') return out;
  if (selector !== undefined) out.selector = selector;
  if (ref !== undefined) out.ref = ref;
  if (kind === 'press') {
    const key = str(p.key);
    if (key !== undefined) out.key = key;
  }
  if (kind === 'wait_for') {
    const condition = str(p.condition);
    if (condition !== undefined) out.condition = condition;
  }
  if (typeof p.expect === 'object' && p.expect !== null) {
    const e = p.expect as Record<string, unknown>;
    const keys = ['url_changed', 'selector_appears', 'selector_disappears', 'text_appears'].filter(
      (k) => (k === 'url_changed' ? e[k] === true : str(e[k]) !== undefined),
    );
    if (keys.length > 0) out.expect = keys;
  }
  return out;
}

/** find's near misses as candidates. */
export function nearMissCandidates(
  nearMisses: FindStepResult['near_misses'],
): FlowFailureCandidate[] {
  return (nearMisses ?? []).map((m) => ({
    selector: m.selector,
    ...(m.ref === undefined ? {} : { ref: m.ref }),
    text: m.text,
    ...(m.role === undefined ? {} : { role: m.role }),
  }));
}

/** find's multiple-matches candidates. */
export function matchCandidates(candidates: FindStepResult['candidates']): FlowFailureCandidate[] {
  return (candidates ?? []).map((c) => ({
    selector: c.selector,
    ...(c.ref === undefined ? {} : { ref: c.ref }),
    text: c.text,
    tag: c.tag,
  }));
}

/** A failed expect's observation as `found`. */
export function expectFound(failure: ExpectFailure): FlowFailureFound {
  return {
    unmet: [...failure.unmet],
    ...(failure.held_before ? { held_before: true as const } : {}),
    ...(failure.url === undefined ? {} : { url: failure.url }),
    ...(failure.selector_state === undefined ? {} : { selector_state: failure.selector_state }),
    ...(failure.action_dispatched ? { action_dispatched: true as const } : {}),
    elapsed_ms: failure.elapsed_ms,
  };
}

function cutExpected(expected: FlowFailureExpected, max: number): FlowFailureExpected {
  const out: FlowFailureExpected = { ...expected };
  for (const key of ['selector', 'ref', 'text', 'role', 'key', 'condition', 'rows'] as const) {
    const value = out[key];
    if (value !== undefined) out[key] = cut(value, max);
  }
  return out;
}

function cutCandidate(c: FlowFailureCandidate): FlowFailureCandidate {
  return {
    selector: cut(c.selector),
    ...(c.ref === undefined ? {} : { ref: cut(c.ref) }),
    text: cut(c.text),
    ...(c.tag === undefined ? {} : { tag: cut(c.tag) }),
    ...(c.role === undefined ? {} : { role: cut(c.role) }),
  };
}

/**
 * `info` within `MAX_FLOW_FAILURE_BYTES`: every string cut at
 * `MAX_FLOW_FAILURE_STRING` characters, then, while it is still over,
 * candidates dropped from the end (counted in `more`), then the note, the
 * URL, the whole of `found`, and last the echo cut harder.
 */
export function boundFailure(info: FlowFailureInfo): FlowFailureInfo {
  const bounded: FlowFailureInfo = {
    ...info,
    expected: cutExpected(info.expected, MAX_FLOW_FAILURE_STRING),
  };
  if (info.found !== undefined) {
    const found: FlowFailureFound = { ...info.found };
    if (found.candidates !== undefined) found.candidates = found.candidates.map(cutCandidate);
    if (found.note !== undefined) found.note = cut(found.note);
    if (found.url !== undefined) found.url = cut(found.url);
    bounded.found = found;
  }
  const fits = (): boolean => jsonBytes(bounded) <= MAX_FLOW_FAILURE_BYTES;
  const found = bounded.found;
  while (!fits() && found?.candidates !== undefined && found.candidates.length > 0) {
    found.candidates = found.candidates.slice(0, -1);
    found.more = (found.more ?? 0) + 1;
  }
  if (!fits() && found?.note !== undefined) delete found.note;
  if (!fits() && found?.url !== undefined) delete found.url;
  if (!fits()) delete bounded.found;
  if (!fits()) bounded.expected = cutExpected(bounded.expected, 40);
  return bounded;
}

/**
 * Whether a failure builds the recovery snapshot when `on_failure` is not
 * given (by default): not where `failure` already
 * carries elements to act on (find's near misses or candidates), not for a
 * validation failure (the page was never touched) and never for a dialog
 * (the paused page cannot answer); a bounded snapshot for everything else —
 * a failed expect, a click/type not-found, a wait_for timeout, and any
 * other failure whose `failure` names nothing to act on.
 */
export function snapshotByDefault(info: FlowFailureInfo, validation: boolean): boolean {
  if (validation || info.class === 'dialog') return false;
  const candidates = info.found?.candidates;
  return !(info.kind === 'find' && candidates !== undefined && candidates.length > 0);
}

/** A string of the snapshot cut, counting the cut. */
function cutCounted(value: unknown, counter: { shortened: number }): unknown {
  if (typeof value !== 'string' || value.length <= MAX_FLOW_FAILURE_STRING) return value;
  counter.shortened += 1;
  return cut(value);
}

/**
 * A recovery snapshot within `MAX_RECOVERY_SNAPSHOT_BYTES`: every string of
 * its top level and of its `interactive` entries cut at
 * `MAX_FLOW_FAILURE_STRING` characters, then entries dropped from the end
 * until it fits. A cut is marked: `byte_cut` says the ceiling, how many
 * entries were dropped and how many strings were shortened, and `truncated`
 * counts the dropped entries as left out, with `next_offset.interactive`
 * where `browser.snapshot` picks up. Anything that is not the snapshot shape
 * passes through, or becomes null when it is over the ceiling.
 */
export function boundRecoverySnapshot(snapshot: unknown): unknown {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) {
    return jsonBytes(snapshot ?? null) <= MAX_RECOVERY_SNAPSHOT_BYTES ? snapshot : null;
  }
  const counter = { shortened: 0 };
  const source = snapshot as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) out[key] = cutCounted(value, counter);
  const entries = Array.isArray(source.interactive)
    ? source.interactive.map((entry: unknown) => {
        if (typeof entry !== 'object' || entry === null) return entry;
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entry)) copy[key] = cutCounted(value, counter);
        return copy;
      })
    : undefined;
  let kept = entries;
  let dropped = 0;
  const assemble = (): Record<string, unknown> => {
    const result: Record<string, unknown> = { ...out };
    if (kept !== undefined) result.interactive = kept;
    if (dropped > 0) {
      const truncated =
        typeof source.truncated === 'object' && source.truncated !== null
          ? (source.truncated as Record<string, unknown>)
          : {};
      const before = typeof truncated.interactive === 'number' ? truncated.interactive : 0;
      const nextOffset =
        typeof truncated.next_offset === 'object' && truncated.next_offset !== null
          ? (truncated.next_offset as Record<string, unknown>)
          : {};
      result.truncated = {
        ...truncated,
        interactive: before + dropped,
        next_offset: { ...nextOffset, interactive: kept?.length ?? 0 },
      };
    }
    if (dropped > 0 || counter.shortened > 0) {
      result.byte_cut = {
        max_bytes: MAX_RECOVERY_SNAPSHOT_BYTES,
        dropped_entries: dropped,
        shortened_fields: counter.shortened,
      };
    }
    return result;
  };
  let result = assemble();
  while (jsonBytes(result) > MAX_RECOVERY_SNAPSHOT_BYTES && kept !== undefined && kept.length > 0) {
    kept = kept.slice(0, -1);
    dropped += 1;
    result = assemble();
  }
  return jsonBytes(result) <= MAX_RECOVERY_SNAPSHOT_BYTES ? result : null;
}
