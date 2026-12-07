// Episodes: the server-derived task
// boundary. Keyed `ep_<uuid>`; the tracker's map is only a cache of the
// `episodes` table; an episode ends at a decision-carrying wrap_up, a
// 15-minute gap between call starts, or a different task.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeActivityDb, getActivityDb, MAX_ACTIVITY_ROWS, pruneIfDue } from './db.js';
import { EPISODE_IDLE_GAP_MS, EpisodeTracker, type EpisodeCall } from './episodes.js';
import { clear, purgeRange, query, record } from './queries.js';
import type { ActivityInput } from './types.js';
import { getActivityDbPath } from './paths.js';
import { TabClaimRegistry } from '../tools/tab-claims.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-episodes-test-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

const MIN = 60_000;
const T0 = 1_700_000_000_000;

interface EpisodeRow {
  episode_id: string;
  agent_id: string;
  agent_pid: number;
  agent_binary: string;
  started_at: number;
  last_start_at: number;
  ended_at: number | null;
  end_reason: string | null;
  task: string | null;
}

function episodes(): EpisodeRow[] {
  return getActivityDb()
    .prepare('SELECT * FROM episodes ORDER BY started_at, rowid')
    .all() as EpisodeRow[];
}

function episode(id: string | null): EpisodeRow | undefined {
  return episodes().find((e) => e.episode_id === id);
}

/** Record one call of `agentId` started at `startedAt`, through `record`,
 * and return the episode id its row was stamped with. */
function call(
  tracker: EpisodeTracker,
  over: Partial<EpisodeCall> & { startedAt: number },
  row: Partial<ActivityInput> = {},
): string | null {
  const ep: EpisodeCall = {
    agentId: 'proxy-1',
    pid: 4242,
    binary: 'node',
    endedAt: over.startedAt + 50,
    ...over,
  };
  const written = record(
    {
      tool: 'browser.click',
      tabId: 'tab_1',
      transport: 'extension',
      url: null,
      title: null,
      agent: 'claude-code',
      agentPid: ep.pid,
      selector: '#go',
      payload: null,
      outcome: 'ok',
      error: null,
      durationMs: ep.endedAt - ep.startedAt,
      flowId: null,
      agentId: ep.agentId,
      ...row,
      episode: ep,
    },
    undefined,
    tracker,
  );
  expect(written).not.toBeNull();
  const stamped = getActivityDb()
    .prepare('SELECT episode_id FROM activity WHERE id = ?')
    .get(written!.id) as { episode_id: string | null };
  return stamped.episode_id;
}

describe('episode key and identity', () => {
  test('primary restart opens a new episode', () => {
    const first = new EpisodeTracker();
    const a = call(first, { agentId: 'primary', startedAt: T0 });
    // A restart is a new tracker with an empty cache: 'primary' never
    // continues an episode, even one minute later with the same pid.
    const restarted = new EpisodeTracker();
    const b = call(restarted, { agentId: 'primary', startedAt: T0 + MIN });
    expect(a).toMatch(/^ep_[0-9a-f-]{36}$/);
    expect(b).toMatch(/^ep_[0-9a-f-]{36}$/);
    expect(b).not.toBe(a);
    expect(episodes()).toHaveLength(2);
  });

  test('episode ids unique across two trackers', () => {
    const one = new EpisodeTracker();
    const two = new EpisodeTracker();
    const ids = new Set<string | null>();
    for (let i = 0; i < 5; i += 1) {
      ids.add(call(one, { agentId: `a-${i}`, pid: 100 + i, startedAt: T0 + i }));
      ids.add(call(two, { agentId: `b-${i}`, pid: 200 + i, startedAt: T0 + i }));
    }
    expect(ids.size).toBe(10);
    expect(episodes()).toHaveLength(10);
  });

  test('an episode row and its first activity row are written together', () => {
    const tracker = new EpisodeTracker();
    const id = call(tracker, { startedAt: T0, task: 'checkout' });
    expect(episode(id)).toMatchObject({
      agent_id: 'proxy-1',
      agent_pid: 4242,
      agent_binary: 'node',
      started_at: T0,
      last_start_at: T0,
      ended_at: null,
      end_reason: null,
      task: 'checkout',
    });
  });
});

