// The resolution record of a text find: lifted off the find's transport result and a flow find step's
// record, stored in the new nullable columns, and never shown by
// `browser.activity` (its `records` and summary keep their shape).
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MEASURE_KEY,
  type MeasureCarrier,
  type ResolutionRecord,
} from '../generated/core/index.js';
import { handleBrowserTool, type BrowserToolDeps } from '../tools/browser-dispatch.js';
import { closeActivityDb, getActivityDb } from './db.js';
import { flowSteps, recordFlowSteps } from './flow-steps.js';
import { getActivityDbPath } from './paths.js';
import { record } from './queries.js';

const CALLER = { agent_id: 'resolution', pid: 0, binary: 'node' };

/** The keys of an `ActivityRecord` before the resolution record. */
const RECORD_KEYS = [
  'id',
  'at',
  'tool',
  'tabId',
  'transport',
  'url',
  'title',
  'agent',
  'agentPid',
  'selector',
  'payload',
  'outcome',
  'error',
  'durationMs',
  'flowId',
  'flag',
  'agentId',
  'resultBytes',
];

const RESOLUTION: ResolutionRecord = {
  by: 'text',
  candidates: 1,
  considered: 3,
  exact: false,
  via_descendant: true,
  needle_share: 'fragment',
};

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-find-resolution-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

function trailDeps(answer: () => unknown, wired = true): BrowserToolDeps {
  return {
    listTabs: () => [{ tab_id: 'tab_1', url: 'https://a.test/', title: 'A' }] as never,
    callBrowserTool: vi.fn(async () => answer()),
    ...(wired
      ? {
          recordActivity: (row) => {
            record(row);
          },
          recordFlowSteps: (flowId: string, carrier: MeasureCarrier) => {
            recordFlowSteps(flowId, carrier);
          },
        }
      : {}),
    downloadMark: { platform: 'linux' },
  };
}

const FOUND = { matched: true, selector: '#c', coords: { x: 1, y: 2 }, tag: 'div', text: 'Save' };

describe('the resolution record of browser.find', () => {
  test('is asked for, stripped and stored on the find row', async () => {
    const deps = trailDeps(() => ({ ...FOUND, [MEASURE_KEY]: { v: 1, resolution: RESOLUTION } }));
    const found = await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Save' },
      deps,
      CALLER,
    );
    expect(found).toEqual(FOUND);
    expect((deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({
      text: 'Save',
      measure: true,
    });
    const row = getActivityDb()
      .prepare(`SELECT candidates, considered, via_descendant, needle_share FROM activity`)
      .get();
    expect(row).toEqual({
      candidates: 1,
      considered: 3,
      via_descendant: 1,
      needle_share: 'fragment',
    });
  });

  test('a find by ref or key, and a server without the trail, do not ask', async () => {
    const ref = trailDeps(() => FOUND);
    await handleBrowserTool('browser.find', { tab_id: 'tab_1', ref: 'a1b2:e3' }, ref, CALLER);
    expect((ref.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty(
      'measure',
    );
    const bare = trailDeps(() => FOUND, false);
    await handleBrowserTool('browser.find', { tab_id: 'tab_1', text: 'Save' }, bare, CALLER);
    expect((bare.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty(
      'measure',
    );
  });

  test('a row without a record keeps the columns NULL', async () => {
    await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Save' },
      trailDeps(() => FOUND),
      CALLER,
    );
    expect(
      getActivityDb()
        .prepare(`SELECT candidates, considered, via_descendant, needle_share FROM activity`)
        .get(),
    ).toEqual({ candidates: null, considered: null, via_descendant: null, needle_share: null });
  });

  test('a flow find step stores its record on its flow_steps row', () => {
    recordFlowSteps('flow_1', {
      v: 1,
      steps: [
        {
          seq: 0,
          step: 0,
          iteration: null,
          inner: null,
          kind: 'find',
          outcome: 'error',
          stopped_by: null,
          error_class: 'multiple-matches',
          duration_ms: 4,
          resolution: {
            ...RESOLUTION,
            candidates: 3,
            considered: 3,
            via_descendant: null,
            needle_share: null,
          },
        },
      ],
    });
    expect(
      getActivityDb()
        .prepare(`SELECT candidates, considered, via_descendant, needle_share FROM flow_steps`)
        .get(),
    ).toEqual({ candidates: 3, considered: 3, via_descendant: null, needle_share: null });
    expect(flowSteps('flow_1')[0]).toMatchObject({
      candidates: 3,
      considered: 3,
      viaDescendant: null,
      needleShare: null,
    });
  });
});

describe('the resolution columns migration', () => {
  test('an existing file gains the nullable columns, keeps its rows, and reopens as a no-op', () => {
    mkdirSync(dataDir, { recursive: true });
    const old = new Database(getActivityDbPath());
    old.exec(`CREATE TABLE activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, tool TEXT NOT NULL,
      tab_id TEXT, transport TEXT, url TEXT, title TEXT, agent TEXT, agent_pid INTEGER,
      selector TEXT, payload TEXT, outcome TEXT NOT NULL, error TEXT,
      duration_ms INTEGER NOT NULL, flow_id TEXT, flag TEXT, agent_id TEXT,
      result_bytes INTEGER, steps_dropped INTEGER)`);
    old
      .prepare(`INSERT INTO activity (at, tool, outcome, duration_ms) VALUES (?, ?, ?, ?)`)
      .run('2026-11-01T00:00:00.000Z', 'browser.find', 'ok', 5);
    old.close();

    const columns = (): string[] =>
      (getActivityDb().prepare('PRAGMA table_info(activity)').all() as { name: string }[]).map(
        (c) => c.name,
      );
    // The four columns in order, wherever later columns put them.
    const inOrder = (): string[] => {
      const start = columns().indexOf('candidates');
      return columns().slice(start, start + 4);
    };
    expect(inOrder()).toEqual(['candidates', 'via_descendant', 'needle_share', 'considered']);
    expect(
      getActivityDb()
        .prepare('SELECT tool, candidates, considered, via_descendant, needle_share FROM activity')
        .all(),
    ).toEqual([
      {
        tool: 'browser.find',
        candidates: null,
        considered: null,
        via_descendant: null,
        needle_share: null,
      },
    ]);
    closeActivityDb();
    expect(inOrder()).toEqual(['candidates', 'via_descendant', 'needle_share', 'considered']);
  });
});

describe('browser.activity records are unchanged', () => {
  test('neither records nor the summary carry the resolution columns', async () => {
    await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Save' },
      trailDeps(() => ({ ...FOUND, [MEASURE_KEY]: { v: 1, resolution: RESOLUTION } })),
      CALLER,
    );
    const read = (await handleBrowserTool(
      'browser.activity',
      { tool: 'browser.find' },
      trailDeps(() => FOUND, false),
      CALLER,
    )) as { records: Record<string, unknown>[] };
    expect(read.records).toHaveLength(1);
    expect(Object.keys(read.records[0]!)).toEqual(RECORD_KEYS);
    const json = JSON.stringify(read);
    for (const word of [
      'candidates',
      'considered',
      'via_descendant',
      'viaDescendant',
      'needle',
      'fragment',
    ]) {
      expect(json).not.toContain(word);
    }
    const summary = await handleBrowserTool(
      'browser.activity',
      { summary: true },
      trailDeps(() => FOUND, false),
      CALLER,
    );
    const summaryJson = JSON.stringify(summary);
    for (const word of ['candidates', 'considered', 'via_descendant', 'needle', 'fragment']) {
      expect(summaryJson).not.toContain(word);
    }
  });
});
