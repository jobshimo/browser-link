// The producer bound and the wire narrowing of the measurement carrier.
import { describe, expect, test } from 'vitest';
import {
  MAX_MEASURE_BYTES,
  MAX_MEASURE_OK_STEPS,
  MEASURE_KEY,
  attachMeasure,
  boundMeasure,
  parseMeasureCarrier,
  parseResolutionRecord,
  takeResolution,
  takeMeasure,
  type StepRecord,
} from './measure.js';

const ok = (seq: number, iteration: number | null = seq): StepRecord => ({
  seq,
  step: 0,
  iteration,
  inner: iteration === null ? null : 0,
  kind: 'click',
  outcome: 'ok',
  stopped_by: null,
  error_class: null,
  duration_ms: 12,
});

describe('boundMeasure', () => {
  test('producer keeps every error and not-run row and counts dropped ok rows', () => {
    const records: StepRecord[] = [];
    for (let i = 0; i < 450; i++) records.push(ok(i));
    records.push({ ...ok(450), outcome: 'error', error_class: 'timeout' });
    records.push({ ...ok(451), outcome: 'not-run', duration_ms: null, stopped_by: null });
    records.push({ ...ok(452, null), kind: 'repeat' });
    for (let s = 1; s < 20; s++) {
      records.push({ ...ok(452 + s, null), step: s, outcome: 'not-run', duration_ms: null });
    }

    const carrier = boundMeasure(records);
    const steps = carrier.steps ?? [];
    expect(steps.filter((r) => r.outcome === 'error')).toHaveLength(1);
    expect(steps.filter((r) => r.outcome === 'not-run')).toHaveLength(20);
    expect(steps.filter((r) => r.kind === 'repeat')).toHaveLength(1);
    const okLeaves = steps.filter((r) => r.outcome === 'ok' && r.kind === 'click');
    expect(okLeaves).toHaveLength(MAX_MEASURE_OK_STEPS);
    // First ones first.
    expect(okLeaves[0].seq).toBe(0);
    expect(okLeaves[okLeaves.length - 1].seq).toBe(MAX_MEASURE_OK_STEPS - 1);
    expect(carrier.steps_dropped).toBe(450 - MAX_MEASURE_OK_STEPS);
    // In emission order.
    expect(steps.map((r) => r.seq)).toEqual([...steps.map((r) => r.seq)].sort((a, b) => a - b));
  });

  test('carrier stays under the byte cap', () => {
    // Integers near the safe ceiling make each record far larger than the
    // estimate (about 200 bytes), so the byte cap bites before the count.
    const records: StepRecord[] = [];
    for (let i = 0; i < 400; i++) {
      const big = Number.MAX_SAFE_INTEGER - i;
      records.push({ ...ok(i), duration_ms: big, step: big, iteration: big, inner: big });
    }
    records.push({ ...ok(400), outcome: 'error', error_class: 'other' });
    const carrier = boundMeasure(records);
    const bytes = new TextEncoder().encode(JSON.stringify(carrier)).length;
    expect(bytes).toBeLessThanOrEqual(MAX_MEASURE_BYTES);
    const kept = carrier.steps ?? [];
    expect(kept.some((r) => r.outcome === 'error')).toBe(true);
    expect(kept.length - 1 + (carrier.steps_dropped ?? 0)).toBe(400);
    expect(carrier.steps_dropped).toBeGreaterThan(400 - MAX_MEASURE_OK_STEPS);
  });

  test('a small run is kept whole with no dropped count', () => {
    expect(boundMeasure([ok(0), ok(1)])).toEqual({ v: 1, steps: [ok(0), ok(1)] });
  });
});

describe('parseMeasureCarrier', () => {
  test('drops records outside their closed sets and normalises the rest', () => {
    const parsed = parseMeasureCarrier({
      v: 1,
      steps: [
        ok(0),
        { ...ok(1), kind: 'navigate' },
        { ...ok(2), error_class: 'https://example.test/' },
        { ...ok(3), seq: -1 },
        { ...ok(4), outcome: 'ok', stopped_by: 'cancelled', error_class: 'timeout' },
        'text',
      ],
      steps_dropped: 3,
      extra: 'ignored',
    });
    expect(parsed).toEqual({ v: 1, steps: [ok(0), ok(4)], steps_dropped: 3 });
  });

  test('anything but a version-1 object is null', () => {
    expect(parseMeasureCarrier(null)).toBeNull();
    expect(parseMeasureCarrier({ v: 2, steps: [] })).toBeNull();
    expect(parseMeasureCarrier([])).toBeNull();
  });
});