describe('membership', () => {
  test('call is stamped with the episode open at its start', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0 });
    // A decision-carrying wrap_up from T0+1m to T0+2m ends e1.
    expect(call(tracker, { startedAt: T0 + MIN, endedAt: T0 + 2 * MIN, endsEpisode: true })).toBe(
      e1,
    );
    // A call that started before that end and finished after belongs to e1,
    // and does not reopen it.
    expect(call(tracker, { startedAt: T0 + MIN + 30_000, endedAt: T0 + 3 * MIN })).toBe(e1);
    expect(episode(e1)).toMatchObject({ ended_at: T0 + 2 * MIN, end_reason: 'wrap-up' });
    // The next call after the end opens the next one.
    const e2 = call(tracker, { startedAt: T0 + 4 * MIN });
    expect(e2).not.toBe(e1);
    expect(episode(e2)).toMatchObject({ ended_at: null, started_at: T0 + 4 * MIN });
  });

  test('a call that started earlier than the newest start stays in the open episode', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0 });
    expect(call(tracker, { startedAt: T0 + 14 * MIN })).toBe(e1);
    // A sub-agent sharing the agent_id finishes a call it started earlier.
    expect(call(tracker, { startedAt: T0 + MIN, endedAt: T0 + 15 * MIN })).toBe(e1);
    expect(episode(e1)).toMatchObject({ last_start_at: T0 + 14 * MIN, ended_at: null });
  });
});

describe('ends', () => {
  test('gap measured from startedAt', () => {
    const tracker = new EpisodeTracker();
    // A call that ran 10 minutes: measured from its end, the next start is
    // 5 minutes later; from its start, more than the gap.
    const e1 = call(tracker, { startedAt: T0, endedAt: T0 + 10 * MIN });
    const e2 = call(tracker, { startedAt: T0 + EPISODE_IDLE_GAP_MS + MIN });
    expect(e2).not.toBe(e1);
    expect(episode(e1)).toMatchObject({ end_reason: 'idle', ended_at: T0 });
    // Just under the gap from the last start: the same episode.
    expect(call(tracker, { startedAt: T0 + 2 * EPISODE_IDLE_GAP_MS })).toBe(e2);
    expect(EPISODE_IDLE_GAP_MS).toBe(15 * MIN);
  });

  test('no idle cut while a flow hold is open', () => {
    let now = T0;
    const claims = new TabClaimRegistry({ defaultTtlMinutes: 10, nowMs: () => now });
    const tracker = new EpisodeTracker({ flowActivity: (a, at) => claims.flowActivity(a, at) });
    const e1 = call(tracker, { agentId: 'proxy-1', startedAt: T0 });
    claims.holdForFlow('tab_1', 'proxy-1', 'flow-1', 30 * MIN);
    now = T0 + 20 * MIN;
    // A detached flow still running: twenty minutes of no calls is not idle.
    expect(call(tracker, { agentId: 'proxy-1', startedAt: now })).toBe(e1);
    // Another agent's hold does not keep this one open.
    const e2 = call(tracker, { agentId: 'proxy-2', pid: 7, startedAt: T0 });
    now = T0 + 25 * MIN;
    expect(call(tracker, { agentId: 'proxy-2', pid: 7, startedAt: now })).not.toBe(e2);
  });

  test("gap counts from the hold's end", () => {
    let now = T0;
    const claims = new TabClaimRegistry({ defaultTtlMinutes: 10, nowMs: () => now });
    const tracker = new EpisodeTracker({ flowActivity: (a, at) => claims.flowActivity(a, at) });
    const e1 = call(tracker, { startedAt: T0 });
    claims.holdForFlow('tab_1', 'proxy-1', 'flow-1', 30 * MIN);
    now = T0 + 10 * MIN;
    claims.releaseFlowHold('flow-1');
    // 24 minutes after the last call start, 14 after the flow ended.
    now = T0 + 24 * MIN;
    expect(call(tracker, { startedAt: now })).toBe(e1);
    // 16 minutes after the last call start (and the flow's end): cut.
    now = T0 + 40 * MIN;
    expect(call(tracker, { startedAt: now })).not.toBe(e1);
    expect(episode(e1)).toMatchObject({ end_reason: 'idle', ended_at: T0 + 24 * MIN });
  });

  test('claim ttl release does not end an episode', () => {
    let now = T0;
    const released: string[] = [];
    const claims = new TabClaimRegistry({
      defaultTtlMinutes: 10,
      nowMs: () => now,
      onEvent: (e) => {
        if (e.kind === 'tab-released') released.push(e.reason);
      },
    });
    const tracker = new EpisodeTracker({ flowActivity: (a, at) => claims.flowActivity(a, at) });
    claims.ensureActionAllowed('tab_1', {
      agent_id: 'proxy-1',
      pid: 4242,
      binary: 'node',
    });
    const e1 = call(tracker, { startedAt: T0 });
    now = T0 + 11 * MIN;
    claims.pruneStale();
    expect(released).toEqual(['ttl']);
    now = T0 + 12 * MIN;
    expect(call(tracker, { startedAt: now })).toBe(e1);
    expect(episode(e1)).toMatchObject({ ended_at: null, end_reason: null });
  });
});

