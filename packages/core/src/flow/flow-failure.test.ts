/**
 * The bounded `failure` a failed flow answers with: what each failure kind carries, when
 * the recovery snapshot is built by default, `on_failure`, the byte bounds,
 * and that neither `failure` nor page text reaches the flow history or the
 * detached record.
 */
import { describe, expect, test, vi } from 'vitest';
import type { Clock } from '../ports/clock.js';
import { resolveExpectParams, verifyExpect } from '../support/expect.js';
import { utf8ByteLength } from '../support/utf8.js';
import { finishedDetachedFlowRecord } from './detached-flows.js';
import { runFlow, type FlowDeps, type FlowFailure, type FlowStep } from './flow-engine.js';
import { toHistoryEntry } from './flow-history.js';
import type { FlowRun } from './flow-run.js';

const clock: Clock = {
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

const SNAPSHOT = { title: 'recovered', url: 'http://127.0.0.1/', interactive: [] };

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
      result: { typed: 5 },
    })) as FlowDeps['performType'],
    performPress: vi.fn(async () => ({
      ok: true,
      result: { key: 'Enter', modifiers: [] },
    })) as FlowDeps['performPress'],
    performWaitFor: vi.fn(async () => ({
      ok: true,
      result: { matched: true, elapsed_ms: 10, checks: 1 },
    })) as FlowDeps['performWaitFor'],
    performDrag: vi.fn(async () => ({ ok: false, error: 'unused' })) as FlowDeps['performDrag'],
    buildRecoverySnapshot: vi.fn(async () => SNAPSHOT),
    clock,
    ...overrides,
  };
}

async function failed(
  steps: FlowStep[],
  deps: FlowDeps,
  options: Parameters<typeof runFlow>[2] = {},
): Promise<FlowFailure> {
  const result = await runFlow(steps, deps, options);
  if (result.ok) throw new Error('expected a failure');
  return result;
}

const NEAR_MISSES = [
  { text: 'Save draft', selector: '#save-draft', ref: 'd1:e4', role: 'button' },
  { text: 'Saved items', selector: 'a.saved' },
];

const notFoundFind = (extra: Record<string, unknown> = {}): FlowDeps['performFind'] =>
  vi.fn(async () => ({
    ok: true,
    result: { matched: false, reason: 'not-found', near_misses: NEAR_MISSES, ...extra },
  })) as FlowDeps['performFind'];

const CANDIDATES = [
  {
    selector: '#row-4 button',
    ref: 'd1:e9',
    text: 'Delete order 55912 for Jane Doe',
    tag: 'button',
  },
  { selector: '#row-5 button', text: 'Delete order 55913 for John Roe', tag: 'button' },
];

const multipleFind = (): FlowDeps['performFind'] =>
  vi.fn(async () => ({
    ok: true,
    result: {
      matched: false,
      reason: 'multiple-matches',
      candidates: CANDIDATES,
      truncated: { candidates: 3, next_offset: { candidates: 2 }, hint: 'cut' },
    },
  })) as FlowDeps['performFind'];

