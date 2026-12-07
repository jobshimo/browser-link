// GENERATED from packages/core/src/flow/flow-engine.ts. Do not edit.
/**
 * browser.flow step sequencing — the logic behind the composite action
 * tool. Runs a short, declarative list of find/click/type/press/wait_for/
 * drag/sleep steps strictly in order, fails fast on the first step that
 * does not succeed, and threads an "implicit target" from a `find` step
 * into the very next click/type/press step that omits its own
 * `selector`. A `drag` step stays OUT of that chain: both of its
 * endpoints are always explicit (selector or coords), so it neither
 * consumes nor sets the implicit target — a pending target survives a
 * drag step untouched for a later click/type/press, exactly like it
 * survives a wait_for. A `sleep` step is a fixed pause and stays out of
 * the chain for the same reason: it names no target at all. A `read_list`
 * step reads rows of the page with core's
 * `read_list` action and stays out of the chain too; its rows go into the
 * result as page content, under ONE byte cap for the whole flow
 * (`flow-read.ts`).
 *
 * A `repeat` step runs a bounded sub-sequence up to `max_iterations`
 * times, optionally stopping early while a `while_found` selector still
 * matches. It does not nest, its inner steps count against the same
 * 20-step ceiling, and each iteration starts with a FRESH implicit
 * target — so nothing leaks across an iteration or across the repeat
 * boundary in either direction.
 *
 * Cancellation is cooperative and lives entirely in this loop: the caller
 * injects `deps.shouldCancel`, and the runner checks it before dispatching
 * anything — at the top of every top-level step, at the top of every
 * repeat iteration, and before every inner step of a repeat body. That is
 * what makes the advertised worst-case latency ONE STEP real rather than
 * aspirational, and it is why cancelling means "do not dispatch step N+1"
 * instead of "interrupt whatever is in flight" (an in-flight CDP command
 * cannot be un-sent). A cancelled flow is a SUCCESS carrying
 * `stopped_by: 'cancelled'` and every result it collected — the actions
 * really happened, so reporting them as an error, or dropping them, would
 * both be lies.
 *
 * Deliberately decoupled from any specific transport: every side effect
 * goes through the `FlowDeps` the caller injects. The concrete wiring —
 * the extension's `app/flow-control.ts`, `cdp/transport.ts` on the server —
 * binds the real perform* functions (already closed over the tab id / CDP
 * client); tests wire fakes. This is what makes the sequencing logic —
 * step-shape validation, implicit-target threading, fail-fast, result
 * shaping — unit-testable without a real browser tab or CDP session.
 *
 * The individual `click` / `type` / `press` / `find` / `wait_for` /
 * `drag` tools (core's tool registry, `tools/`, which both transports
 * dispatch through) and this module's step executor call the exact SAME
 * perform* functions (core's `actions/`) — there is one implementation of
 * each action, never two copies that can drift apart. Both transports bind
 * `performDrag` to the real implementation (cdp-direct since 1.4.36).
 */
import type { Clock } from '../ports/clock.js';
import type { ExpectMet, ExpectParams } from '../support/expect.js';
import type { ErrorClass } from '../support/error-class.js';
import {
  errorClassOf,
  errorClassOfReason,
  type ResolutionRecord,
  type StepRecord,
  type StepStop,
} from '../support/measure.js';
import {
  notWalkedSuffix,
  type ActionFailureDetail,
  type ActionOutcome,
  type ClickStepResult,
  type DragStepResult,
  type FindStepResult,
  type PressStepResult,
  type ReadListOutcome,
  type ReadListParams,
  type TypeStepResult,
  type WaitForStepResult,
} from '../support/action-results.js';
import {
  boundFailure,
  boundRecoverySnapshot,
  expectFound,
  expectedOf,
  matchCandidates,
  nearMissCandidates,
  snapshotByDefault,
  type FlowFailureFound,
  type FlowFailureInfo,
  type OnFailure,
} from './flow-failure.js';
import { capFlowRead, FLOW_READ_SPENT_ERROR, MAX_FLOW_READ_BYTES } from './flow-read.js';

export { FLOW_READ_CAP_HINT, FLOW_READ_SPENT_ERROR, MAX_FLOW_READ_BYTES } from './flow-read.js';

// The action vocabulary lives in `support/action-results.ts` (the actions
// cannot import `flow`); re-exported for the modules that read it from here.
export {
  type ActionOutcome,
  type ClickStepResult,
  type DragStepResult,
  type FindStepResult,
  type PressStepResult,
  type TypeStepResult,
  type WaitForStepResult,
  PROGRAMMATIC_CLICK_NOTE,
  noBoxClickMessage,
  notClickableMessage,
  notFocusedMessage,
  notWalkedSuffix,
  refFailureMessage,
  retargetedClickMessage,
} from '../support/action-results.js';

export {
  MAX_FLOW_FAILURE_BYTES,
  MAX_FLOW_FAILURE_STRING,
  MAX_RECOVERY_SNAPSHOT_BYTES,
  ON_FAILURE_VALUES,
  isOnFailure,
  type FlowFailureCandidate,
  type FlowFailureExpected,
  type FlowFailureFound,
  type FlowFailureInfo,
  type OnFailure,
} from './flow-failure.js';

/** Candidates a find's multiple-matches answer left out. */
function candidatesLeftOut(truncated: FindStepResult['truncated']): number {
  return truncated && typeof truncated.candidates === 'number' && truncated.candidates > 0
    ? truncated.candidates
    : 0;
}

/** A flow's `multiple-matches` error: the count and where the candidates are,
 * never the candidates themselves (`error` reaches the
 * detached record, so it carries no page text). */
function multipleMatchesError(shown: number, leftOut: number): string {
  return (
    `find: multiple-matches — ${shown + leftOut} candidates, ${shown} of them in failure.found.candidates` +
    (leftOut > 0
      ? `; ${leftOut} more left out: list them with browser.find and offset, or narrow the step with exact, role or a longer text`
      : '')
  );
}

/** Hard cap on steps per flow — mirrors the `maxItems: 20` on the MCP
 * schema (`browser-definitions.ts`) and the server-side validation
 * (`browser-dispatch.ts`). Enforced again here so neither the extension
 * nor cdp-direct ever runs an oversized flow even if a future caller
 * bypasses the server's own check (e.g. a directly-wired test harness). */
export const MAX_FLOW_STEPS = 20;

export interface FindStepParams {
  text: string;
  role?: string;
  exact?: boolean;
}

export interface ClickStepParams {
  selector?: string;
  /** Observer ref (`<doc_tag>:e<N>`) as the target instead of `selector`; exactly one
   * of the two. A step ref beats the implicit target of a preceding find. */
  ref?: string;
  force?: boolean;
  settle_ms?: number;
  /** Cap on the settle wait; the worst case a step can spend settling. */
  settle_timeout_ms?: number;
  expect?: ExpectParams;
}

export interface TypeStepParams {
  selector?: string;
  ref?: string;
  text: string;
  clear?: boolean;
  settle_ms?: number;
  settle_timeout_ms?: number;
  expect?: ExpectParams;
}

export interface PressStepParams {
  key: string;
  modifiers?: string[];
  selector?: string;
  ref?: string;
  settle_ms?: number;
  settle_timeout_ms?: number;
  expect?: ExpectParams;
}

export interface WaitForStepParams {
  selector?: string;
  /** Observer ref instead of `selector`; `condition` applies to both. */
  ref?: string;
  expression?: string;
  network_url?: string;
  condition?: string;
  timeout_ms?: number;
  poll_interval_ms?: number;
}

/** Mirrors the standalone `browser.drag` tool's params exactly (minus
 * `tab_id`): each endpoint is a CSS selector OR a viewport coordinate
 * pair, plus the same interpolation/hold options. Endpoint validation
 * (missing both forms, offscreen points) lives in `performDrag` itself,
 * so a flow drag step fails with the exact same error strings the
 * standalone tool returns. */
export interface DragStepParams {
  from_selector?: string;
  from_x?: number;
  from_y?: number;
  to_selector?: string;
  to_x?: number;
  to_y?: number;
  duration_ms?: number;
  hold_before_move_ms?: number;
  hold_before_release_ms?: number;
}

/** Hard cap on one `sleep` step's `ms`. Matches the ceiling a single
 * `wait_for` step may request, so no one step can park the flow longer
 * than the longest wait already expressible. Out-of-range values are a
 * validation ERROR rather than a silent clamp: a flow that asked to
 * throttle by 60s and got 30s would hammer a backend at twice the
 * intended rate without ever saying so. */
export const MAX_FLOW_SLEEP_MS = 30_000;