describe('reconnect', () => {
  test('reconnect with same pid and binary continues, after wrap_up does not', () => {
    const before = new EpisodeTracker();
    const e1 = call(before, { agentId: 'uuid-1', startedAt: T0 });
    // The primary restarted: a new tracker, a new session id, same process.
    const after = new EpisodeTracker();
    expect(call(after, { agentId: 'uuid-2', startedAt: T0 + 2 * MIN })).toBe(e1);
    // Same pid, another binary: not the same client.
    expect(call(after, { agentId: 'uuid-x', binary: 'other', startedAt: T0 + 2 * MIN })).not.toBe(
      e1,
    );
    // Past the gap: a new one.
    const late = new EpisodeTracker();
    expect(
      call(late, { agentId: 'uuid-y', startedAt: T0 + 2 * MIN + EPISODE_IDLE_GAP_MS }),
    ).not.toBe(e1);
    // Ended by a wrap_up, then a reconnect: a new one.
    const fresh = new EpisodeTracker();
    const e2 = call(fresh, { agentId: 'uuid-a', pid: 99, startedAt: T0 });
    call(fresh, { agentId: 'uuid-a', pid: 99, startedAt: T0 + MIN, endsEpisode: true });
    const again = new EpisodeTracker();
    expect(call(again, { agentId: 'uuid-b', pid: 99, startedAt: T0 + 2 * MIN })).not.toBe(e2);
  });
});

describe('task', () => {
  test('claim without task does not split', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0, task: 'checkout' });
    expect(call(tracker, { startedAt: T0 + MIN }, { tool: 'browser.claim_tab' })).toBe(e1);
    expect(episode(e1)?.task).toBe('checkout');
    // A first task on an episode without one attaches to it.
    const e2 = call(tracker, { agentId: 'other', pid: 5, startedAt: T0 });
    expect(call(tracker, { agentId: 'other', pid: 5, startedAt: T0 + MIN, task: 'login' })).toBe(
      e2,
    );
    expect(episode(e2)?.task).toBe('login');
  });

  test('different task splits', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0, task: 'checkout' });
    expect(call(tracker, { startedAt: T0 + MIN, task: 'checkout' })).toBe(e1);
    const e2 = call(tracker, { startedAt: T0 + 2 * MIN, task: 'refund' });
    expect(e2).not.toBe(e1);
    expect(episode(e1)).toMatchObject({ end_reason: 'retask', ended_at: T0 + 2 * MIN });
    expect(episode(e2)).toMatchObject({ task: 'refund', ended_at: null });
  });

  test('a task outside the fixed charset is never stored', () => {
    const tracker = new EpisodeTracker();
    const id = call(tracker, { startedAt: T0, task: 'https://example.test/?q=1' });
    expect(episode(id)?.task).toBeNull();
  });
});

