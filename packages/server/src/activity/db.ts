import Database from 'better-sqlite3';
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { getActivityDbPath } from './paths.js';

let dbInstance: Database.Database | null = null;

/**
 * Rows kept before the oldest are pruned.
 *
 * Sized so a heavy day of agent work never evicts the morning: a `repeat`
 * flow can dispatch a few hundred actions in one call, so a 200-row ceiling
 * like `BridgeEventLog`'s would make the trail useless for exactly the runs
 * worth auditing. 50k rows is a few tens of MB at this row width — cheap for
 * a file on disk, and unlike the in-memory event log nothing here competes
 * with the process's working set.
 */
export const MAX_ACTIVITY_ROWS = 50_000;

/**
 * How many inserts between prune sweeps.
 *
 * Pruning on every insert would run a DELETE with a subquery on the hot path
 * of every single agent action. Pruning on a counter means the table can
 * briefly exceed `MAX_ACTIVITY_ROWS` by at most this much, which costs
 * nothing and keeps the write path a single INSERT.
 */
const PRUNE_INTERVAL = 500;

let insertsSincePrune = 0;

export function getActivityDb(): Database.Database {
  if (dbInstance) return dbInstance;
  const path = getActivityDbPath();
  mkdirSync(dirname(path), { recursive: true });
  restrictToOwner(path);
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  runMigrations(db);
  dbInstance = db;
  return db;
}

/** Owner read/write only. */
const OWNER_ONLY = 0o600;

/**
 * Keep the trail readable by its owner only, on POSIX: the file is created
 * 0600 when it does not exist yet, and an existing file (or WAL / shared
 * memory file) this process owns is tightened to 0600. SQLite creates the
 * `-wal` and `-shm` files with the database file's mode, so a 0600
 * database keeps them 0600 too. A file owned by another user is left
 * alone, and so is every stored row: only the mode changes.
 *
 * A no-op on Windows, where Node maps the mode to the read-only flag and
 * nothing else; access there follows the data directory's ACL, which
 * already belongs to the user.
 *
 * Best effort: a filesystem that refuses chmod must not stop the trail.
 */
function restrictToOwner(path: string): void {
  if (process.platform === 'win32') return;
  try {
    closeSync(openSync(path, 'a', OWNER_ONLY));
  } catch {
    return;
  }
  const uid = process.getuid?.();
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      const stat = statSync(file);
      if (stat.uid === uid && (stat.mode & 0o777) !== OWNER_ONLY) chmodSync(file, OWNER_ONLY);
    } catch {
      // Absent (no WAL yet) or unreadable: nothing to tighten.
    }
  }
}

