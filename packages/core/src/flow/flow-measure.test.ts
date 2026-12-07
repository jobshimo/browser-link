// Per-step records of a flow run: what
// `runFlow` hands its `onStep` sink, on top of an unchanged `FlowResult`.
import { describe, expect, test } from 'vitest';
import type { Clock } from '../ports/clock.js';
import type { StepRecord } from '../support/measure.js';
import { runFlow, type FlowDeps, type FlowStep } from './flow-engine.js';

/** A clock that only moves when a fake step says so, so durations are exact. */
function steppedClock(): Clock & { t: number } {
  const clock = {
    t: 1_000,
    now: () => clock.t,
    sleep: (ms: number) => {
      clock.t += ms;
      return Promise.resolve();
    },
    after: () => () => undefined,
  };
  return clock;
}

function makeDeps(clock: Clock & { t: number }, overrides: Partial<FlowDeps> = {}): FlowDeps {
  const took = <T>(ms: number, value: T): Promise<T> => {
    clock.t += ms;
    return Promise.resolve(value);
  };
  return {
    performFind: () => took(5, { ok: true, result: { matched: true, selector: '#a' } }),
    performClick: () => took(7, { ok: true, result: { clicked: '#a', tag: 'button' } }),
    performType: () => took(11, { ok: true, result: { typed: 3, selector: '#a' } }),
    performPress: () => took(13, { ok: true, result: { key: 'Enter', modifiers: [] } }),
    performWaitFor: () =>
      took(17, { ok: true, result: { matched: true, elapsed_ms: 17, checks: 1 } }),
    performDrag: () => Promise.reject(new Error('unused')),
    buildRecoverySnapshot: () => Promise.resolve(null),
    clock,
    ...overrides,
  } as FlowDeps;
}

async function recorded(
  steps: FlowStep[],
  overrides: (clock: Clock & { t: number }) => Partial<FlowDeps> = () => ({}),
): Promise<{ records: StepRecord[]; result: Awaited<ReturnType<typeof runFlow>> }> {
  const clock = steppedClock();
  const records: StepRecord[] = [];
  const result = await runFlow(steps, {
    ...makeDeps(clock, overrides(clock)),
    onStep: (r) => records.push(r),
  });
  return { records, result };
}

const leaf = (
  seq: number,
  step: number,
  kind: StepRecord['kind'],
  duration: number,
  at: { iteration: number; inner: number } | null = null,
): StepRecord => ({
  seq,
  step,
  iteration: at?.iteration ?? null,
  inner: at?.inner ?? null,
  kind,
  outcome: 'ok',
  stopped_by: null,
  error_class: null,
  duration_ms: duration,
});