/** A fixed pause between steps. `settle_ms` cannot serve this purpose —
 * it is a quiet-PERIOD wait that returns as soon as the page stops
 * mutating, so it collapses to nothing on a page that is already idle.
 * Throttling a repeated action against a rate-limited backend needs a
 * real delay, and before this step existed the only way to get one was
 * to drop out of the flow into `browser.evaluate` — losing trusted CDP
 * input for every action in the loop. */
export interface SleepStepParams {
  ms: number;
}

/** Hard cap on one `repeat` step's `max_iterations`. The real ceiling in
 * practice is the flow's own worst-case time budget (a repeat's budget is
 * `max_iterations × (inner steps + delay)`), which bites long before this
 * does; this is the backstop that keeps a typo from producing an
 * absurd projected budget. */
export const MAX_FLOW_REPEAT_ITERATIONS = 500;

/** Hard cap on a `repeat`'s inter-iteration `delay_ms` — same ceiling a
 * standalone `sleep` step may request. */
export const MAX_FLOW_REPEAT_DELAY_MS = 30_000;

/** A BOUNDED loop over a sub-sequence of steps.
 *
 * `max_iterations` is REQUIRED, deliberately: it is what keeps a flow's
 * worst-case duration statically computable, which is the whole basis of
 * the up-front `MAX_FLOW_TIMEOUT_MS` rejection. An unbounded loop would
 * make that budget unknowable and force the bridge to either park
 * indefinitely or time out mid-flow — the exact failure the flow budget
 * exists to prevent.
 *
 * `while_found` is the early stop: the loop runs another iteration only
 * while that selector still matches something VISIBLE in the live DOM.
 * Making the stop condition declarative is the point — it replaces the
 * hand-rolled "parse a counter and guess when we are done" pattern that
 * silently misreads pages whose counters vanish at zero.
 *
 * Nesting is rejected: a repeat may not contain a repeat. One bounded
 * loop keeps the budget arithmetic trivial and the grammar honest.
 * `steps` may not contain a `repeat`, and inner steps count against the
 * same `MAX_FLOW_STEPS` ceiling as outer ones. */
export interface RepeatStepParams {
  steps: FlowStep[];
  max_iterations: number;
  while_found?: string;
  delay_ms?: number;
}

/** A `read_list` step's params: `browser.read`'s structural mode minus
 * `tab_id`. The transport adds the user's
 * hide-password-values setting, as for a find step. */
export type ReadListStepParams = Omit<ReadListParams, 'hide_password_values'>;

export interface RepeatStepResult {
  iterations_completed: number;
  /** `condition` — `while_found` stopped matching. `max_iterations` — the
   * bound was reached with the condition still true (or with no condition
   * at all). `cancelled` — `deps.shouldCancel()` went true and the loop
   * stopped dispatching. A failing inner step does not produce a result at
   * all: it fails the whole flow, like every other step. */
  stopped_by: 'condition' | 'max_iterations' | 'cancelled' | 'timeout';
  /** Per-iteration list of the inner steps' compacted results. Holds
   * COMPLETE iterations only, so `iterations_completed` never counts an
   * iteration that stopped half-way. */
  iterations: unknown[][];
  /** Present ONLY when a cancellation landed part-way through an
   * iteration: the inner-step results of that INCOMPLETE iteration. Those
   * steps really ran, so they are never discarded — they are just kept out
   * of `iterations` / `iterations_completed` so those two keep meaning
   * exactly "iterations that finished". */
  partial_iteration?: unknown[];
}

export type FlowStep =
  | { find: FindStepParams }
  | { click: ClickStepParams }
  | { type: TypeStepParams }
  | { press: PressStepParams }
  | { wait_for: WaitForStepParams }
  | { drag: DragStepParams }
  | { sleep: SleepStepParams }
  | { read_list: ReadListStepParams }
  | { repeat: RepeatStepParams };

type StepKind =
  'find' | 'click' | 'type' | 'press' | 'wait_for' | 'drag' | 'sleep' | 'read_list' | 'repeat';
const STEP_KINDS: readonly StepKind[] = [
  'find',
  'click',
  'type',
  'press',
  'wait_for',
  'drag',
  'sleep',
  'read_list',
  'repeat',
];
/** Every kind except `repeat` — the ones `executeLeafStep` handles. */
type LeafStepKind = Exclude<StepKind, 'repeat'>;

function isStepKind(key: string): key is StepKind {
  return (STEP_KINDS as readonly string[]).includes(key);
}

/** Identify which of the 6 step kinds a raw (untrusted) step object is.
 * Returns `null` unless the object has EXACTLY ONE key and that key is a
 * recognized kind — extra keys (`{find: {...}, mystery: 1}`) reject, in
 * line with the MCP schema's `additionalProperties: false`. The caller
 * treats `null` as an "unknown step shape" flow failure. */
function stepKind(step: unknown): StepKind | null {
  if (typeof step !== 'object' || step === null) return null;
  const keys = Object.keys(step);
  if (keys.length !== 1) return null;
  return isStepKind(keys[0]) ? keys[0] : null;
}

/** Everything the step executor needs from the outside world. The flow control
 * of each transport (`flow/flow-control.ts` `steps`) binds each method to the real
 * perform* function; tests bind fakes.
 * `buildRecoverySnapshot` is called only on a failure that wants a snapshot
 * (`on_failure`, or `snapshotByDefault` in `flow-failure.ts`), and always
 * renders the same focused view (`only_interactive:true, max_interactive:40`)
 * via the shared `buildSnapshotJs` builder — same DOM walk `browser.snapshot`
 * uses, just pre-filtered so the agent sees where the flow stopped without a
 * follow-up round trip; the runner bounds it (`boundRecoverySnapshot`). */
export interface FlowDeps {
  performFind(params: FindStepParams): Promise<ActionOutcome<FindStepResult>>;
  /** Called with exactly one of `selector` / `ref` set. */
  performClick(params: ClickStepParams): Promise<ActionOutcome<ClickStepResult>>;
  performType(params: TypeStepParams): Promise<ActionOutcome<TypeStepResult>>;
  performPress(params: PressStepParams): Promise<ActionOutcome<PressStepResult>>;
  performWaitFor(params: WaitForStepParams): Promise<ActionOutcome<WaitForStepResult>>;
  /** Both transports bind core's `performDrag` with their page driver, so a
   * flow drag step runs and fails with the same text as the standalone
   * `browser.drag`. */
  performDrag(params: DragStepParams): Promise<ActionOutcome<DragStepResult>>;
  /** A `read_list` step: both transports bind core's
   * `performReadList` with their page evaluator and the hide-password-values
   * setting, so the step reads exactly as the standalone `browser.read`.
   * Optional so a directly-wired caller without it keeps working; a
   * `read_list` step then fails. */
  performReadList?(params: ReadListStepParams): Promise<ReadListOutcome>;
  buildRecoverySnapshot(): Promise<unknown>;
  /** Cooperative cancellation. Polled — never awaited — immediately before
   * each dispatch point (see the module doc comment for the exact three).
   * Returning `true` ends the flow cleanly with `stopped_by: 'cancelled'`.
   *
   * Optional so every existing caller and test keeps working unchanged: an
   * absent `shouldCancel` means "this flow cannot be cancelled", which is
   * exactly the pre-cancellation behaviour.
   *
   * MUST be cheap and synchronous — it runs once per step. The extension
   * reads a boolean off its in-flight registry entry; the cdp-direct
   * transport re-checks the cdp-direct gate, which is what makes
   * `browser-link cdp revoke` a real kill switch on that path. */
  shouldCancel?(): boolean;
  /** Absolute deadline (epoch ms, per `clock.now`) after which the runner stops
   * dispatching and returns what it has with `stopped_by: 'timeout'`.
   * Checked at the same boundaries as `shouldCancel`, which outranks it:
   * a human stop is reported as `cancelled` even if the deadline also
   * passed. Pauses (`sleep`, a repeat `delay_ms`) are cut to the time
   * remaining. Absent means no deadline (detached flows have their own
   * ceiling). */
  deadlineAt?: number;
  /** Time for `deadlineAt` and for pauses (`sleep`, a repeat `delay_ms`):
   * the transport's `systemClock`; tests inject a fake one. */
  clock: Clock;
  /** Progress sink, called immediately BEFORE each step is dispatched (and
   * before each repeat iteration), so a consumer polling it always sees
   * the step that is currently running rather than the last one that
   * finished. Optional, and never awaited — a throwing or slow consumer
   * must not be able to affect the flow, so implementations do the
   * cheapest possible thing (the extension assigns one object onto its
   * registry entry).
   *
   * This is what the popup's "step 3/7" / "iteration 12/50" line reads. It
   * lives here rather than being derived outside because only the runner
   * knows which step it is about to dispatch. */
  onProgress?(progress: FlowProgress): void;
  /** Measurement sink, called AFTER
   * each leaf step (one record per leaf per repeat iteration, never summed),
   * after each repeat container, and once per step a stop or a failure left
   * unrun. Optional and never awaited; a throw is swallowed, so a sink can
   * never affect the flow or its `FlowResult`. Durations use `clock`. */
  onStep?(record: StepRecord): void;
  /** The JavaScript dialog (alert, confirm, prompt, beforeunload) open on
   * the page now, if any: the transport's pending dialog, the state its
   * dialog intake keeps. A dialog pauses the page, so the runner stops the
   * flow on one: checked before each step, while it
   * runs (polled on `clock`) and after it ends. Optional and synchronous;
   * absent means the transport tracks no dialog and nothing is checked,
   * as before. */
  openDialog?(): FlowDialog | undefined;
}

