import { describe, expect, test, vi } from 'vitest';
import type { Clock } from '../ports/clock.js';
import { HIT_CHECK_FRAME_NOTE } from '../inpage/builders.js';
import {
  MAX_FLOW_DIALOG_MESSAGE,
  PROGRAMMATIC_CLICK_NOTE,
  noBoxClickMessage,
  notClickableMessage,
  notWalkedSuffix,
  refFailureMessage,
  retargetedClickMessage,
  runFlow,
  type ActionOutcome,
  type ClickStepResult,
  type DragStepResult,
  type FindStepResult,
  type FlowDeps,
  type FlowStep,
  type PressStepResult,
  type TypeStepResult,
} from './flow-engine.js';

/** The real clock (`Date.now`, `setTimeout`, `setInterval`): the extension
 * and server `systemClock` adapters live outside core, which may not import
 * them, and these sequencing tests run on real time. */
const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

/**
 * Sequencing tests for `runFlow`. Every dependency is a fake — no CDP, no
 * chrome.debugger, no real DOM. This is exactly the point of extracting the
 * step executor into its own module: the fail-fast / implicit-target /
 * result-shaping logic is testable in isolation from the browser.
 */

function makeDeps(overrides: Partial<FlowDeps> = {}): FlowDeps {
  return {
    performFind: vi.fn(async () => ({
      ok: true,
      result: { matched: true, selector: '#default' },
    })) as FlowDeps['performFind'],
    performClick: vi.fn(async () => ({
      ok: true,
      result: { clicked: '#default', tag: 'button' },
    })) as FlowDeps['performClick'],
    performType: vi.fn(async () => ({
      ok: true,
      result: { typed: 5, selector: '#default' },
    })) as FlowDeps['performType'],
    performPress: vi.fn(async () => ({
      ok: true,
      result: { key: 'Enter', modifiers: [] },
    })) as FlowDeps['performPress'],
    performWaitFor: vi.fn(async () => ({
      ok: true,
      result: { matched: true, elapsed_ms: 10, checks: 1 },
    })) as FlowDeps['performWaitFor'],
    performDrag: vi.fn(async () => ({
      ok: true,
      result: okDragResult(),
    })) as FlowDeps['performDrag'],
    buildRecoverySnapshot: vi.fn(async () => ({ title: 'recovered', interactive: [] })),
    clock: systemClock,
    ...overrides,
  };
}

function okDragResult(overrides: Partial<DragStepResult> = {}): DragStepResult {
  return {
    from: { x: 10, y: 20, selector: '#card' },
    to: { x: 300, y: 20, selector: '#slot' },
    duration_ms_actual: 120,
    drag_mode: 'pointer',
    interception_attempted: false,
    intercept_received: false,
    events_fired: [],
    ...overrides,
  };
}

function okFind(result: Partial<FindStepResult>): ActionOutcome<FindStepResult> {
  return { ok: true, result: { matched: true, ...result } };
}

describe('runFlow — happy path', () => {
  test('runs every step in order and returns a compact result per step', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [
        { find: { text: 'Filters', role: 'button' } },
        { click: {} },
        { wait_for: { selector: '[data-testid=picker]', condition: 'visible' } },
        { type: { text: 'lamp' } },
        { press: { key: 'Enter' } },
      ],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.steps_completed).toBe(5);
    expect(result.results).toEqual([
      { selector: '#default' },
      { ok: true },
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
  });

  test('settle object is preserved on action step results, omitted when absent', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({
            ok: true,
            result: { clicked: '#x', tag: 'button', settle: { settled: true, duration_ms: 5 } },
          }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow([{ click: { selector: '#x' } }], deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ ok: true, settle: { settled: true, duration_ms: 5 } }]);
  });

  test('expect is forwarded to click/type/press and its met result survives compaction', async () => {
    const met = { met: true as const, elapsed_ms: 120 };
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: true,
        result: { clicked: '#x', tag: 'a', expect: met },
      })) as FlowDeps['performClick'],
      performType: vi.fn(async () => ({
        ok: true,
        result: { typed: 1, expect: met },
      })) as FlowDeps['performType'],
      performPress: vi.fn(async () => ({
        ok: true,
        result: { key: 'Enter', modifiers: [], expect: met },
      })) as FlowDeps['performPress'],
    });
    const expectation = { url_changed: true, timeout_ms: 500 };
    const result = await runFlow(
      [
        { click: { selector: '#x', expect: expectation } },
        { type: { selector: '#i', text: 'a', expect: expectation } },
        { press: { key: 'Enter', expect: expectation } },
      ],
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([
      { ok: true, expect: met },
      { ok: true, expect: met },
      { ok: true, expect: met },
    ]);
    expect(deps.performClick).toHaveBeenCalledWith(
      expect.objectContaining({ expect: expectation }),
    );
    expect(deps.performType).toHaveBeenCalledWith(expect.objectContaining({ expect: expectation }));
    expect(deps.performPress).toHaveBeenCalledWith(
      expect.objectContaining({ expect: expectation }),
    );
  });

  test('an unmet expectation fails the step fail-fast, with a recovery_snapshot', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: false,
        error: 'expectation not met: url_changed after 3000ms; settle: {"settled":true}',
      })) as FlowDeps['performClick'],
    });
    const result = await runFlow(
      [
        { click: { selector: '#next', expect: { url_changed: true } } },
        { click: { selector: '#never-reached' } },
      ],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(0);
    expect(result.step_kind).toBe('click');
    expect(result.error).toContain('expectation not met: url_changed after 3000ms');
    expect(result.steps_completed).toBe(0);
    expect(result.recovery_snapshot).toEqual({ title: 'recovered', interactive: [] });
    expect(deps.performClick).toHaveBeenCalledTimes(1);
  });

  test('hit_element on a click result survives compaction, omitted when absent', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({
            ok: true,
            result: { clicked: '#x', tag: 'button', hit_element: 'div.overlay' },
          }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow(
      [{ click: { selector: '#x' } }, { press: { key: 'Enter' } }],
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ ok: true, hit_element: 'div.overlay' }, { ok: true }]);
  });

  test('a force click step on a target with no box says so in its entry', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({
            ok: true,
            result: { clicked: '#x', tag: 'button', programmatic_click: PROGRAMMATIC_CLICK_NOTE },
          }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow([{ click: { selector: '#x', force: true } }], deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ ok: true, programmatic_click: PROGRAMMATIC_CLICK_NOTE }]);
    expect(deps.performClick).toHaveBeenCalledWith(
      expect.objectContaining({ selector: '#x', force: true }),
    );
  });

  test('a click step on an iframe element says its landing was not verified', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({
            ok: true,
            result: {
              clicked: '#frame',
              tag: 'iframe',
              hit_check: 'not_verifiable',
              hit_check_note: HIT_CHECK_FRAME_NOTE,
            },
          }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow([{ click: { selector: '#frame' } }], deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([
      { ok: true, hit_check: 'not_verifiable', hit_check_note: HIT_CHECK_FRAME_NOTE },
    ]);
  });

  test('a click step whose landing was verified carries no hit_check', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({
            ok: true,
            result: { clicked: '#x', tag: 'button' },
          }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow([{ click: { selector: '#x' } }], deps);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ ok: true }]);
  });

  test('a click step on a target with no box fails with the standalone message', async () => {
    const deps = makeDeps({
      performClick: vi.fn(
        async () =>
          ({ ok: false, error: noBoxClickMessage('#x') }) satisfies ActionOutcome<ClickStepResult>,
      ),
    });
    const result = await runFlow([{ click: { selector: '#x' } }], deps);
    expect(result).toMatchObject({
      ok: false,
      failed_step: 0,
      step_kind: 'click',
      error: noBoxClickMessage('#x'),
    });
  });

  test('a forced click step whose own click() cannot do anything fails with the standalone message', async () => {
    for (const why of ['disabled', 'option']) {
      const deps = makeDeps({
        performClick: vi.fn(
          async () =>
            ({
              ok: false,
              error: notClickableMessage('#x', why),
            }) satisfies ActionOutcome<ClickStepResult>,
        ),
      });
      const result = await runFlow([{ click: { selector: '#x', force: true } }], deps);
      expect(result).toMatchObject({
        ok: false,
        failed_step: 0,
        step_kind: 'click',
        error: notClickableMessage('#x', why),
      });
    }
  });

  test('notClickableMessage says nothing was clicked and, for an option, to use browser.select', () => {
    expect(notClickableMessage('#x', 'disabled')).toBe(
      'Element #x is disabled, so its own click() does nothing and nothing was clicked: ' +
        'wait until it is enabled, or find the control that enables it',
    );
    expect(notClickableMessage('#o', 'option')).toBe(
      'Element #o is an <option> (or <optgroup>): clicking an option does nothing ' +
        'and it never selects it, so nothing was clicked; choose it with browser.select on its <select> (by value, label or index)',
    );
  });
});

