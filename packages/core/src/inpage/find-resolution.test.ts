// @vitest-environment jsdom
// The resolution record of a text find through the real in-page expression: it rides the internal carrier only
// when the server asks (`measure: true`), never changes what a find or a
// flow answers, and holds no page text.
import { beforeEach, describe, expect, test } from 'vitest';
import { performFind, type FindParams } from '../actions/perform-find.js';
import { buildFindJs } from './builders.js';
import { runFlow, type FlowDeps, type FlowStep } from '../flow/flow-engine.js';
import { createManualClock } from '../ports/contract/index.js';
import type { Evaluator } from '../ports/page-driver.js';
import { ERROR_CLASSES } from '../support/error-class.js';
import {
  MEASURE_KEY,
  MEASURE_STEP_KINDS,
  NEEDLE_SHARES,
  RESOLUTION_BY,
  STEP_OUTCOMES,
  STEP_STOPS,
  boundMeasure,
  type MeasureCarrier,
  type StepRecord,
} from '../support/measure.js';
import { findTool } from '../tools/interaction.js';

const globalEval = eval;
const evaluator: Evaluator = {
  evaluate: <T>(expression: string): Promise<T> => Promise.resolve(globalEval(expression) as T),
};

const PAGE_TEXT = 'Zanzibar-Quokka-Ledger-7731';
const NEEDLE = 'Quokka';
const SECRET_HREF = 'https://privacy-fixture-host.test/orders?token=Q9-secret';
const NEEDLES = [PAGE_TEXT, 'Zanzibar', NEEDLE, 'Quokka'.toLowerCase(), 'privacy-fixture-host'];

/** A page whose matches are full of the distinctive strings; every element
 * visible (jsdom has no layout, see `makeVisible` in builders.test.ts). */
function buildPage(): void {
  document.body.innerHTML = `
    <div role="button" id="single"><span>${PAGE_TEXT} and a long tail of words</span></div>
    <a href="${SECRET_HREF}">Twin ${PAGE_TEXT}-dup</a>
    <a href="${SECRET_HREF}">Twin ${PAGE_TEXT}-dup again</a>
    <button>Plain</button>`;
  document.querySelectorAll('body *').forEach((el) => {
    Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true });
  });
}

beforeEach(buildPage);

const TEXT_CASES: FindParams[] = [
  { text: PAGE_TEXT + ' and a long' },
  { text: NEEDLE },
  { text: 'Twin' },
  { text: 'absent-' + NEEDLE },
  { text: 'absent-' + NEEDLE, role: 'checkbox' },
  { text: 'Plain', exact: true },
];

const runFind = (params: FindParams, measure: boolean) =>
  findTool.handler({ evaluator } as never, { ...params, measure });

