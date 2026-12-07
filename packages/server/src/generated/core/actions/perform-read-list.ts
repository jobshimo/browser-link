// GENERATED from packages/core/src/actions/perform-read-list.ts. Do not edit.
/**
 * `browser.read`'s structural mode (wire tool `read_list`): the body the
 * standalone tool (`tools/read-list.ts`) and the flow's `read_list` step
 * (`flow/flow-engine.ts`) call. The page is read with
 * `buildReadListJs` through the evaluator; with `min_rows`, it is read again
 * every `READ_LIST_POLL_MS` on `Clock` until `total` reaches it or
 * `timeout_ms` runs out.
 *
 * Failures are action failures whose text never quotes the page: the
 * agent's own selector and field names, the browser's selector syntax
 * message, and counts.
 */
import { buildReadListJs, type ReadListPageFailure } from '../inpage/read-list.js';
import type { Clock } from '../ports/clock.js';
import type { Evaluator } from '../ports/page-driver.js';
import {
  notWalkedSuffix,
  refFailureMessage,
  type ReadListFailure,
  type ReadListOutcome,
  type ReadListParams,
  type ReadListResult,
} from '../support/action-results.js';
import { errorClassOf } from '../support/measure.js';

export type {
  ReadListFailure,
  ReadListOutcome,
  ReadListParams,
  ReadListResult,
} from '../support/action-results.js';

export interface ReadListDeps {
  evaluator: Evaluator;
  clock: Clock;
}

export const READ_LIST_POLL_MS = 100;
export const READ_LIST_MAX_WAIT_MS = 30_000;

const NO_RESULT: ReadListFailure = {
  ok: false,
  error: 'the page answered no read result',
  errorClass: 'other',
};

function otherFailure(error: string): ReadListFailure {
  return { ok: false, error, errorClass: 'other' };
}

/** The failure a page answer stands for, or null when `answer` is a read result. */
function pageFailure(answer: unknown, params: ReadListParams): ReadListFailure | null {
  if (typeof answer !== 'object' || answer === null) return NO_RESULT;
  if (!('read_error' in answer)) return null;
  const failure = answer as ReadListPageFailure;
  switch (failure.read_error) {
    case 'invalid-selector':
      if (failure.field === null) {
        return otherFailure(`rows is not a valid selector: ${failure.message}`);
      }
      if (failure.field === 'within_selector') {
        return otherFailure(`within_selector is not a valid selector: ${failure.message}`);
      }
      return otherFailure(
        `field "${failure.field}": selector is not a valid selector: ${failure.message}`,
      );
    case 'within-not-found':
      return {
        ok: false,
        error: `within_selector matched nothing${notWalkedSuffix(answer)}`,
        errorClass: 'not-found',
        found: { count: 0 },
      };
    case 'ref': {
      const error =
        refFailureMessage(failure, params.within_ref ?? failure.ref) ??
        `within_ref ${failure.ref} could not be resolved`;
      return { ok: false, error, errorClass: errorClassOf(error) };
    }
  }
  return NO_RESULT;
}

export async function performReadList(
  { evaluator, clock }: ReadListDeps,
  params: ReadListParams,
  /** The stop flag of the flow this read is a step of (cancel or deadline),
   * checked after every poll pause as a wait_for checks it, so a stop never
   * waits out a 30 s `min_rows` wait. Absent for the standalone read. */
  shouldStop?: () => boolean,
): Promise<ReadListOutcome> {
  const minRows =
    typeof params.min_rows === 'number' && Number.isInteger(params.min_rows) && params.min_rows > 0
      ? params.min_rows
      : 0;
  const requested =
    typeof params.timeout_ms === 'number' && params.timeout_ms > 0 ? params.timeout_ms : 0;
  const timeoutMs = Math.min(requested, READ_LIST_MAX_WAIT_MS);
  const expression = buildReadListJs(params);
  const deadline = clock.now() + timeoutMs;
  for (;;) {
    const answer = await evaluator.evaluate(expression);
    const failure = pageFailure(answer, params);
    if (failure !== null) return failure;
    const result = answer as ReadListResult;
    if (result.total >= minRows) return { ok: true, result };
    const left = deadline - clock.now();
    if (left <= 0) {
      return {
        ok: false,
        error: `found ${String(result.total)} rows, fewer than min_rows ${String(minRows)} after ${String(timeoutMs)}ms`,
        // A wait that ran out is a timeout, as a wait_for's is; a single read
        // (no timeout_ms) that found too few rows is unmatched.
        errorClass: timeoutMs > 0 ? 'timeout' : 'unmatched',
        found: { count: result.total, elapsed_ms: timeoutMs },
      };
    }
    await clock.sleep(Math.min(READ_LIST_POLL_MS, left));
    if (shouldStop?.() === true) {
      return { ok: false, error: 'cancelled', errorClass: 'other', cancelled: true };
    }
  }
}