function runMigrations(db: Database.Database): void {
  // Same idempotent CREATE-IF-NOT-EXISTS pattern as map/db.ts: an existing
  // file from an earlier version picks up new tables on next open without
  // touching a single stored row.
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      tool TEXT NOT NULL,
      tab_id TEXT,
      transport TEXT CHECK (transport IN ('extension', 'cdp')),
      url TEXT,
      title TEXT,
      agent TEXT,
      agent_pid INTEGER,
      selector TEXT,
      payload TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error')),
      error TEXT,
      duration_ms INTEGER NOT NULL,
      flow_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_activity_at ON activity(at);
    CREATE INDEX IF NOT EXISTS idx_activity_tab ON activity(tab_id);
    CREATE INDEX IF NOT EXISTS idx_activity_flow ON activity(flow_id);
    CREATE INDEX IF NOT EXISTS idx_activity_agent ON activity(agent);
  `);

  // Columns added after the table first shipped. `ADD COLUMN` has no
  // IF NOT EXISTS form, so each one is guarded by `table_info`: a reopen is a
  // no-op, and an upgraded file keeps every stored row exactly as it was —
  // the new columns read back NULL for history, never a guessed value.
  // Nullable with no CHECK on purpose: SQLite cannot alter a CHECK later, so
  // the closed `flag` enum is enforced by `record` (see `ACTIVITY_FLAGS`).
  const present = new Set(
    (db.prepare('PRAGMA table_info(activity)').all() as { name: string }[]).map((c) => c.name),
  );
  for (const [column, ddl] of [
    ['flag', 'ALTER TABLE activity ADD COLUMN flag TEXT'],
    ['agent_id', 'ALTER TABLE activity ADD COLUMN agent_id TEXT'],
    ['result_bytes', 'ALTER TABLE activity ADD COLUMN result_bytes INTEGER'],
    // `ok` flow step records the producer's bound cut, on the flow's own `browser.flow` row. CLI-only.
    ['steps_dropped', 'ALTER TABLE activity ADD COLUMN steps_dropped INTEGER'],
    // How a text `browser.find` resolved its target: the match count, a 0/1 flag and a closed bucket. CLI-only.
    ['candidates', 'ALTER TABLE activity ADD COLUMN candidates INTEGER'],
    ['via_descendant', 'ALTER TABLE activity ADD COLUMN via_descendant INTEGER'],
    ['needle_share', 'ALTER TABLE activity ADD COLUMN needle_share TEXT'],
    // The text matches weighed before the result (a pick among several
    // records `candidates` 1). CLI-only.
    ['considered', 'ALTER TABLE activity ADD COLUMN considered INTEGER'],
    // The episode the call belongs to: an
    // `ep_<uuid>` key of `episodes`. CLI-only.
    ['episode_id', 'ALTER TABLE activity ADD COLUMN episode_id TEXT'],
    // A `browser.wrap_up` row's structure (map learning loop design, step
    // 0): the step (1 or 2) and, for step 2, the applied count and the
    // rejected counts keyed by curation rule id (a JSON object built by
    // `record` from integers only). Never item text. CLI-only.
    ['wrap_up_step', 'ALTER TABLE activity ADD COLUMN wrap_up_step INTEGER'],
    ['wrap_up_applied', 'ALTER TABLE activity ADD COLUMN wrap_up_applied INTEGER'],
    ['wrap_up_rejected', 'ALTER TABLE activity ADD COLUMN wrap_up_rejected TEXT'],
  ] as const) {
    if (!present.has(column)) db.exec(ddl);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_activity_flag ON activity(flag);
    CREATE INDEX IF NOT EXISTS idx_activity_agent_id ON activity(agent_id);
    CREATE INDEX IF NOT EXISTS idx_activity_episode ON activity(episode_id);
  `);

  // Episodes: the server-derived task
  // boundary. Times are epoch milliseconds of call starts (`ended_at` of a
  // wrap-up is that call's end); `end_reason` is `wrap-up | idle | retask`,
  // enforced in code (`episodes.ts`), NULL while open. Written in the same
  // transaction as the episode's first `activity` row, deleted with its
  // last one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS episodes (
      episode_id TEXT PRIMARY KEY,
      agent_id TEXT, agent_pid INTEGER, agent_binary TEXT,
      started_at INTEGER, last_start_at INTEGER,
      ended_at INTEGER, end_reason TEXT, task TEXT
    );
  `);

  // Per-step flow outcomes: structural only,
  // keyed by the flow and the record's emission order, written insert-or-
  // ignore so a re-sent `flow-finished` event writes nothing twice. Enums are
  // enforced in code (`flow-steps.ts`), not by CHECK, like `flag`. The
  // resolution columns hold a find step's resolution record. Deleted
  // with the `browser.flow` rows they belong to, never swept by absence.
  db.exec(`
    CREATE TABLE IF NOT EXISTS flow_steps (
      flow_id TEXT NOT NULL, seq INTEGER NOT NULL,
      step INTEGER NOT NULL, iteration INTEGER, inner INTEGER,
      kind TEXT NOT NULL, outcome TEXT NOT NULL, stopped_by TEXT,
      error_class TEXT, duration_ms INTEGER,
      candidates INTEGER, via_descendant INTEGER, needle_share TEXT,
      considered INTEGER,
      PRIMARY KEY (flow_id, seq)
    );
  `);

  // Agent feedback about the tool itself (`browser.feedback`, `wrap_up`).
  // Its own table, never pruned with the trail: an entry stays until the
  // owner turns it into an issue or clears the file. Read by
  // `browser-link feedback` (see `feedback.ts`).
  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      tool TEXT NOT NULL,
      observed TEXT NOT NULL,
      expected TEXT NOT NULL,
      agent_id TEXT,
      origin TEXT,
      build TEXT
    );
  `);
}

/**
 * AUTOINCREMENT on the primary key is deliberate, and it is the reason the
 * `sinceId` cursor is safe.
 *
 * Without it SQLite reuses the rowids of deleted rows, so pruning the oldest
 * rows could hand a NEW row an id a tailing panel had already seen and
 * skipped past — the panel would silently never render it. AUTOINCREMENT
 * costs one extra table (`sqlite_sequence`) and buys a monotonic cursor that
 * survives pruning.
 */
export function pruneIfDue(db: Database.Database, force = false): number {
  insertsSincePrune += 1;
  if (!force && insertsSincePrune < PRUNE_INTERVAL) return 0;
  insertsSincePrune = 0;
  const where = 'id <= (SELECT MAX(id) FROM activity) - ?';
  // The step rows of the flow rows being pruned go first, the episodes
  // left with no row after, in the same transaction.
  return db.transaction(() => {
    deleteFlowStepsOf(db, where, [MAX_ACTIVITY_ROWS]);
    const removed = db
      .prepare(`DELETE FROM activity WHERE ${where}`)
      .run(MAX_ACTIVITY_ROWS).changes;
    deleteOrphanEpisodes(db);
    return removed;
  })();
}

/** Delete the `flow_steps` of the `browser.flow` rows matching `where`
 * (a condition over `activity`), before those rows go. Only the flow's own
 * row owns its steps: a `flow_status` row in range never takes the steps of
 * a flow whose row stays, and steps whose flow row is not written yet are
 * never touched. */
export function deleteFlowStepsOf(
  db: Database.Database,
  where: string,
  params: readonly unknown[],
): void {
  db.prepare(
    `DELETE FROM flow_steps WHERE flow_id IN (
       SELECT flow_id FROM activity
       WHERE tool = 'browser.flow' AND flow_id IS NOT NULL AND (${where})
     )`,
  ).run(...params);
}

/** Delete every episode with no `activity` row left, after the trail rows
 * went (same transaction). An episode row is written with its first row, so
 * only a delete leaves one without. */
export function deleteOrphanEpisodes(db: Database.Database): void {
  db.prepare(
    `DELETE FROM episodes WHERE NOT EXISTS (
       SELECT 1 FROM activity a WHERE a.episode_id = episodes.episode_id
     )`,
  ).run();
}

/** Close and forget the handle. Tests use this between temp data dirs; the
 * CLI uses it so a `clear --vacuum` is not fighting its own open WAL. */
export function closeActivityDb(): void {
  if (!dbInstance) return;
  dbInstance.close();
  dbInstance = null;
  insertsSincePrune = 0;
}