/** The JavaScript dialog a flow stopped on: its type as Chrome names it
 * (`alert`, `confirm`, `prompt`, `beforeunload`) and its message, cut to
 * `MAX_FLOW_DIALOG_MESSAGE` characters in a `FlowFailure`. */
export interface FlowDialog {
  type: string;
  message: string;
}

/** How much of a dialog's message a flow failure repeats. */
export const MAX_FLOW_DIALOG_MESSAGE = 120;

/** How often a running step looks at the dialog watch. */
const FLOW_DIALOG_POLL_MS = 50;

/** Where a running flow is, right now. Indices are 1-BASED for display —
 * this shape exists to be rendered ("step 3/7"), not to index an array. */
export interface FlowProgress {
  /** 1-based index of the top-level step about to be dispatched. */
  step: number;
  /** Total number of top-level steps in this flow. */
  steps: number;
  /** 1-based index of the repeat iteration about to run. Present only
   * while a `repeat` step is executing. */
  iteration?: number;
  /** The running repeat's `max_iterations` — the upper bound, which is the
   * only total a repeat has (a `while_found` repeat may stop earlier). */
  iterations?: number;
}

export interface FlowSuccess {
  ok: true;
  steps_completed: number;
  results: unknown[];
  /** Present ONLY on a `dryRun` projection, where nothing was dispatched
   * and `steps_completed` is therefore 0. Omitted on a real run, so an
   * existing consumer sees a byte-identical success shape. */
  dry_run?: true;
  /** Present ONLY when the run ended early: `cancelled` (`deps.shouldCancel()`
   * went true — a human stop) or `timeout` (`deps.deadlineAt` passed — the
   * runner ran out of its time budget and stopped at a step boundary; the
   * caller MAY retry the remaining work but must not blindly relaunch the
   * completed steps). Both are `ok: true`. A cancelled
   * flow is deliberately `ok: true`: every step in `results` really
   * executed, and the ONE thing the caller must not be told is that the
   * partial work did not happen. Omitted on an uncancelled run, so an
   * existing consumer sees a byte-identical success shape. */
  stopped_by?: 'cancelled' | 'timeout';
}

export interface FlowFailure {
  ok: false;
  failed_step: number;
  step_kind: string;
  /** Why, in words. Carries no page text (element text, values, a dialog's
   * message): it is what the detached record keeps. */
  error: string;
  steps_completed: number;
  /** Why, structurally, bounded (`MAX_FLOW_FAILURE_BYTES`); never stored. */
  failure: FlowFailureInfo;
  /** The page's interactive elements where the flow stopped, bounded
   * (`MAX_RECOVERY_SNAPSHOT_BYTES`), or null: built by default only where
   * `failure` names nothing to act on (`snapshotByDefault`), and as
   * `on_failure` says when given. */
  recovery_snapshot: unknown;
  /** Present ONLY when a JavaScript dialog stopped the flow: the step that
   * opened it (or found it already open) is `failed_step`, nothing after it
   * ran, and the dialog is left open for `browser.dialog_respond`. The
   * paused page cannot be read, so `recovery_snapshot` is then null.
   * Omitted on any other failure, so its shape is unchanged. */
  dialog?: FlowDialog;
}

export type FlowResult = FlowSuccess | FlowFailure;

/** The dialog open now per `deps.openDialog`, bounded; undefined without a
 * watch, with none open, or when the watch throws (a read must never fail
 * the flow it guards). */
function openDialogOf(deps: FlowDeps): FlowDialog | undefined {
  let dialog: FlowDialog | undefined;
  try {
    dialog = deps.openDialog?.();
  } catch {
    return undefined;
  }
  if (dialog === undefined) return undefined;
  const type = typeof dialog.type === 'string' && dialog.type.length > 0 ? dialog.type : 'alert';
  const message = typeof dialog.message === 'string' ? dialog.message : '';
  return {
    type,
    message:
      message.length > MAX_FLOW_DIALOG_MESSAGE
        ? `${message.slice(0, MAX_FLOW_DIALOG_MESSAGE)}…`
        : message,
  };
}

/** A step's failure text when a dialog stopped the flow: `during` the step
 * (the step may have opened it, and its action may already have taken
 * effect) or `before` it (already open; the step was not run). */
function dialogStepError(dialog: FlowDialog, when: 'during' | 'before'): string {
  // The message is in `dialog`, never here: `error` carries no page text.
  const named = `a JavaScript ${dialog.type} dialog (its message is in dialog.message)`;
  return when === 'during'
    ? `dialog: ${named} opened during this step and pauses the page until it is answered, so the flow stopped here and ran no further step. ` +
        'Answer it with browser.dialog_respond; the step may already have taken effect, so do not repeat it blindly.'
    : `dialog: ${named} was already open before this step and pauses the page until it is answered, so the step was not run. ` +
        'Answer it with browser.dialog_respond, then run the remaining steps.';
}

/**
 * Run `work` while watching for a dialog: `{ done }` when it settles first,
 * `{ dialog }` as soon as `deps.openDialog` reports one (polled on
 * `deps.clock`), leaving `work` to settle on its own. A dialog pauses the
 * page, so a step that waits on it (an evaluate, a key dispatch) would
 * otherwise block until the dialog is answered. Without a watch, `work` is
 * awaited as before. A rejection of `work` propagates as before.
 */
async function watchDialog<T>(
  work: Promise<T>,
  deps: FlowDeps,
): Promise<{ done: T } | { dialog: FlowDialog }> {
  if (deps.openDialog === undefined) return { done: await work };
  const stop = { done: false };
  let cancel: () => void = () => undefined;
  const opened = new Promise<{ dialog: FlowDialog }>((resolve) => {
    const tick = (): void => {
      if (stop.done) return;
      const dialog = openDialogOf(deps);
      if (dialog !== undefined) resolve({ dialog });
      else cancel = deps.clock.after(FLOW_DIALOG_POLL_MS, tick);
    };
    tick();
  });
  try {
    return await Promise.race([work.then((done) => ({ done })), opened]);
  } finally {
    stop.done = true;
    cancel();
    // Left behind when the dialog won: it settles once the dialog is
    // answered, and nobody waits for it then.
    work.catch(() => undefined);
  }
}

/** Drop the noisy fields of a click/type/press/drag result down to
 * `{ ok, settle?, hit_element?, drag_mode? }` for the flow's per-step
 * result — the agent already knows what it asked for (the selector, the
 * text length, the key, the drag endpoints); echoing that back N times in
 * a row is not worth the tokens. `settle` is kept because it carries NEW
 * information (did the page go quiet, did focus/URL drift), and so are a
 * click result's `hit_element` — where the click actually landed when
 * that differs from the resolved target (see `ClickStepResult`) — its
 * `hit_check` / `hit_check_note` when that landing could not be checked, and a
 * drag result's `drag_mode` — whether HTML5 native drag or pointer-only
 * events fired (see `DragStepResult`). */
function compactActionResult(result: {
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
  hit_element?: string;
  programmatic_click?: string;
  hit_check?: 'not_verifiable';
  hit_check_note?: string;
  drag_mode?: string;
}): {
  ok: true;
  settle?: Record<string, unknown>;
  expect?: ExpectMet;
  hit_element?: string;
  programmatic_click?: string;
  hit_check?: 'not_verifiable';
  hit_check_note?: string;
  drag_mode?: string;
} {
  return {
    ok: true,
    ...(result.settle ? { settle: result.settle } : {}),
    ...(result.expect ? { expect: result.expect } : {}),
    ...(result.hit_element ? { hit_element: result.hit_element } : {}),
    ...(result.programmatic_click ? { programmatic_click: result.programmatic_click } : {}),
    ...(result.hit_check ? { hit_check: result.hit_check } : {}),
    ...(result.hit_check_note ? { hit_check_note: result.hit_check_note } : {}),
    ...(result.drag_mode ? { drag_mode: result.drag_mode } : {}),
  };
}

