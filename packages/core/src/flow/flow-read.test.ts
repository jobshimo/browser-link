import { describe, expect, test, vi } from 'vitest';
import type { Clock } from '../ports/clock.js';
import type { ReadListResult } from '../support/action-results.js';
import { MEASURE_STEP_KINDS, type StepRecord } from '../support/measure.js';
import { utf8ByteLength } from '../support/utf8.js';
import {
  FLOW_READ_CAP_HINT,
  MAX_FLOW_READ_BYTES,
  runFlow,
  type FlowDeps,
  type FlowStep,
} from './flow-engine.js';

/**
 * The `read_list` flow step: it runs core's read_list action through the
 * transport's `performReadList`, puts the rows in the flow result as page
 * content, shares one byte cap with every other read of the run, never
 * reads on a dry run, and classifies its failures with the error-class set.
 */

/** A clock that never waits. */
function fakeClock(): Clock {
  let now = 0;
  return {
    now: () => now,
    sleep: (ms) => {
      now += ms;
      return Promise.resolve();
    },
    after: () => () => undefined,
  };
}

/** A read answer of `n` rows, each `{ text }` of `chars` characters. */
function readOf(n: number, chars = 10, offset = 0): ReadListResult {
  return {
    total: n + offset,
    returned: n,
    offset,
    page_content: {
      rows: Array.from({ length: n }, (_, i) => ({ text: `${String(i)}`.padEnd(chars, 'x') })),
    },
  };
}

function makeDeps(overrides: Partial<FlowDeps> = {}): FlowDeps {
  return {
    performFind: vi.fn(async () => ({
      ok: true,
      result: { matched: true, selector: '#found' },
    })) as FlowDeps['performFind'],
    performClick: vi.fn(async () => ({
      ok: true,
      result: { clicked: '#x', tag: 'button' },
    })) as FlowDeps['performClick'],
    performType: vi.fn() as unknown as FlowDeps['performType'],
    performPress: vi.fn() as unknown as FlowDeps['performPress'],
    performWaitFor: vi.fn(async () => ({
      ok: true,
      result: { matched: true, elapsed_ms: 1, checks: 1 },
    })) as FlowDeps['performWaitFor'],
    performDrag: vi.fn() as unknown as FlowDeps['performDrag'],
    performReadList: vi.fn(async () => ({ ok: true as const, result: readOf(2) })),
    buildRecoverySnapshot: vi.fn(async () => ({ title: 'recovered', interactive: [] })),
    clock: fakeClock(),
    ...overrides,
  };
}

const bytesOf = (value: unknown): number => utf8ByteLength(JSON.stringify(value));

/** Bytes of a result's read_list entries ({ ok, read }), repeat bodies included. */
function entryBytes(results: unknown[]): number {
  let sum = 0;
  for (const e of results) {
    if (typeof e !== 'object' || e === null) continue;
    if ('read' in e) sum += bytesOf(e);
    const its = (e as { iterations?: unknown[][]; partial_iteration?: unknown[] }).iterations;
    for (const it of its ?? []) sum += entryBytes(it);
    const partial = (e as { partial_iteration?: unknown[] }).partial_iteration;
    if (partial) sum += entryBytes(partial);
  }
  return sum;
}

const SPENT =
  "read_list: the flow's read budget of 65536 bytes is spent: read the rest with browser.read and offset";

describe('read_list step', () => {
  test('runs the read with the step params and puts it in the result as { ok, read }', async () => {
    const deps = makeDeps();
    const params = {
      rows: '#orders tr',
      fields: { name: { selector: '.name' } },
      max_rows: 5,
      min_rows: 1,
      timeout_ms: 300,
    };
    const result = await runFlow([{ click: { selector: '#load' } }, { read_list: params }], deps);
    expect(result).toEqual({
      ok: true,
      steps_completed: 2,
      results: [{ ok: true }, { ok: true, read: readOf(2) }],
    });
    expect(deps.performReadList).toHaveBeenCalledWith(params);
  });

  test('neither consumes nor sets the implicit target', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [{ find: { text: 'Load' } }, { read_list: { rows: 'li' } }, { click: {} }],
      deps,
    );
    expect(result.ok).toBe(true);
    // The click still got the find's selector: the read in between left it.
    expect(deps.performClick).toHaveBeenCalledWith(expect.objectContaining({ selector: '#found' }));
  });

  test('runs once per iteration inside a repeat', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [
        {
          repeat: {
            max_iterations: 3,
            steps: [{ click: { selector: '#next' } }, { read_list: { rows: 'li' } }],
          },
        },
      ],
      deps,
    );
    expect(result).toMatchObject({
      ok: true,
      results: [
        {
          iterations_completed: 3,
          stopped_by: 'max_iterations',
          iterations: [
            [{ ok: true }, { ok: true, read: readOf(2) }],
            [{ ok: true }, { ok: true, read: readOf(2) }],
            [{ ok: true }, { ok: true, read: readOf(2) }],
          ],
        },
      ],
    });
    expect(deps.performReadList).toHaveBeenCalledTimes(3);
  });

  test('a transport without performReadList fails the step, nothing read', async () => {
    const deps = makeDeps({ performReadList: undefined });
    const result = await runFlow([{ read_list: { rows: 'li' } }], deps);
    expect(result).toMatchObject({
      ok: false,
      failed_step: 0,
      step_kind: 'read_list',
      error: 'read_list: this browser-link transport does not run read_list steps',
    });
  });

  test('records its measurement step with kind read_list', async () => {
    const records: StepRecord[] = [];
    await runFlow([{ read_list: { rows: 'li' } }], {
      ...makeDeps(),
      onStep: (r) => records.push(r),
    });
    expect(MEASURE_STEP_KINDS).toContain('read_list');
    expect(records).toEqual([
      expect.objectContaining({ step: 0, kind: 'read_list', outcome: 'ok', error_class: null }),
    ]);
  });
});

