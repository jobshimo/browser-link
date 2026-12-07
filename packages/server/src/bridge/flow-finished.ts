/**
 * The one intake of a detached flow's `flow-finished` summary, for both
 * transports: the extension's
 * `bridge.event` (`ws-bridge.ts`) and cdp-direct's event sink (`server.ts`).
 * The internal measurement carrier is lifted off the event data before the
 * event reaches the log, so `browser.events` never shows it, whether or not
 * the trail is on.
 */
import {
  MEASURE_KEY,
  parseMeasureCarrier,
  type MeasureCarrier,
} from '../generated/core/support/measure.js';
import type { BridgeEventLog } from './events.js';

/** Where a lifted carrier goes: the activity trail's `recordFlowSteps`.
 * Absent when the trail is off. */
export type FlowMeasureSink = (flowId: string, carrier: MeasureCarrier) => void;

/** Remove the carrier from `data` (in place) and return it narrowed; null
 * when there was none or it was malformed. Either way the key is gone. */
export function liftFlowMeasure(data: Record<string, unknown>): MeasureCarrier | null {
  if (!Object.prototype.hasOwnProperty.call(data, MEASURE_KEY)) return null;
  const raw = data[MEASURE_KEY];
  Reflect.deleteProperty(data, MEASURE_KEY);
  return parseMeasureCarrier(raw);
}

/** Lift the carrier, hand it to `onMeasure` with the event's flow id, and
 * add the event. A throwing sink never costs the event. */
export function addFlowFinished(
  events: BridgeEventLog,
  data: Record<string, unknown>,
  onMeasure?: FlowMeasureSink,
): void {
  const carrier = liftFlowMeasure(data);
  const flowId = data.flow_id;
  if (carrier !== null && typeof flowId === 'string' && flowId.length > 0) {
    try {
      onMeasure?.(flowId, carrier);
    } catch {
      // Measurement is observation; the event still goes in.
    }
  }
  events.add('flow-finished', data);
}