describe('flow failure — what each kind carries', () => {
  test('find not-found failure carries near_misses as candidates', async () => {
    const deps = makeDeps({ performFind: notFoundFind() });
    const result = await failed([{ find: { text: 'Save', role: 'button' } }], deps);
    expect(result.failure).toEqual({
      kind: 'find',
      class: 'not-found',
      expected: { text: 'Save', role: 'button' },
      found: {
        count: 0,
        candidates: [
          { selector: '#save-draft', ref: 'd1:e4', text: 'Save draft', role: 'button' },
          { selector: 'a.saved', text: 'Saved items' },
        ],
      },
    });
  });

  test('find multiple-matches failure carries candidates and more', async () => {
    const deps = makeDeps({ performFind: multipleFind() });
    const result = await failed([{ find: { text: 'Delete' } }], deps);
    expect(result.failure.class).toBe('multiple-matches');
    expect(result.failure.found).toEqual({
      count: 5,
      candidates: [
        {
          selector: '#row-4 button',
          ref: 'd1:e9',
          text: 'Delete order 55912 for Jane Doe',
          tag: 'button',
        },
        { selector: '#row-5 button', text: 'Delete order 55913 for John Roe', tag: 'button' },
      ],
      more: 3,
    });
    // The error names the count and where the candidates are, never them.
    expect(result.error).not.toContain('Jane Doe');
    expect(result.error).not.toContain('#row-4');
    expect(result.error).toMatch(/^find: multiple-matches/);
  });

  test('role-excluded find failure carries the note', async () => {
    const note = 'text matched 1 element but none with role "button" — closest: <a> "Save"';
    const deps = makeDeps({ performFind: notFoundFind({ error: note }) });
    const result = await failed([{ find: { text: 'Save', role: 'button' } }], deps);
    expect(result.failure.found?.note).toBe(note);
    expect(result.error).not.toContain('closest');
  });

  test('click not-found failure carries class not-found and count 0', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'Element not found: #gone' })),
    });
    const result = await failed([{ click: { selector: '#gone' } }], deps);
    expect(result.failure).toEqual({
      kind: 'click',
      class: 'not-found',
      expected: { selector: '#gone' },
      found: { count: 0 },
    });
    // No candidates to act on: the bounded snapshot stays by default.
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
  });

  test('type not-found failure keeps the snapshot and never echoes the typed text', async () => {
    const deps = makeDeps({
      performType: vi.fn(async () => ({ ok: false, error: 'Element not found: #pw' })),
    });
    const result = await failed([{ type: { selector: '#pw', text: 'hunter2' } }], deps);
    expect(result.failure).toEqual({
      kind: 'type',
      class: 'not-found',
      expected: { selector: '#pw' },
      found: { count: 0 },
    });
    expect(JSON.stringify(result.failure)).not.toContain('hunter2');
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
  });

  test('wait_for timeout failure carries elapsed_ms', async () => {
    const deps = makeDeps({
      performWaitFor: vi.fn(async () => ({
        ok: true,
        result: { matched: false, elapsed_ms: 1200, checks: 7, reason: 'timeout' },
      })) as FlowDeps['performWaitFor'],
    });
    const result = await failed(
      [{ wait_for: { selector: '#ready', condition: 'visible', timeout_ms: 1200 } }],
      deps,
    );
    expect(result.failure).toEqual({
      kind: 'wait_for',
      class: 'timeout',
      expected: { selector: '#ready', condition: 'visible' },
      found: { elapsed_ms: 1200 },
    });
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
  });

  test('repeat inner failure carries iteration and inner', async () => {
    let calls = 0;
    const deps = makeDeps({
      performClick: vi.fn(async () => {
        calls += 1;
        return calls < 4
          ? { ok: true, result: { clicked: '#x', tag: 'button' } }
          : { ok: false, error: 'Element not found: #next' };
      }) as FlowDeps['performClick'],
    });
    const result = await failed(
      [
        {
          repeat: {
            max_iterations: 5,
            steps: [{ click: { selector: '#x' } }, { click: { selector: '#next' } }],
          },
        },
      ],
      deps,
    );
    expect(result.step_kind).toBe('repeat');
    expect(result.failure).toMatchObject({
      kind: 'click',
      class: 'not-found',
      expected: { selector: '#next' },
      iteration: 1,
      inner: 1,
    });
  });

  test('failed expect carries the unmet key, the url, the selector state and elapsed time', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: false,
        error: 'expectation not met: url_changed, selector_appears "#done" after 3000ms',
        detail: {
          expect: {
            unmet: ['url_changed', 'selector_appears'],
            url: 'http://127.0.0.1/form',
            selector_state: 'present-hidden',
            elapsed_ms: 3000,
          },
        },
      })) as FlowDeps['performClick'],
    });
    const result = await failed(
      [{ click: { selector: '#next', expect: { url_changed: true, selector_appears: '#done' } } }],
      deps,
    );
    expect(result.failure).toEqual({
      kind: 'click',
      class: 'expect-failed',
      expected: { selector: '#next', expect: ['url_changed', 'selector_appears'] },
      found: {
        unmet: ['url_changed', 'selector_appears'],
        url: 'http://127.0.0.1/form',
        selector_state: 'present-hidden',
        elapsed_ms: 3000,
      },
    });
    // The page state is the missing information: the snapshot stays.
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
  });

  test('a step whose expectation failed after the action carries the same facts as a single action', async () => {
    const spec = resolveExpectParams({ selector_appears: '#on', timeout_ms: 1 })!;
    const deps = makeDeps({
      performClick: vi.fn(async () => {
        const verdict = await verifyExpect(
          async () => ({ url: 'u', selector_appears: false, selector_appears_attached: true }),
          spec,
          { url: 'u' },
          undefined,
          clock,
        );
        if (verdict.ok) throw new Error('expected an unmet expectation');
        return { ok: false, error: verdict.error, detail: { expect: verdict.failure } };
      }) as FlowDeps['performClick'],
    });
    const result = await failed(
      [{ click: { selector: '#pick', expect: { selector_appears: '#on', timeout_ms: 1 } } }],
      deps,
    );
    expect(result.error).toMatch(
      /^expectation not met: selector_appears "#on" \(matched, but nothing visible\) after \d+ms; the action was dispatched, so check the page before repeating it$/,
    );
    expect(result.failure.found).toEqual({
      unmet: ['selector_appears'],
      selector_state: 'present-hidden',
      action_dispatched: true,
      elapsed_ms: expect.any(Number),
    });
  });

  test('a step whose expectation held before the action does not claim the action was dispatched', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: false,
        error: 'expectation not met: selector_appears "#on" was already present before the action',
        detail: {
          expect: {
            unmet: ['selector_appears'],
            held_before: true,
            selector_state: 'present',
            elapsed_ms: 0,
          },
        },
      })) as FlowDeps['performClick'],
    });
    const result = await failed(
      [{ click: { selector: '#pick', expect: { selector_appears: '#on' } } }],
      deps,
    );
    expect(result.failure.found).toEqual({
      unmet: ['selector_appears'],
      held_before: true,
      selector_state: 'present',
      elapsed_ms: 0,
    });
  });

  test('click occluded failure carries the blocker in the note', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({
        ok: false,
        error:
          'Element covered by div.modal-backdrop — click the covering element or dismiss it first',
        detail: { note: 'blocker: div.modal-backdrop' },
      })) as FlowDeps['performClick'],
    });
    const result = await failed([{ click: { selector: '#save' } }], deps);
    expect(result.failure.found).toEqual({ note: 'blocker: div.modal-backdrop' });
  });
});