describe('runFlow — implicit target threading', () => {
  test('find sets the implicit target and a following click that omits selector uses it', async () => {
    const performClick = vi.fn(
      async () =>
        ({
          ok: true,
          result: { clicked: '#filters-btn', tag: 'button' },
        }) satisfies ActionOutcome<ClickStepResult>,
    );
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#filters-btn' })),
      performClick,
    });
    const result = await runFlow([{ find: { text: 'Filters' } }, { click: {} }], deps);
    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenCalledWith(
      expect.objectContaining({ selector: '#filters-btn' }),
    );
  });

  test('find sets the implicit target and a following type that omits selector uses it', async () => {
    const performType = vi.fn(
      async () =>
        ({
          ok: true,
          result: { typed: 5, selector: '#search' },
        }) satisfies ActionOutcome<TypeStepResult>,
    );
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#search' })),
      performType,
    });
    const result = await runFlow([{ find: { text: 'Search' } }, { type: { text: 'lamp' } }], deps);
    expect(result.ok).toBe(true);
    expect(performType).toHaveBeenCalledWith(
      expect.objectContaining({ selector: '#search', text: 'lamp' }),
    );
  });

  test('explicit selector on the following step overrides the implicit target', async () => {
    const performClick = vi.fn(
      async () =>
        ({
          ok: true,
          result: { clicked: '#explicit', tag: 'button' },
        }) satisfies ActionOutcome<ClickStepResult>,
    );
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#implicit' })),
      performClick,
    });
    const result = await runFlow(
      [{ find: { text: 'Filters' } }, { click: { selector: '#explicit' } }],
      deps,
    );
    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenCalledWith(expect.objectContaining({ selector: '#explicit' }));
  });

  test('implicit target is single-use: a second omitting click after the first has none fails', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#target' })),
    });
    const result = await runFlow(
      [{ find: { text: 'Filters' } }, { click: {} }, { click: {} }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(2);
    expect(result.step_kind).toBe('click');
    expect(result.error).toMatch(/no selector provided and no implicit target/);
  });

  test('type and press with no selector and no implicit target act on the current focus (no failure)', async () => {
    const performType = vi.fn(
      async () => ({ ok: true, result: { typed: 5 } }) satisfies ActionOutcome<TypeStepResult>,
    );
    const performPress = vi.fn(
      async () =>
        ({
          ok: true,
          result: { key: 'Enter', modifiers: [] },
        }) satisfies ActionOutcome<PressStepResult>,
    );
    const deps = makeDeps({ performType, performPress });
    const result = await runFlow([{ type: { text: 'lamp' } }, { press: { key: 'Enter' } }], deps);
    expect(result.ok).toBe(true);
    expect(performType).toHaveBeenCalledWith(
      expect.objectContaining({ selector: undefined, text: 'lamp' }),
    );
    expect(performPress).toHaveBeenCalledWith(expect.objectContaining({ selector: undefined }));
  });
});

