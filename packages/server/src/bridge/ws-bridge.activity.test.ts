import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { closeActivityDb, getActivityDb, MAX_ACTIVITY_ROWS, pruneIfDue } from '../activity/db.js';
import { getActivityDbPath } from '../activity/paths.js';
import type { ActivityQueryPayload } from '../messages.js';
import { handleActivityPurgeMessage, routeRequestMessage } from './ws-bridge.js';

const older = '2026-01-01T00:00:00.000Z';
const newer = '2026-01-02T00:00:00.000Z';
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-poll-test-'));
  vi.stubEnv('BROWSER_LINK_DATA_DIR', dataDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeActivityDb();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function insert(id: number, at: string, agent: string): void {
  getActivityDb()
    .prepare(
      "INSERT INTO activity (id, at, tool, agent, outcome, duration_ms) VALUES (?, ?, 'browser.click', ?, 'ok', 1)",
    )
    .run(id, at, agent);
}

function poll(query: ActivityQueryPayload, request_id = 'poll') {
  return routeRequestMessage({ kind: 'activity.query', query, request_id });
}

test('unchanged tails reuse global aggregates without reusing filtered pages', () => {
  insert(1, older, 'agent-a');
  insert(2, newer, 'agent-b');

  const db = getActivityDb();
  const statement = Object.getPrototypeOf(db.prepare('SELECT 1')) as Database.Statement;
  const gets = vi.spyOn(statement, 'get');
  const alls = vi.spyOn(statement, 'all');

  const global = {
    agents: [
      { agent: 'agent-b', count: 1 },
      { agent: 'agent-a', count: 1 },
    ],
    stats: { rows: 2, oldest_at: older, newest_at: newer, max_rows: 50_000 },
  };
  expect(poll({ since_id: 1, agent: 'agent-a' }, 'a')).toMatchObject({
    kind: 'activity.result',
    request_id: 'a',
    ok: true,
    records: [],
    latest_id: 1,
    total: 0,
    ...global,
  });
  const reply = poll({ since_id: 1, agent: 'agent-b', limit: 1 }, 'b');
  expect(reply).toMatchObject({
    kind: 'activity.result',
    request_id: 'b',
    ok: true,
    records: [{ id: 2, agent: 'agent-b' }],
    latest_id: 2,
    total: 1,
    ...global,
  });
  expect(poll({ since_id: 2 }, 'c')).toMatchObject({
    kind: 'activity.result',
    request_id: 'c',
    ok: true,
    records: [],
    latest_id: 2,
    total: 0,
    ...global,
  });

  // Assert database work rather than elapsed wall time.
  const aggregateRuns = (instances: Database.Statement[], pattern: RegExp) =>
    instances.filter((instance) => pattern.test(instance.source)).length;
  expect(aggregateRuns(gets.mock.contexts, /MIN\(at\)/i)).toBe(1);
  expect(aggregateRuns(alls.mock.contexts, /GROUP BY agent/i)).toBe(1);
});

test('same-connection inserts, pruning, and purge refresh metadata even if the tail has no matches', () => {
  insert(1, older, 'agent-a');
  const query = { since_id: 1, agent: 'agent-a' };
  expect(poll(query)).toMatchObject({ stats: { rows: 1 } });

  insert(MAX_ACTIVITY_ROWS + 1, newer, 'agent-b');
  expect(poll(query)).toMatchObject({ records: [], total: 0, stats: { rows: 2 } });

  expect(pruneIfDue(getActivityDb(), true)).toBe(1);
  expect(poll(query)).toMatchObject({
    records: [],
    latest_id: 1,
    total: 0,
    agents: [{ agent: 'agent-b', count: 1 }],
    stats: { rows: 1, oldest_at: newer, newest_at: newer },
  });

  expect(handleActivityPurgeMessage({ kind: 'activity.purge', request_id: 'purge' })).toMatchObject(
    {
      ok: true,
      removed: 1,
      dry_run: false,
      stats: { rows: 0 },
    },
  );
  expect(poll(query)).toMatchObject({
    records: [],
    latest_id: 1,
    total: 0,
    agents: [],
    stats: { rows: 0, oldest_at: null, newest_at: null },
  });
});

test('a concurrent external commit cannot mix page and metadata snapshots', () => {
  insert(1, older, 'agent-a');
  expect(poll({ since_id: 1 })).toMatchObject({ stats: { rows: 1 } });

  const db = getActivityDb();
  const external = new Database(getActivityDbPath());
  try {
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      // The page rows have already been read when the handler prepares its count.
      if (sql.includes('COUNT(*) AS total')) {
        external.prepare('UPDATE activity SET agent = ?, at = ?').run('agent-b', newer);
      }
      return prepare(sql);
    });
    expect(poll({ since_id: 0 })).toMatchObject({
      records: [{ id: 1, agent: 'agent-a' }],
      total: 1,
      agents: [{ agent: 'agent-a', count: 1 }],
      stats: { rows: 1, oldest_at: older, newest_at: older },
    });
    spy.mockRestore();

    expect(poll({ since_id: 1 })).toMatchObject({
      records: [],
      latest_id: 1,
      total: 0,
      agents: [{ agent: 'agent-b', count: 1 }],
      stats: { rows: 1, oldest_at: newer, newest_at: newer },
    });
  } finally {
    external.close();
  }
});

test('idle poll bytes reflect a checkpoint without any new activity rows', () => {
  insert(1, older, 'agent-a');
  const before = poll({ since_id: 1 });
  expect(before).toMatchObject({ stats: { rows: 1, bytes: expect.any(Number) } });

  getActivityDb().pragma('wal_checkpoint(TRUNCATE)');
  const bytes = ['', '-wal', '-shm'].reduce(
    (total, suffix) => total + statSync(`${getActivityDbPath()}${suffix}`).size,
    0,
  );
  expect(poll({ since_id: 1 })).toMatchObject({ stats: { rows: 1, bytes } });
});