describe('read_list step: one byte cap for the whole flow result', () => {
  test('the cap is 64 KiB of reads per flow', () => {
    expect(MAX_FLOW_READ_BYTES).toBe(65_536);
  });

  test('reads add up; the read that crosses the cap is cut at a whole row and marked', async () => {
    // Each read is about 30 KB: two fit, the third is cut, the fourth keeps no row.
    const big = readOf(30, 1_000);
    const withHidden: ReadListResult = {
      ...big,
      hidden: [
        { row: 1, field: 'text', reason: 'hidden-input' },
        { row: 29, field: 'text', reason: 'hidden-input' },
      ],
      frames: [{ row: 28, frame: 'iframe#f' }],
    };
    const deps = makeDeps({
      performReadList: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, result: big })
        .mockResolvedValueOnce({ ok: true, result: big })
        .mockResolvedValueOnce({ ok: true, result: withHidden }) as FlowDeps['performReadList'],
    });
    const steps: FlowStep[] = [
      { read_list: { rows: 'li' } },
      { read_list: { rows: 'li' } },
      { read_list: { rows: 'li' } },
    ];
    const result = await runFlow(steps, deps);
    if (!result.ok) throw new Error('flow failed');
    const reads = result.results.map((e) => (e as { read: ReadListResult }).read);
    expect(reads[0]).toEqual(big);
    expect(reads[1]).toEqual(big);

    const third = reads[2];
    const kept = third.page_content.rows.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(30);
    expect(third.returned).toBe(kept);
    expect(third.page_content.rows).toEqual(big.page_content.rows.slice(0, kept));
    expect(third.truncated).toEqual({
      flow_bytes: 30 - kept,
      next_offset: kept,
      hint: FLOW_READ_CAP_HINT,
    });
    // Row-indexed notes of dropped rows go with them.
    expect(third.hidden).toEqual([{ row: 1, field: 'text', reason: 'hidden-input' }]);
    expect(third.frames).toBeUndefined();
    // Every read_list entry, wrapper included, fits the cap.
    expect(entryBytes(result.results)).toBeLessThanOrEqual(MAX_FLOW_READ_BYTES);
  });

  test('a read with no row that fits keeps its counts and says why; the hint appears once per flow', async () => {
    // One row larger than the whole cap: nothing of it fits, the mark does.
    const deps = makeDeps({
      performReadList: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, result: readOf(1, 70_000) })
        .mockResolvedValueOnce({
          ok: true,
          result: readOf(1, 70_000, 7),
        }) as FlowDeps['performReadList'],
    });
    const result = await runFlow(
      [{ read_list: { rows: 'li' } }, { read_list: { rows: 'li', offset: 7 } }],
      deps,
    );
    if (!result.ok) throw new Error('flow failed');
    const reads = result.results.map((e) => (e as { read: ReadListResult }).read);
    expect(reads[0]).toEqual({
      total: 1,
      returned: 0,
      offset: 0,
      page_content: { rows: [] },
      truncated: { flow_bytes: 1, reason: 'flow_max_bytes', hint: FLOW_READ_CAP_HINT },
    });
    expect(reads[1]).toEqual({
      total: 8,
      returned: 0,
      offset: 7,
      page_content: { rows: [] },
      truncated: { flow_bytes: 1, reason: 'flow_max_bytes' },
    });
    expect(JSON.stringify(result).split(FLOW_READ_CAP_HINT).length - 1).toBe(1);
  });

  test('a cut keeps the page’s own marks and replaces a next_offset that no longer holds', async () => {
    const pageCut: ReadListResult = {
      ...readOf(40, 1_000),
      total: 100,
      truncated: { rows: 60, next_offset: 40, fields: [{ row: 39, fields: ['text'] }], hint: 'h' },
    };
    const deps = makeDeps({
      performReadList: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, result: readOf(40, 1_000) })
        .mockResolvedValueOnce({ ok: true, result: pageCut }) as FlowDeps['performReadList'],
    });
    const result = await runFlow(
      [{ read_list: { rows: 'li' } }, { read_list: { rows: 'li' } }],
      deps,
    );
    if (!result.ok) throw new Error('flow failed');
    const second = (result.results[1] as { read: ReadListResult }).read;
    const kept = second.page_content.rows.length;
    expect(kept).toBeLessThan(40);
    expect(second.truncated).toEqual({
      rows: 60,
      flow_bytes: 40 - kept,
      next_offset: kept,
      hint: FLOW_READ_CAP_HINT,
    });
  });

  test('the cap spans repeat iterations and covers the partial result of a timeout', async () => {
    let t = 0;
    const clock: Clock = {
      now: () => t,
      sleep: (ms) => {
        t += ms;
        return Promise.resolve();
      },
      after: () => () => undefined,
    };
    const deps = makeDeps({
      clock,
      // Each read takes 10 ms of the run's time and returns about 20 KB.
      performReadList: vi.fn(async () => {
        t += 10;
        return { ok: true as const, result: readOf(20, 1_000) };
      }) as FlowDeps['performReadList'],
      deadlineAt: 35,
    });
    const result = await runFlow(
      [{ repeat: { max_iterations: 10, steps: [{ read_list: { rows: 'li' } }] } }],
      deps,
    );
    expect(result).toMatchObject({ ok: true, stopped_by: 'timeout' });
    if (!result.ok) return;
    const repeat = result.results[0] as { iterations: { read: ReadListResult }[][] };
    const reads = repeat.iterations.map((it) => it[0].read);
    expect(reads).toHaveLength(4);
    expect(entryBytes(result.results)).toBeLessThanOrEqual(MAX_FLOW_READ_BYTES);
    expect(reads[3].truncated).toMatchObject({ flow_bytes: expect.any(Number) });
  });

  test('a cancelled run keeps only what fit', async () => {
    let reads = 0;
    const deps = makeDeps({
      performReadList: vi.fn(async () => {
        reads += 1;
        return { ok: true as const, result: readOf(40, 1_000) };
      }) as FlowDeps['performReadList'],
      shouldCancel: () => reads >= 2,
    });
    const result = await runFlow(
      [{ read_list: { rows: 'li' } }, { read_list: { rows: 'li' } }, { read_list: { rows: 'li' } }],
      deps,
    );
    expect(result).toMatchObject({ ok: true, stopped_by: 'cancelled', steps_completed: 2 });
    if (!result.ok) return;
    expect(entryBytes(result.results)).toBeLessThanOrEqual(MAX_FLOW_READ_BYTES);
    expect((result.results[1] as { read: ReadListResult }).read.truncated).toMatchObject({
      flow_bytes: expect.any(Number),
    });
  });
});