describe('runFlow — drag steps', () => {
  test('executes via performDrag and compacts the result to { ok, drag_mode }', async () => {
    const performDrag = vi.fn(
      async () =>
        ({
          ok: true,
          result: okDragResult({ drag_mode: 'html5' }),
        }) satisfies ActionOutcome<DragStepResult>,
    );
    const deps = makeDeps({ performDrag });
    const result = await runFlow(
      [{ drag: { from_selector: '#card', to_selector: '#slot' } }],
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ ok: true, drag_mode: 'html5' }]);
    expect(performDrag).toHaveBeenCalledWith({ from_selector: '#card', to_selector: '#slot' });
  });

  test('coordinate endpoints and duration/hold options pass through unchanged', async () => {
    const deps = makeDeps();
    const params = {
      from_x: 10,
      from_y: 20,
      to_x: 300,
      to_y: 40,
      duration_ms: 500,
      hold_before_move_ms: 100,
      hold_before_release_ms: 200,
    };
    const result = await runFlow([{ drag: params }], deps);
    expect(result.ok).toBe(true);
    expect(deps.performDrag).toHaveBeenCalledWith(params);
  });

  test('drag neither consumes nor sets the implicit target', async () => {
    const performClick = vi.fn(
      async () =>
        ({
          ok: true,
          result: { clicked: '#filters-btn', tag: 'button' },
        }) satisfies ActionOutcome<ClickStepResult>,
    );
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#filters-btn' })),
      performClick,
    });
    const result = await runFlow(
      [
        { find: { text: 'Filters' } },
        { drag: { from_selector: '#card', to_selector: '#slot' } },
        { click: {} },
      ],
      deps,
    );
    expect(result.ok).toBe(true);
    // The drag step received EXACTLY its own params — no injected selector —
    // and the find's implicit target survived it for the later click.
    expect(deps.performDrag).toHaveBeenCalledWith({ from_selector: '#card', to_selector: '#slot' });
    expect(performClick).toHaveBeenCalledWith(
      expect.objectContaining({ selector: '#filters-btn' }),
    );
  });

  test('a failing drag stops the flow with step_kind drag and the standalone error string', async () => {
    const deps = makeDeps({
      performDrag: vi.fn(async () => ({
        ok: false,
        error: 'drag: provide from_selector or both from_x and from_y',
      })) as FlowDeps['performDrag'],
    });
    const result = await runFlow(
      [{ drag: { to_selector: '#slot' } }, { press: { key: 'Enter' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(0);
    expect(result.step_kind).toBe('drag');
    expect(result.error).toBe('drag: provide from_selector or both from_x and from_y');
    expect(result.recovery_snapshot).toEqual({ title: 'recovered', interactive: [] });
    expect(deps.performPress).not.toHaveBeenCalled();
  });
});

describe('runFlow — fail-fast', () => {
  test('stops at the first failing step and reports steps_completed before it', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'Element not found: #missing' })),
    });
    const result = await runFlow(
      [
        { find: { text: 'Filters' } },
        { click: { selector: '#missing' } },
        { press: { key: 'Enter' } },
      ],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(1);
    expect(result.step_kind).toBe('click');
    expect(result.error).toBe('Element not found: #missing');
    expect(result.steps_completed).toBe(1);
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('a retargeted click step fails the flow with the shared retargeted message', async () => {
    const message = retargetedClickMessage('div.scroller', '#clipped-btn');
    expect(message).toBe(
      'Click would land on div.scroller, not on #clipped-btn: scroll or expand its container, ' +
        'or target the element that receives clicks; force: true clicks there anyway',
    );
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: message })),
    });
    const result = await runFlow(
      [{ click: { selector: '#clipped-btn' } }, { press: { key: 'Enter' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(0);
    expect(result.step_kind).toBe('click');
    expect(result.error).toBe(message);
    expect(result.steps_completed).toBe(0);
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('failure includes a recovery_snapshot built via buildRecoverySnapshot', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'boom' })),
    });
    const result = await runFlow([{ click: { selector: '#x' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.recovery_snapshot).toEqual({ title: 'recovered', interactive: [] });
    expect(deps.buildRecoverySnapshot).toHaveBeenCalledOnce();
  });

  test('a recovery snapshot failure does not mask the original step error', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'original failure' })),
      buildRecoverySnapshot: vi.fn(async () => {
        throw new Error('tab gone');
      }),
    });
    const result = await runFlow([{ click: { selector: '#x' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe('original failure');
    expect(result.recovery_snapshot).toBeNull();
  });

  test('wait_for that never matches fails the flow (unlike the standalone tool)', async () => {
    const deps = makeDeps({
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 5000, checks: 10, reason: 'timeout' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow(
      [{ wait_for: { selector: '[data-testid=x]', timeout_ms: 5000 } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('wait_for');
    expect(result.error).toMatch(/condition not met within timeout/);
  });

  test('find with reason not-found fails the flow', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: { matched: false, reason: 'not-found' },
      })),
    });
    const result = await runFlow([{ find: { text: 'nope' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('find');
    expect(result.error).toContain('not-found');
  });

  test('find with multiple-matches fails the flow; the candidates are in failure, not in error', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: {
          matched: false,
          reason: 'multiple-matches',
          candidates: [{ selector: '#a', text: 'A', tag: 'button' }],
        },
      })),
    });
    const result = await runFlow([{ find: { text: 'ambiguous text' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(
      'find: multiple-matches — 1 candidates, 1 of them in failure.found.candidates',
    );
    expect(result.failure.found?.candidates).toEqual([
      { selector: '#a', text: 'A', tag: 'button' },
    ]);
  });

  test('a not-found find under a depth cut says part of the page was not walked', async () => {
    const note = 'Part of the page was not walked.';
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: { matched: false, reason: 'not-found', not_walked: note },
      })),
    });
    const result = await runFlow([{ find: { text: 'Deep' } }], deps);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(`find: not-found (${note})`);
    expect(notWalkedSuffix({})).toBe('');
    expect(notWalkedSuffix({ not_walked: note })).toBe(` (${note})`);
  });

  test('a cut multiple-matches find says how many candidates were left out and how to list them', async () => {
    const truncated = {
      candidates: 3,
      next_offset: { candidates: 5 },
      hint: 'More elements match than are listed.',
    };
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: {
          matched: false,
          reason: 'multiple-matches',
          candidates: [{ selector: '#a', text: 'A', tag: 'button' }],
          truncated,
        },
      })),
    });
    const result = await runFlow([{ find: { text: 'Save' } }], deps);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(
      'find: multiple-matches — 4 candidates, 1 of them in failure.found.candidates' +
        '; 3 more left out: list them with browser.find and offset, or narrow the step with exact, role or a longer text',
    );
    expect(result.failure.found).toMatchObject({ count: 4, more: 3 });
  });

  test('ambiguous find (matched but ambiguous:true) fails the flow', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#twin', ambiguous: true })),
    });
    const result = await runFlow([{ find: { text: 'Settings' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('find');
    expect(result.error).toMatch(/ambiguous/);
    expect(result.steps_completed).toBe(0);
  });
});

