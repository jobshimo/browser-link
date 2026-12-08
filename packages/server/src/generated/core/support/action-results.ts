// GENERATED from packages/core/src/support/action-results.ts. Do not edit.
/**
 * What an action reports, shared by the actions (`actions/perform-*.ts`),
 * the flow engine that sequences them (`flow/flow-engine.ts`) and the tool
 * entries that map them to a `ToolOutcome` (`tools/`): the outcome shape,
 * the error texts both transports report, and the find, click, type,
 * press, wait_for and drag results. Moved verbatim from
 * `flow/flow-engine.ts`, because `actions` may not import `flow`; the flow
 * engine re-exports them. The read_list types joined later.
 */
import type { ReadListOpts } from '../inpage/read-list.js';
import type { ErrorClass } from './error-class.js';
import type { ExpectFailure, ExpectMet } from './expect.js';
import type { ResolutionRecord } from './measure.js';

/** `browser.read`'s structural read (wire tool `read_list`) and the flow's
 * `read_list` step: its params, what the page answers on
 * success, and its failure. Here rather than in `actions/perform-read-list.ts`
 * so the flow engine can name them (`flow` may not import `actions`). */
export interface ReadListParams extends ReadListOpts {
  /** Read again until `total` reaches it; 0 or absent: one read. */
  min_rows?: number;
  /** How long `min_rows` may wait, default 0, at most `READ_LIST_MAX_WAIT_MS`. */
  timeout_ms?: number;
}

/** What the page answers on success (see `buildReadListJs`). */
export interface ReadListResult {
  total: number;
  returned: number;
  offset: number;
  page_content: { rows: Record<string, string | number | boolean | null>[] };
  [extra: string]: unknown;
}

/** A read that could not be made, or a `min_rows` wait that ran out.
 * `errorClass` and `found` are for a flow step's bounded `failure`; the
 * tool entry maps only `error` (`tools/read-list.ts`), so the standalone
 * answer is unchanged. `found.count` is a number of rows, never page text. */
export interface ReadListFailure {
  ok: false;
  error: string;
  errorClass: ErrorClass;
  found?: { count: number; elapsed_ms?: number };
  /** The flow this read belongs to was stopped during a `min_rows` wait:
   * not a failure of the read, the flow reports `stopped_by` instead. */
  cancelled?: true;
}

export type ReadListOutcome = { ok: true; result: ReadListResult } | ReadListFailure;

/** Structured success/failure outcome shared by every perform* function
 * (core's `actions/`).
 * `ok:false` carries the exact same error string the standalone
 * tool.response would have returned for that failure — both the tool
 * entries and the flow engine's step executor consume this shape, so the
 * two call paths can never drift. */
/** `sensitive_field` on a failure: a `type` / `press` failed after finding the
 * focused field sensitive (see `actionFailure` in `inpage/builders.ts`). */
/** `resolution` on a success: how a text find resolved its target
 * (`performFind` only). Internal: the
 * find tool hands it to the measurement carrier and a flow to the find
 * step's record; it never reaches a result. */
/** `detail` on a failure: what the action observed, structurally, for a
 * flow's bounded `failure`. Internal:
 * the tool entries map only `error` and `sensitive_field`
 * (`tools/failure.ts`), so it never reaches a standalone tool's answer. */
export type ActionOutcome<T> =
  | { ok: true; result: T; resolution?: ResolutionRecord }
  | { ok: false; error: string; sensitive_field?: boolean; detail?: ActionFailureDetail };

/** What a failed click / type / press observed beyond its error text. */
export interface ActionFailureDetail {
  /** A click's covering element (`blocker: <descriptor>`) or the element it
   * would land on instead (`hit_element: <descriptor>`). A descriptor is
   * `tag#id.class.class` (`describeElement`, `inpage/deep-query.ts`): never
   * an element's text or value. */
  note?: string;
  /** A failed `expect`. */
  expect?: ExpectFailure;
}