/** What a step's failure knows about itself, beyond its error text. */
interface StepFailure {
  /** The step's own observation, for `failure.found`. */
  found?: FlowFailureFound;
  /** The failure is a validation of the flow's shape or a step's params:
   * the page was never touched. */
  validation?: true;
  /** Set by a repeat when an inner step failed: that step's kind, raw
   * params and place. */
  inner?: { kind: string; raw: unknown; iteration: number; inner: number };
}

/** A failed flow: `failure` built and bounded, the recovery snapshot built
 * when `on_failure` (or, without it, `snapshotByDefault`) says so — never
 * for a dialog, whose paused page would not answer — and bounded. */
async function flowFailure(
  deps: FlowDeps,
  onFailure: OnFailure | undefined,
  failed: {
    index: number;
    kind: string;
    raw: unknown;
    error: string;
    errorClass: ErrorClass;
    stepsCompleted: number;
    step?: StepFailure;
    dialog?: FlowDialog;
  },
): Promise<FlowFailure> {
  const inner = failed.step?.inner;
  const kind = inner?.kind ?? failed.kind;
  const info = boundFailure({
    kind,
    class: failed.errorClass,
    expected: expectedOf(kind, inner === undefined ? failed.raw : inner.raw),
    ...(failed.step?.found === undefined ? {} : { found: failed.step.found }),
    ...(inner === undefined ? {} : { iteration: inner.iteration, inner: inner.inner }),
  });
  const wanted =
    failed.dialog === undefined &&
    (onFailure === undefined
      ? snapshotByDefault(info, failed.step?.validation === true)
      : onFailure === 'snapshot');
  let recovery_snapshot: unknown = null;
  if (wanted) {
    try {
      recovery_snapshot = boundRecoverySnapshot(await deps.buildRecoverySnapshot());
    } catch {
      // Best-effort: if the tab is gone or CDP throws on the recovery
      // snapshot too, still report the original step failure rather than
      // masking it behind a secondary snapshot error.
    }
  }
  return {
    ok: false,
    failed_step: failed.index,
    step_kind: failed.kind,
    error: failed.error,
    steps_completed: failed.stepsCompleted,
    failure: info,
    recovery_snapshot,
    ...(failed.dialog === undefined ? {} : { dialog: failed.dialog }),
  };
}

/** The params of a raw step object (`{ click: {...} }` gives `{...}`). */
function paramsOf(raw: unknown, kind: string): unknown {
  return typeof raw === 'object' && raw !== null
    ? (raw as Record<string, unknown>)[kind]
    : undefined;
}

/** A failure of the flow's shape: `kind` `none` or `unknown`, or a repeat
 * whose params were refused before anything ran. */
function validationFailure(
  deps: FlowDeps,
  onFailure: OnFailure | undefined,
  index: number,
  kind: string,
  error: string,
  stepsCompleted: number,
): Promise<FlowFailure> {
  return flowFailure(deps, onFailure, {
    index,
    kind,
    raw: undefined,
    error,
    errorClass: errorClassOf(error),
    stepsCompleted,
    step: { validation: true },
  });
}

/** Resolve a click/type/press step's target: an explicit `selector` or
 * `ref` always wins (a step carrying both is an error); otherwise fall back
 * to the implicit target — a selector — left by a preceding `find` step.
 * `consumed` is true only when the implicit target was the one actually
 * used — a step providing its own selector or ref leaves the implicit
 * target untouched for a LATER step to pick up. */
function resolveTarget(
  kind: string,
  params: { selector?: string; ref?: string },
  implicit: string | undefined,
):
  | { ok: true; selector: string | undefined; ref: string | undefined; consumed: boolean }
  | { ok: false; error: string } {
  if (params.selector !== undefined && params.ref !== undefined) {
    return { ok: false, error: `${kind}: selector and ref are mutually exclusive` };
  }
  if (params.selector !== undefined || params.ref !== undefined) {
    return { ok: true, selector: params.selector, ref: params.ref, consumed: false };
  }
  return { ok: true, selector: implicit, ref: undefined, consumed: implicit !== undefined };
}

/** `{ ref }` when the step targets a ref, else nothing — so a selector
 * step's perform* call keeps exactly the parameters it always had. */
function refParam(ref: string | undefined): { ref?: string } {
  return ref !== undefined ? { ref } : {};
}

/** Appended to a step failure when the PREVIOUS step's settle wait reported
 * `context-destroyed` — that reason means the page navigated during or right
 * after that step, so the failing step almost certainly raced the loading
 * document rather than genuinely missing its target. */
const NAVIGATION_RACE_HINT =
  " (previous step's settle reported context-destroyed — the page likely navigated;" +
  ' insert a wait_for step after the navigating action so this step does not race the page load)';

/** Mutable state threaded through a run of steps: the pending implicit
 * target left by a `find`, and the settle reason of the most recent
 * successful action step (which arms the navigation-race hint). A
 * `repeat` body gets its OWN fresh state on every iteration, so an
 * implicit target never crosses an iteration or repeat boundary. */
interface LeafState {
  implicitTarget: string | undefined;
  /** `settle.reason` from the most recent SUCCESSFUL action step. When it
   * is 'context-destroyed', the next step failure gets the page-load-race
   * hint appended. Reset by any successful find/wait_for/drag step — those
   * prove the page is reachable again. */
  lastSettleReason: unknown;
  /** What the whole run shares, across repeat iterations: the bytes its
   * `read_list` steps already put in the result (`flow-read.ts`). */
  run: RunState;
}

/** State of one run that no step boundary resets. */
interface RunState {
  readBytes: number;
  /** The cap's hint was given already: it appears once per flow. */
  readHinted: boolean;
}

/** What one step produced: its compacted result entry, or the message the
 * CALLER turns into a `FlowFailure`. Keeping the recovery snapshot and the
 * step index out of here is what lets the exact same executor be driven
 * from the top-level sequence and from inside a `repeat` body. */
type LeafOutcome =
  | {
      ok: true;
      entry: unknown;
      /** Set only by `executeRepeatStep`, when the repeat stopped because
       * `deps.shouldCancel()` went true. The entry is still a complete,
       * truthful `RepeatStepResult` — this flag is how the ENCLOSING loop
       * learns to stop too instead of moving on to the next step. */
      cancelled?: true;
      /** A find step's resolution record, for its step record only. */
      resolution?: ResolutionRecord;
    }
  | {
      ok: false;
      error: string;
      /** The failure's class for the step record, when the step knows it
       * from a structured reason; otherwise it is read from `error`. */
      errorClass?: ErrorClass;
      /** A find step's resolution record, for its step record only. */
      resolution?: ResolutionRecord;
      /** Set when a JavaScript dialog stopped the step (`errorClass` is
       * then `dialog`): the caller ends the flow with it, without a
       * recovery snapshot (the paused page cannot be read). */
      dialog?: FlowDialog;
      /** What the step knows about its failure, for `failure`. */
      step?: StepFailure;
      /** Set when the step did not complete because the flow was
       * cancelled MID-STEP — today only a `wait_for` whose poll loop
       * honoured the cancel flag. There is no result entry (the step
       * genuinely did not finish), but the enclosing loop must report the
       * flow as `cancelled` rather than as a step FAILURE: a wait that was
       * stopped early never got its budget, so calling it a timeout would
       * be a fabricated diagnosis. */
      cancelled?: true;
    };

/** Why the runner must stop dispatching right now, if it must. A human
 * stop outranks the deadline so a Stop press is never relabelled a
 * timeout. */
function haltReason(deps: FlowDeps): 'cancelled' | 'timeout' | null {
  if (deps.shouldCancel?.() === true) return 'cancelled';
  if (deps.deadlineAt !== undefined && deps.clock.now() >= deps.deadlineAt) {
    return 'timeout';
  }
  return null;
}

/** Wait `ms`, but never past the deadline. Returns how long it actually
 * waited. The `Math.min` against the sleep ceiling keeps the timer's
 * upper bound provable from this function alone. */
async function pause(ms: number, deps: FlowDeps): Promise<number> {
  let waitMs = Math.min(ms, MAX_FLOW_SLEEP_MS);
  if (deps.deadlineAt !== undefined) {
    waitMs = Math.max(0, Math.min(waitMs, deps.deadlineAt - deps.clock.now()));
  }
  if (waitMs > 0) await deps.clock.sleep(waitMs);
  return waitMs;
}