describe('deletes', () => {
  test('clear removes episodes', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0 });
    call(tracker, { startedAt: T0 + MIN, endsEpisode: true });
    call(tracker, { startedAt: T0 + 2 * MIN });
    expect(episodes()).toHaveLength(2);
    clear();
    expect(episodes()).toHaveLength(0);
    // The tracker finds its cached episode gone and opens a new one.
    const e3 = call(tracker, { startedAt: T0 + 3 * MIN });
    expect(e3).not.toBe(e1);
    expect(episode(e3)).toBeDefined();
  });

  test('a bounded clear and a purge keep episodes that still have rows', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { agentId: 'a', startedAt: T0 });
    const e2 = call(tracker, { agentId: 'b', pid: 2, startedAt: T0 });
    const db = getActivityDb();
    // Date the rows apart: e1's row is old, e2's is new.
    db.prepare(`UPDATE activity SET at = '2020-01-01T00:00:00.000Z' WHERE episode_id = ?`).run(e1);
    clear('2021-01-01T00:00:00.000Z');
    expect(episodes().map((e) => e.episode_id)).toEqual([e2]);
    purgeRange({ to: '2100-01-01T00:00:00.000Z' }, { vacuum: false });
    expect(episodes()).toHaveLength(0);
  });

  test('prune removes the episodes of the rows it drops', () => {
    const tracker = new EpisodeTracker();
    const e1 = call(tracker, { startedAt: T0 });
    const db = getActivityDb();
    // Push e1's row past the ceiling with rows of no episode.
    const insert = db.prepare(
      `INSERT INTO activity (at, tool, outcome, duration_ms) VALUES ('2026-01-01T00:00:00.000Z', 'browser.ping', 'ok', 1)`,
    );
    db.transaction(() => {
      for (let i = 0; i < MAX_ACTIVITY_ROWS + 1; i += 1) insert.run();
    })();
    pruneIfDue(db, true);
    expect(episode(e1)).toBeUndefined();
  });

  test('browser.activity records carry no episode', () => {
    const tracker = new EpisodeTracker();
    call(tracker, { startedAt: T0 });
    const [rec] = query().records;
    expect(Object.keys(rec!)).not.toContain('episodeId');
    expect(JSON.stringify(rec)).not.toContain('ep_');
  });
});

describe('the episodes migration', () => {
  test('an existing file gains episode_id, its index and the episodes table, keeping its rows', () => {
    mkdirSync(dataDir, { recursive: true });
    const old = new Database(getActivityDbPath());
    old.exec(`CREATE TABLE activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, tool TEXT NOT NULL,
      tab_id TEXT, transport TEXT, url TEXT, title TEXT, agent TEXT, agent_pid INTEGER,
      selector TEXT, payload TEXT, outcome TEXT NOT NULL, error TEXT,
      duration_ms INTEGER NOT NULL, flow_id TEXT, flag TEXT, agent_id TEXT,
      result_bytes INTEGER, steps_dropped INTEGER, candidates INTEGER,
      via_descendant INTEGER, needle_share TEXT)`);
    old
      .prepare(`INSERT INTO activity (at, tool, outcome, duration_ms) VALUES (?, ?, ?, ?)`)
      .run('2026-11-01T00:00:00.000Z', 'browser.click', 'ok', 5);
    old.close();

    const db = getActivityDb();
    const columns = (db.prepare('PRAGMA table_info(activity)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    // Later columns may follow it; it is there exactly once.
    expect(columns.filter((c) => c === 'episode_id')).toHaveLength(1);
    expect(db.prepare('SELECT tool, episode_id FROM activity').all()).toEqual([
      { tool: 'browser.click', episode_id: null },
    ]);
    const indexes = (db.prepare('PRAGMA index_list(activity)').all() as { name: string }[]).map(
      (i) => i.name,
    );
    expect(indexes).toContain('idx_activity_episode');
    expect(episodes()).toEqual([]);
    closeActivityDb();
    // A reopen is a no-op.
    expect(episodes()).toEqual([]);
  });
});
