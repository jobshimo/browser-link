// GENERATED from packages/core/src/actions/perform-select.ts. Do not edit.
/**
 * `browser.select`: choose one option of a native
 * `<select>`, the body of the standalone tool (`tools/interaction.ts`) on
 * both transports. Typing into a select (`Input.insertText`) changes
 * nothing, and a click on an `<option>` never selects it, so the option is
 * set in the page the way a user's pick is observed: `selectedIndex`, then
 * `input` and `change` (`buildSelectOptionJs`).
 *
 * Three evaluations: a check that changes nothing (the target is a select,
 * enabled, and has that option, enabled), then, after the settle mark and
 * the `expect` baseline are taken, the apply, which checks again before it
 * sets anything, and after settle the read-back. A target that is not a select, or is disabled, inert or
 * outside an open modal, is refused (what click and type would refuse); a
 * hidden select is set, with `hidden: true`. A refusal never quotes page
 * text: the tag, the option count, and what the agent asked for.
 *
 * The read-back: after settle a third
 * evaluation reads what the select holds once the page's handlers ran. It
 * holds what was asked (exactly one option, same value and label; the index
 * may have moved when the page rebuilt its options): ok, with `watched_ms`.
 * Anything else: a `select-reverted:` failure. Nothing to read back (the
 * select is gone or replaced): ok with `read_back: 'unavailable'`, since
 * the apply did happen.
 *
 * The sensitive-field rule of `type`: the check
 * reads the select's `autocomplete`; a failure after it carries
 * `sensitive_field: true` when the select is sensitive (`actionFailure`).
 */
import {
  actionFailure,
  buildSelectHeldJs,
  buildSelectOptionJs,
  type SelectChoice,
} from '../inpage/builders.js';
import type { Clock } from '../ports/clock.js';
import type { Evaluator, Settler } from '../ports/page-driver.js';
import {
  notWalkedSuffix,
  refFailureMessage,
  selectRefusalMessage,
  selectRevertedMessage,
  type HeldOption,
  type ActionOutcome,
  type SelectRefusal,
  type SelectStepResult,
} from '../support/action-results.js';
import {
  beginExpect,
  resolveExpectParams,
  verifyExpect,
  type ExpectParams,
} from '../support/expect.js';
import { resolveSettleParams } from '../support/settle.js';
import type { RefResolveFailure } from './perform-click.js';

export interface SelectParams {
  selector?: string;
  /** Exclusive with `selector`. */
  ref?: string;
  /** Exactly one of `value`, `label` and `index`. */
  value?: string;
  label?: string;
  index?: number;
  settle_ms?: number;
  settle_timeout_ms?: number;
  expect?: ExpectParams;
}

/** What a select uses: the page's evaluator and settle wait, and the time
 * the expectation probes run on. */
export interface SelectDeps {
  evaluator: Evaluator;
  settler: Settler;
  clock: Clock;
}

/** What `buildSelectOptionJs` answers. */
type SelectAnswer =
  | {
      ok: true;
      value: string;
      label: string;
      index: number;
      hidden?: true;
      multiple?: true;
      reresolved?: true;
      changed?: boolean;
      before?: number[];
      sensitive_field: boolean;
    }
  | ({ ok: false; sensitive_field?: boolean } & SelectRefusal)
  | { ok: false; reason: 'invalid-selector'; error: string }
  | { ok: false; reason: 'not-found'; not_walked?: string }
  | RefResolveFailure;

/** What `buildSelectHeldJs` answers. */
type HeldAnswer =
  | { ok: true; held: HeldOption[]; multiple?: true; sensitive_field: boolean }
  | { ok: false; reason: string };

/** The read-back, or null when there is nothing to read (the select is
 * gone, replaced, or the evaluation failed after the apply). */
async function readBack(
  evaluator: Evaluator,
  at: { selector?: string; ref?: string },
): Promise<HeldOption[] | null> {
  try {
    const answer = await evaluator.evaluate<HeldAnswer>(buildSelectHeldJs(at));
    return answer.ok && Array.isArray(answer.held) ? answer.held : null;
  } catch {
    return null;
  }
}