/** Numbers and hands out the step records of one run (`deps.onStep`). */
interface StepEmitter {
  /** Whether a sink listens; without one no timing is read. */
  readonly active: boolean;
  emit(record: Omit<StepRecord, 'seq'>): void;
}

function stepEmitter(deps: FlowDeps): StepEmitter {
  let seq = 0;
  return {
    active: deps.onStep !== undefined,
    emit(record) {
      if (deps.onStep === undefined) return;
      const numbered: StepRecord = { seq, ...record };
      seq += 1;
      try {
        deps.onStep(numbered);
      } catch {
        // Measurement never affects the flow it measures.
      }
    },
  };
}

/** Where a step sits: its outer index and, inside a repeat body, the
 * iteration and the position in the body. */
interface StepAt {
  step: number;
  iteration: number | null;
  inner: number | null;
}

const topLevel = (step: number): StepAt => ({ step, iteration: null, inner: null });

/** The record of a step that ran: `ok`, or `error` with its class; a find
 * step's resolution record rides on it when its text scan made one. */
function ranRecord(
  at: StepAt,
  kind: StepKind,
  durationMs: number,
  errorClass: ErrorClass | null,
  resolution?: ResolutionRecord,
): Omit<StepRecord, 'seq'> {
  return {
    ...at,
    kind,
    outcome: errorClass === null ? 'ok' : 'error',
    stopped_by: null,
    error_class: errorClass,
    duration_ms: Math.max(0, Math.round(durationMs)),
    ...(resolution === undefined ? {} : { resolution }),
  };
}

/** One `not-run` record per step of `list` from `from` on: a stop
 * (`stoppedBy`) or a fail-fast skip (null). Malformed entries get none. */
function emitNotRun(
  emitter: StepEmitter,
  list: readonly unknown[],
  from: number,
  at: (index: number) => StepAt,
  stoppedBy: StepStop | null,
): void {
  if (!emitter.active) return;
  for (let k = from; k < list.length; k++) {
    const kind = stepKind(list[k]);
    if (kind === null) continue;
    emitter.emit({
      ...at(k),
      kind,
      outcome: 'not-run',
      stopped_by: stoppedBy,
      error_class: null,
      duration_ms: null,
    });
  }
}

/** The run clock, read only when a sink listens. */
function stamp(emitter: StepEmitter, deps: FlowDeps): number {
  return emitter.active ? deps.clock.now() : 0;
}

/** Execute ONE non-repeat step against `state`, which it mutates. */
async function executeLeafStep(
  kind: LeafStepKind,
  stepRecord: Record<StepKind, unknown>,
  state: LeafState,
  deps: FlowDeps,
): Promise<LeafOutcome> {
  const raceHint = (): string =>
    state.lastSettleReason === 'context-destroyed' ? NAVIGATION_RACE_HINT : '';

  if (kind === 'find') {
    const params = stepRecord.find as FindStepParams;
    const outcome = await deps.performFind(params);
    if (!outcome.ok) return { ok: false, error: outcome.error + raceHint() };
    const r = outcome.result;
    const resolution = outcome.resolution === undefined ? {} : { resolution: outcome.resolution };
    if (!r.matched) {
      const reason = r.reason ?? 'not-found';
      if (reason === 'multiple-matches') {
        const candidates = matchCandidates(r.candidates);
        const leftOut = candidatesLeftOut(r.truncated);
        return {
          ok: false,
          error: `${multipleMatchesError(candidates.length, leftOut)}${notWalkedSuffix(r)}${raceHint()}`,
          errorClass: errorClassOfReason(reason),
          step: {
            found: {
              count: candidates.length + leftOut,
              candidates,
              ...(leftOut > 0 ? { more: leftOut } : {}),
            },
          },
          ...resolution,
        };
      }
      const nearMisses = nearMissCandidates(r.near_misses);
      return {
        ok: false,
        // The role-exclusion message quotes the closest element's text: it
        // goes to `failure.found.note`, never to `error`.
        error: `find: ${reason}${notWalkedSuffix(r)}${raceHint()}`,
        errorClass: errorClassOfReason(reason),
        step: {
          found: {
            ...(reason === 'not-found' ? { count: 0 } : {}),
            ...(nearMisses.length > 0 ? { candidates: nearMisses } : {}),
            ...(typeof r.error === 'string' && r.error.length > 0 ? { note: r.error } : {}),
          },
        },
        ...resolution,
      };
    }
    if (r.ambiguous) {
      return {
        ok: false,
        error: `find: the matched element's selector is ambiguous across shadow roots/iframes (see failure.found.candidates) — refine text/role for a unique match`,
        errorClass: 'multiple-matches',
        step: {
          found: {
            count: 1,
            candidates: [
              {
                selector: r.selector ?? '',
                ...(r.ref === undefined ? {} : { ref: r.ref }),
                text: r.text ?? '',
                ...(r.tag === undefined ? {} : { tag: r.tag }),
              },
            ],
          },
        },
        ...resolution,
      };
    }
    state.implicitTarget = r.selector;
    state.lastSettleReason = undefined;
    return { ok: true, entry: { selector: r.selector }, ...resolution };
  }

  if (kind === 'wait_for') {
    const params = stepRecord.wait_for as WaitForStepParams;
    const outcome = await deps.performWaitFor(params);
    if (!outcome.ok) return { ok: false, error: outcome.error + raceHint() };
    if (!outcome.result.matched) {
      if (outcome.result.reason === 'cancelled') {
        return { ok: false, error: 'wait_for: cancelled', cancelled: true };
      }
      // No race hint here: a wait_for step IS the recommended remedy for
      // a navigation race — a plain timeout is a genuine non-match.
      return {
        ok: false,
        error:
          `wait_for: condition not met within timeout (${outcome.result.elapsed_ms}ms, ${outcome.result.checks} checks)` +
          (outcome.result.ref_gone ? ` — ${outcome.result.ref_gone}` : ''),
        errorClass: errorClassOfReason(outcome.result.reason ?? 'timeout'),
        step: {
          found: {
            elapsed_ms: outcome.result.elapsed_ms,
            ...(outcome.result.ref_gone ? { note: outcome.result.ref_gone } : {}),
          },
        },
      };
    }
    state.lastSettleReason = undefined;
    return { ok: true, entry: { ok: true } };
  }

  if (kind === 'drag') {
    const params = stepRecord.drag as DragStepParams;
    // No resolveTarget here ON PURPOSE: a drag names BOTH endpoints
    // explicitly (selector or coords), so there is no single `selector`
    // slot the implicit target could unambiguously fill — a pending
    // implicit target survives this step untouched for a later
    // click/type/press, exactly like it survives a wait_for.
    const outcome = await deps.performDrag(params);
    if (!outcome.ok) return { ok: false, error: outcome.error + raceHint() };
    // A successful drag resolved both endpoints via an in-page probe,
    // which proves the document is reachable again after any earlier
    // navigation — clear the race hint like find/wait_for do. (Drag has
    // no settle phase, so there is no settle reason to carry instead.)
    state.lastSettleReason = undefined;
    return { ok: true, entry: compactActionResult(outcome.result) };
  }

  if (kind === 'read_list') {
    const params = stepRecord.read_list as ReadListStepParams;
    // Neither consumes nor sets the implicit target: a read names its own
    // rows, and a pending target survives it for a later click/type/press.
    if (deps.performReadList === undefined) {
      return {
        ok: false,
        error: 'read_list: this browser-link transport does not run read_list steps',
        step: { validation: true },
      };
    }
    const outcome = await deps.performReadList(params);
    if (!outcome.ok && outcome.cancelled === true) {
      // Stopped during a min_rows wait: the flow reports the stop, as for a
      // wait_for cut short.
      return { ok: false, error: 'read_list: cancelled', cancelled: true };
    }
    if (!outcome.ok) {
      return {
        ok: false,
        error: `read_list: ${outcome.error}${raceHint()}`,
        errorClass: outcome.errorClass,
        ...(outcome.found === undefined ? {} : { step: { found: outcome.found } }),
      };
    }
    // The read reached the page: like find and wait_for, it proves the
    // document is reachable again.
    state.lastSettleReason = undefined;
    const charge = capFlowRead(
      outcome.result,
      MAX_FLOW_READ_BYTES - state.run.readBytes,
      state.run.readHinted,
    );
    if (charge.spent) return { ok: false, error: FLOW_READ_SPENT_ERROR, errorClass: 'other' };
    state.run.readBytes += charge.bytes;
    if (charge.hinted) state.run.readHinted = true;
    return { ok: true, entry: { ok: true, read: charge.read } };
  }

  if (kind === 'sleep') {
    const params = stepRecord.sleep as SleepStepParams | undefined;
    const ms = params?.ms;
    // Re-validated here even though the server already checked: this
    // module is reachable from a directly-wired caller that never went
    // through `validateFlowSteps` (see the runFlow doc comment).
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > MAX_FLOW_SLEEP_MS) {
      return {
        ok: false,
        error: `sleep: ms must be an integer between 1 and ${MAX_FLOW_SLEEP_MS}`,
        step: { validation: true },
      };
    }
    // `pause` bounds the timer (and cuts it to the time left before the
    // flow deadline), so a long sleep can never outlive the bridge.
    const sleptMs = await pause(ms, deps);
    // Deliberately does NOT clear `lastSettleReason`: find/wait_for/drag
    // clear it because each one probes the document and thereby PROVES
    // it is reachable again. A sleep proves nothing — it just waits — so
    // a pending navigation-race hint stays armed for the next failure.
    // The implicit target likewise survives untouched, exactly as it
    // survives a wait_for or a drag.
    return { ok: true, entry: { slept_ms: sleptMs } };
  }

  if (kind === 'click') {
    const params = stepRecord.click as ClickStepParams;
    const target = resolveTarget('click', params, state.implicitTarget);
    if (!target.ok) return { ok: false, error: target.error, step: { validation: true } };
    if (target.consumed) state.implicitTarget = undefined;
    if (target.selector === undefined && target.ref === undefined) {
      return {
        ok: false,
        error: 'click: no selector provided and no implicit target from a preceding find',
        step: { validation: true },
      };
    }
    const outcome = await deps.performClick({
      force: params.force,
      settle_ms: params.settle_ms,
      settle_timeout_ms: params.settle_timeout_ms,
      expect: params.expect,
      selector: target.selector,
      ...refParam(target.ref),
    });
    if (!outcome.ok) return actionStepFailure(outcome, raceHint());
    state.lastSettleReason = outcome.result.settle?.reason;
    return { ok: true, entry: compactActionResult(outcome.result) };
  }

  if (kind === 'type') {
    const params = stepRecord.type as TypeStepParams;
    const target = resolveTarget('type', params, state.implicitTarget);
    if (!target.ok) return { ok: false, error: target.error, step: { validation: true } };
    if (target.consumed) state.implicitTarget = undefined;
    const outcome = await deps.performType({
      text: params.text,
      clear: params.clear,
      settle_ms: params.settle_ms,
      settle_timeout_ms: params.settle_timeout_ms,
      expect: params.expect,
      selector: target.selector,
      ...refParam(target.ref),
    });
    if (!outcome.ok) return actionStepFailure(outcome, raceHint());
    state.lastSettleReason = outcome.result.settle?.reason;
    return { ok: true, entry: compactActionResult(outcome.result) };
  }

  // press — the only kind left after the checks above.
  const params = stepRecord.press as PressStepParams;
  const target = resolveTarget('press', params, state.implicitTarget);
  if (!target.ok) return { ok: false, error: target.error, step: { validation: true } };
  if (target.consumed) state.implicitTarget = undefined;
  const outcome = await deps.performPress({
    key: params.key,
    modifiers: params.modifiers,
    settle_ms: params.settle_ms,
    settle_timeout_ms: params.settle_timeout_ms,
    expect: params.expect,
    selector: target.selector,
    ...refParam(target.ref),
  });
  if (!outcome.ok) return actionStepFailure(outcome, raceHint());
  state.lastSettleReason = outcome.result.settle?.reason;
  return { ok: true, entry: compactActionResult(outcome.result) };
}

