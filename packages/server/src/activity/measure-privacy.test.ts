// Privacy test 1, as it applies to the flow
// step carrier and `flow_steps`: a flow over a fixture whose page text, typed
// value and URL are distinctive strings leaves none of them in the carrier
// seen at either strip point, in any `flow_steps` row or in the new
// `steps_dropped` column; every text value there is an enum or the flow id.
// The same for the resolution record of a find and a find step: the
// carrier at the strip point, the new activity columns and `flow_steps`.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ERROR_CLASSES,
  MEASURE_KEY,
  MEASURE_STEP_KINDS,
  NEEDLE_SHARES,
  RESOLUTION_BY,
  STEP_OUTCOMES,
  STEP_STOPS,
  boundMeasure,
  runFlow,
  type FlowDeps,
  type FlowStep,
  type MeasureCarrier,
  type StepRecord,
} from '../generated/core/index.js';
import { BridgeEventLog } from '../bridge/events.js';
import { addFlowFinished } from '../bridge/flow-finished.js';
import { handleBrowserTool, type BrowserToolDeps } from '../tools/browser-dispatch.js';
import { closeActivityDb, getActivityDb } from './db.js';
import { recordFlowSteps } from './flow-steps.js';
import { record } from './queries.js';

const PAGE_TEXT = 'Zanzibar-Quokka-Ledger-7731';
const TYPED_VALUE = 'hunter2-Typed-Secret-5519';
const URL_HOST = 'privacy-fixture-host.test';
const URL = `https://${URL_HOST}/orders?token=Q9-secret`;
const NEEDLES = [PAGE_TEXT, TYPED_VALUE, URL_HOST, 'Q9-secret', 'Zanzibar', 'hunter2'];

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-measure-privacy-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

/** A page whose every answer is full of the distinctive strings. */
function fixtureDeps(): FlowDeps {
  let t = 0;
  const took = <T>(value: T): Promise<T> => {
    t += 3;
    return Promise.resolve(value);
  };
  let clicks = 0;
  return {
    performFind: () =>
      took({ ok: true, result: { matched: true, selector: `[aria-label="${PAGE_TEXT}"]` } }),
    performType: () => took({ ok: true, result: { typed: TYPED_VALUE.length, selector: '#q' } }),
    performClick: () =>
      took(
        ++clicks === 3
          ? {
              ok: false as const,
              error: `Element not found: ${PAGE_TEXT} at ${URL} (${TYPED_VALUE})`,
            }
          : { ok: true as const, result: { clicked: PAGE_TEXT, tag: 'a', hit_element: URL } },
      ),
    performPress: () => took({ ok: true, result: { key: 'Enter', modifiers: [] } }),
    performWaitFor: () =>
      took({ ok: true, result: { matched: false, elapsed_ms: 5, checks: 2, ref_gone: PAGE_TEXT } }),
    performDrag: () => Promise.reject(new Error(URL)),
    // A read_list step: its rows are full of the strings.
    performReadList: () =>
      took({
        ok: true as const,
        result: {
          total: 2,
          returned: 2,
          offset: 0,
          page_content: {
            rows: [
              { text: PAGE_TEXT, link: URL },
              { text: TYPED_VALUE, link: null },
            ],
          },
        },
      }),
    buildRecoverySnapshot: () => Promise.resolve({ title: PAGE_TEXT, url: URL }),
    clock: { now: () => t, sleep: () => Promise.resolve(), after: () => () => undefined },
  } as FlowDeps;
}

const STEPS: FlowStep[] = [
  { find: { text: PAGE_TEXT } },
  { type: { text: TYPED_VALUE } },
  { read_list: { rows: 'li', fields: { text: {}, link: { selector: 'a', attr: 'href' } } } },
  { repeat: { max_iterations: 3, steps: [{ click: { selector: `a[href="${URL}"]` } }] } },
  { wait_for: { selector: `#${PAGE_TEXT}` } },
];

async function measuredRun(): Promise<{ result: unknown; carrier: MeasureCarrier }> {
  const records: StepRecord[] = [];
  const result = await runFlow(STEPS, { ...fixtureDeps(), onStep: (r) => records.push(r) });
  return { result, carrier: boundMeasure(records) };
}

const FLOW_ID = /^flow_[A-Za-z0-9_-]+$/;

/** Every text value of a stored or carried record is one of its closed sets
 * or the flow id; no distinctive string appears anywhere. */