function sameIndices(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** The choice of the params, or the error text when it is not exactly one. */
function choiceOf(params: SelectParams): SelectChoice | string {
  const given = [params.value, params.label, params.index].filter((v) => v !== undefined);
  if (given.length !== 1) return 'select: give exactly one of value, label or index';
  if (params.value !== undefined) return { by: 'value', value: params.value };
  if (params.label !== undefined) return { by: 'label', label: params.label };
  const index = params.index as number;
  if (!Number.isInteger(index) || index < 0) {
    return 'select: index must be a non-negative integer';
  }
  return { by: 'index', index };
}

/** The error text of a failed check or apply. */
function failureMessage(
  answer: Exclude<SelectAnswer, { ok: true }>,
  params: SelectParams,
  target: string,
): string {
  if (params.ref !== undefined) {
    const refError = refFailureMessage(answer, params.ref);
    if (refError) return refError;
  }
  switch (answer.reason) {
    case 'invalid-selector':
      return `Invalid selector "${String(params.selector)}": ${answer.error}`;
    case 'not-select':
    case 'disabled':
    case 'inert':
    case 'outside-modal':
    case 'no-option':
    case 'option-disabled':
      return selectRefusalMessage(answer, target, params);
    default:
      return `Element not found: ${target}${notWalkedSuffix(answer)}`;
  }
}

export async function performSelect(
  { evaluator, settler, clock }: SelectDeps,
  params: SelectParams,
): Promise<ActionOutcome<SelectStepResult>> {
  let field: { sensitive_field: boolean } | undefined;
  try {
    const { selector, ref } = params;
    const target = ref ?? selector;
    if (target === undefined || (selector !== undefined && ref !== undefined)) {
      return { ok: false, error: 'select: give exactly one of selector or ref' };
    }
    const choice = choiceOf(params);
    if (typeof choice === 'string') return { ok: false, error: choice };
    const at = ref !== undefined ? { ref } : { selector };
    const settle = resolveSettleParams({
      settle_ms: params.settle_ms,
      settle_timeout_ms: params.settle_timeout_ms,
    });
    const expectSpec = resolveExpectParams(params.expect);
    const evaluate = (expression: string): Promise<unknown> => evaluator.evaluate(expression);

    const checked = await evaluator.evaluate<SelectAnswer>(
      buildSelectOptionJs({ ...at, choice, apply: false }),
    );
    if (!checked.ok) {
      return { ok: false, error: failureMessage(checked, params, target) };
    }
    field = { sensitive_field: checked.sensitive_field };
    const mark = await settler.mark(settle);
    const baseline = await beginExpect(evaluate, expectSpec, clock);
    const applied = await evaluator.evaluate<SelectAnswer>(
      buildSelectOptionJs({ ...at, choice, apply: true }),
    );
    if (!applied.ok) {
      return actionFailure(failureMessage(applied, params, target), field);
    }
    const appliedAt = clock.now();
    const settleResult = await settler.settle(settle, mark);
    const watchedMs = Math.max(0, Math.round(clock.now() - appliedAt));
    const held = await readBack(evaluator, at);
    const asked: HeldOption = { value: applied.value, label: applied.label, index: applied.index };
    let index = applied.index;
    let changed = applied.changed === true;
    if (held !== null) {
      const kept =
        held.length === 1 && held[0].value === asked.value && held[0].label === asked.label;
      if (!kept) {
        return actionFailure(
          selectRevertedMessage(target, asked, held, applied.sensitive_field, params),
          field,
        );
      }
      index = held[0].index;
      if (applied.before) {
        changed = !sameIndices(
          applied.before,
          held.map((o) => o.index),
        );
      }
    }
    const verdict = await verifyExpect(evaluate, expectSpec, baseline, settleResult, clock);
    if (!verdict.ok) {
      return { ...actionFailure(verdict.error, field), detail: { expect: verdict.failure } };
    }
    const result: SelectStepResult = {
      ok: true,
      ...(selector !== undefined && ref === undefined ? { selector } : {}),
      ...(ref !== undefined ? { ref } : {}),
      value: applied.value,
      label: applied.label,
      index,
      changed,
      sensitive_field: applied.sensitive_field,
    };
    if (held !== null) result.watched_ms = watchedMs;
    else result.read_back = 'unavailable';
    if (applied.hidden) result.hidden = true;
    if (applied.multiple) result.multiple = true;
    if (applied.reresolved) result.reresolved = true;
    if (settleResult) result.settle = settleResult;
    if (verdict.expect) result.expect = verdict.expect;
    return { ok: true, result };
  } catch (err) {
    return actionFailure(err instanceof Error ? err.message : String(err), field);
  }
}