/** A failed click / type / press: its error, and what it observed — a
 * failed expect, a click's blocker or landing, or no target at all (count 0). */
function actionStepFailure(
  outcome: { ok: false; error: string; detail?: ActionFailureDetail },
  hint: string,
): LeafOutcome {
  const detail = outcome.detail;
  let found: FlowFailureFound | undefined;
  if (detail?.expect !== undefined) found = expectFound(detail.expect);
  else if (detail?.note !== undefined) found = { note: detail.note };
  else if (errorClassOf(outcome.error) === 'not-found') found = { count: 0 };
  return {
    ok: false,
    error: outcome.error + hint,
    ...(found === undefined ? {} : { step: { found } }),
  };
}

/** The outcome of a step a dialog stopped. */
function dialogOutcome(dialog: FlowDialog, when: 'during' | 'before'): LeafOutcome {
  return { ok: false, error: dialogStepError(dialog, when), errorClass: 'dialog', dialog };
}

/**
 * `executeLeafStep` under the dialog watch: a dialog
 * already open is a failure before anything is dispatched; one that opens
 * while the step runs ends it at once (whatever is still in flight settles
 * on its own once the dialog is answered, unobserved); one open when the
 * step ended, ok or not, turns its outcome into that failure (a click that
 * opened a confirm answers ok, saying so). A step cut short by a cancel
 * stays a cancel. Without a watch this is `executeLeafStep`.
 */
async function executeWatchedLeafStep(
  kind: LeafStepKind,
  stepRecord: Record<StepKind, unknown>,
  state: LeafState,
  deps: FlowDeps,
): Promise<LeafOutcome> {
  if (deps.openDialog === undefined) return executeLeafStep(kind, stepRecord, state, deps);
  const before = openDialogOf(deps);
  if (before !== undefined) return dialogOutcome(before, 'before');
  const watched = await watchDialog(executeLeafStep(kind, stepRecord, state, deps), deps);
  if ('dialog' in watched) return dialogOutcome(watched.dialog, 'during');
  const outcome = watched.done;
  if (!outcome.ok && outcome.cancelled === true) return outcome;
  const after = openDialogOf(deps);
  return after === undefined ? outcome : dialogOutcome(after, 'during');
}

/** A `repeat`'s params after shape validation, with defaults resolved. */
interface NormalizedRepeat {
  steps: readonly FlowStep[];
  maxIterations: number;
  whileFound: string | undefined;
  delayMs: number;
}

/** Validate a raw `repeat` body. Shared by the executor and the dry-run
 * planner so a flow can never be projected under looser rules than it
 * would actually run under. */
function normalizeRepeat(
  raw: unknown,
): { ok: true; value: NormalizedRepeat } | { ok: false; error: string } {
  const params = raw as RepeatStepParams | undefined;
  const innerSteps = params?.steps;
  if (!Array.isArray(innerSteps) || innerSteps.length === 0) {
    return { ok: false, error: 'repeat: steps must be a non-empty array' };
  }
  const maxIterations = params?.max_iterations;
  if (
    typeof maxIterations !== 'number' ||
    !Number.isInteger(maxIterations) ||
    maxIterations < 1 ||
    maxIterations > MAX_FLOW_REPEAT_ITERATIONS
  ) {
    return {
      ok: false,
      error: `repeat: max_iterations is required and must be an integer between 1 and ${MAX_FLOW_REPEAT_ITERATIONS}`,
    };
  }
  const whileFound = params?.while_found;
  if (whileFound !== undefined && (typeof whileFound !== 'string' || whileFound.length === 0)) {
    return { ok: false, error: 'repeat: while_found must be a non-empty string' };
  }
  const delayRaw = params?.delay_ms;
  if (
    delayRaw !== undefined &&
    (typeof delayRaw !== 'number' ||
      !Number.isInteger(delayRaw) ||
      delayRaw < 0 ||
      delayRaw > MAX_FLOW_REPEAT_DELAY_MS)
  ) {
    return {
      ok: false,
      error: `repeat: delay_ms must be an integer between 0 and ${MAX_FLOW_REPEAT_DELAY_MS}`,
    };
  }
  for (let j = 0; j < innerSteps.length; j++) {
    const innerKind = stepKind(innerSteps[j]);
    if (!innerKind) {
      return {
        ok: false,
        error: `repeat: step ${j}: each step must be exactly one of find | click | type | press | wait_for | drag | sleep | read_list`,
      };
    }
    if (innerKind === 'repeat') {
      return {
        ok: false,
        error: 'repeat: steps may not contain another repeat — nesting is not supported',
      };
    }
  }
  return {
    ok: true,
    value: {
      steps: innerSteps,
      maxIterations,
      whileFound,
      // Bounded with Math.min for the same reason `sleep` is: the guard
      // above already rejected anything larger, so this cannot silently
      // clamp — it makes the timer's ceiling provable from the call site.
      delayMs: Math.min(delayRaw ?? 0, MAX_FLOW_REPEAT_DELAY_MS),
    },
  };
}

/**
 * One-shot presence test for `while_found`.
 *
 * Deliberately reuses the existing `performWaitFor` seam instead of adding
 * a new `FlowDeps` method: `timeout_ms: 0` makes its poll loop run exactly
 * ONE check and return (it evaluates the condition BEFORE testing the
 * deadline), so this is a single in-page probe with no new wiring and
 * identical behaviour on both transports. `condition: 'visible'` matches
 * what `browser.find` considers a real element, so a row that is merely
 * hidden ends the loop just as a removed one does.
 */
