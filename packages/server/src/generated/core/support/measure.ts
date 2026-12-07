// GENERATED from packages/core/src/support/measure.ts. Do not edit.
/**
 * The internal measurement carrier.
 *
 * One reserved key on a transport result or a `flow-finished` event carries
 * structural, per-step outcomes of a flow, and how a text find resolved its
 * target, from where it runs (the extension or cdp-direct) to the
 * server's activity store. It is never agent-visible: the
 * server asks for it with `measure: true` and strips it at every intake
 * (`routeToolCall`, both `flow-finished` intakes) before anything else reads
 * the value.
 *
 * Every field is an integer, a boolean, null or a closed enum: no page text,
 * typed value or URL ever goes in (privacy).
 */
import { categorise } from './error-categories.js';
import { ERROR_CLASSES, type ErrorClass } from './error-class.js';
import { utf8ByteLength } from './utf8.js';

/** The reserved key of the carrier on a result or an event's data. */
export const MEASURE_KEY = '__bl_measure';

/** `ok` leaf records kept, first ones first; the rest are counted in
 * `steps_dropped`. Error, not-run and repeat-container records are always
 * kept. */
export const MAX_MEASURE_OK_STEPS = 200;

/** Byte ceiling on one serialized carrier, measured like the detached
 * manifest (UTF-8 bytes of its JSON). Past it, `ok` leaf records are dropped
 * from the end and counted. */
export const MAX_MEASURE_BYTES = 32_000;

export const MEASURE_STEP_KINDS = [
  'find',
  'click',
  'type',
  'press',
  'wait_for',
  'drag',
  'sleep',
  'repeat',
  // The step that reads rows inside a flow.
  'read_list',
] as const;
export type MeasureStepKind = (typeof MEASURE_STEP_KINDS)[number];

export const STEP_OUTCOMES = ['ok', 'error', 'not-run'] as const;
export type StepOutcome = (typeof STEP_OUTCOMES)[number];

export const STEP_STOPS = ['cancelled', 'timeout'] as const;
export type StepStop = (typeof STEP_STOPS)[number];

/** How a find resolved its target; only the text scan is measured. */
export const RESOLUTION_BY = ['text'] as const;
export type ResolutionBy = (typeof RESOLUTION_BY)[number];

/** The needle's length over the matched text's length, bucketed: `whole`
 * >= 0.9, `most` >= 0.5, `part` >= 0.1, `fragment` below. */
export const NEEDLE_SHARES = ['whole', 'most', 'part', 'fragment'] as const;
export type NeedleShare = (typeof NEEDLE_SHARES)[number];

/** The key the in-page find expression (`buildFindJs`) puts the record under;
 * `performFind` takes it off before anything else reads the result. */
export const RESOLUTION_KEY = '__resolution';

/**
 * How a text find resolved, made on
 * every exit of the text scan: never the needle, the matched text or a
 * selector. Internal only: it reaches the activity store through the carrier
 * and never an agent.
 */
export interface ResolutionRecord {
  by: ResolutionBy;
  /** Every match of the scan, not the shown window. */
  candidates: number;
  /** The text matches weighed before the result; at least `candidates`,
   * and equal to it unless a whole-word pick narrowed several matches to
   * one. Absent on a record from a producer that predates it. */
  considered?: number;
  exact: boolean;
  /** A non-native `[role]`, `[onclick]` or `[tabindex]` match, named by its
   * content, whose needle is in none of its direct text nodes. Null unless
   * `candidates` is 1. */
  via_descendant: boolean | null;
  /** Null unless `candidates` is 1. */
  needle_share: NeedleShare | null;
}

/** One step of one flow run: one per leaf step per repeat iteration (never
 * summed), plus one per repeat container. */
export interface StepRecord {
  /** Emission order, 0-based, unique per flow. */
  seq: number;
  /** Outer index, 0-based, the same index as `failed_step`. */
  step: number;
  /** 0-based repeat iteration; null outside a repeat body. */
  iteration: number | null;
  /** Position inside the repeat body; null outside a repeat body. */
  inner: number | null;
  kind: MeasureStepKind;
  outcome: StepOutcome;
  /** Only on `not-run`: the run stopped by a cancel or its deadline; null on
   * a fail-fast skip. */
  stopped_by: StepStop | null;
  /** Only on `error`. */
  error_class: ErrorClass | null;
  /** Null on `not-run`. */
  duration_ms: number | null;
  /** Find steps only, when the step's text scan ran. */
  resolution?: ResolutionRecord;
}