describe('read_list step: a spent budget ends the flow', () => {
  /** The most a failed flow adds besides reads: `failure` is bounded to
   * MAX_FLOW_FAILURE_BYTES (2 KiB) and the recovery snapshot to 4 KiB; the
   * rest of a FlowFailure is a few short fields. */
  const FAILURE_OVERHEAD = 8_192;

  test('a 500-iteration repeat over a long list stays within the cap and fails once it is spent', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: true as const,
        result: readOf(60, 1_000),
      })) as FlowDeps['performReadList'],
    });
    const result = await runFlow(
      [{ repeat: { max_iterations: 500, steps: [{ read_list: { rows: 'li' } }] } }],
      deps,
    );
    expect(bytesOf(result)).toBeLessThanOrEqual(MAX_FLOW_READ_BYTES + FAILURE_OVERHEAD);
    expect(result).toMatchObject({
      ok: false,
      step_kind: 'repeat',
      error: expect.stringContaining(SPENT) as unknown,
      failure: { kind: 'read_list', class: 'other', expected: { rows: 'li' } },
    });
    // It stopped as soon as the budget was spent, not after 500 reads.
    expect((deps.performReadList as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThan(10);
  });

  test('at the top level the failing step is the read that found no room', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: true as const,
        result: readOf(70, 1_000),
      })) as FlowDeps['performReadList'],
    });
    const steps: FlowStep[] = Array.from({ length: 4 }, () => ({ read_list: { rows: 'li' } }));
    const result = await runFlow(steps, deps);
    expect(result).toMatchObject({ ok: false, step_kind: 'read_list', error: SPENT });
    expect(bytesOf(result)).toBeLessThanOrEqual(MAX_FLOW_READ_BYTES + FAILURE_OVERHEAD);
  });
});