describe('runFlow — structural validation', () => {
  test('rejects an empty steps array', async () => {
    const deps = makeDeps();
    const result = await runFlow([], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toMatch(/non-empty array/);
  });

  test('rejects more than the step cap', async () => {
    const deps = makeDeps();
    const steps = Array.from({ length: 21 }, () => ({ press: { key: 'Enter' } }) as const);
    const result = await runFlow(steps, deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toMatch(/at most 20 steps/);
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('accepts exactly the step cap', async () => {
    const deps = makeDeps();
    const steps = Array.from({ length: 20 }, () => ({ press: { key: 'Enter' } }) as const);
    const result = await runFlow(steps, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.steps_completed).toBe(20);
  });

  test('rejects a step object with an unrecognized shape', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      // @ts-expect-error — deliberately malformed step for the runtime guard
      [{ navigate: { url: 'https://example.com' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('unknown');
  });

  test('rejects a step object naming more than one kind', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      // @ts-expect-error — deliberately malformed step for the runtime guard
      [{ find: { text: 'Filters' }, click: {} }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('unknown');
  });

  test('rejects a step object carrying extra unrecognized keys next to a valid kind', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      // @ts-expect-error — deliberately malformed step for the runtime guard
      [{ find: { text: 'Filters' }, mystery: 1 }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('unknown');
    expect(deps.performFind).not.toHaveBeenCalled();
  });
});

describe('runFlow — navigation race hint', () => {
  test('appends a page-load-race hint when the previous step settle reported context-destroyed', async () => {
    const performClick = vi
      .fn<FlowDeps['performClick']>()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          clicked: '#nav-link',
          tag: 'a',
          settle: { settled: false, reason: 'context-destroyed' },
        },
      })
      .mockResolvedValueOnce({ ok: false, error: 'Element not found: #next' });
    const deps = makeDeps({ performClick });
    const result = await runFlow(
      [{ click: { selector: '#nav-link' } }, { click: { selector: '#next' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(1);
    expect(result.error).toContain('Element not found: #next');
    expect(result.error).toContain('context-destroyed');
    expect(result.error).toContain('insert a wait_for step');
  });

  test('failed find right after a navigating click also carries the hint', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: true,
        result: {
          clicked: '#nav-link',
          tag: 'a',
          settle: { settled: false, reason: 'context-destroyed' },
        },
      })) as FlowDeps['performClick'],
      performFind: vi.fn(async () => ({
        ok: true,
        result: { matched: false, reason: 'not-found' },
      })) as FlowDeps['performFind'],
    });
    const result = await runFlow(
      [{ click: { selector: '#nav-link' } }, { find: { text: 'Dashboard' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('not-found');
    expect(result.error).toContain('insert a wait_for step');
  });

  test('no hint when the previous step settled normally', async () => {
    const performClick = vi
      .fn<FlowDeps['performClick']>()
      .mockResolvedValueOnce({
        ok: true,
        result: { clicked: '#a', tag: 'button', settle: { settled: true, duration_ms: 5 } },
      })
      .mockResolvedValueOnce({ ok: false, error: 'Element not found: #next' });
    const deps = makeDeps({ performClick });
    const result = await runFlow(
      [{ click: { selector: '#a' } }, { click: { selector: '#next' } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe('Element not found: #next');
    expect(result.error).not.toContain('wait_for');
  });

  test('a successful wait_for between the navigation and the failure clears the hint', async () => {
    const performClick = vi
      .fn<FlowDeps['performClick']>()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          clicked: '#nav-link',
          tag: 'a',
          settle: { settled: false, reason: 'context-destroyed' },
        },
      })
      .mockResolvedValueOnce({ ok: false, error: 'Element not found: #next' });
    const deps = makeDeps({ performClick });
    const result = await runFlow(
      [
        { click: { selector: '#nav-link' } },
        { wait_for: { selector: 'body', condition: 'visible' } },
        { click: { selector: '#next' } },
      ],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    // The page provably loaded (wait_for matched) — the later failure is a
    // genuine miss, not a race, so the hint must not appear.
    expect(result.error).toBe('Element not found: #next');
  });

  test('wait_for timeout right after a navigation does NOT carry the hint (wait_for IS the remedy)', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: true,
        result: {
          clicked: '#nav-link',
          tag: 'a',
          settle: { settled: false, reason: 'context-destroyed' },
        },
      })) as FlowDeps['performClick'],
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 5000, checks: 10, reason: 'timeout' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow(
      [{ click: { selector: '#nav-link' } }, { wait_for: { selector: '#slow', timeout_ms: 5000 } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toMatch(/condition not met within timeout/);
    expect(result.error).not.toContain('insert a wait_for step');
  });
});

describe('runFlow — sleep step', () => {
  test('pauses for the requested time and reports it back', async () => {
    const deps = makeDeps();
    const started = Date.now();
    const result = await runFlow([{ sleep: { ms: 40 } }], deps);
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results).toEqual([{ slept_ms: 40 }]);
    // Timer resolution is coarse; assert the pause really happened without
    // being brittle about the exact millisecond.
    expect(elapsed).toBeGreaterThanOrEqual(30);
  });

  test('names no element, so it neither consumes nor sets the implicit target', async () => {
    // find leaves '#found' pending; the sleep must not eat it, so the
    // selector-less click AFTER the sleep still resolves against it.
    const performClick = vi.fn<FlowDeps['performClick']>().mockResolvedValue({
      ok: true,
      result: { clicked: '#found', tag: 'button' },
    });
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#found' })) as FlowDeps['performFind'],
      performClick,
    });

    const result = await runFlow(
      [{ find: { text: 'Delete' } }, { sleep: { ms: 1 } }, { click: {} }],
      deps,
    );

    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenCalledWith(expect.objectContaining({ selector: '#found' }));
  });

  test('does NOT clear a pending navigation-race hint — a sleep proves nothing', async () => {
    // find/wait_for/drag clear the hint because each probes the document.
    // A sleep just waits, so the hint must still fire on the next failure.
    const performClick = vi
      .fn<FlowDeps['performClick']>()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          clicked: '#nav-link',
          tag: 'a',
          settle: { settled: false, reason: 'context-destroyed' },
        },
      })
      .mockResolvedValueOnce({ ok: false, error: 'Element not found: #next' });
    const deps = makeDeps({ performClick });

    const result = await runFlow(
      [
        { click: { selector: '#nav-link' } },
        { sleep: { ms: 1 } },
        { click: { selector: '#next' } },
      ],
      deps,
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(2);
    expect(result.error).toContain('context-destroyed');
    expect(result.error).toContain('insert a wait_for step');
  });

  test.each([
    ['zero', 0],
    ['negative', -1],
    ['non-integer', 12.5],
    ['over the 30s ceiling', 30_001],
  ])(
    'rejects %s ms without a recovery snapshot and dispatches nothing after it',
    async (_l, ms) => {
      const deps = makeDeps();
      const result = await runFlow([{ sleep: { ms } }, { click: { selector: '#never' } }], deps);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('expected failure');
      expect(result.failed_step).toBe(0);
      expect(result.step_kind).toBe('sleep');
      expect(result.error).toContain('sleep: ms must be an integer between 1 and 30000');
      // A validation failure: the page was never touched, so no snapshot.
      expect(result.recovery_snapshot).toBeNull();
      // Fail-fast: the step after the bad sleep must never run.
      expect(deps.performClick).not.toHaveBeenCalled();
    },
  );

  test('rejects a sleep step with no ms at all', async () => {
    const deps = makeDeps();
    const result = await runFlow([{ sleep: {} as unknown as { ms: number } }], deps);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('sleep: ms must be an integer');
  });
});