function assertStructural(json: string, textValues: unknown[]): void {
  for (const needle of NEEDLES) expect(json).not.toContain(needle);
  const allowed = new Set<string>([
    ...ERROR_CLASSES,
    ...MEASURE_STEP_KINDS,
    ...STEP_OUTCOMES,
    ...STEP_STOPS,
  ]);
  for (const value of textValues) {
    if (typeof value !== 'string') continue;
    expect(allowed.has(value) || FLOW_ID.test(value), `unexpected text ${value}`).toBe(true);
  }
}

describe('privacy test 1: flow steps', () => {
  test('no page text, typed value or URL in the carrier, the table or the new column', async () => {
    const { result, carrier } = await measuredRun();
    // The fixture really did put the strings in the agent-visible result.
    expect(JSON.stringify(result)).toContain(PAGE_TEXT);
    // ...including the rows of the read_list step, whose record is in the carrier.
    expect(JSON.stringify(result)).toContain(TYPED_VALUE);
    expect(carrier.steps?.some((s) => s.kind === 'read_list' && s.outcome === 'ok')).toBe(true);

    // Strip point 1: routeToolCall, on a foreground flow.
    const seenAtStrip: MeasureCarrier[] = [];
    const deps: BrowserToolDeps = {
      listTabs: () => [{ tab_id: 'tab_1', url: URL, title: PAGE_TEXT }] as never,
      callBrowserTool: vi.fn(async () => ({
        ...(result as object),
        [MEASURE_KEY]: carrier,
      })),
      recordActivity: (row) => {
        record(row);
      },
      recordFlowSteps: (flowId, c) => {
        seenAtStrip.push(c);
        recordFlowSteps(flowId, c);
      },
      downloadMark: { platform: 'linux' },
    };
    await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps: STEPS }, deps, {
      agent_id: 'privacy',
      pid: 0,
      binary: 'node',
    });
    expect(seenAtStrip).toHaveLength(1);

    // Strip point 2: a detached flow's flow-finished event.
    const events = new BridgeEventLog();
    const seenAtEvent: MeasureCarrier[] = [];
    record({
      tool: 'browser.flow',
      tabId: 'tab_1',
      transport: 'extension',
      url: URL,
      title: PAGE_TEXT,
      agent: 'x',
      agentPid: 0,
      selector: null,
      payload: null,
      outcome: 'ok',
      error: null,
      durationMs: 1,
      flowId: 'flow_detached_1',
    });
    addFlowFinished(
      events,
      { flow_id: 'flow_detached_1', state: 'failed', [MEASURE_KEY]: carrier },
      (flowId, c) => {
        seenAtEvent.push(c);
        recordFlowSteps(flowId, c);
      },
    );
    expect(seenAtEvent).toHaveLength(1);

    for (const seen of [...seenAtStrip, ...seenAtEvent]) {
      const steps = seen.steps ?? [];
      expect(steps.length).toBeGreaterThan(0);
      assertStructural(
        JSON.stringify(seen),
        steps.flatMap((s) => Object.values(s)),
      );
    }

    const db = getActivityDb();
    const rows = db.prepare('SELECT * FROM flow_steps').all() as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(0);
    assertStructural(
      JSON.stringify(rows),
      rows.flatMap((r) => Object.values(r)),
    );
    const dropped = db
      .prepare(`SELECT steps_dropped FROM activity WHERE tool = 'browser.flow'`)
      .all() as { steps_dropped: unknown }[];
    expect(dropped.map((d) => typeof d.steps_dropped)).toEqual(['number', 'number']);
  });
});