/** The error text for an action target given as an observer `ref` that could not be resolved, shared by both transports' perform*
 * functions so the extension and cdp-direct report the same string.
 * `failure` is the in-page `resolveTarget` result (see `PAGE_OBSERVER_JS`
 * in `inpage/builders.ts`). The `ref-stale:` prefix is a stable contract.
 * Returns `null` for any other reason, which the caller reports as it
 * always did. */
export function refFailureMessage(
  failure: { reason?: string; doc_id?: string },
  ref: string,
): string | null {
  if (failure.reason === 'ref-stale') {
    return `ref-stale: ${ref} not found in document ${failure.doc_id ?? 'unknown'}: the element is gone, take a new snapshot`;
  }
  if (failure.reason === 'observer-unavailable') {
    return `observer-unavailable: ref ${ref} cannot be resolved without the page observer`;
  }
  return null;
}

/** ' (<note>)' when a result says part of the page was not walked (the
 * deep-query depth guard fired, see `NOT_WALKED_NOTE` in
 * `inpage/builders.ts`), else empty: a miss there may be a cut. */
export function notWalkedSuffix(result: object): string {
  const note = (result as { not_walked?: unknown }).not_walked;
  return typeof note === 'string' ? ` (${note})` : '';
}

/** The error text for a click whose predicted hit lands on an ancestor of
 * the target instead of the target itself (the in-page resolve reports
 * `reason: 'retargeted'`, see `checkOcclusion` in `inpage/deep-query.ts`):
 * the target is painted but not at its own centre — clipped by an overflow
 * container, zero-size, or covered by its own parent. Shared by both
 * transports' `performClick` so the standalone tool and a flow click step
 * report the same string. `target` is the selector or ref as given. */
export function retargetedClickMessage(hitElement: string, target: string): string {
  return (
    `Click would land on ${hitElement}, not on ${target}: scroll or expand its container, ` +
    'or target the element that receives clicks; force: true clicks there anyway'
  );
}

/** The error text for a click on a target with no visible box (the in-page
 * resolve reports `reason: 'no-box'`, see `hasVisibleBox` in
 * `inpage/deep-query.ts`): never a pointer click at
 * (0,0). Shared by both transports' `performClick`. `target` is the
 * selector or ref as given. */
export function noBoxClickMessage(target: string): string {
  return (
    `Element ${target} has no visible box (not rendered, visibility-hidden, or an option of a select), ` +
    'so there is no point to click: make it visible first (open its menu, dialog or section), ' +
    "or pass force: true to call the element's own click() with no pointer"
  );
}

/** The error text for a `force` click on a target with no visible box whose
 * own `click()` could do nothing (the in-page programmatic click reports
 * `reason: 'not-clickable'`, see `buildProgrammaticClickJs`): a disabled
 * control (the element or a disabling ancestor fieldset), or an `<option>` /
 * `<optgroup>`, which `click()` never selects; a box-less option is refused
 * this way at resolve too, force or not (`buildClickResolveJs`), and the
 * text points at `browser.select`. Nothing was clicked.
 * Shared by both transports' `performClick`. `target` is the selector or
 * ref as given. */
export function notClickableMessage(target: string, why: string): string {
  if (why === 'option') {
    return (
      `Element ${target} is an <option> (or <optgroup>): clicking an option does nothing ` +
      'and it never selects it, so nothing was clicked; choose it with browser.select on its <select> (by value, label or index)'
    );
  }
  return (
    `Element ${target} is disabled, so its own click() does nothing and nothing was clicked: ` +
    'wait until it is enabled, or find the control that enables it'
  );
}

/** The error text for a `type` / `press` whose target did not take focus
 * (the in-page resolve reports `reason: 'not-focused'`, see
 * `FOCUS_REFUSAL_JS` in `inpage/builders.ts`): the text or key would have
 * gone to whatever had focus before, so nothing was sent. Shared by both
 * transports. `target` is the selector or ref as given; `why` is the
 * in-page guess at the cause. */
export function notFocusedMessage(
  target: string,
  why: string,
  action: 'typed' | 'pressed',
): string {
  return (
    `Element ${target} did not take focus (${why}), so nothing was ${action}: ` +
    'the input would have gone to whatever had focus before; target the field itself'
  );
}