describe('runFlow — repeat step', () => {
  test('with no while_found, runs exactly max_iterations times', async () => {
    const performClick = vi.fn<FlowDeps['performClick']>().mockResolvedValue({
      ok: true,
      result: { clicked: '#row', tag: 'button' },
    });
    const deps = makeDeps({ performClick });

    const result = await runFlow(
      [{ repeat: { steps: [{ click: { selector: '#row' } }], max_iterations: 3 } }],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(performClick).toHaveBeenCalledTimes(3);
    expect(result.results).toEqual([
      {
        iterations_completed: 3,
        stopped_by: 'max_iterations',
        iterations: [[{ ok: true }], [{ ok: true }], [{ ok: true }]],
      },
    ]);
  });

  test('while_found stops the loop the first time it does not match', async () => {
    // The probe is a wait_for with timeout_ms:0 — matched twice, then not.
    const performWaitFor = vi
      .fn<FlowDeps['performWaitFor']>()
      .mockResolvedValueOnce({ ok: true, result: { matched: true, elapsed_ms: 1, checks: 1 } })
      .mockResolvedValueOnce({ ok: true, result: { matched: true, elapsed_ms: 1, checks: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        result: { matched: false, elapsed_ms: 1, checks: 1, reason: 'timeout' },
      });
    const performClick = vi.fn<FlowDeps['performClick']>().mockResolvedValue({
      ok: true,
      result: { clicked: '#row', tag: 'button' },
    });
    const deps = makeDeps({ performWaitFor, performClick });

    const result = await runFlow(
      [
        {
          repeat: {
            steps: [{ click: { selector: '.row button' } }],
            max_iterations: 50,
            while_found: '.row',
          },
        },
      ],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(performClick).toHaveBeenCalledTimes(2);
    expect(result.results[0]).toMatchObject({
      iterations_completed: 2,
      stopped_by: 'condition',
    });
    // The probe must be a ONE-SHOT presence test, never a real wait.
    expect(performWaitFor).toHaveBeenCalledWith({
      selector: '.row',
      condition: 'visible',
      timeout_ms: 0,
    });
  });

  test('max_iterations still caps a while_found that never stops matching', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [
        {
          repeat: {
            steps: [{ press: { key: 'Enter' } }],
            max_iterations: 4,
            while_found: '.row',
          },
        },
      ],
      deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results[0]).toMatchObject({
      iterations_completed: 4,
      stopped_by: 'max_iterations',
    });
  });

  test('a failing inner step fails the whole flow, naming the iteration and inner index', async () => {
    const performClick = vi
      .fn<FlowDeps['performClick']>()
      .mockResolvedValueOnce({ ok: true, result: { clicked: '#row', tag: 'button' } })
      .mockResolvedValueOnce({ ok: false, error: 'Element not found: #row' });
    const deps = makeDeps({ performClick });

    const result = await runFlow(
      [{ repeat: { steps: [{ click: { selector: '#row' } }], max_iterations: 5 } }],
      deps,
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('repeat');
    expect(result.failed_step).toBe(0);
    expect(result.error).toContain('repeat: iteration 1, step 0 (click) failed');
    expect(result.error).toContain('Element not found: #row');
    expect(result.recovery_snapshot).toEqual({ title: 'recovered', interactive: [] });
  });

  test('each iteration starts with a FRESH implicit target', async () => {
    // find inside the body feeds the click inside the body, every time.
    const performClick = vi.fn<FlowDeps['performClick']>().mockResolvedValue({
      ok: true,
      result: { clicked: '#found', tag: 'button' },
    });
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#found' })) as FlowDeps['performFind'],
      performClick,
    });

    const result = await runFlow(
      [{ repeat: { steps: [{ find: { text: 'Delete' } }, { click: {} }], max_iterations: 3 } }],
      deps,
    );

    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenCalledTimes(3);
    for (const call of performClick.mock.calls) {
      expect(call[0]).toMatchObject({ selector: '#found' });
    }
  });

  test('an implicit target does NOT leak out of a repeat body', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#inner' })) as FlowDeps['performFind'],
    });
    const result = await runFlow(
      [{ repeat: { steps: [{ find: { text: 'Row' } }], max_iterations: 1 } }, { click: {} }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(1);
    expect(result.error).toMatch(/no selector provided and no implicit target/);
  });

  test('an implicit target from BEFORE the repeat does not reach inside it', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#outer' })) as FlowDeps['performFind'],
    });
    const result = await runFlow(
      [{ find: { text: 'Outer' } }, { repeat: { steps: [{ click: {} }], max_iterations: 1 } }],
      deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('repeat');
    expect(result.error).toContain('no selector provided and no implicit target');
  });

  test('rejects a nested repeat', async () => {
    const deps = makeDeps();
    const nested = {
      repeat: {
        steps: [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 2 } }],
        max_iterations: 2,
      },
    } as unknown as FlowStep;
    const result = await runFlow([nested], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('nesting is not supported');
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', undefined],
    ['zero', 0],
    ['non-integer', 2.5],
    ['over the 500 cap', 501],
  ])('rejects max_iterations %s and dispatches nothing', async (_label, max) => {
    const deps = makeDeps();
    const step = {
      repeat: { steps: [{ press: { key: 'a' } }], max_iterations: max },
    } as unknown as FlowStep;
    const result = await runFlow([step], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('repeat: max_iterations is required');
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('delay_ms pauses between iterations', async () => {
    const deps = makeDeps();
    const started = Date.now();
    const result = await runFlow(
      [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 3, delay_ms: 25 } }],
      deps,
    );
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(true);
    // 3 iterations x 25ms; generous slack for timer coarseness.
    expect(elapsed).toBeGreaterThanOrEqual(55);
  });

  test('counts inner steps against the 20-step ceiling', async () => {
    const deps = makeDeps();
    const inner = Array.from({ length: 20 }, () => ({ press: { key: 'a' } }));
    const result = await runFlow([{ repeat: { steps: inner, max_iterations: 1 } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    // 1 repeat + 20 inner = 21.
    expect(result.error).toContain('at most 20 steps allowed, got 21');
    expect(deps.performPress).not.toHaveBeenCalled();
  });
});

describe('runFlow — dry_run', () => {
  test('dispatches nothing and projects each step', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [
        { click: { selector: '#a' } },
        { repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 40, delay_ms: 250 } },
      ],
      deps,
      { dryRun: true },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.steps_completed).toBe(0);
    expect(result.results).toEqual([
      { step: 'click' },
      {
        step: 'repeat',
        max_iterations: 40,
        inner_steps: 1,
        delay_ms: 250,
        would_start: true,
      },
    ]);
    // The whole point: not a single action was dispatched.
    expect(deps.performClick).not.toHaveBeenCalled();
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('reports would_start:false when while_found does not match right now', async () => {
    const deps = makeDeps({
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 1, checks: 1, reason: 'timeout' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow(
      [
        {
          repeat: {
            steps: [{ press: { key: 'a' } }],
            max_iterations: 10,
            while_found: '.row',
          },
        },
      ],
      deps,
      { dryRun: true },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.results[0]).toMatchObject({ while_found: '.row', would_start: false });
    expect(deps.performPress).not.toHaveBeenCalled();
  });

  test('a dry run still rejects an invalid repeat', async () => {
    const deps = makeDeps();
    const step = { repeat: { steps: [], max_iterations: 2 } } as unknown as FlowStep;
    const result = await runFlow([step], deps, { dryRun: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('repeat: steps must be a non-empty array');
  });

  test('omitting the options object runs the flow for real (default is NOT a dry run)', async () => {
    const deps = makeDeps();
    const result = await runFlow([{ press: { key: 'a' } }], deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.dry_run).toBeUndefined();
    expect(deps.performPress).toHaveBeenCalledTimes(1);
  });
});

describe('runFlow — cancellation', () => {
  /** A cancel flag that flips itself to true after N observations, which is
   * how a real cancel behaves: the flag is polled once per step and goes
   * true at some point the flow does not control. */
  function cancelAfter(observations: number): () => boolean {
    let seen = 0;
    return () => {
      seen += 1;
      return seen > observations;
    };
  }

  test('stops dispatching mid-flow and returns ok:true with the results so far', async () => {
    const deps = makeDeps({ shouldCancel: cancelAfter(2) });
    const result = await runFlow(
      [
        { press: { key: 'a' } },
        { press: { key: 'b' } },
        { press: { key: 'c' } },
        { press: { key: 'd' } },
      ],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.stopped_by).toBe('cancelled');
    // Two steps were allowed through; the flag went true before the third.
    expect(result.steps_completed).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(deps.performPress).toHaveBeenCalledTimes(2);
  });

  test('no action is dispatched after the cancel flag is observed', async () => {
    const deps = makeDeps({ shouldCancel: () => true });
    const result = await runFlow(
      [{ find: { text: 'Delete' } }, { click: {} }, { type: { text: 'x' } }],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.stopped_by).toBe('cancelled');
    expect(result.steps_completed).toBe(0);
    // The whole promise of the kill switch: nothing reached the page.
    expect(deps.performFind).not.toHaveBeenCalled();
    expect(deps.performClick).not.toHaveBeenCalled();
    expect(deps.performType).not.toHaveBeenCalled();
    // …and no recovery snapshot either: a cancellation is not a failure.
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('an uncancelled flow is byte-identical to the pre-cancellation shape', async () => {
    const deps = makeDeps({ shouldCancel: () => false });
    const result = await runFlow([{ press: { key: 'a' } }], deps);
    expect(result).toEqual({ ok: true, steps_completed: 1, results: [{ ok: true }] });
    expect(Object.hasOwn(result, 'stopped_by')).toBe(false);
  });

  test('stops a repeat at an iteration boundary and reports iterations_completed', async () => {
    const deps = makeDeps({ shouldCancel: cancelAfter(3) });
    const result = await runFlow(
      [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 50 } }],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.stopped_by).toBe('cancelled');
    // The repeat's own entry survives — partial work is never discarded.
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      iterations_completed: 1,
      stopped_by: 'cancelled',
    });
    expect(deps.performPress).toHaveBeenCalledTimes(1);
  });

  test('keeps the results of an iteration cut short mid-way, apart from the completed ones', async () => {
    // Observations: 1 top-level step, 2 iteration top, 3 inner step 0,
    // 4 inner step 1 -> the flag lands between the two inner steps.
    const deps = makeDeps({ shouldCancel: cancelAfter(3) });
    const result = await runFlow(
      [
        {
          repeat: {
            steps: [{ press: { key: 'a' } }, { press: { key: 'b' } }],
            max_iterations: 10,
          },
        },
      ],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    const entry = result.results[0] as {
      iterations_completed: number;
      stopped_by: string;
      iterations: unknown[][];
      partial_iteration?: unknown[];
    };
    expect(entry.stopped_by).toBe('cancelled');
    // Zero COMPLETE iterations…
    expect(entry.iterations_completed).toBe(0);
    expect(entry.iterations).toEqual([]);
    // …but the one step that really ran is still reported.
    expect(entry.partial_iteration).toEqual([{ ok: true }]);
    expect(deps.performPress).toHaveBeenCalledTimes(1);
  });

  test('a cancelled while_found probe reports cancelled, not condition', async () => {
    // The probe (a performWaitFor with timeout_ms: 0) comes back
    // matched:false with reason 'cancelled' — which must NOT be read as
    // "the list finally drained".
    const deps = makeDeps({
      shouldCancel: () => false,
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 0, checks: 1, reason: 'cancelled' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow(
      [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 10, while_found: '.row' } }],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.stopped_by).toBe('cancelled');
    expect(result.results[0]).toMatchObject({ stopped_by: 'cancelled', iterations_completed: 0 });
  });

  test('a wait_for cut short by the cancel flag is a cancellation, not a timeout failure', async () => {
    const deps = makeDeps({
      shouldCancel: () => false,
      performWaitFor: vi.fn(async () => ({
        ok: true,
        // What a poll loop returns when the flag flipped mid-wait: it never
        // reached its 30s deadline, so calling this a timeout would be a
        // fabricated diagnosis.
        result: { matched: false, elapsed_ms: 120, checks: 2, reason: 'cancelled' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow(
      [{ press: { key: 'a' } }, { wait_for: { selector: '.done', timeout_ms: 30_000 } }],
      deps,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.stopped_by).toBe('cancelled');
    // The press completed and is reported; the wait_for did not complete
    // and therefore has no entry.
    expect(result.steps_completed).toBe(1);
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('a genuine wait_for timeout is still a failure, not a cancellation', async () => {
    const deps = makeDeps({
      shouldCancel: () => false,
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 5_000, checks: 50, reason: 'timeout' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await runFlow([{ wait_for: { selector: '.done' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('condition not met within timeout');
  });

  test('a dry run ignores shouldCancel — there is nothing to stop', async () => {
    const deps = makeDeps({ shouldCancel: () => true });
    const result = await runFlow([{ click: { selector: '#a' } }], deps, { dryRun: true });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.dry_run).toBe(true);
    expect(result.stopped_by).toBeUndefined();
  });
});

describe('runFlow — progress reporting', () => {
  test('reports the step about to run, 1-based, before dispatching it', async () => {
    const seen: unknown[] = [];
    const deps = makeDeps({ onProgress: (p) => seen.push({ ...p }) });
    await runFlow([{ press: { key: 'a' } }, { press: { key: 'b' } }], deps);
    expect(seen).toEqual([
      { step: 1, steps: 2 },
      { step: 2, steps: 2 },
    ]);
  });

  test('reports the iteration inside a repeat, keeping the outer step coordinate', async () => {
    const seen: unknown[] = [];
    const deps = makeDeps({ onProgress: (p) => seen.push({ ...p }) });
    await runFlow(
      [
        { press: { key: 'a' } },
        { repeat: { steps: [{ press: { key: 'b' } }], max_iterations: 2 } },
      ],
      deps,
    );
    expect(seen).toEqual([
      { step: 1, steps: 2 },
      { step: 2, steps: 2 },
      { step: 2, steps: 2, iteration: 1, iterations: 2 },
      { step: 2, steps: 2, iteration: 2, iterations: 2 },
    ]);
  });

  test('a flow with no onProgress dep runs exactly as before', async () => {
    const deps = makeDeps();
    const result = await runFlow([{ press: { key: 'a' } }], deps);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.steps_completed).toBe(1);
  });
});

describe('runFlow — ref as a step target', () => {
  test('a click step with ref passes the ref and no selector', async () => {
    const performClick = vi.fn(
      async () =>
        ({
          ok: true,
          result: { clicked: 'k3x9ab:e3', tag: 'button', ref: 'k3x9ab:e3', reresolved: true },
        }) satisfies ActionOutcome<ClickStepResult>,
    );
    const deps = makeDeps({ performClick });
    const result = await runFlow([{ click: { ref: 'k3x9ab:e3' } }], deps);
    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'k3x9ab:e3', selector: undefined }),
    );
  });

  test('a step ref beats the implicit target, which survives for a later step', async () => {
    const performClick = vi.fn(
      async () =>
        ({
          ok: true,
          result: { clicked: '#x', tag: 'button' },
        }) satisfies ActionOutcome<ClickStepResult>,
    );
    const deps = makeDeps({
      performFind: vi.fn(async () => okFind({ selector: '#implicit', ref: 'k3x9ab:e1' })),
      performClick,
    });
    const result = await runFlow(
      [{ find: { text: 'Filters' } }, { click: { ref: 'k3x9ab:e9' } }, { click: {} }],
      deps,
    );
    expect(result.ok).toBe(true);
    expect(performClick).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ ref: 'k3x9ab:e9', selector: undefined }),
    );
    expect(performClick).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ selector: '#implicit' }),
    );
    expect(performClick.mock.calls[1][0]).not.toHaveProperty('ref');
  });

  test('type and press steps pass their ref', async () => {
    const performType = vi.fn(
      async () => ({ ok: true, result: { typed: 2 } }) satisfies ActionOutcome<TypeStepResult>,
    );
    const performPress = vi.fn(
      async () =>
        ({
          ok: true,
          result: { key: 'Enter', modifiers: [] },
        }) satisfies ActionOutcome<PressStepResult>,
    );
    const deps = makeDeps({ performType, performPress });
    const result = await runFlow(
      [{ type: { ref: 'k3x9ab:e4', text: 'hi' } }, { press: { ref: 'k3x9ab:e4', key: 'Enter' } }],
      deps,
    );
    expect(result.ok).toBe(true);
    expect(performType).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'k3x9ab:e4', selector: undefined, text: 'hi' }),
    );
    expect(performPress).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'k3x9ab:e4', selector: undefined, key: 'Enter' }),
    );
  });

  test('a wait_for step passes its ref through', async () => {
    const performWaitFor = vi.fn(async () => ({
      ok: true as const,
      result: { matched: true, elapsed_ms: 1, checks: 1 },
    }));
    const deps = makeDeps({ performWaitFor });
    const result = await runFlow([{ wait_for: { ref: 'k3x9ab:e5', condition: 'detached' } }], deps);
    expect(result.ok).toBe(true);
    expect(performWaitFor).toHaveBeenCalledWith({ ref: 'k3x9ab:e5', condition: 'detached' });
  });

  test('a step with both selector and ref fails without dispatching', async () => {
    const deps = makeDeps();
    const result = await runFlow([{ click: { selector: '#a', ref: 'k3x9ab:e1' } }], deps);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.step_kind).toBe('click');
    expect(result.error).toBe('click: selector and ref are mutually exclusive');
    expect(deps.performClick).not.toHaveBeenCalled();
  });

  test('a failing ref click surfaces the ref-stale error verbatim', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: false as const,
        error: refFailureMessage({ reason: 'ref-stale', doc_id: 'd1' }, 'k3x9ab:e3')!,
      })),
    });
    const result = await runFlow([{ click: { ref: 'k3x9ab:e3' } }], deps);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(
      'ref-stale: k3x9ab:e3 not found in document d1: the element is gone, take a new snapshot',
    );
  });
});

