// GENERATED from packages/core/src/actions/perform-scroll.ts. Do not edit.
/**
 * `browser.scroll`: move the page, or a container that
 * scrolls, without `evaluate`; the body of the standalone tool
 * (`tools/interaction.ts`) on both transports. Exactly one of `to` (`"top"`,
 * `"bottom"`, or an element to bring into view, by selector or ref) and `by`
 * (`{ x?, y? }` pixels); `within` names the container that scrolls instead of
 * the page.
 *
 * Two evaluations, as select does: a check that moves nothing (the targets
 * resolve, `within` scrolls, an element `to` has a box and sits inside
 * `within`), then, after the settle mark and the `expect` baseline are taken,
 * the scroll, which checks again first. The settle wait after it lets
 * content the page loads on scroll appear. A refusal never quotes page text.
 */
import { buildScrollJs, type ScrollOpts, type TargetOpts } from '../inpage/builders.js';
import type { Clock } from '../ports/clock.js';
import type { Evaluator, Settler } from '../ports/page-driver.js';
import {
  notWalkedSuffix,
  refFailureMessage,
  scrollRefusalMessage,
  type ActionOutcome,
  type ScrollRefusal,
  type ScrollStepResult,
} from '../support/action-results.js';
import {
  beginExpect,
  resolveExpectParams,
  verifyExpect,
  type ExpectParams,
} from '../support/expect.js';
import { resolveSettleParams } from '../support/settle.js';

export interface ScrollParams {
  /** `"top"`, `"bottom"`, a CSS selector or an element ref. Exclusive with
   * `by`. */
  to?: string;
  /** Pixels from the current position; positive goes right / down. */
  by?: { x?: number; y?: number };
  /** A CSS selector or an element ref of the container that scrolls. */
  within?: string;
  settle_ms?: number;
  settle_timeout_ms?: number;
  expect?: ExpectParams;
}

/** What a scroll uses: the page's evaluator and settle wait, and the time
 * the expectation probes run on. */
export interface ScrollDeps {
  evaluator: Evaluator;
  settler: Settler;
  clock: Clock;
}

/** What `buildScrollJs` answers. */
type ScrollAnswer =
  | {
      ok: true;
      x?: number;
      y?: number;
      max_x?: number;
      max_y?: number;
      moved?: boolean;
      reresolved?: true;
    }
  | ({ ok: false } & ScrollRefusal)
  | {
      ok: false;
      reason: 'invalid-selector' | 'not-found' | 'ref-stale' | 'observer-unavailable';
      target: 'to' | 'within';
      error?: string;
      not_walked?: string;
      doc_id?: string;
    };

/** The shape of an observer ref (`<doc_tag>:e<N>`), the one the server
 * checks; a CSS selector of that shape is not valid CSS. */
const REF_PATTERN = /^[a-z0-9]{1,16}:e[0-9]+$/;
const BY_ERROR = 'scroll: by needs a number x or y (pixels; positive goes right or down)';

function targetOf(text: string): TargetOpts {
  return REF_PATTERN.test(text) ? { ref: text } : { selector: text };
}

const isAxis = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The builder's options of the params, or the error text. */
function scrollOptsOf(params: ScrollParams): Omit<ScrollOpts, 'apply'> | string {
  const { to, by, within } = params;
  if ((to === undefined) === (by === undefined)) return 'scroll: give exactly one of to or by';
  if (within !== undefined && within.length === 0) {
    return 'scroll: within must be a CSS selector or an element ref';
  }
  const box = within !== undefined ? { within: targetOf(within) } : {};
  if (to !== undefined) {
    if (to.length === 0) {
      return 'scroll: to must be "top", "bottom", a CSS selector or an element ref';
    }
    return { to: to === 'top' || to === 'bottom' ? to : targetOf(to), ...box };
  }
  const x = by?.x;
  const y = by?.y;
  if (!isAxis(x) && !isAxis(y)) return BY_ERROR;
  if ((x !== undefined && !isAxis(x)) || (y !== undefined && !isAxis(y))) return BY_ERROR;
  return { by: { x: x ?? 0, y: y ?? 0 }, ...box };
}

/** The error text of a failed check or scroll. */
function failureMessage(answer: Exclude<ScrollAnswer, { ok: true }>, params: ScrollParams): string {
  if (
    answer.reason === 'not-scrollable' ||
    answer.reason === 'no-box' ||
    answer.reason === 'not-inside'
  ) {
    return scrollRefusalMessage(answer, params.to, params.within);
  }
  const name = String(answer.target === 'within' ? params.within : params.to);
  const refError = refFailureMessage(answer, name);
  if (refError) return refError;
  if (answer.reason === 'invalid-selector') {
    return `Invalid selector "${name}": ${String(answer.error)}`;
  }
  return `Element not found: ${name}${notWalkedSuffix(answer)}`;
}

export async function performScroll(
  { evaluator, settler, clock }: ScrollDeps,
  params: ScrollParams,
): Promise<ActionOutcome<ScrollStepResult>> {
  try {
    const opts = scrollOptsOf(params);
    if (typeof opts === 'string') return { ok: false, error: opts };
    const settle = resolveSettleParams({
      settle_ms: params.settle_ms,
      settle_timeout_ms: params.settle_timeout_ms,
    });
    const expectSpec = resolveExpectParams(params.expect);
    const evaluate = (expression: string): Promise<unknown> => evaluator.evaluate(expression);

    const checked = await evaluator.evaluate<ScrollAnswer>(
      buildScrollJs({ ...opts, apply: false }),
    );
    if (!checked.ok) return { ok: false, error: failureMessage(checked, params) };
    const mark = await settler.mark(settle);
    const baseline = await beginExpect(evaluate, expectSpec, clock);
    const moved = await evaluator.evaluate<ScrollAnswer>(buildScrollJs({ ...opts, apply: true }));
    if (!moved.ok) return { ok: false, error: failureMessage(moved, params) };
    const settleResult = await settler.settle(settle, mark);
    const verdict = await verifyExpect(evaluate, expectSpec, baseline, settleResult, clock);
    if (!verdict.ok) {
      return { ok: false, error: verdict.error, detail: { expect: verdict.failure } };
    }
    const result: ScrollStepResult = {
      ok: true,
      x: moved.x ?? 0,
      y: moved.y ?? 0,
      max_x: moved.max_x ?? 0,
      max_y: moved.max_y ?? 0,
      moved: moved.moved === true,
    };
    if (moved.reresolved) result.reresolved = true;
    if (settleResult) result.settle = settleResult;
    if (verdict.expect) result.expect = verdict.expect;
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
