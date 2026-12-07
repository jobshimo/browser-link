// The one intake of a `flow-finished` event, shared by the extension bridge
// and cdp-direct: the measurement
// carrier is lifted off before the event reaches the log `browser.events`
// reads.
import { describe, expect, test, vi } from 'vitest';
import { MEASURE_KEY, type MeasureCarrier } from '../generated/core/index.js';
import { BridgeEventLog } from './events.js';
import { addFlowFinished, liftFlowMeasure } from './flow-finished.js';

const STEP = {
  seq: 0,
  step: 0,
  iteration: null,
  inner: null,
  kind: 'click',
  outcome: 'ok',
  stopped_by: null,
  error_class: null,
  duration_ms: 4,
} as const;

const CARRIER: MeasureCarrier = { v: 1, steps: [STEP], steps_dropped: 2 };

describe('liftFlowMeasure', () => {
  test('takes the key off the event data and narrows what it held', () => {
    const data: Record<string, unknown> = {
      flow_id: 'f',
      state: 'completed',
      [MEASURE_KEY]: { v: 1, steps: [STEP, { ...STEP, seq: 1, kind: 'evaluate' }] },
    };
    expect(liftFlowMeasure(data)).toEqual({ v: 1, steps: [STEP] });
    expect(data).toEqual({ flow_id: 'f', state: 'completed' });
  });

  test('a malformed or absent carrier is removed and yields nothing', () => {
    const data: Record<string, unknown> = { flow_id: 'f', [MEASURE_KEY]: 'page text' };
    expect(liftFlowMeasure(data)).toBeNull();
    expect(data).toEqual({ flow_id: 'f' });
    expect(liftFlowMeasure({ flow_id: 'f' })).toBeNull();
  });
});

describe('addFlowFinished', () => {
  test('browser.events never shows the carrier', () => {
    const events = new BridgeEventLog();
    const seen = vi.fn();
    addFlowFinished(
      events,
      { flow_id: 'f1', state: 'completed', detached: true, [MEASURE_KEY]: CARRIER },
      seen,
    );
    // No sink wired (the trail is off): still removed.
    addFlowFinished(events, { flow_id: 'f2', state: 'failed', [MEASURE_KEY]: CARRIER });
    const recent = events.recent();
    expect(recent.map((e) => e.kind)).toEqual(['flow-finished', 'flow-finished']);
    expect(JSON.stringify(recent)).not.toContain(MEASURE_KEY);
    expect(recent[0].data).toEqual({ flow_id: 'f1', state: 'completed', detached: true });
    expect(seen).toHaveBeenCalledExactlyOnceWith('f1', CARRIER);
  });

  test('an event without a flow id records nothing, and a throwing sink never drops the event', () => {
    const events = new BridgeEventLog();
    const seen = vi.fn();
    addFlowFinished(events, { [MEASURE_KEY]: CARRIER }, seen);
    expect(seen).not.toHaveBeenCalled();
    addFlowFinished(events, { flow_id: 'f3', [MEASURE_KEY]: CARRIER }, () => {
      throw new Error('disk full');
    });
    expect(events.recent().map((e) => e.data)).toEqual([{}, { flow_id: 'f3' }]);
  });
});