describe('refFailureMessage', () => {
  test('ref-stale names the ref and the doc_id', () => {
    expect(refFailureMessage({ reason: 'ref-stale', doc_id: 'abc' }, 'k3x9ab:e12')).toBe(
      'ref-stale: k3x9ab:e12 not found in document abc: the element is gone, take a new snapshot',
    );
  });

  test('observer-unavailable names the ref', () => {
    expect(refFailureMessage({ reason: 'observer-unavailable' }, 'k3x9ab:e12')).toBe(
      'observer-unavailable: ref k3x9ab:e12 cannot be resolved without the page observer',
    );
  });

  test('any other reason is not a ref failure', () => {
    expect(refFailureMessage({ reason: 'not-found' }, 'k3x9ab:e12')).toBeNull();
    expect(refFailureMessage({ reason: 'occluded' }, 'k3x9ab:e12')).toBeNull();
  });
});

describe('runFlow — a JavaScript dialog stops the flow', () => {
  const CONFIRM = { type: 'confirm', message: 'Delete it?' };
  const DURING =
    'dialog: a JavaScript confirm dialog (its message is in dialog.message) opened during this step and pauses the page until it is answered, so the flow stopped here and ran no further step. ' +
    'Answer it with browser.dialog_respond; the step may already have taken effect, so do not repeat it blindly.';

  /** A page whose pending dialog the fakes open, as a transport's intake would. */
  function dialogPage(): {
    open: (d: { type: string; message: string }) => void;
    openDialog: NonNullable<FlowDeps['openDialog']>;
  } {
    let current: { type: string; message: string } | undefined;
    return {
      open: (d) => {
        current = d;
      },
      openDialog: () => current,
    };
  }

  test('a click that opens a confirm ends the flow at once: step 0 failed, the dialog named, nothing after it, no snapshot', async () => {
    const page = dialogPage();
    const performClick = vi.fn(async (params: { selector?: string }) => {
      if (params.selector === '#confirm') page.open(CONFIRM);
      return {
        ok: true as const,
        result: { clicked: params.selector ?? '', tag: 'button' },
      };
    }) as FlowDeps['performClick'];
    const deps = makeDeps({ performClick, openDialog: page.openDialog });
    const result = await runFlow(
      [{ click: { selector: '#confirm' } }, { click: { selector: '#second' } }],
      deps,
    );
    expect(result).toEqual({
      ok: false,
      failed_step: 0,
      step_kind: 'click',
      error: DURING,
      steps_completed: 0,
      failure: { kind: 'click', class: 'dialog', expected: { selector: '#confirm' } },
      recovery_snapshot: null,
      dialog: CONFIRM,
    });
    expect(performClick).toHaveBeenCalledTimes(1);
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('a step still waiting when a dialog opens is not waited for: the flow answers at once', async () => {
    const page = dialogPage();
    // The paused page never answers this press while the dialog is open.
    const performPress = vi.fn(
      () =>
        new Promise<never>(() => {
          setTimeout(() => {
            page.open({ type: 'alert', message: 'Saved' });
          }, 20);
        }),
    ) as FlowDeps['performPress'];
    const deps = makeDeps({ performPress, openDialog: page.openDialog });
    const started = Date.now();
    const result = await runFlow(
      [{ find: { text: 'Save' } }, { press: { key: 'Enter' } }, { click: { selector: '#x' } }],
      deps,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(1);
    expect(result.step_kind).toBe('press');
    expect(result.steps_completed).toBe(1);
    expect(result.dialog).toEqual({ type: 'alert', message: 'Saved' });
    expect(result.error).toContain(
      'dialog: a JavaScript alert dialog (its message is in dialog.message) opened during',
    );
    expect(deps.performClick).not.toHaveBeenCalled();
  });

  test('a dialog already open before a step: the step is not run', async () => {
    const page = dialogPage();
    page.open({ type: 'alert', message: 'Hi' });
    const deps = makeDeps({ openDialog: page.openDialog });
    const result = await runFlow([{ click: { selector: '#a' } }], deps);
    expect(result).toEqual({
      ok: false,
      failed_step: 0,
      step_kind: 'click',
      error:
        'dialog: a JavaScript alert dialog (its message is in dialog.message) was already open before this step and pauses the page until it is answered, so the step was not run. ' +
        'Answer it with browser.dialog_respond, then run the remaining steps.',
      steps_completed: 0,
      failure: { kind: 'click', class: 'dialog', expected: { selector: '#a' } },
      recovery_snapshot: null,
      dialog: { type: 'alert', message: 'Hi' },
    });
    expect(deps.performClick).not.toHaveBeenCalled();
  });

  test('a long message is cut to MAX_FLOW_DIALOG_MESSAGE characters', async () => {
    const page = dialogPage();
    page.open({ type: 'prompt', message: 'x'.repeat(500) });
    const result = await runFlow([{ sleep: { ms: 1 } }], makeDeps({ openDialog: page.openDialog }));
    if (result.ok) throw new Error('expected failure');
    expect(result.dialog).toEqual({
      type: 'prompt',
      message: `${'x'.repeat(MAX_FLOW_DIALOG_MESSAGE)}…`,
    });
    expect(MAX_FLOW_DIALOG_MESSAGE).toBe(120);
  });

  test('inside a repeat: the repeat fails at that iteration with the dialog, no later iteration runs', async () => {
    const page = dialogPage();
    let clicks = 0;
    const performClick = vi.fn(async () => {
      clicks += 1;
      if (clicks === 2) page.open(CONFIRM);
      return { ok: true as const, result: { clicked: '#row', tag: 'button' } };
    }) as FlowDeps['performClick'];
    const deps = makeDeps({ performClick, openDialog: page.openDialog });
    const result = await runFlow(
      [{ repeat: { max_iterations: 5, steps: [{ click: { selector: '#row' } }] } }],
      deps,
    );
    if (result.ok) throw new Error('expected failure');
    expect(result.failed_step).toBe(0);
    expect(result.step_kind).toBe('repeat');
    expect(result.error).toBe(`repeat: iteration 1, step 0 (click) failed — ${DURING}`);
    expect(result.dialog).toEqual(CONFIRM);
    expect(result.recovery_snapshot).toBeNull();
    expect(performClick).toHaveBeenCalledTimes(2);
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('a step that failed while a dialog opened is reported as the dialog', async () => {
    const page = dialogPage();
    const performType = vi.fn(async () => {
      page.open(CONFIRM);
      return { ok: false as const, error: 'cdp-direct: command "Input.insertText" timed out' };
    }) as FlowDeps['performType'];
    const result = await runFlow(
      [{ type: { selector: '#q', text: 'a' } }],
      makeDeps({ performType, openDialog: page.openDialog }),
    );
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(DURING);
    expect(result.dialog).toEqual(CONFIRM);
  });

  test('the step records: the dialog step is an error of class dialog, the rest not-run', async () => {
    const page = dialogPage();
    const performClick = vi.fn(async () => {
      page.open(CONFIRM);
      return { ok: true as const, result: { clicked: '#c', tag: 'button' } };
    }) as FlowDeps['performClick'];
    const records: unknown[] = [];
    await runFlow([{ click: { selector: '#c' } }, { sleep: { ms: 1 } }], {
      ...makeDeps({ performClick, openDialog: page.openDialog }),
      onStep: (r) => void records.push(r),
    });
    expect(records).toEqual([
      expect.objectContaining({ step: 0, kind: 'click', outcome: 'error', error_class: 'dialog' }),
      expect.objectContaining({ step: 1, kind: 'sleep', outcome: 'not-run', stopped_by: null }),
    ]);
  });

  test('without a dialog, a watched flow runs as before; a watch that throws reads as none', async () => {
    const quiet = await runFlow(
      [{ click: { selector: '#a' } }],
      makeDeps({ openDialog: () => undefined }),
    );
    expect(quiet).toEqual({ ok: true, steps_completed: 1, results: [{ ok: true }] });
    const throwing = await runFlow(
      [{ click: { selector: '#a' } }],
      makeDeps({
        openDialog: () => {
          throw new Error('gone');
        },
      }),
    );
    expect(throwing).toEqual({ ok: true, steps_completed: 1, results: [{ ok: true }] });
  });
});
