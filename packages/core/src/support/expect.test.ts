import { createManualClock, type ManualClock } from '../ports/contract/index.js';
import { describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_EXPECT_TIMEOUT_MS,
  MAX_EXPECT_TIMEOUT_MS,
  alreadyHeldExpectations,
  beginExpect,
  resolveExpectParams,
  unmetExpectations,
  verifyExpect,
  type ExpectBaseline,
} from './expect.js';

describe('resolveExpectParams', () => {
  test('returns null when expect is absent, empty or only url_changed:false', () => {
    expect(resolveExpectParams(undefined)).toBeNull();
    expect(resolveExpectParams({})).toBeNull();
    expect(resolveExpectParams({ url_changed: false })).toBeNull();
    expect(resolveExpectParams('nope')).toBeNull();
  });

  test('maps every condition and defaults the window', () => {
    expect(
      resolveExpectParams({
        url_changed: true,
        selector_appears: '#a',
        selector_disappears: '#b',
        text_appears: 'Done',
      }),
    ).toEqual({
      urlChanged: true,
      selectorAppears: '#a',
      selectorDisappears: '#b',
      textAppears: 'Done',
      timeoutMs: DEFAULT_EXPECT_TIMEOUT_MS,
    });
  });

  test('clamps timeout_ms into (0, MAX] and ignores garbage', () => {
    expect(resolveExpectParams({ url_changed: true, timeout_ms: 999_999 })?.timeoutMs).toBe(
      MAX_EXPECT_TIMEOUT_MS,
    );
    expect(resolveExpectParams({ url_changed: true, timeout_ms: 250 })?.timeoutMs).toBe(250);
    expect(resolveExpectParams({ url_changed: true, timeout_ms: -1 })?.timeoutMs).toBe(
      DEFAULT_EXPECT_TIMEOUT_MS,
    );
    expect(resolveExpectParams({ url_changed: true, timeout_ms: 'x' })?.timeoutMs).toBe(
      DEFAULT_EXPECT_TIMEOUT_MS,
    );
  });
});

describe('unmetExpectations', () => {
  const spec = resolveExpectParams({
    url_changed: true,
    selector_appears: '#a',
    selector_disappears: '#b',
    text_appears: 'Done',
  })!;
  const baseline: ExpectBaseline = { url: 'https://x/1' };

  test('lists every condition that does not hold', () => {
    expect(unmetExpectations(spec, baseline, { url: 'https://x/1' })).toEqual([
      'url_changed',
      'selector_appears "#a"',
      'selector_disappears "#b"',
      'text_appears "Done"',
    ]);
  });

  test('is empty when all hold', () => {
    expect(
      unmetExpectations(spec, baseline, {
        url: 'https://x/2',
        selector_appears: true,
        selector_disappears: true,
        text_appears: true,
      }),
    ).toEqual([]);
  });

  test('url_changed with an unknown start url never counts as met', () => {
    const s = resolveExpectParams({ url_changed: true })!;
    expect(unmetExpectations(s, undefined, { url: 'https://x/2' })).toEqual(['url_changed']);
  });

  test('an invalid selector is surfaced as its own unmet reason', () => {
    const s = resolveExpectParams({ selector_disappears: '##bad[' })!;
    expect(
      unmetExpectations(s, undefined, { url: 'u', invalid_selector: 'selector_disappears' }),
    ).toEqual(['selector_disappears "##bad[" (invalid selector)']);
  });
});