async function whileFoundStillMatches(
  selector: string,
  deps: FlowDeps,
): Promise<{ ok: true; matched: boolean; cancelled?: true } | { ok: false; error: string }> {
  const outcome = await deps.performWaitFor({ selector, condition: 'visible', timeout_ms: 0 });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  // A cancellation that lands DURING the probe comes back as a non-match.
  // Distinguishing it matters: reporting `stopped_by: 'condition'` would
  // claim the page had drained when in fact the human hit Stop.
  if (!outcome.result.matched && outcome.result.reason === 'cancelled') {
    return { ok: true, matched: false, cancelled: true };
  }
  return { ok: true, matched: outcome.result.matched };
}

/** Run one `repeat` step to completion.
 *
 * `position` is the enclosing step's place in the top-level sequence,
 * carried in only so the per-iteration `onProgress` calls can report
 * "step 2/5 · iteration 12/50" instead of losing the outer coordinate. */
async function executeRepeatStep(
  raw: unknown,
  deps: FlowDeps,
  position: { step: number; steps: number },
  emitter: StepEmitter,
  run: RunState,
): Promise<LeafOutcome> {
  // `position.step` is 1-based for display; records use the 0-based index.
  const outer = position.step - 1;
  const normalized = normalizeRepeat(raw);
  if (!normalized.ok) return { ok: false, error: normalized.error, step: { validation: true } };
  const { steps: innerSteps, maxIterations, whileFound, delayMs } = normalized.value;

  // Local, explicitly range-checked copy of the pause. `normalizeRepeat`
  // already rejected anything outside 0..MAX, so the `else` is
  // unreachable in practice — but the timer's ceiling has to be provable
  // from an upper-bound COMPARISON inside this function. A `Math.min` is
  // not enough here: the value reaches us through a property of the
  // normalized object, and static analysis (CodeQL
  // `js/resource-exhaustion`) does not carry the sanitizer across that
  // hop. An unbounded user-controlled timer duration stays impossible by
  // shape rather than by argument.
  let iterationDelayMs = 0;
  if (Number.isInteger(delayMs) && delayMs > 0 && delayMs <= MAX_FLOW_REPEAT_DELAY_MS) {
    iterationDelayMs = delayMs;
  }

  const iterations: unknown[][] = [];
  let stoppedBy: RepeatStepResult['stopped_by'] = 'max_iterations';
  /** Inner results of an iteration that a cancellation cut short. Kept
   * separate from `iterations` — see `RepeatStepResult.partial_iteration`. */
  let partialIteration: unknown[] | undefined;

  for (let iter = 0; iter < maxIterations; iter++) {
    // Checked BEFORE the while_found probe, so a cancelled repeat does not
    // even spend a round trip discovering whether it should have run again.
    const iterationHalt = haltReason(deps);
    if (iterationHalt !== null) {
      stoppedBy = iterationHalt;
      break;
    }
    deps.onProgress?.({ ...position, iteration: iter + 1, iterations: maxIterations });

    if (whileFound !== undefined) {
      // The probe reads the page, which a dialog pauses: the dialog stops
      // the repeat before it, or while it waits.
      const before = openDialogOf(deps);
      if (before !== undefined) return dialogOutcome(before, 'before');
      const watchedProbe = await watchDialog(whileFoundStillMatches(whileFound, deps), deps);
      if ('dialog' in watchedProbe) return dialogOutcome(watchedProbe.dialog, 'during');
      const probe = watchedProbe.done;
      if (!probe.ok) {
        return { ok: false, error: `repeat: while_found probe failed — ${probe.error}` };
      }
      if (probe.cancelled === true) {
        stoppedBy = haltReason(deps) ?? 'cancelled';
        break;
      }
      if (!probe.matched) {
        stoppedBy = 'condition';
        break;
      }
    }

    // Fresh state per iteration: iteration N can never act on whatever
    // iteration N-1's `find` happened to resolve.
    const state: LeafState = { implicitTarget: undefined, lastSettleReason: undefined, run };
    const entries: unknown[] = [];
    const innerAt = (k: number): StepAt => ({ step: outer, iteration: iter, inner: k });

    for (let j = 0; j < innerSteps.length; j++) {
      // Re-checked per INNER step, not just per iteration: one iteration
      // can hold a 30s wait_for or a 30s sleep, so an iteration-only check
      // would quietly turn the advertised "worst case one step" bound into
      // "worst case one whole iteration".
      const stepHalt = haltReason(deps);
      if (stepHalt !== null) {
        stoppedBy = stepHalt;
        partialIteration = entries;
        emitNotRun(emitter, innerSteps, j, innerAt, stepHalt);
        break;
      }
      const innerRaw: unknown = innerSteps[j];
      // Re-derived per iteration rather than trusted from normalizeRepeat:
      // same defense-in-depth every other step shape gets.
      const innerKind = stepKind(innerRaw);
      if (innerKind === null || innerKind === 'repeat') {
        return {
          ok: false,
          error: `repeat: iteration ${iter}, step ${j}: invalid step shape`,
          step: { validation: true },
        };
      }
      const startedAt = stamp(emitter, deps);
      const outcome = await executeWatchedLeafStep(
        innerKind,
        innerRaw as Record<StepKind, unknown>,
        state,
        deps,
      );
      if (!outcome.ok) {
        // A step cut short mid-flight by the cancel flag is not a failure
        // of that step — stop the loop the same way an iteration-boundary
        // cancellation does, keeping whatever this iteration completed.
        if (outcome.cancelled === true) {
          const stop = haltReason(deps) ?? 'cancelled';
          stoppedBy = stop;
          partialIteration = entries;
          emitNotRun(emitter, innerSteps, j, innerAt, stop);
          break;
        }
        const errorClass = outcome.errorClass ?? errorClassOf(outcome.error);
        emitter.emit(
          ranRecord(
            innerAt(j),
            innerKind,
            stamp(emitter, deps) - startedAt,
            errorClass,
            outcome.resolution,
          ),
        );
        emitNotRun(emitter, innerSteps, j + 1, innerAt, null);
        return {
          ok: false,
          error: `repeat: iteration ${iter}, step ${j} (${innerKind}) failed — ${outcome.error}`,
          errorClass,
          ...(outcome.dialog === undefined ? {} : { dialog: outcome.dialog }),
          step: {
            ...outcome.step,
            inner: {
              kind: innerKind,
              raw: paramsOf(innerRaw, innerKind),
              iteration: iter,
              inner: j,
            },
          },
        };
      }
      emitter.emit(
        ranRecord(
          innerAt(j),
          innerKind,
          stamp(emitter, deps) - startedAt,
          null,
          outcome.resolution,
        ),
      );
      entries.push(outcome.entry);
    }
    if (stoppedBy === 'cancelled' || stoppedBy === 'timeout') break;

    iterations.push(entries);

    if (iterationDelayMs > 0) await pause(iterationDelayMs, deps);
  }

  const entry: RepeatStepResult = {
    iterations_completed: iterations.length,
    stopped_by: stoppedBy,
    iterations,
    // Only when a cancellation actually interrupted an iteration mid-way;
    // an empty array would still be noise, so it is omitted too.
    ...(partialIteration !== undefined && partialIteration.length > 0
      ? { partial_iteration: partialIteration }
      : {}),
  };
  return {
    ok: true,
    entry,
    ...(stoppedBy === 'cancelled' || stoppedBy === 'timeout' ? { cancelled: true as const } : {}),
  };
}

/** Total step count INCLUDING a repeat's inner steps. A 20-step ceiling
 * that only counted the outer array would let a single repeat smuggle in
 * an arbitrarily long body. */
function countTotalSteps(steps: readonly FlowStep[]): number {
  let total = 0;
  // Walked as `unknown`, not as FlowStep: the array is typed for
  // ergonomic test-writing but arrives as untrusted JSON cast at the wire
  // boundary, so an entry can genuinely be null or a primitive. Narrowing
  // from `unknown` keeps those guards meaningful instead of letting the
  // declared type talk the compiler out of them.
  for (const step of steps as readonly unknown[]) {
    total++;
    if (typeof step === 'object' && step !== null && 'repeat' in step) {
      const inner = (step as { repeat?: { steps?: unknown } }).repeat?.steps;
      if (Array.isArray(inner)) total += inner.length;
    }
  }
  return total;
}