export interface MeasureCarrier {
  v: 1;
  steps?: StepRecord[];
  /** `ok` leaf records cut by the producer bound. */
  steps_dropped?: number;
  /** `browser.find` only; a flow's find step carries its own on its record. */
  resolution?: ResolutionRecord;
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

export function isErrorClass(value: unknown): value is ErrorClass {
  return isOneOf(ERROR_CLASSES, value);
}

/** The class of a failure message: the shared category table, else `other`. */
export function errorClassOf(message: string): ErrorClass {
  return categorise(message) ?? 'other';
}

/** The class of a structured find or wait_for non-match `reason`: the reason
 * itself when it is a class, else `unmatched` (the activity flag rule). */
export function errorClassOfReason(reason: unknown): ErrorClass {
  return isErrorClass(reason) && reason !== 'other' ? reason : 'unmatched';
}

function isLeafOk(record: StepRecord): boolean {
  return record.outcome === 'ok' && record.kind !== 'repeat';
}

function carrierOf(steps: StepRecord[], dropped: number): MeasureCarrier {
  return { v: 1, steps, ...(dropped > 0 ? { steps_dropped: dropped } : {}) };
}

function jsonBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

/**
 * The bounded carrier of a run's records (bounded at the
 * producer): every error, not-run and repeat-container record, plus the
 * first `MAX_MEASURE_OK_STEPS` ok leaf records; then, while the serialized
 * carrier is over `MAX_MEASURE_BYTES`, ok leaf records are dropped from the
 * end. `droppedBefore` adds a count an earlier bound already made.
 */
export function boundMeasure(records: readonly StepRecord[], droppedBefore = 0): MeasureCarrier {
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  let dropped = droppedBefore;
  let okKept = 0;
  const kept: StepRecord[] = [];
  for (const record of sorted) {
    if (isLeafOk(record)) {
      if (okKept >= MAX_MEASURE_OK_STEPS) {
        dropped += 1;
        continue;
      }
      okKept += 1;
    }
    kept.push(record);
  }
  let total = jsonBytes(carrierOf(kept, dropped));
  while (total > MAX_MEASURE_BYTES) {
    let excess = total - MAX_MEASURE_BYTES;
    let removed = 0;
    for (let i = kept.length - 1; i >= 0 && excess > 0; i--) {
      if (!isLeafOk(kept[i])) continue;
      // The record plus its separating comma.
      excess -= jsonBytes(kept[i]) + 1;
      kept.splice(i, 1);
      dropped += 1;
      removed += 1;
    }
    // Nothing left to drop: the kept records are bounded by the step limits.
    if (removed === 0) break;
    total = jsonBytes(carrierOf(kept, dropped));
  }
  return carrierOf(kept, dropped);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isCountOrNull(value: unknown): value is number | null {
  return value === null || isCount(value);
}

/** A resolution record off the page, the wire or storage, or null when any
 * field is out of its closed set. The two single-match fields are
 * normalised to null unless `candidates` is 1. */
export function parseResolutionRecord(raw: unknown): ResolutionRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isOneOf(RESOLUTION_BY, r.by) || !isCount(r.candidates)) return null;
  if (typeof r.exact !== 'boolean') return null;
  if (r.via_descendant !== null && typeof r.via_descendant !== 'boolean') return null;
  if (r.needle_share !== null && !isOneOf(NEEDLE_SHARES, r.needle_share)) return null;
  const single = r.candidates === 1;
  // An invalid `considered` drops the field, never the record.
  const considered =
    isCount(r.considered) && r.considered >= r.candidates ? { considered: r.considered } : {};
  return {
    by: r.by,
    candidates: r.candidates,
    ...considered,
    exact: r.exact,
    via_descendant: single ? r.via_descendant : null,
    needle_share: single ? r.needle_share : null,
  };
}

/** Split the in-page resolution record off a find result: the result
 * without the key (a copy, only when the key was there) and the narrowed
 * record (null when absent or malformed). */
export function takeResolution<T>(value: T): { value: T; resolution: ResolutionRecord | null } {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, RESOLUTION_KEY)
  ) {
    return { value, resolution: null };
  }
  const { [RESOLUTION_KEY]: raw, ...rest } = value as Record<string, unknown>;
  return { value: rest as T, resolution: parseResolutionRecord(raw) };
}

/** One record off the wire, or null when any field is out of its closed
 * set. Fields that do not belong to the outcome are normalised to null. */
function parseStepRecord(raw: unknown): StepRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isCount(r.seq) || !isCount(r.step)) return null;
  if (!isCountOrNull(r.iteration) || !isCountOrNull(r.inner)) return null;
  if (!isOneOf(MEASURE_STEP_KINDS, r.kind) || !isOneOf(STEP_OUTCOMES, r.outcome)) return null;
  if (r.stopped_by !== null && !isOneOf(STEP_STOPS, r.stopped_by)) return null;
  if (r.error_class !== null && !isErrorClass(r.error_class)) return null;
  if (!isCountOrNull(r.duration_ms)) return null;
  const outcome = r.outcome;
  const resolution =
    r.kind === 'find' && outcome !== 'not-run' ? parseResolutionRecord(r.resolution) : null;
  return {
    seq: r.seq,
    step: r.step,
    iteration: r.iteration,
    inner: r.inner,
    kind: r.kind,
    outcome,
    stopped_by: outcome === 'not-run' ? r.stopped_by : null,
    error_class: outcome === 'error' ? (r.error_class ?? 'other') : null,
    duration_ms: outcome === 'not-run' ? null : r.duration_ms,
    ...(resolution === null ? {} : { resolution }),
  };
}

/** Narrow a carrier off the wire or out of storage: a record out of its
 * closed sets is dropped, and the result is bounded again. Null unless it is
 * a version-1 carrier. */
export function parseMeasureCarrier(raw: unknown): MeasureCarrier | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (c.v !== 1) return null;
  const steps: StepRecord[] = [];
  if (Array.isArray(c.steps)) {
    for (const entry of c.steps as unknown[]) {
      const record = parseStepRecord(entry);
      if (record !== null) steps.push(record);
    }
  }
  const carrier = boundMeasure(steps, isCount(c.steps_dropped) ? c.steps_dropped : 0);
  const resolution = parseResolutionRecord(c.resolution);
  return resolution === null ? carrier : { ...carrier, resolution };
}

/** `value` with the carrier on it, when it is a plain object. */
export function attachMeasure(value: unknown, carrier: MeasureCarrier): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return { ...value, [MEASURE_KEY]: carrier };
}

/** Split the carrier off a value: `value` without the key (a copy, only when
 * the key was there) and whatever the key held (`undefined` when absent). */
export function takeMeasure(value: unknown): { value: unknown; raw: unknown } {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !Object.prototype.hasOwnProperty.call(value, MEASURE_KEY)
  ) {
    return { value, raw: undefined };
  }
  const { [MEASURE_KEY]: raw, ...rest } = value as Record<string, unknown>;
  return { value: rest, raw };
}
