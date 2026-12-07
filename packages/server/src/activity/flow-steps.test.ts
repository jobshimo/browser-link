// The `flow_steps` table: per-step flow
// outcomes, keyed `(flow_id, seq)`, and the deletes that keep them with the
// trail rows they belong to.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MeasureCarrier, StepRecord } from '../generated/core/index.js';
import { closeActivityDb, getActivityDb, MAX_ACTIVITY_ROWS, pruneIfDue } from './db.js';
import { flowSteps, recordFlowSteps, summarizeMeasurement } from './flow-steps.js';
import { clear, purgeRange, query, record } from './queries.js';
import type { ActivityInput } from './types.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-flow-steps-test-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

function flowRow(flowId: string, over: Partial<ActivityInput> = {}): ActivityInput {
  return {
    tool: 'browser.flow',
    tabId: 'tab_1',
    transport: 'extension',
    url: null,
    title: null,
    agent: 'claude-code',
    agentPid: 1,
    selector: null,
    payload: null,
    outcome: 'ok',
    error: null,
    durationMs: 40,
    flowId,
    ...over,
  };
}

const step = (seq: number, over: Partial<StepRecord> = {}): StepRecord => ({
  seq,
  step: seq,
  iteration: null,
  inner: null,
  kind: 'click',
  outcome: 'ok',
  stopped_by: null,
  error_class: null,
  duration_ms: 10 + seq,
  ...over,
});

const carrier = (steps: StepRecord[], dropped?: number): MeasureCarrier => ({
  v: 1,
  steps,
  ...(dropped === undefined ? {} : { steps_dropped: dropped }),
});

function stepsDropped(flowId: string): (number | null)[] {
  return (
    getActivityDb()
      .prepare(`SELECT steps_dropped FROM activity WHERE flow_id = ? AND tool = 'browser.flow'`)
      .all(flowId) as { steps_dropped: number | null }[]
  ).map((r) => r.steps_dropped);
}

function stepCount(flowId?: string): number {
  const db = getActivityDb();
  const row = (
    flowId === undefined
      ? db.prepare('SELECT COUNT(*) AS n FROM flow_steps').get()
      : db.prepare('SELECT COUNT(*) AS n FROM flow_steps WHERE flow_id = ?').get(flowId)
  ) as { n: number };
  return row.n;
}

describe('flow_steps storage', () => {
  test('writes one row per record with its position, outcome, class and duration', () => {
    record(flowRow('flow_a'));
    const written = recordFlowSteps(
      'flow_a',
      carrier(
        [
          step(0, { iteration: 0, inner: 1 }),
          step(1, { outcome: 'error', error_class: 'not-found' }),
          step(2, { outcome: 'not-run', stopped_by: 'cancelled', duration_ms: null }),
        ],
        4,
      ),
    );
    expect(written).toBe(3);
    expect(flowSteps('flow_a')).toEqual([
      {
        flowId: 'flow_a',
        seq: 0,
        step: 0,
        iteration: 0,
        inner: 1,
        kind: 'click',
        outcome: 'ok',
        stoppedBy: null,
        errorClass: null,
        durationMs: 10,
        candidates: null,
        considered: null,
        viaDescendant: null,
        needleShare: null,
      },
      {
        flowId: 'flow_a',
        seq: 1,
        step: 1,
        iteration: null,
        inner: null,
        kind: 'click',
        outcome: 'error',
        stoppedBy: null,
        errorClass: 'not-found',
        durationMs: 11,
        candidates: null,
        considered: null,
        viaDescendant: null,
        needleShare: null,
      },
      {
        flowId: 'flow_a',
        seq: 2,
        step: 2,
        iteration: null,
        inner: null,
        kind: 'click',
        outcome: 'not-run',
        stoppedBy: 'cancelled',
        errorClass: null,
        durationMs: null,
        candidates: null,
        considered: null,
        viaDescendant: null,
        needleShare: null,
      },
    ]);
    expect(stepsDropped('flow_a')).toEqual([4]);
  });

  test('re-sent flow-finished writes no duplicate rows', () => {
    record(flowRow('flow_b'));
    const sent = carrier([step(0), step(1)], 2);
    expect(recordFlowSteps('flow_b', sent)).toBe(2);
    // The same event again (a reconnect re-sends `eventPending`).
    expect(recordFlowSteps('flow_b', sent)).toBe(0);
    expect(stepCount('flow_b')).toBe(2);
    expect(stepsDropped('flow_b')).toEqual([2]);
  });

  test('steps_dropped lands only on the flow row, never on its status rows', () => {
    record(flowRow('flow_c'));
    record(flowRow('flow_c', { tool: 'browser.flow_status' }));
    recordFlowSteps('flow_c', carrier([step(0)]));
    const rows = getActivityDb()
      .prepare('SELECT tool, steps_dropped FROM activity WHERE flow_id = ? ORDER BY id')
      .all('flow_c');
    expect(rows).toEqual([
      { tool: 'browser.flow', steps_dropped: 0 },
      { tool: 'browser.flow_status', steps_dropped: null },
    ]);
  });

  test('never throws, whatever it is handed', () => {
    const closed = getActivityDb();
    closeActivityDb();
    expect(recordFlowSteps('flow_x', carrier([step(0)]), closed)).toBe(0);
    expect(recordFlowSteps('', carrier([step(0)]))).toBe(0);
  });

  test('browser.activity records carry no step or dropped field', () => {
    record(flowRow('flow_d'));
    recordFlowSteps('flow_d', carrier([step(0)], 3));
    const [rec] = query({ flowId: 'flow_d' }).records;
    expect(Object.keys(rec)).not.toContain('stepsDropped');
    expect(Object.keys(rec)).not.toContain('steps_dropped');
    expect(Object.keys(rec)).not.toContain('steps');
  });
});