describe('takeMeasure and attachMeasure', () => {
  test('take removes the key without touching the original', () => {
    const original = { ok: true, [MEASURE_KEY]: { v: 1 } };
    const { value, raw } = takeMeasure(original);
    expect(value).toEqual({ ok: true });
    expect(raw).toEqual({ v: 1 });
    expect(MEASURE_KEY in original).toBe(true);
  });

  test('a value without the key passes through as the same reference', () => {
    const original = { ok: true };
    expect(takeMeasure(original)).toEqual({ value: original, raw: undefined });
    expect(takeMeasure(original).value).toBe(original);
    expect(takeMeasure('text').value).toBe('text');
  });

  test('attach only decorates plain objects', () => {
    expect(attachMeasure({ a: 1 }, { v: 1 })).toEqual({ a: 1, [MEASURE_KEY]: { v: 1 } });
    expect(attachMeasure([1], { v: 1 })).toEqual([1]);
  });
});

describe('the resolution record off the page and the wire', () => {
  const single = {
    by: 'text',
    candidates: 1,
    exact: false,
    via_descendant: true,
    needle_share: 'part',
  } as const;

  test('an invalid considered is dropped without dropping the record', () => {
    expect(parseResolutionRecord({ ...single, considered: 3 })).toEqual({
      ...single,
      considered: 3,
    });
    expect(parseResolutionRecord({ ...single, considered: 1 })?.considered).toBe(1);
    for (const bad of [0, -1, 1.5, '3', null, Number.NaN]) {
      expect(parseResolutionRecord({ ...single, considered: bad })).toEqual(single);
    }
    // Below candidates is dropped too.
    expect(parseResolutionRecord({ ...single, candidates: 4, considered: 2 })).toEqual({
      ...single,
      candidates: 4,
      via_descendant: null,
      needle_share: null,
    });
  });

  test('a record out of its closed sets is dropped; single-match fields need one candidate', () => {
    expect(parseResolutionRecord(single)).toEqual(single);
    expect(parseResolutionRecord({ ...single, candidates: 4 })).toEqual({
      ...single,
      candidates: 4,
      via_descendant: null,
      needle_share: null,
    });
    for (const bad of [
      { ...single, by: 'css' },
      { ...single, candidates: -1 },
      { ...single, exact: 'no' },
      { ...single, via_descendant: 'Save' },
      { ...single, needle_share: 'Save changes' },
      'Save',
      null,
    ]) {
      expect(parseResolutionRecord(bad)).toBeNull();
    }
  });

  test('the carrier keeps a find record and a find step record; other steps drop it', () => {
    const find: StepRecord = { ...ok(0, null), kind: 'find', resolution: single };
    const click = { ...ok(1, null), resolution: single };
    const notRun: StepRecord = {
      ...ok(2, null),
      kind: 'find',
      outcome: 'not-run',
      duration_ms: null,
    };
    const parsed = parseMeasureCarrier({
      v: 1,
      steps: [find, click, { ...notRun, resolution: single }],
      resolution: single,
    });
    expect(parsed).toEqual({ v: 1, steps: [find, ok(1, null), notRun], resolution: single });
  });

  test('takeResolution splits the in-page field off, copying only when present', () => {
    const plain = { matched: true };
    expect(takeResolution(plain)).toEqual({ value: plain, resolution: null });
    expect(takeResolution(plain).value).toBe(plain);
    expect(takeResolution({ matched: true, __resolution: single })).toEqual({
      value: { matched: true },
      resolution: single,
    });
    expect(takeResolution({ matched: true, __resolution: { by: 'x' } })).toEqual({
      value: { matched: true },
      resolution: null,
    });
  });
});
