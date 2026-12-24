import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, rowsArg = '50000', pollsArg = '400'] = process.argv.slice(2);
const rows = Number(rowsArg);
const polls = Number(pollsArg);
if (
  !dist ||
  !Number.isSafeInteger(rows) ||
  rows < 0 ||
  rows > 50_000 ||
  !Number.isSafeInteger(polls) ||
  polls < 1
) {
  console.error('Usage: node scripts/bench-activity.mjs <server-dist> [rows: 0–50000] [polls]');
  process.exit(1);
}

const dataDir = mkdtempSync(join(tmpdir(), 'browser-link-bench-'));
process.env.BROWSER_LINK_DATA_DIR = dataDir;
const fromDist = (path) => import(pathToFileURL(resolve(dist, path)).href);
let closeDb;
try {
  const { getActivityDb, closeActivityDb } = await fromDist('activity/db.js');
  closeDb = closeActivityDb;
  const { routeRequestMessage } = await fromDist('bridge/ws-bridge.js');
  const db = getActivityDb();
  const insert = db.prepare(
    `INSERT INTO activity (at, tool, url, agent, payload, outcome, duration_ms)
     VALUES (?, 'browser.click', 'https://example.com/', ?, ?, 'ok', 10)`,
  );
  const firstMs = Date.parse('2026-01-01T00:00:00.000Z');
  const payload = 'synthetic '.repeat(30);
  db.transaction(() => {
    for (let i = 0; i < rows; i++) {
      insert.run(new Date(firstMs + i * 1000).toISOString(), `agent-${i % 8}`, payload);
    }
  })();

  const messages = [
    { kind: 'activity.query', request_id: 'all', query: { since_id: rows } },
    { kind: 'activity.query', request_id: 'filtered', query: { since_id: rows, agent: 'agent-0' } },
  ];
  for (let i = 0; i < 20; i++) {
    const message = messages[i % messages.length];
    const reply = routeRequestMessage(message);
    assert.equal(reply.kind, 'activity.result');
    assert.equal(reply.request_id, message.request_id);
    assert.equal(reply.ok, true);
    assert.equal(reply.latest_id, rows);
    assert.equal(reply.total, 0);
    assert.equal(reply.records.length, 0);
    assert.equal(reply.stats.rows, rows);
    assert.equal(reply.agents.length, Math.min(8, rows));
  }
  const elapsed = [];
  for (let i = 0; i < polls; i++) {
    const start = performance.now();
    routeRequestMessage(messages[i % messages.length]);
    elapsed.push(performance.now() - start);
  }
  elapsed.sort((a, b) => a - b);
  const atPercentile = (p) => Number(elapsed[Math.ceil(p * polls) - 1].toFixed(4));
  console.log(
    JSON.stringify({ rows, polls, medianMs: atPercentile(0.5), p95Ms: atPercentile(0.95) }),
  );
} finally {
  closeDb?.();
  rmSync(dataDir, { recursive: true, force: true });
}