describe('runFlow step records', () => {
  test('one step record per leaf per iteration with duration', async () => {
    const { records, result } = await recorded([
      { find: { text: 'Save' } },
      { click: {} },
      { type: { selector: '#q', text: 'abc' } },
      { press: { key: 'Enter' } },
    ]);
    expect(result).toEqual({
      ok: true,
      steps_completed: 4,
      results: [{ selector: '#a' }, { ok: true }, { ok: true }, { ok: true }],
    });
    expect(records).toEqual([
      leaf(0, 0, 'find', 5),
      leaf(1, 1, 'click', 7),
      leaf(2, 2, 'type', 11),
      leaf(3, 3, 'press', 13),
    ]);
  });

  test('repeat records carry iteration and inner', async () => {
    const { records } = await recorded([
      { wait_for: { selector: '#list' } },
      {
        repeat: { max_iterations: 2, steps: [{ click: { selector: '#x' } }, { sleep: { ms: 3 } }] },
      },
    ]);
    expect(records).toEqual([
      leaf(0, 0, 'wait_for', 17),
      leaf(1, 1, 'click', 7, { iteration: 0, inner: 0 }),
      leaf(2, 1, 'sleep', 3, { iteration: 0, inner: 1 }),
      leaf(3, 1, 'click', 7, { iteration: 1, inner: 0 }),
      leaf(4, 1, 'sleep', 3, { iteration: 1, inner: 1 }),
      // The container: the whole repeat, after its body.
      leaf(5, 1, 'repeat', 20),
    ]);
  });

  test('cancelled and timeout stops record not-run with stopped_by', async () => {
    let calls = 0;
    const cancelled = await recorded(
      [
        { click: { selector: '#a' } },
        {
          repeat: {
            max_iterations: 3,
            steps: [{ click: { selector: '#b' } }, { press: { key: 'x' } }],
          },
        },
        { press: { key: 'Enter' } },
      ],
      // Halt checks: step 0, step 1, iteration 0, inner 0, inner 1 (stop).
      () => ({ shouldCancel: () => ++calls >= 5 }),
    );
    expect(cancelled.result).toMatchObject({ ok: true, stopped_by: 'cancelled' });
    const notRun = (
      seq: number,
      step: number,
      kind: StepRecord['kind'],
      stop: 'cancelled' | 'timeout',
      at: { iteration: number; inner: number } | null = null,
    ): StepRecord => ({
      seq,
      step,
      iteration: at?.iteration ?? null,
      inner: at?.inner ?? null,
      kind,
      outcome: 'not-run',
      stopped_by: stop,
      error_class: null,
      duration_ms: null,
    });
    expect(cancelled.records).toEqual([
      leaf(0, 0, 'click', 7),
      leaf(1, 1, 'click', 7, { iteration: 0, inner: 0 }),
      notRun(2, 1, 'press', 'cancelled', { iteration: 0, inner: 1 }),
      leaf(3, 1, 'repeat', 7),
      notRun(4, 2, 'press', 'cancelled'),
    ]);

    const timedOut = await recorded(
      [
        { click: { selector: '#a' } },
        { type: { selector: '#b', text: 'x' } },
        { press: { key: 'Enter' } },
      ],
      (clock) => ({ deadlineAt: clock.t + 5 }),
    );
    expect(timedOut.result).toMatchObject({ ok: true, stopped_by: 'timeout' });
    expect(timedOut.records).toEqual([
      leaf(0, 0, 'click', 7),
      notRun(1, 1, 'type', 'timeout'),
      notRun(2, 2, 'press', 'timeout'),
    ]);
  });

  test('fail-fast records not-run for the remaining steps', async () => {
    const { records, result } = await recorded(
      [
        { find: { text: 'Gone' } },
        { click: {} },
        { repeat: { max_iterations: 2, steps: [{ press: { key: 'a' } }] } },
      ],
      () => ({
        performFind: () =>
          Promise.resolve({ ok: true, result: { matched: false, reason: 'not-found' } }),
      }),
    );
    expect(result).toMatchObject({ ok: false, failed_step: 0, step_kind: 'find' });
    const skipped = (seq: number, step: number, kind: StepRecord['kind']): StepRecord => ({
      seq,
      step,
      iteration: null,
      inner: null,
      kind,
      outcome: 'not-run',
      stopped_by: null,
      error_class: null,
      duration_ms: null,
    });
    expect(records).toEqual([
      { ...leaf(0, 0, 'find', 0), outcome: 'error', error_class: 'not-found' },
      skipped(1, 1, 'click'),
      skipped(2, 2, 'repeat'),
    ]);
  });

  test('an inner failure records the rest of its iteration and the container as errors', async () => {
    let n = 0;
    const { records } = await recorded(
      [
        {
          repeat: {
            max_iterations: 3,
            steps: [{ click: { selector: '#a' } }, { press: { key: 'x' } }],
          },
        },
      ],
      () => ({
        performClick: () =>
          Promise.resolve(
            ++n === 2
              ? { ok: false as const, error: 'Element not found: #a' }
              : { ok: true as const, result: { clicked: '#a', tag: 'a' } },
          ),
      }),
    );
    expect(records.map((r) => [r.kind, r.iteration, r.inner, r.outcome, r.error_class])).toEqual([
      ['click', 0, 0, 'ok', null],
      ['press', 0, 1, 'ok', null],
      ['click', 1, 0, 'error', 'not-found'],
      ['press', 1, 1, 'not-run', null],
      ['repeat', null, null, 'error', 'not-found'],
    ]);
  });

  test('no sink, no records, and the result is the same', async () => {
    const clock = steppedClock();
    const steps: FlowStep[] = [{ find: { text: 'Save' } }, { click: {} }];
    const plain = await runFlow(steps, makeDeps(clock));
    const withSink = await recorded(steps);
    expect(withSink.result).toEqual(plain);
  });

  test('a dry run records nothing', async () => {
    const clock = steppedClock();
    const records: StepRecord[] = [];
    await runFlow(
      [{ click: { selector: '#a' } }],
      { ...makeDeps(clock), onStep: (r) => records.push(r) },
      { dryRun: true },
    );
    expect(records).toEqual([]);
  });

  test('a throwing sink never affects the flow', async () => {
    const clock = steppedClock();
    const result = await runFlow([{ click: { selector: '#a' } }], {
      ...makeDeps(clock),
      onStep: () => {
        throw new Error('sink');
      },
    });
    expect(result).toEqual({ ok: true, steps_completed: 1, results: [{ ok: true }] });
  });
});