/** The value of `programmatic_click` on a click result:
 * a `force` click on a target with no visible box called the element's own
 * `click()` instead of the mouse. */
export const PROGRAMMATIC_CLICK_NOTE =
  'the target has no visible box, so its own click() was called: no pointer, no mouse events, no coordinates';

export interface FindStepResult {
  matched: boolean;
  reason?: string;
  candidates?: { selector: string; ref?: string; text: string; tag: string }[];
  /** Up to 3 near-miss candidates on a `not-found` result — see
   * `buildFindJs` in `inpage/builders.ts` for the ranking rules. A flow's
   * find step hands them, like the candidates, to its `failure`
   * (`flow/flow-failure.ts`). */
  near_misses?: { text: string; selector: string; ref?: string; role?: string }[];
  /** Human-readable detail on a `not-found` result — currently only set
   * when `role` excluded matches that existed under a broader scan. */
  error?: string;
  selector?: string;
  /** The observer ref of the matched element (present when the page
   * observer is installed). The implicit target a find step leaves stays
   * its `selector`. */
  ref?: string;
  /** Set when a find by `ref` re-resolved a replaced node. */
  reresolved?: boolean;
  ambiguous?: boolean;
  tag?: string;
  text?: string;
  coords?: { x: number; y: number };
  frame?: string;
  /** On a cut `multiple-matches` answer: what was left out (see
   * `buildFindJs`). */
  truncated?: { candidates?: number; next_offset?: { candidates?: number }; hint?: string };
  /** Set when the deep-query depth guard left part of the page unwalked. */
  not_walked?: string;
}

export interface ClickStepResult {
  /** The selector, or the ref, the click was asked for. */
  clicked: string;
  tag: string;
  /** Present when the target was given as a ref. */
  ref?: string;
  /** Present (true) only when the ref's node was gone and was re-resolved
   * by its semantic key. */
  reresolved?: boolean;
  /** Descriptor of the element that actually receives the dispatched
   * click, present ONLY when it differs from the resolved target: a
   * pointer-events:none target whose real hit-target sibling takes the
   * click, an ancestor wrapper, or a `force:true` click landing on
   * whatever covers the point (see `buildClickResolveJs`). Omitted when
   * the click lands on the target itself. */
  hit_element?: string;
  /** Present only when a `force` click found no visible box on the target
   * and called its own `click()` instead of the mouse; the value is
   * `PROGRAMMATIC_CLICK_NOTE`. */
  programmatic_click?: string;
  /** `'not_verifiable'` when where the press landed could not be checked
   * (a frame element, a JavaScript dialog, a replaced document, no answer);
   * `hit_check_note` says why. Absent when the landing was verified. */
  hit_check?: 'not_verifiable';
  hit_check_note?: string;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
}

export interface TypeStepResult {
  typed: number;
  selector?: string;
  ref?: string;
  reresolved?: boolean;
  /** True when the focused field is one the page declares sensitive (see
   * `buildFocusedFieldJs`), false when it is not; absent when the probe
   * answered nothing usable. */
  sensitive_field?: boolean;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
}

/** What `browser.select` returns: the option the select holds once the
 * page's handlers ran and settle finished (the read-back). */
export interface SelectStepResult {
  ok: true;
  selector?: string;
  ref?: string;
  /** The chosen option's `value`, label (its `label` attribute or its
   * text) and index in the select's options. */
  value: string;
  label: string;
  index: number;
  /** true only when the select holds a different selection than it held
   * right before the call; false when that option already was the
   * selection. */
  changed: boolean;
  /** The milliseconds between the apply and the read-back: a page that puts
   * the choice back later than this is not seen. Absent with `read_back`. */
  watched_ms?: number;
  /** `'unavailable'` when the select could not be read back (gone or
   * replaced after the apply): the option was set, but what the page kept
   * is unknown. */
  read_back?: 'unavailable';
  /** Present (true) when the select has no visible box (a custom widget
   * keeps a hidden native select behind its own UI): it was set all the
   * same, and that widget may not show it. */
  hidden?: true;
  /** Present (true) on a `multiple` select: the option is now the only one
   * selected. */
  multiple?: true;
  reresolved?: true;
  /** The select's `autocomplete` against the sensitive tokens (the rule of
   * `buildFocusedFieldJs`). */
  sensitive_field: boolean;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
}