describe('privacy test 1: resolution records', () => {
  test('no page text, needle or URL in the find carrier, the new columns or flow_steps', async () => {
    const resolution = {
      by: 'text' as const,
      candidates: 1,
      exact: false,
      via_descendant: true,
      needle_share: 'part' as const,
    };
    const findAnswer = {
      matched: true,
      selector: `[aria-label="${PAGE_TEXT}"]`,
      tag: 'div',
      text: PAGE_TEXT,
      coords: { x: 1, y: 2 },
    };
    const seenAtStrip: MeasureCarrier[] = [];
    const seenOnRows: unknown[] = [];
    const deps: BrowserToolDeps = {
      listTabs: () => [{ tab_id: 'tab_1', url: URL, title: PAGE_TEXT }] as never,
      callBrowserTool: vi.fn(async (_tab: string, tool: string) =>
        tool === 'find'
          ? { ...findAnswer, [MEASURE_KEY]: { v: 1, resolution } }
          : {
              ok: true,
              steps_completed: 1,
              results: [{ selector: findAnswer.selector }],
              [MEASURE_KEY]: {
                v: 1,
                steps: [
                  {
                    seq: 0,
                    step: 0,
                    iteration: null,
                    inner: null,
                    kind: 'find',
                    outcome: 'ok',
                    stopped_by: null,
                    error_class: null,
                    duration_ms: 3,
                    resolution: { ...resolution, needle_share: 'fragment' },
                  },
                ],
              },
            },
      ),
      recordActivity: (row) => {
        if (row.resolution !== undefined) seenOnRows.push(row.resolution);
        record(row);
      },
      recordFlowSteps: (flowId, c) => {
        seenAtStrip.push(c);
        recordFlowSteps(flowId, c);
      },
      downloadMark: { platform: 'linux' },
    };
    const caller = { agent_id: 'privacy', pid: 0, binary: 'node' };
    const found = await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: PAGE_TEXT },
      deps,
      caller,
    );
    // The fixture really put the strings in the agent-visible result.
    expect(JSON.stringify(found)).toContain(PAGE_TEXT);
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ find: { text: PAGE_TEXT } }] },
      deps,
      caller,
    );
    expect(seenAtStrip).toHaveLength(1);

    const allowed = new Set<string>([
      ...ERROR_CLASSES,
      ...MEASURE_STEP_KINDS,
      ...STEP_OUTCOMES,
      ...STEP_STOPS,
      ...RESOLUTION_BY,
      ...NEEDLE_SHARES,
    ]);
    const check = (values: unknown[], json: string): void => {
      for (const needle of NEEDLES) expect(json).not.toContain(needle);
      for (const value of values) {
        if (typeof value !== 'string') continue;
        expect(allowed.has(value) || FLOW_ID.test(value), `unexpected text ${value}`).toBe(true);
      }
    };
    expect(seenOnRows).toHaveLength(1);
    for (const seen of [...seenAtStrip, ...seenOnRows]) {
      const values: unknown[] = [];
      JSON.parse(JSON.stringify(seen), (_k, v: unknown) => (values.push(v), v));
      check(values, JSON.stringify(seen));
    }
    const db = getActivityDb();
    const columns = db
      .prepare(`SELECT candidates, via_descendant, needle_share FROM activity`)
      .all() as Record<string, unknown>[];
    expect(columns.filter((c) => c.candidates !== null)).toHaveLength(1);
    check(
      columns.flatMap((c) => Object.values(c)),
      JSON.stringify(columns),
    );
    const steps = db
      .prepare(`SELECT candidates, via_descendant, needle_share FROM flow_steps`)
      .all() as Record<string, unknown>[];
    expect(steps).toEqual([{ candidates: 1, via_descendant: 1, needle_share: 'fragment' }]);
    check(
      steps.flatMap((s) => Object.values(s)),
      JSON.stringify(steps),
    );
  });
});

describe('privacy test 1: the bounded failure of a flow', () => {
  test('a failed flow answers its failure to the agent, and no store keeps any of it', async () => {
    const records: StepRecord[] = [];
    const page: FlowDeps = {
      ...fixtureDeps(),
      performFind: () =>
        Promise.resolve({
          ok: true,
          result: {
            matched: false,
            reason: 'multiple-matches',
            candidates: [
              { selector: `#${PAGE_TEXT}`, text: `${PAGE_TEXT} at ${URL}`, tag: 'button' },
              { selector: '#other', text: PAGE_TEXT, tag: 'button' },
            ],
          },
        }),
      onStep: (r) => records.push(r),
    };
    const result = await runFlow([{ find: { text: 'Delete' } }], page, { onFailure: 'snapshot' });
    // The fixture really put the strings in the agent-visible failure.
    expect(JSON.stringify((result as { failure?: unknown }).failure)).toContain(PAGE_TEXT);

    const deps: BrowserToolDeps = {
      listTabs: () => [{ tab_id: 'tab_1', url: 'https://example.test/', title: 'T' }] as never,
      callBrowserTool: vi.fn(async () => ({
        ...(result as object),
        [MEASURE_KEY]: boundMeasure(records),
      })),
      recordActivity: (row) => {
        record(row);
      },
      recordFlowSteps: (flowId, c) => {
        recordFlowSteps(flowId, c);
      },
      downloadMark: { platform: 'linux' },
    };
    const answer = await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ find: { text: 'Delete' } }] },
      deps,
      { agent_id: 'privacy', pid: 0, binary: 'node' },
    );
    expect(answer).toHaveProperty('failure');

    const db = getActivityDb();
    const activity = db.prepare('SELECT * FROM activity').all();
    const steps = db.prepare('SELECT * FROM flow_steps').all();
    expect(activity).toHaveLength(1);
    expect(steps).toHaveLength(1);
    const stored = JSON.stringify([activity, steps]);
    for (const needle of NEEDLES) expect(stored).not.toContain(needle);
    expect(stored).not.toContain('candidates in failure');
    expect(stored).not.toContain('"found"');
  });
});