describe('alreadyHeldExpectations (transition semantics)', () => {
  const spec = resolveExpectParams({
    selector_appears: '#a',
    selector_disappears: '#b',
    text_appears: 'Done',
  })!;

  test('flags every condition that already held before the action', () => {
    const baseline: ExpectBaseline = {
      url: 'u',
      observed: {
        url: 'u',
        selector_appears: true,
        selector_disappears: true, // absent already
        text_appears: true,
      },
    };
    expect(alreadyHeldExpectations(spec, baseline)).toEqual([
      'selector_appears "#a" was already present before the action',
      'selector_disappears "#b" was not present before the action',
      'text_appears "Done" was already on the page before the action',
    ]);
  });

  test('is empty when the page was in the opposite state beforehand', () => {
    const baseline: ExpectBaseline = {
      url: 'u',
      observed: {
        url: 'u',
        selector_appears: false,
        selector_disappears: false,
        text_appears: false,
      },
    };
    expect(alreadyHeldExpectations(spec, baseline)).toEqual([]);
  });

  test('is empty without a baseline sample', () => {
    expect(alreadyHeldExpectations(spec, undefined)).toEqual([]);
  });
});

/** Run `run` on core's fake `Clock`, moving time 10 ms at a time (after
 * letting pending work reach its next timer) until it settles. */
async function onFakeClock<T>(
  run: (clock: ManualClock) => Promise<T>,
): Promise<{ value: T; clock: ManualClock }> {
  const clock = createManualClock(0);
  let settled = false;
  const pending = run(clock).finally(() => {
    settled = true;
  });
  for (let i = 0; i < 1_000 && !settled; i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    if (!settled) await clock.advance(10);
  }
  return { value: await pending, clock };
}