/** What the in-page check / apply of a select refused (see
 * `buildSelectOptionJs`), or a target failure. */
export type SelectRefusal =
  | { reason: 'not-select'; tag: string }
  | { reason: 'disabled' }
  | { reason: 'inert' }
  | { reason: 'outside-modal' }
  | { reason: 'no-option'; count: number }
  | { reason: 'option-disabled'; index: number };

/** How a select names the option it was asked for, for its error texts:
 * only what the agent sent, never another option's text. */
function askedOption(choice: { value?: string; label?: string; index?: number }): {
  has: string;
  the: string;
} {
  if (choice.value !== undefined) {
    const v = JSON.stringify(choice.value);
    return { has: `has value ${v}`, the: `with value ${v}` };
  }
  if (choice.label !== undefined) {
    const l = JSON.stringify(choice.label);
    return { has: `is labelled ${l}`, the: `labelled ${l}` };
  }
  return { has: `is at index ${String(choice.index)}`, the: `at index ${String(choice.index)}` };
}

/** The error text of a refused `browser.select`; `target` is the selector
 * or ref as given, `choice` what was asked for. Shared by both transports. */
export function selectRefusalMessage(
  refusal: SelectRefusal,
  target: string,
  choice: { value?: string; label?: string; index?: number },
): string {
  switch (refusal.reason) {
    case 'not-select':
      if (refusal.tag === 'option' || refusal.tag === 'optgroup') {
        return (
          `Element ${target} is an <${refusal.tag}>, not a <select>, so nothing was selected: ` +
          'target the <select> that holds it and name the option by value, label or index'
        );
      }
      return (
        `Element ${target} is a <${refusal.tag}>, not a native <select>, so nothing was selected: ` +
        'browser.select only sets a native <select>; for a custom dropdown, click it open, then click the option'
      );
    case 'disabled':
      return (
        `Element ${target} is disabled, so no option was selected: ` +
        'wait until it is enabled, or find the control that enables it'
      );
    case 'inert':
      return (
        `Element ${target} is inside an inert part of the page, so no option was selected: ` +
        'the page has made it non-interactive (behind a modal, or while it loads); act on what is active first'
      );
    case 'outside-modal':
      return (
        `Element ${target} is outside the open modal dialog, so no option was selected: ` +
        'answer or close the dialog first, or target a select inside it'
      );
    case 'no-option':
      return `No option of ${target} ${askedOption(choice).has} (it has ${String(refusal.count)} options), so nothing was selected`;
    case 'option-disabled':
      return `The option ${askedOption(choice).the} of ${target} is disabled, so nothing was selected`;
  }
}

/** One option a select holds at read-back (see `buildSelectHeldJs`). */
export interface HeldOption {
  value: string;
  label: string;
  index: number;
}

function describeOption(option: HeldOption): string {
  return `value ${JSON.stringify(option.value)} (label ${JSON.stringify(option.label)}, index ${String(option.index)})`;
}

/** The error text of a select whose page did not keep the choice (the
 * read-back holds something else). Starts with the stable prefix
 * `select-reverted:`. Names what was asked and what the select holds; for a
 * sensitive select only what the agent sent, never what it holds. */
export function selectRevertedMessage(
  target: string,
  asked: HeldOption,
  held: readonly HeldOption[],
  sensitive: boolean,
  choice: { value?: string; label?: string; index?: number },
): string {
  const advice =
    'the page put the choice back or changed it, so it is not done: read the page for why ' +
    '(often another field must be set first), then select again';
  if (sensitive) {
    return (
      `select-reverted: ${target} does not hold the option ${askedOption(choice).the} ` +
      `after the page's handlers ran (a sensitive field: what it holds is not shown); ${advice}`
    );
  }
  let holds: string;
  if (held.length === 0) holds = 'no option';
  else if (held.length === 1) holds = `the option with ${describeOption(held[0])}`;
  else holds = `${String(held.length)} options: ${held.map(describeOption).join(', ')}`;
  return (
    `select-reverted: ${target} was set to the option with ${describeOption(asked)}, ` +
    `but after the page's handlers ran it holds ${holds}; ${advice}`
  );
}