describe('deletes keep the steps with their rows', () => {
  test('prune and purge delete steps of deleted rows only', () => {
    const db = getActivityDb();
    // Prune: the oldest flow row goes past the ceiling; the newer one stays.
    record(flowRow('old_flow'));
    recordFlowSteps('old_flow', carrier([step(0), step(1)]));
    db.prepare(`UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'activity'`).run(
      MAX_ACTIVITY_ROWS,
    );
    record(flowRow('new_flow'));
    recordFlowSteps('new_flow', carrier([step(0)]));
    // Steps whose launch row is not written yet are never swept by absence.
    recordFlowSteps('pending_flow', carrier([step(0)]));
    pruneIfDue(db, true);
    expect(stepCount('old_flow')).toBe(0);
    expect(stepCount('new_flow')).toBe(1);
    expect(stepCount('pending_flow')).toBe(1);

    // Purge by range: only the flow rows inside it lose their steps, and a
    // status row in the range does not take a surviving flow's steps.
    db.prepare(
      `UPDATE activity SET at = '2026-01-01T00:00:00.000Z' WHERE flow_id = 'new_flow'`,
    ).run();
    record(flowRow('kept_flow'));
    recordFlowSteps('kept_flow', carrier([step(0), step(1)]));
    record(flowRow('kept_flow', { tool: 'browser.flow_status' }));
    db.prepare(
      `UPDATE activity SET at = '2026-01-01T00:00:00.000Z' WHERE flow_id = 'kept_flow' AND tool = 'browser.flow_status'`,
    ).run();
    purgeRange(
      { from: '2025-12-31T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' },
      { vacuum: false },
    );
    expect(stepCount('new_flow')).toBe(0);
    expect(stepCount('kept_flow')).toBe(2);
    expect(stepCount('pending_flow')).toBe(1);
  });

  test('clear with a bound deletes the steps of the rows it deletes; without one, all', () => {
    const db = getActivityDb();
    record(flowRow('a'));
    recordFlowSteps('a', carrier([step(0)]));
    db.prepare(`UPDATE activity SET at = '2026-01-01T00:00:00.000Z' WHERE flow_id = 'a'`).run();
    record(flowRow('b'));
    recordFlowSteps('b', carrier([step(0)]));
    recordFlowSteps('orphan', carrier([step(0)]));
    clear('2026-06-01T00:00:00.000Z');
    expect(stepCount('a')).toBe(0);
    expect(stepCount('b')).toBe(1);
    expect(stepCount('orphan')).toBe(1);
    clear();
    expect(stepCount()).toBe(0);
  });
});

describe('summarizeMeasurement', () => {
  test('counts step outcomes and error classes of the flows in range', () => {
    record(flowRow('f1', { agentId: 'agent-1' }));
    recordFlowSteps(
      'f1',
      carrier(
        [
          step(0),
          step(1, { outcome: 'error', error_class: 'timeout' }),
          step(2, { outcome: 'not-run' }),
        ],
        5,
      ),
    );
    record(flowRow('f2', { agentId: 'agent-2' }));
    recordFlowSteps('f2', carrier([step(0, { outcome: 'error', error_class: 'timeout' })]));
    expect(summarizeMeasurement()).toEqual({
      flows: 2,
      steps: 4,
      by_outcome: { ok: 1, error: 2, 'not-run': 1 },
      by_error_class: { timeout: 2 },
      steps_dropped: 5,
    });
    expect(summarizeMeasurement(undefined, { agentId: 'agent-2' })).toMatchObject({
      flows: 1,
      steps: 1,
      by_error_class: { timeout: 1 },
    });
  });
});