describe('beginExpect', () => {
  test('does not touch the page when nothing is expected', async () => {
    const evaluate = vi.fn();
    expect(await beginExpect(evaluate, null, createManualClock())).toBeUndefined();
    expect(evaluate).not.toHaveBeenCalled();
  });

  test('samples every requested condition and the url before the action', async () => {
    const sample = { url: 'https://x/1', text_appears: false };
    const evaluate = vi.fn(async () => sample);
    const spec = resolveExpectParams({ text_appears: 'x' });
    expect(await beginExpect(evaluate, spec, createManualClock())).toEqual({
      url: 'https://x/1',
      observed: sample,
    });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});

describe('verifyExpect', () => {
  test('with no spec it is a no-op success without evaluating', async () => {
    const evaluate = vi.fn();
    expect(await verifyExpect(evaluate, null, undefined, undefined, createManualClock())).toEqual({
      ok: true,
    });
    expect(evaluate).not.toHaveBeenCalled();
  });

  test('returns met:true with elapsed_ms as soon as the transition completes', async () => {
    const spec = resolveExpectParams({ selector_appears: '#a' })!;
    const baseline: ExpectBaseline = {
      url: 'u',
      observed: { url: 'u', selector_appears: false },
    };
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce({ url: 'u', selector_appears: false })
      .mockResolvedValueOnce({ url: 'u', selector_appears: true });
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(evaluate, spec, baseline, undefined, clock),
    );
    // One unmet probe, one 100 ms poll, then the met probe.
    expect(out).toEqual({ ok: true, expect: { met: true, elapsed_ms: 100 } });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  test('a condition that already held fails without waiting or probing', async () => {
    const spec = resolveExpectParams({ selector_appears: '[role=dialog]' })!;
    const baseline: ExpectBaseline = {
      url: 'u',
      observed: { url: 'u', selector_appears: true },
    };
    const evaluate = vi.fn(async () => ({ url: 'u', selector_appears: true }));
    const out = await verifyExpect(
      evaluate,
      spec,
      baseline,
      { settled: true, mutation_count: 0 },
      createManualClock(),
    );
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toMatch(
      /^expectation not met: selector_appears "\[role=dialog\]" was already present before the action/,
    );
    expect(out.error).toContain('"mutation_count":0');
    expect(evaluate).not.toHaveBeenCalled();
  });

  test('fails with "expectation not met: <which> after <ms>ms" and carries the settle info', async () => {
    const spec = resolveExpectParams({ url_changed: true, timeout_ms: 300 })!;
    const evaluate = vi.fn(async () => ({ url: 'https://x/1' }));
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(
        evaluate,
        spec,
        { url: 'https://x/1' },
        { settled: true, mutation_count: 0 },
        clock,
      ),
    );
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toMatch(/^expectation not met: url_changed after 300ms/);
    expect(out.error).toContain('"mutation_count":0');
  });

  test('a probe that throws once (navigation tore down the context) is retried, not fatal', async () => {
    const spec = resolveExpectParams({ url_changed: true })!;
    const evaluate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Execution context was destroyed'))
      .mockResolvedValueOnce({ url: 'https://x/2' });
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(evaluate, spec, { url: 'https://x/1' }, undefined, clock),
    );
    expect(out.ok).toBe(true);
  });

  test('a probe that fails on every attempt says so in the error', async () => {
    const spec = resolveExpectParams({ url_changed: true, timeout_ms: 300 })!;
    const evaluate = vi.fn().mockRejectedValue(new Error('Cannot access a chrome:// URL'));
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(evaluate, spec, { url: 'https://x/1' }, undefined, clock),
    );
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toMatch(/probe failed \d+ times/);
    expect(out.error).toContain('Cannot access a chrome:// URL');
  });

  test('a probe that never answers cannot overrun the window by more than one poll', async () => {
    const spec = resolveExpectParams({ url_changed: true, timeout_ms: 150 })!;
    const evaluate = vi.fn(() => new Promise<unknown>(() => undefined));
    const { value: out, clock } = await onFakeClock((c) =>
      verifyExpect(evaluate, spec, { url: 'https://x/1' }, undefined, c),
    );
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toMatch(/probe failed \d+ times/);
    // The 150 ms window plus at most one 100 ms poll.
    expect(clock.now()).toBeLessThanOrEqual(250);
  });

  test('an invalid selector fails immediately instead of waiting out the window', async () => {
    const spec = resolveExpectParams({ selector_disappears: '##bad[', timeout_ms: 5000 })!;
    const evaluate = vi.fn(async () => ({ url: 'u', invalid_selector: 'selector_disappears' }));
    const out = await verifyExpect(
      evaluate,
      spec,
      { url: 'u', observed: { url: 'u', selector_disappears: false } },
      undefined,
      createManualClock(),
    );
    expect(out.ok).toBe(false);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});

describe('verifyExpect — the structured failure', () => {
  test('a timed-out expectation reports the unmet keys, the url, the selector state and the time', async () => {
    const spec = resolveExpectParams({
      url_changed: true,
      selector_appears: '#done',
      timeout_ms: 300,
    })!;
    const evaluate = vi.fn(async () => ({
      url: 'https://x/1',
      selector_appears: false,
      selector_appears_attached: true,
    }));
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(evaluate, spec, { url: 'https://x/1' }, undefined, clock),
    );
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error('unreachable');
    expect(out.failure).toEqual({
      unmet: ['url_changed', 'selector_appears'],
      url: 'https://x/1',
      selector_state: 'present-hidden',
      action_dispatched: true,
      elapsed_ms: 300,
    });
  });

  test('selector state: absent, present-hidden and present, for appears and disappears', async () => {
    const run = async (raw: Record<string, unknown>, observed: Record<string, unknown>) => {
      const spec = resolveExpectParams({ ...raw, timeout_ms: 100 })!;
      const { value } = await onFakeClock((clock) =>
        verifyExpect(async () => ({ url: 'u', ...observed }), spec, { url: 'u' }, undefined, clock),
      );
      return value.ok ? undefined : value.failure?.selector_state;
    };
    expect(await run({ selector_appears: '#a' }, { selector_appears: false })).toBe('absent');
    expect(
      await run(
        { selector_appears: '#a' },
        { selector_appears: false, selector_appears_attached: true },
      ),
    ).toBe('present-hidden');
    expect(await run({ selector_disappears: '#a' }, { selector_disappears: false })).toBe(
      'present',
    );
  });

  test('a condition that already held is reported as held before the action', async () => {
    const spec = resolveExpectParams({ selector_appears: '#a' })!;
    const out = await verifyExpect(
      vi.fn(),
      spec,
      { url: 'u', observed: { url: 'u', selector_appears: true } },
      undefined,
      createManualClock(),
    );
    if (out.ok) throw new Error('unreachable');
    expect(out.failure).toEqual({
      unmet: ['selector_appears'],
      held_before: true,
      selector_state: 'present',
      elapsed_ms: 0,
    });
  });
});

describe('verifyExpect: what an unmet expectation says about the action', () => {
  const DISPATCHED = 'the action was dispatched, so check the page before repeating it';

  test('an unmet expectation after the action says it was dispatched, in the text and the failure', async () => {
    const spec = resolveExpectParams({ url_changed: true, timeout_ms: 300 })!;
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(
        async () => ({ url: 'https://x/1' }),
        spec,
        { url: 'https://x/1' },
        { settled: true, mutation_count: 0 },
        clock,
      ),
    );
    expect(out).toEqual({
      ok: false,
      error: `expectation not met: url_changed after 300ms; ${DISPATCHED}; settle: {"settled":true,"mutation_count":0}`,
      failure: {
        unmet: ['url_changed'],
        url: 'https://x/1',
        action_dispatched: true,
        elapsed_ms: 300,
      },
    });
  });

  test('a selector that matches only hidden elements is reported as matched but not visible', async () => {
    const spec = resolveExpectParams({ selector_appears: '#on', timeout_ms: 100 })!;
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(
        async () => ({ url: 'u', selector_appears: false, selector_appears_attached: true }),
        spec,
        { url: 'u' },
        undefined,
        clock,
      ),
    );
    expect(out).toEqual({
      ok: false,
      error: `expectation not met: selector_appears "#on" (matched, but nothing visible) after 100ms; ${DISPATCHED}`,
      failure: {
        unmet: ['selector_appears'],
        selector_state: 'present-hidden',
        action_dispatched: true,
        elapsed_ms: 100,
      },
    });
  });

  test('a selector that matches nothing reads as before, plus the dispatched statement', async () => {
    const spec = resolveExpectParams({ selector_appears: '#on', timeout_ms: 100 })!;
    const { value: out } = await onFakeClock((clock) =>
      verifyExpect(
        async () => ({ url: 'u', selector_appears: false }),
        spec,
        { url: 'u' },
        undefined,
        clock,
      ),
    );
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toBe(
      `expectation not met: selector_appears "#on" after 100ms; ${DISPATCHED}`,
    );
    expect(out.failure.selector_state).toBe('absent');
  });

  test('a condition that held before the action carries no dispatched statement', async () => {
    const spec = resolveExpectParams({ selector_appears: '#on' })!;
    const out = await verifyExpect(
      vi.fn(),
      spec,
      { url: 'u', observed: { url: 'u', selector_appears: true } },
      undefined,
      createManualClock(),
    );
    expect(out).toEqual({
      ok: false,
      error: 'expectation not met: selector_appears "#on" was already present before the action',
      failure: {
        unmet: ['selector_appears'],
        held_before: true,
        selector_state: 'present',
        elapsed_ms: 0,
      },
    });
  });

  test('an invalid selector keeps its own reason and says the action was dispatched', async () => {
    const spec = resolveExpectParams({ selector_appears: '##bad[' })!;
    const out = await verifyExpect(
      async () => ({ url: 'u', invalid_selector: 'selector_appears' }),
      spec,
      { url: 'u' },
      undefined,
      createManualClock(),
    );
    if (out.ok) throw new Error('unreachable');
    expect(out.error).toBe(
      `expectation not met: selector_appears "##bad[" (invalid selector) after 0ms; ${DISPATCHED}`,
    );
  });

  test('a met expectation is still ok and carries nothing new', async () => {
    const spec = resolveExpectParams({ selector_appears: '#on' })!;
    const out = await verifyExpect(
      async () => ({ url: 'u', selector_appears: true, selector_appears_attached: true }),
      spec,
      { url: 'u' },
      undefined,
      createManualClock(),
    );
    expect(out).toEqual({ ok: true, expect: { met: true, elapsed_ms: 0 } });
  });
});