/** What `browser.scroll` returns: the scroller's position
 * and extent after the scroll, in whole pixels. */
export interface ScrollStepResult {
  ok: true;
  /** The page's (or the `within` container's) scroll position... */
  x: number;
  y: number;
  /** ...and the furthest it can go (scroll size less client size). */
  max_x: number;
  max_y: number;
  /** false when nothing moved: already at that edge, a `by` clamped to
   * where it was, or an element already in view. */
  moved: boolean;
  reresolved?: true;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
}

/** What the in-page check of a scroll refused (see `buildScrollJs`). */
export type ScrollRefusal =
  | { reason: 'not-scrollable'; why: 'overflow'; overflow: string }
  | { reason: 'not-scrollable'; why: 'fits' }
  | { reason: 'no-box' }
  | { reason: 'not-inside' };

/** The error text of a refused `browser.scroll`; `to` and `within` are the
 * strings as given. Shared by both transports. */
export function scrollRefusalMessage(
  refusal: ScrollRefusal,
  to: string | undefined,
  within: string | undefined,
): string {
  switch (refusal.reason) {
    case 'not-scrollable': {
      const why =
        refusal.why === 'fits' ? 'its content fits in it' : `its overflow is ${refusal.overflow}`;
      return (
        `Element ${String(within)} is not scrollable (${why}), so nothing was scrolled: ` +
        'give within the element whose content scrolls (overflow auto or scroll), or leave within out to scroll the page'
      );
    }
    case 'no-box':
      return (
        `Element ${String(to)} has no visible box, so nothing was scrolled: it is not rendered ` +
        '(display:none, or inside a closed <details>) or visibility-hidden; make it visible first'
      );
    case 'not-inside':
      return (
        `Element ${String(to)} is not inside ${String(within)}, so nothing was scrolled: give within the container ` +
        'that holds it, or leave within out to bring it into view wherever it is'
      );
  }
}

export interface PressStepResult {
  key: string;
  modifiers: string[];
  ref?: string;
  reresolved?: boolean;
  /** True when the focused field is one the page declares sensitive (see
   * `buildFocusedFieldJs`), false when it is not; absent when the probe
   * answered nothing usable. */
  sensitive_field?: boolean;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
}

export interface WaitForStepResult {
  matched: boolean;
  elapsed_ms: number;
  checks: number;
  /** `'timeout'` on a genuine non-match. `'cancelled'` when the poll loop
   * was cut short by the flow's cancellation flag — a DIFFERENT outcome
   * that the step executor must not report as a timeout failure, since the
   * condition was never given its full budget. `performWaitFor` sets this. */
  reason?: string;
  /** Only on a timeout of a `wait_for` by ref (`visible` / `attached`) whose
   * element was gone at the last poll: `<ref> not found in document
   * <doc_id>: the element is gone, take a new snapshot`. */
  ref_gone?: string;
}

/** Full result of one drag — the same shape the standalone tool returns.
 * A flow step's per-step entry keeps only `drag_mode` of this (see
 * `compactActionResult`): the endpoints and durations echo what the
 * caller asked for, while `drag_mode` is NEW information — whether HTML5
 * native drag (dragstart/drop) or pointer-only events fired, the signal
 * for diagnosing a silently-failing drop. Moved from `flow/flow-engine.ts`. */
export interface DragStepResult {
  from: { x: number; y: number; selector: string | null };
  to: { x: number; y: number; selector: string | null };
  duration_ms_actual: number;
  drag_mode: 'html5' | 'pointer';
  interception_attempted: boolean;
  intercept_received: boolean;
  events_fired: string[];
}
