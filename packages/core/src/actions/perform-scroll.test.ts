// performScroll on fakes: the order of its page steps, how
// `to` and `within` are read (an edge, a selector or a ref), its refusals,
// and the tool through the registry on both transports.
import { describe, expect, test } from 'vitest';
import { buildScrollJs, type ScrollOpts } from '../inpage/builders.js';
import { createManualClock } from '../ports/contract/index.js';
import type { Settler } from '../ports/page-driver.js';
import { TOOL_REGISTRY } from '../tools/catalog.js';
import { dispatchTool, type Transport } from '../tools/registry.js';
import type { Requirement, ToolDeps } from '../tools/requirement.js';
import { performScroll } from './perform-scroll.js';

const BOTTOM: Omit<ScrollOpts, 'apply'> = { to: 'bottom' };
const check = (opts: Omit<ScrollOpts, 'apply'> = BOTTOM) =>
  buildScrollJs({ ...opts, apply: false });
const apply = (opts: Omit<ScrollOpts, 'apply'> = BOTTOM) => buildScrollJs({ ...opts, apply: true });
const AT_BOTTOM = { ok: true, x: 0, y: 2400, max_x: 0, max_y: 2400, moved: true };
const ONLY_EVALUATOR = new Set<Requirement>(['evaluator', 'settler']);

interface Fake {
  deps: ToolDeps;
  log: string[];
  expressions: string[];
}

/** A page: `answers` per expression (a thrown Error rejects); anything else
 * answers `{ ok: true }`. */
function fake(answers: Record<string, unknown>): Fake {
  const log: string[] = [];
  const expressions: string[] = [];
  const evaluate = <T>(expression: string): Promise<T> => {
    expressions.push(expression);
    if (expression.includes('"apply":false')) log.push('check');
    if (expression.includes('"apply":true')) log.push('apply');
    const answer = Object.hasOwn(answers, expression) ? answers[expression] : { ok: true };
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer as T);
  };
  const settler: Settler = {
    mark: () => {
      log.push('mark');
      return Promise.resolve({ kind: 'none' });
    },
    settle: () => {
      log.push('settle');
      return Promise.resolve(undefined);
    },
  };
  return {
    deps: {
      evaluator: { evaluate },
      keyboard: { key: () => Promise.resolve(), insertText: () => Promise.resolve() },
      pointer: { mouse: () => Promise.resolve() },
      settler,
      clock: createManualClock(),
    },
    log,
    expressions,
  };
}