describe('flow failure — the recovery snapshot', () => {
  test('no recovery snapshot is built by default when failure carries candidates', async () => {
    const deps = makeDeps({ performFind: notFoundFind() });
    const result = await failed([{ find: { text: 'Save' } }], deps);
    expect(result.recovery_snapshot).toBeNull();
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('a find not-found with no near miss keeps the snapshot', async () => {
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: { matched: false, reason: 'not-found' },
      })) as FlowDeps['performFind'],
    });
    const result = await failed([{ find: { text: 'Nothing like it' } }], deps);
    expect(result.failure.found).toEqual({ count: 0 });
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
  });

  test('on_failure snapshot builds the recovery snapshot as before', async () => {
    const deps = makeDeps({ performFind: multipleFind() });
    const result = await failed([{ find: { text: 'Delete' } }], deps, { onFailure: 'snapshot' });
    expect(result.recovery_snapshot).toEqual(SNAPSHOT);
    expect(deps.buildRecoverySnapshot).toHaveBeenCalledOnce();
  });

  test('on_failure none skips the snapshot a click not-found keeps by default', async () => {
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'Element not found: #gone' })),
    });
    const result = await failed([{ click: { selector: '#gone' } }], deps, { onFailure: 'none' });
    expect(result.recovery_snapshot).toBeNull();
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('validation failure never builds a snapshot', async () => {
    const deps = makeDeps();
    const shapes: FlowStep[][] = [
      [],
      [{ mystery: {} } as unknown as FlowStep],
      [{ click: {} }],
      [{ sleep: { ms: 0 } }],
      [{ repeat: { max_iterations: 0, steps: [{ click: { selector: '#a' } }] } }],
    ];
    for (const steps of shapes) {
      const result = await failed(steps, deps);
      expect(result.recovery_snapshot).toBeNull();
      expect(result.failure.found).toBeUndefined();
    }
    const empty = await failed([], deps);
    expect(empty.failure).toEqual({ kind: 'none', class: 'other', expected: {} });
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('dialog failure carries failure with class dialog and a null snapshot', async () => {
    let open: { type: string; message: string } | undefined;
    const deps = makeDeps({
      performClick: vi.fn(async () => {
        open = { type: 'confirm', message: 'Delete order 55912 for Jane Doe?' };
        return { ok: true, result: { clicked: '#del', tag: 'button' } };
      }) as FlowDeps['performClick'],
      openDialog: () => open,
    });
    const result = await failed([{ click: { selector: '#del' } }], deps, {
      onFailure: 'snapshot',
    });
    expect(result.failure).toEqual({
      kind: 'click',
      class: 'dialog',
      expected: { selector: '#del' },
    });
    expect(result.recovery_snapshot).toBeNull();
    expect(result.dialog).toEqual({ type: 'confirm', message: 'Delete order 55912 for Jane Doe?' });
    // The message is in `dialog`, never in `error`.
    expect(result.error).not.toContain('Jane Doe');
    expect(deps.buildRecoverySnapshot).not.toHaveBeenCalled();
  });

  test('the recovery snapshot is bounded to 4096 bytes, dropping entries from the end and marking the cut', async () => {
    const long = 'x'.repeat(600);
    const interactive = Array.from({ length: 40 }, (_, i) => ({
      tag: 'a',
      role: 'a',
      selector: `#link-${i}`,
      href: `http://127.0.0.1/${long}`,
      text: `Link ${i}`,
    }));
    const deps = makeDeps({
      performClick: vi.fn(async () => ({ ok: false, error: 'Element not found: #gone' })),
      buildRecoverySnapshot: vi.fn(async () => ({
        title: 'T',
        url: `http://127.0.0.1/${long}`,
        interactive,
      })),
    });
    const result = await failed([{ click: { selector: '#gone' } }], deps);
    const snapshot = result.recovery_snapshot as {
      url: string;
      interactive: { selector: string; href: string }[];
      byte_cut: { max_bytes: number; dropped_entries: number; shortened_fields: number };
      truncated: { interactive: number; next_offset: { interactive: number } };
    };
    expect(utf8ByteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(4096);
    expect(snapshot.url.length).toBeLessThanOrEqual(201);
    expect(snapshot.interactive[0].selector).toBe('#link-0');
    expect(snapshot.interactive[0].href.length).toBeLessThanOrEqual(201);
    const kept = snapshot.interactive.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(40);
    expect(snapshot.byte_cut.max_bytes).toBe(4096);
    expect(snapshot.byte_cut.dropped_entries).toBe(40 - kept);
    expect(snapshot.truncated.interactive).toBe(40 - kept);
    expect(snapshot.truncated.next_offset.interactive).toBe(kept);
  });
});

describe('flow failure — bounds and privacy', () => {
  test('failure stays under 2048 bytes with long selectors', async () => {
    const long = 'y'.repeat(900);
    const deps = makeDeps({
      performFind: vi.fn(async () => ({
        ok: true,
        result: {
          matched: false,
          reason: 'multiple-matches',
          candidates: Array.from({ length: 5 }, (_, i) => ({
            selector: `#c${i}-${long}`,
            text: `candidate ${i} ${long}`,
            tag: 'button',
          })),
        },
      })) as FlowDeps['performFind'],
    });
    const result = await failed([{ find: { text: `Delete ${long}` } }], deps);
    expect(utf8ByteLength(JSON.stringify(result.failure))).toBeLessThanOrEqual(2048);
    const found = result.failure.found!;
    const kept = found.candidates?.length ?? 0;
    expect(kept).toBeGreaterThan(0);
    expect(kept + (found.more ?? 0)).toBe(5);
    for (const c of found.candidates ?? []) expect(c.selector.length).toBeLessThanOrEqual(201);
    expect(result.failure.expected.text!.length).toBeLessThanOrEqual(201);
  });

  test('a multiple-matches failure leaves no candidate text in the history or the detached record', async () => {
    const deps = makeDeps({ performFind: multipleFind() });
    const result = await failed([{ find: { text: 'Delete' } }], deps, { onFailure: 'snapshot' });
    const run: FlowRun = {
      flowId: 'flow_1',
      tabId: 1,
      title: '',
      startedAt: 1_000,
      steps: 1,
      cancelled: false,
      progress: { step: 1, steps: 1 },
      detached: true,
    };
    for (const stored of [
      toHistoryEntry(run, result, 2_000),
      finishedDetachedFlowRecord(run, result, 2_000),
    ]) {
      const serialized = JSON.stringify(stored);
      expect(serialized).not.toContain('Jane Doe');
      expect(serialized).not.toContain('55912');
      expect(serialized).not.toContain('#row-4');
      expect(serialized).not.toContain('Delete order');
      expect(serialized).not.toContain('recovered');
      expect(stored).not.toHaveProperty('failure');
    }
  });
});