export interface RunFlowOptions {
  /** Validate and PROJECT the flow without dispatching a single input
   * event, navigation or pause. Answers the one question that matters
   * before an irreversible bulk run — "I am about to do this up to N
   * times; would it even start?" — and is the reason `repeat` and this
   * flag shipped together. */
  dryRun?: boolean;
  /** `on_failure`: build the recovery snapshot on a failure (`snapshot`,
   * except for a dialog, whose paused page would not answer) or never
   * (`none`). Absent: the per-kind default, `snapshotByDefault`. */
  onFailure?: OnFailure;
}

/**
 * Project a flow without executing it. Reads are allowed (a `while_found`
 * probe is a read); nothing is ever dispatched.
 */
async function planFlow(
  steps: readonly FlowStep[],
  deps: FlowDeps,
  onFailure: OnFailure | undefined,
): Promise<FlowResult> {
  const results: unknown[] = [];
  for (let i = 0; i < steps.length; i++) {
    const raw: unknown = steps[i];
    const kind = stepKind(raw);
    if (!kind) {
      return validationFailure(
        deps,
        onFailure,
        i,
        'unknown',
        'flow: each step must be exactly one of find | click | type | press | wait_for | drag | sleep | read_list | repeat',
        results.length,
      );
    }
    if (kind !== 'repeat') {
      results.push({ step: kind });
      continue;
    }
    const stepRecord = raw as Record<StepKind, unknown>;
    const normalized = normalizeRepeat(stepRecord.repeat);
    if (!normalized.ok) {
      return validationFailure(deps, onFailure, i, kind, normalized.error, results.length);
    }
    const { maxIterations, whileFound, delayMs } = normalized.value;
    let wouldStart = true;
    if (whileFound !== undefined) {
      const probe = await whileFoundStillMatches(whileFound, deps);
      if (!probe.ok) {
        const error = `repeat: while_found probe failed — ${probe.error}`;
        return flowFailure(deps, onFailure, {
          index: i,
          kind,
          raw: stepRecord.repeat,
          error,
          errorClass: errorClassOf(error),
          stepsCompleted: results.length,
        });
      }
      wouldStart = probe.matched;
    }
    results.push({
      step: 'repeat',
      max_iterations: maxIterations,
      inner_steps: normalized.value.steps.length,
      delay_ms: delayMs,
      ...(whileFound === undefined ? {} : { while_found: whileFound }),
      would_start: wouldStart,
    });
  }
  return { ok: true, steps_completed: 0, results, dry_run: true };
}

/**
 * Run a declarative sequence of steps strictly in order, stopping at the
 * first failure. See the module doc comment for the implicit-target and
 * result-shaping rules.
 *
 * `steps` is typed as `FlowStep[]` for ergonomic test-writing, but every
 * element is re-validated at runtime via `stepKind()` before use — the
 * array may originate from an untrusted JSON payload cast at the wire
 * boundary in core's `tools/flow.ts` (both transports),
 * and a malformed entry must fail the flow cleanly rather than throw.
 *
 * With `options.dryRun`, the flow is validated and projected instead:
 * nothing is dispatched, and each entry describes what WOULD run. A dry
 * run ignores `deps.shouldCancel` — there is nothing to stop.
 *
 * With `deps.shouldCancel`, the run can be stopped between steps. It then
 * resolves as a SUCCESS carrying `stopped_by: 'cancelled'` and the results
 * of everything that already ran.
 */
export async function runFlow(
  steps: readonly FlowStep[],
  deps: FlowDeps,
  options: RunFlowOptions = {},
): Promise<FlowResult> {
  const onFailure = options.onFailure;
  if (!Array.isArray(steps) || steps.length === 0) {
    return validationFailure(
      deps,
      onFailure,
      0,
      'none',
      'flow: steps must be a non-empty array',
      0,
    );
  }
  const totalSteps = countTotalSteps(steps);
  if (totalSteps > MAX_FLOW_STEPS) {
    return validationFailure(
      deps,
      onFailure,
      0,
      'none',
      `flow: at most ${MAX_FLOW_STEPS} steps allowed, got ${totalSteps}`,
      0,
    );
  }

  if (options.dryRun === true) return planFlow(steps, deps, onFailure);

  const results: unknown[] = [];
  const state: LeafState = {
    implicitTarget: undefined,
    lastSettleReason: undefined,
    run: { readBytes: 0, readHinted: false },
  };
  const emitter = stepEmitter(deps);

  for (let i = 0; i < steps.length; i++) {
    // Cancellation check #1 of 3 (the others are per repeat iteration and
    // per inner repeat step). Deliberately BEFORE the step-shape check, so
    // a cancelled flow stops rather than failing on a malformed step it
    // was never going to dispatch anyway.
    const halt = haltReason(deps);
    if (halt !== null) {
      emitNotRun(emitter, steps, i, topLevel, halt);
      return { ok: true, stopped_by: halt, steps_completed: results.length, results };
    }
    deps.onProgress?.({ step: i + 1, steps: steps.length });

    const raw: unknown = steps[i];
    const kind = stepKind(raw);
    if (!kind) {
      emitNotRun(emitter, steps, i + 1, topLevel, null);
      return validationFailure(
        deps,
        onFailure,
        i,
        'unknown',
        'flow: each step must be exactly one of find | click | type | press | wait_for | drag | sleep | read_list | repeat',
        results.length,
      );
    }
    const stepRecord = raw as Record<StepKind, unknown>;
    const startedAt = stamp(emitter, deps);

    if (kind === 'repeat') {
      const outcome = await executeRepeatStep(
        stepRecord.repeat,
        deps,
        { step: i + 1, steps: steps.length },
        emitter,
        state.run,
      );
      const durationMs = stamp(emitter, deps) - startedAt;
      if (!outcome.ok) {
        const errorClass = outcome.errorClass ?? errorClassOf(outcome.error);
        emitter.emit(ranRecord(topLevel(i), kind, durationMs, errorClass));
        emitNotRun(emitter, steps, i + 1, topLevel, null);
        return flowFailure(deps, onFailure, {
          index: i,
          kind,
          raw: stepRecord.repeat,
          error: outcome.error,
          errorClass,
          stepsCompleted: results.length,
          ...(outcome.step === undefined ? {} : { step: outcome.step }),
          ...(outcome.dialog === undefined ? {} : { dialog: outcome.dialog }),
        });
      }
      emitter.emit(ranRecord(topLevel(i), kind, durationMs, null));
      // A repeat body runs with its own state and does not leak one out:
      // a pending implicit target from BEFORE the repeat also does not
      // survive it, since the body may have navigated or re-rendered.
      state.implicitTarget = undefined;
      state.lastSettleReason = undefined;
      results.push(outcome.entry);
      // A repeat that stopped because of a cancellation ends the whole
      // flow — its entry is already in `results`, so the iterations it DID
      // complete are reported rather than thrown away.
      if (outcome.cancelled === true) {
        const repeatStop = (outcome.entry as RepeatStepResult).stopped_by;
        const stop = repeatStop === 'timeout' ? 'timeout' : 'cancelled';
        emitNotRun(emitter, steps, i + 1, topLevel, stop);
        return {
          ok: true,
          stopped_by: stop,
          steps_completed: results.length,
          results,
        };
      }
      continue;
    }

    const outcome = await executeWatchedLeafStep(kind, stepRecord, state, deps);
    if (!outcome.ok) {
      // Cut short mid-step by the cancel flag (a `wait_for` poll loop that
      // honoured it): a cancellation, not a step failure — and therefore
      // no recovery snapshot, since nothing went wrong with the page.
      if (outcome.cancelled === true) {
        const stop = haltReason(deps) ?? 'cancelled';
        emitNotRun(emitter, steps, i, topLevel, stop);
        return {
          ok: true,
          stopped_by: stop,
          steps_completed: results.length,
          results,
        };
      }
      const errorClass = outcome.errorClass ?? errorClassOf(outcome.error);
      emitter.emit(
        ranRecord(
          topLevel(i),
          kind,
          stamp(emitter, deps) - startedAt,
          errorClass,
          outcome.resolution,
        ),
      );
      emitNotRun(emitter, steps, i + 1, topLevel, null);
      return flowFailure(deps, onFailure, {
        index: i,
        kind,
        raw: stepRecord[kind],
        error: outcome.error,
        errorClass,
        stepsCompleted: results.length,
        ...(outcome.step === undefined ? {} : { step: outcome.step }),
        ...(outcome.dialog === undefined ? {} : { dialog: outcome.dialog }),
      });
    }
    emitter.emit(
      ranRecord(topLevel(i), kind, stamp(emitter, deps) - startedAt, null, outcome.resolution),
    );
    results.push(outcome.entry);
  }

  return { ok: true, steps_completed: results.length, results };
}