describe('performScroll', () => {
  test('check, mark, apply, settle; the result is the new position and the extent', async () => {
    const { deps, log } = fake({ [apply()]: AT_BOTTOM });
    expect(await performScroll(deps, { to: 'bottom', settle_ms: 0 })).toEqual({
      ok: true,
      result: AT_BOTTOM,
    });
    expect(log).toEqual(['check', 'mark', 'apply', 'settle']);
  });

  test('to: "top" and "bottom" are edges, a ref-shaped string a ref, anything else a selector', async () => {
    const cases: [string, Omit<ScrollOpts, 'apply'>][] = [
      ['top', { to: 'top' }],
      ['bottom', { to: 'bottom' }],
      ['k3x9ab:e7', { to: { ref: 'k3x9ab:e7' } }],
      ['#far', { to: { selector: '#far' } }],
      ['footer', { to: { selector: 'footer' } }],
    ];
    for (const [to, opts] of cases) {
      const { deps, expressions } = fake({ [apply(opts)]: AT_BOTTOM });
      expect(await performScroll(deps, { to, settle_ms: 0 })).toMatchObject({ ok: true });
      expect(expressions).toEqual([check(opts), apply(opts)]);
    }
  });

  test('by: a missing axis is 0; within: a selector or a ref', async () => {
    const opts: Omit<ScrollOpts, 'apply'> = {
      by: { x: 0, y: 300 },
      within: { selector: '#pane' },
    };
    const { deps, expressions } = fake({ [apply(opts)]: AT_BOTTOM });
    expect(
      await performScroll(deps, { by: { y: 300 }, within: '#pane', settle_ms: 0 }),
    ).toMatchObject({ ok: true });
    expect(expressions).toEqual([check(opts), apply(opts)]);
    const byRef: Omit<ScrollOpts, 'apply'> = { to: 'top', within: { ref: 'k3x9ab:e2' } };
    const second = fake({ [apply(byRef)]: AT_BOTTOM });
    await performScroll(second.deps, { to: 'top', within: 'k3x9ab:e2', settle_ms: 0 });
    expect(second.expressions).toEqual([check(byRef), apply(byRef)]);
  });

  test('a re-found ref is carried as reresolved: true', async () => {
    const opts: Omit<ScrollOpts, 'apply'> = { to: { ref: 'k3x9ab:e7' } };
    const { deps } = fake({ [apply(opts)]: { ...AT_BOTTOM, reresolved: true } });
    expect(await performScroll(deps, { to: 'k3x9ab:e7', settle_ms: 0 })).toEqual({
      ok: true,
      result: { ...AT_BOTTOM, reresolved: true },
    });
  });

  test('exactly one of to or by; a usable to, by and within; nothing reaches the page', async () => {
    const wrong: [Parameters<typeof performScroll>[1], string][] = [
      [{}, 'scroll: give exactly one of to or by'],
      [{ to: 'top', by: { y: 10 } }, 'scroll: give exactly one of to or by'],
      [{ to: '' }, 'scroll: to must be "top", "bottom", a CSS selector or an element ref'],
      [{ by: {} }, 'scroll: by needs a number x or y (pixels; positive goes right or down)'],
      [
        { by: { y: Number.NaN } },
        'scroll: by needs a number x or y (pixels; positive goes right or down)',
      ],
      [{ to: 'top', within: '' }, 'scroll: within must be a CSS selector or an element ref'],
    ];
    for (const [params, error] of wrong) {
      const { deps, log } = fake({});
      expect(await performScroll(deps, params)).toEqual({ ok: false, error });
      expect(log).toEqual([]);
    }
  });

  test('a within that does not scroll: refused at the check, saying why; nothing applied', async () => {
    const within: Omit<ScrollOpts, 'apply'> = { to: 'bottom', within: { selector: '#flat' } };
    const overflow = fake({
      [check(within)]: {
        ok: false,
        reason: 'not-scrollable',
        why: 'overflow',
        overflow: 'visible',
      },
    });
    expect(await performScroll(overflow.deps, { to: 'bottom', within: '#flat' })).toEqual({
      ok: false,
      error:
        'Element #flat is not scrollable (its overflow is visible), so nothing was scrolled: ' +
        'give within the element whose content scrolls (overflow auto or scroll), or leave within out to scroll the page',
    });
    expect(overflow.log).toEqual(['check']);
    const fits = fake({ [check(within)]: { ok: false, reason: 'not-scrollable', why: 'fits' } });
    expect(await performScroll(fits.deps, { to: 'bottom', within: '#flat' })).toEqual({
      ok: false,
      error:
        'Element #flat is not scrollable (its content fits in it), so nothing was scrolled: ' +
        'give within the element whose content scrolls (overflow auto or scroll), or leave within out to scroll the page',
    });
  });

  test('an unknown target names the one asked for: to or within', async () => {
    const toFar: Omit<ScrollOpts, 'apply'> = { to: { selector: '#far' } };
    const missing = fake({ [check(toFar)]: { ok: false, reason: 'not-found', target: 'to' } });
    expect(await performScroll(missing.deps, { to: '#far' })).toEqual({
      ok: false,
      error: 'Element not found: #far',
    });
    const inPane: Omit<ScrollOpts, 'apply'> = { to: 'top', within: { selector: '#pane' } };
    const noPane = fake({
      [check(inPane)]: { ok: false, reason: 'not-found', target: 'within', not_walked: 'cut' },
    });
    expect(await performScroll(noPane.deps, { to: 'top', within: '#pane' })).toEqual({
      ok: false,
      error: 'Element not found: #pane (cut)',
    });
    const bad: Omit<ScrollOpts, 'apply'> = { to: { selector: 'a[' } };
    const invalid = fake({
      [check(bad)]: { ok: false, reason: 'invalid-selector', error: 'not valid', target: 'to' },
    });
    expect(await performScroll(invalid.deps, { to: 'a[' })).toEqual({
      ok: false,
      error: 'Invalid selector "a[": not valid',
    });
    const stale: Omit<ScrollOpts, 'apply'> = { to: { ref: 'k3x9ab:e7' } };
    const gone = fake({
      [check(stale)]: {
        ok: false,
        reason: 'ref-stale',
        ref: 'k3x9ab:e7',
        doc_id: 'k3x9ab',
        target: 'to',
      },
    });
    expect(await performScroll(gone.deps, { to: 'k3x9ab:e7' })).toEqual({
      ok: false,
      error:
        'ref-stale: k3x9ab:e7 not found in document k3x9ab: the element is gone, take a new snapshot',
    });
  });

  test('an element with no box, or one outside the within container, is refused', async () => {
    const gone: Omit<ScrollOpts, 'apply'> = { to: { selector: '#gone' } };
    const noBox = fake({ [check(gone)]: { ok: false, reason: 'no-box' } });
    expect(await performScroll(noBox.deps, { to: '#gone' })).toEqual({
      ok: false,
      error:
        'Element #gone has no visible box, so nothing was scrolled: it is not rendered ' +
        '(display:none, or inside a closed <details>) or visibility-hidden; make it visible first',
    });
    const out: Omit<ScrollOpts, 'apply'> = {
      to: { selector: '#out' },
      within: { selector: '#pane' },
    };
    const outside = fake({ [check(out)]: { ok: false, reason: 'not-inside' } });
    expect(await performScroll(outside.deps, { to: '#out', within: '#pane' })).toEqual({
      ok: false,
      error:
        'Element #out is not inside #pane, so nothing was scrolled: give within the container ' +
        'that holds it, or leave within out to bring it into view wherever it is',
    });
  });

  test('the page throwing is a plain failure', async () => {
    const { deps } = fake({ [check()]: new Error('Execution context was destroyed') });
    expect(await performScroll(deps, { to: 'bottom' })).toEqual({
      ok: false,
      error: 'Execution context was destroyed',
    });
  });
});

describe('scroll through the registry: both transports, evaluator and settler only', () => {
  const transports: Transport[] = ['extension', 'cdp-direct'];
  for (const transport of transports) {
    test(`${transport}: a scroll to the bottom`, async () => {
      const { deps } = fake({ [apply()]: AT_BOTTOM });
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'scroll', {
          to: 'bottom',
          settle_ms: 0,
        }),
      ).toEqual({ ok: true, result: AT_BOTTOM });
    });

    test(`${transport}: by reads only number axes; a non-object by is refused`, async () => {
      const opts: Omit<ScrollOpts, 'apply'> = { by: { x: 0, y: 40 } };
      const { deps } = fake({ [apply(opts)]: AT_BOTTOM });
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'scroll', {
          by: { x: 'far', y: 40 },
          settle_ms: 0,
        }),
      ).toEqual({ ok: true, result: AT_BOTTOM });
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'scroll', { by: 5 }),
      ).toEqual({
        ok: false,
        failure: {
          kind: 'action',
          message: 'scroll: by needs a number x or y (pixels; positive goes right or down)',
        },
      });
    });
  }
});