describe('find and flow results are unchanged', () => {
  test('performFind answers the in-page result without the internal field', async () => {
    for (const params of TEXT_CASES) {
      const raw = globalEval(buildFindJs({ ...params })) as Record<string, unknown>;
      expect(raw).toHaveProperty('__resolution');
      const { __resolution: record, ...visible } = raw;
      const outcome = await performFind({ evaluator }, params);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      // JSON.stringify keeps key order, so this pins field order too.
      expect(JSON.stringify(outcome.result)).toBe(JSON.stringify(visible));
      expect(outcome.resolution).toEqual(record);
    }
  });

  test('the find tool answers the same with and without measure; only measure adds the carrier', async () => {
    for (const params of TEXT_CASES) {
      const plain = await runFind(params, false);
      const measured = await runFind(params, true);
      expect(plain.ok && measured.ok).toBe(true);
      if (!plain.ok || !measured.ok) continue;
      expect(plain.result).not.toHaveProperty(MEASURE_KEY);
      const { [MEASURE_KEY]: carrier, ...rest } = measured.result as Record<string, unknown>;
      expect(JSON.stringify(rest)).toBe(JSON.stringify(plain.result));
      expect(carrier).toMatchObject({ v: 1, resolution: { by: 'text' } });
      expect(carrier).not.toHaveProperty('steps');
    }
    // A find by ref or key carries no record, even when asked.
    const byRef = await runFind({ ref: 'r1' }, true);
    expect(byRef.ok && byRef.result).not.toHaveProperty(MEASURE_KEY);
    const byKey = await runFind({ key: { role: 'button', name: 'Plain' } }, true);
    expect(byKey.ok && byKey.result).not.toHaveProperty(MEASURE_KEY);
  });

  test('a flow answers the same with and without a step sink; its find steps carry the record', async () => {
    const steps: FlowStep[] = [
      { find: { text: 'Plain' } },
      { repeat: { max_iterations: 2, steps: [{ find: { text: PAGE_TEXT + ' and a long' } }] } },
      { find: { text: 'Twin' } },
    ];
    const deps = (): FlowDeps =>
      ({
        performFind: (params: FindParams) => performFind({ evaluator }, params),
        buildRecoverySnapshot: () => Promise.resolve({ title: 'recovery' }),
        clock: createManualClock(),
      }) as unknown as FlowDeps;
    const plain = await runFlow(steps, deps());
    const records: StepRecord[] = [];
    const measured = await runFlow(steps, { ...deps(), onStep: (r) => records.push(r) });
    expect(JSON.stringify(measured)).toBe(JSON.stringify(plain));

    const finds = records.filter((r) => r.kind === 'find');
    expect(finds.map((r) => [r.outcome, r.resolution?.candidates])).toEqual([
      ['ok', 1],
      ['ok', 1],
      ['ok', 1],
      ['error', 2],
    ]);
    expect(finds[1].resolution).toEqual({
      by: 'text',
      candidates: 1,
      considered: 1,
      exact: false,
      via_descendant: true,
      needle_share: 'most',
    });
    for (const r of records.filter((x) => x.kind !== 'find')) {
      expect(r).not.toHaveProperty('resolution');
    }
  });
});

describe('privacy test 1: the resolution record', () => {
  /** Every text value is one of the closed sets; no distinctive string
   * appears anywhere in the carrier. */
  function assertStructural(carrier: MeasureCarrier): void {
    const json = JSON.stringify(carrier);
    for (const needle of NEEDLES) expect(json).not.toContain(needle);
    const allowed = new Set<string>([
      ...ERROR_CLASSES,
      ...MEASURE_STEP_KINDS,
      ...STEP_OUTCOMES,
      ...STEP_STOPS,
      ...RESOLUTION_BY,
      ...NEEDLE_SHARES,
    ]);
    const texts: string[] = [];
    JSON.parse(json, (_key, value: unknown) => {
      if (typeof value === 'string') texts.push(value);
      return value;
    });
    for (const value of texts) expect(allowed.has(value), `unexpected text ${value}`).toBe(true);
  }

  test('a real find and a real flow carry no page text, needle or URL', async () => {
    for (const params of TEXT_CASES) {
      const measured = await runFind(params, true);
      // The fixture really put the strings in the agent-visible result.
      if (measured.ok && params.text === NEEDLE) {
        expect(JSON.stringify(measured.result)).toContain(PAGE_TEXT);
      }
      const carrier = measured.ok
        ? ((measured.result as Record<string, unknown>)[MEASURE_KEY] as MeasureCarrier)
        : undefined;
      expect(carrier).toBeDefined();
      assertStructural(carrier!);
    }
    const records: StepRecord[] = [];
    await runFlow([{ find: { text: PAGE_TEXT + ' and a long' } }, { find: { text: NEEDLE } }], {
      performFind: (params: FindParams) => performFind({ evaluator }, params),
      buildRecoverySnapshot: () => Promise.resolve({ title: PAGE_TEXT }),
      clock: createManualClock(),
      onStep: (r) => records.push(r),
    } as unknown as FlowDeps);
    const carrier = boundMeasure(records);
    expect(carrier.steps?.filter((s) => s.resolution !== undefined)).toHaveLength(2);
    assertStructural(carrier);
  });
});