describe('read_list step: cancel during a min_rows wait', () => {
  test('a read the transport stopped mid-wait ends the flow as cancelled, not as a failure', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: false as const,
        error: 'cancelled',
        errorClass: 'other' as const,
        cancelled: true as const,
      })) as FlowDeps['performReadList'],
      shouldCancel: (() => {
        let n = 0;
        // false before the step, true once the read came back cancelled
        return () => n++ > 0;
      })(),
    });
    const result = await runFlow(
      [
        { read_list: { rows: 'li', min_rows: 5, timeout_ms: 30_000 } },
        { click: { selector: '#x' } },
      ],
      deps,
    );
    expect(result).toEqual({ ok: true, stopped_by: 'cancelled', steps_completed: 0, results: [] });
    expect(deps.performClick).not.toHaveBeenCalled();
  });
});

describe('read_list step: dry run', () => {
  test('projects the step and never reads the page, at the top level or in a repeat', async () => {
    const deps = makeDeps();
    const result = await runFlow(
      [
        { read_list: { rows: 'li' } },
        { repeat: { max_iterations: 2, steps: [{ read_list: { rows: 'tr' } }] } },
      ],
      deps,
      { dryRun: true },
    );
    expect(result).toEqual({
      ok: true,
      dry_run: true,
      steps_completed: 0,
      results: [
        { step: 'read_list' },
        {
          step: 'repeat',
          max_iterations: 2,
          inner_steps: 1,
          delay_ms: 0,
          would_start: true,
        },
      ],
    });
    expect(deps.performReadList).not.toHaveBeenCalled();
  });
});

describe('read_list step: failures', () => {
  test('min_rows not reached: class timeout, found count and time, rows echoed, recovery snapshot', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: false as const,
        error: 'found 1 rows, fewer than min_rows 4 after 250ms',
        errorClass: 'timeout' as const,
        found: { count: 1, elapsed_ms: 250 },
      })),
    });
    const result = await runFlow(
      [
        { click: { selector: '#go' } },
        { read_list: { rows: '#log li', min_rows: 4, timeout_ms: 250 } },
      ],
      deps,
    );
    expect(result).toEqual({
      ok: false,
      failed_step: 1,
      step_kind: 'read_list',
      error: 'read_list: found 1 rows, fewer than min_rows 4 after 250ms',
      steps_completed: 1,
      failure: {
        kind: 'read_list',
        class: 'timeout',
        expected: { rows: '#log li' },
        found: { count: 1, elapsed_ms: 250 },
      },
      recovery_snapshot: { title: 'recovered', interactive: [] },
    });
  });

  test('within_selector matched nothing: class not-found, count 0', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: false as const,
        error: 'within_selector matched nothing',
        errorClass: 'not-found' as const,
        found: { count: 0 },
      })),
    });
    const result = await runFlow([{ read_list: { rows: 'li', within_selector: '#x' } }], deps);
    expect(result).toMatchObject({
      ok: false,
      error: 'read_list: within_selector matched nothing',
      failure: { kind: 'read_list', class: 'not-found', found: { count: 0 } },
    });
  });

  test('an invalid selector: class other, no found', async () => {
    const deps = makeDeps({
      performReadList: vi.fn(async () => ({
        ok: false as const,
        error: "rows is not a valid selector: 'li[[' is not a valid selector.",
        errorClass: 'other' as const,
      })),
    });
    const result = await runFlow([{ read_list: { rows: 'li[[' } }], deps);
    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'read_list', class: 'other', expected: { rows: 'li[[' } },
    });
    expect((result as { failure: { found?: unknown } }).failure.found).toBeUndefined();
  });

  test('inside a repeat: the inner place is named and the measurement records the class', async () => {
    const records: StepRecord[] = [];
    const deps = makeDeps({
      performReadList: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, result: readOf(1) })
        .mockResolvedValueOnce({
          ok: false,
          error: 'found 0 rows, fewer than min_rows 1 after 0ms',
          errorClass: 'unmatched',
          found: { count: 0, elapsed_ms: 0 },
        }) as FlowDeps['performReadList'],
      onStep: (r) => records.push(r),
    });
    const result = await runFlow(
      [{ repeat: { max_iterations: 3, steps: [{ read_list: { rows: 'li', min_rows: 1 } }] } }],
      deps,
    );
    expect(result).toMatchObject({
      ok: false,
      step_kind: 'repeat',
      error:
        'repeat: iteration 1, step 0 (read_list) failed — read_list: found 0 rows, fewer than min_rows 1 after 0ms',
      failure: { kind: 'read_list', class: 'unmatched', iteration: 1, inner: 0 },
    });
    expect(records).toContainEqual(
      expect.objectContaining({
        kind: 'read_list',
        outcome: 'error',
        error_class: 'unmatched',
        iteration: 1,
        inner: 0,
      }),
    );
  });
});
