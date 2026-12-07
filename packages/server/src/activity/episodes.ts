import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { getActivityDb } from './db.js';
import type { ActivitySummaryFilters } from './summary.js';

/**
 * Episodes: the server-derived task boundary.
 *
 * An episode is one stretch of an agent's work. Its key is `ep_<uuid>`, the
 * primary key of the `episodes` table; the tracker's map is only a cache of
 * the open episode per agent, so a primary restart (empty cache) never
 * merges two primary sessions, and a proxy that reconnects finds its episode
 * in the table.
 *
 * An episode ends only at:
 *   - a successful `browser.wrap_up` that carried decisions (`wrap-up`);
 *   - a gap of `EPISODE_IDLE_GAP_MS` between call starts, never while the
 *     agent holds an open flow hold, and counted from the later of its last
 *     call start and its last flow end (`idle`);
 *   - a `browser.claim_tab` with a `task` other than the episode's (`retask`).
 * A claim release (explicit, ttl, disconnect, reset) is never an end.
 *
 * Structural only: ids, pid, binary, times and the agent-written `task`,
 * which is stored only when it matches `TASK_PATTERN`.
 */

/** Gap between two call starts that ends an episode. Above the 10-minute
 * claim TTL (config.ts), so a TTL expiry and an episode end never fall
 * together by accident; a foreground call is at most 60 s, so the gap is
 * think time. */
export const EPISODE_IDLE_GAP_MS = 15 * 60_000;

/** The `task` a `browser.claim_tab` may carry: at most 64 characters of a
 * fixed charset, so it can name a task but cannot hold a URL or page text. */
export const TASK_PATTERN = /^[A-Za-z0-9 ._-]{1,64}$/;

export function isEpisodeTask(value: unknown): value is string {
  return typeof value === 'string' && TASK_PATTERN.test(value);
}

export type EpisodeEndReason = 'wrap-up' | 'idle' | 'retask';

/** One settled call, as the trail writer hands it to the tracker. Times are
 * epoch milliseconds: `startedAt` is the call's real start. */
export interface EpisodeCall {
  agentId: string;
  pid: number;
  binary: string;
  startedAt: number;
  endedAt: number;
  /** A successful `browser.wrap_up` whose body carried decisions. */
  endsEpisode?: boolean;
  /** The `task` argument of a successful `browser.claim_tab`. */
  task?: string;
}

/** An agent's flow holds at an instant (`TabClaimRegistry.flowActivity`). */
export interface FlowActivity {
  open: boolean;
  lastEndAt: number | null;
}

export interface EpisodeTrackerOptions {
  /** The agent's flow holds; without it no hold ever delays an idle cut. */
  flowActivity?: (agentId: string, now: number) => FlowActivity;
}

interface OpenEpisode {
  id: string;
  lastStartAt: number;
  task: string | null;
}

interface CachedAgent {
  open: OpenEpisode | null;
  /** The episode that ended last, and the instant it ended: a call started
   * before that instant belongs to it. */
  previous: { id: string; cutAt: number } | null;
}

/** The agent id of the primary's own client (server.ts). It never continues
 * an episode from the table: two primary sessions are never one. */
const PRIMARY_AGENT_ID = 'primary';

export class EpisodeTracker {
  private readonly cache = new Map<string, CachedAgent>();
  private readonly flowActivity: (agentId: string, now: number) => FlowActivity;

  constructor(opts: EpisodeTrackerOptions = {}) {
    this.flowActivity = opts.flowActivity ?? (() => ({ open: false, lastEndAt: null }));
  }

  /**
   * The episode `call` belongs to, opening, ending or retasking episodes as
   * its start decides. Writes to `episodes` on `db`; the caller runs it in
   * the same transaction as the call's `activity` row, so an episode row
   * never exists without its first row.
   */
  assign(db: Database.Database, call: EpisodeCall): string {
    const entry = this.cache.get(call.agentId) ?? this.fromTable(db, call);
    this.cache.set(call.agentId, entry);
    const task = isEpisodeTask(call.task) ? call.task : null;

    // Started before the last end: it belongs to the ended episode and
    // does not reopen it.
    if (
      entry.previous !== null &&
      call.startedAt < entry.previous.cutAt &&
      exists(db, entry.previous.id)
    ) {
      return entry.previous.id;
    }

    let open = entry.open;
    // Idle: measured between call starts, from the later of the last start
    // and the last flow end, never while a flow hold is open. A call that
    // started earlier than the newest start seen stays in the episode.
    if (open !== null && call.startedAt > open.lastStartAt) {
      const flow = this.flowActivity(call.agentId, call.startedAt);
      const from = Math.max(open.lastStartAt, flow.lastEndAt ?? open.lastStartAt);
      if (!flow.open && call.startedAt - from >= EPISODE_IDLE_GAP_MS) {
        end(db, open.id, 'idle', from);
        entry.previous = { id: open.id, cutAt: call.startedAt };
        open = null;
      }
    }
    // Retask: a different task on an episode that has one.
    if (open !== null && task !== null && open.task !== null && open.task !== task) {
      end(db, open.id, 'retask', call.startedAt);
      entry.previous = { id: open.id, cutAt: call.startedAt };
      open = null;
    }

    if (open !== null) {
      const touched = db
        .prepare(
          `UPDATE episodes SET last_start_at = MAX(last_start_at, ?), task = COALESCE(task, ?)
           WHERE episode_id = ?`,
        )
        .run(call.startedAt, task, open.id).changes;
      if (touched === 0) {
        // Its row is gone (the trail was cleared, maybe from the CLI):
        // a new episode, nothing to end.
        open = null;
      } else {
        open.lastStartAt = Math.max(open.lastStartAt, call.startedAt);
        open.task = open.task ?? task;
      }
    }
    if (open === null) {
      open = { id: `ep_${randomUUID()}`, lastStartAt: call.startedAt, task };
      db.prepare(
        `INSERT INTO episodes
           (episode_id, agent_id, agent_pid, agent_binary, started_at, last_start_at,
            ended_at, end_reason, task)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      ).run(open.id, call.agentId, call.pid, call.binary, call.startedAt, call.startedAt, task);
    }
    entry.open = open;

    if (call.endsEpisode === true) {
      end(db, open.id, 'wrap-up', call.endedAt);
      entry.previous = { id: open.id, cutAt: call.endedAt };
      entry.open = null;
    }
    return open.id;
  }

  /** A proxy agent id the cache has not seen: a reconnect continues the
   * open episode of the same process and client binary, within the gap.
   * Read from the table because a primary restart empties the cache. */
  private fromTable(db: Database.Database, call: EpisodeCall): CachedAgent {
    if (call.agentId === PRIMARY_AGENT_ID) return { open: null, previous: null };
    const row = db
      .prepare(
        `SELECT episode_id, last_start_at, task FROM episodes
         WHERE agent_pid = ? AND agent_binary = ? AND agent_id <> ?
           AND end_reason IS NULL AND last_start_at > ? AND last_start_at <= ?
         ORDER BY last_start_at DESC LIMIT 1`,
      )
      .get(
        call.pid,
        call.binary,
        PRIMARY_AGENT_ID,
        call.startedAt - EPISODE_IDLE_GAP_MS,
        call.startedAt,
      ) as { episode_id: string; last_start_at: number; task: string | null } | undefined;
    return {
      open:
        row === undefined
          ? null
          : { id: row.episode_id, lastStartAt: row.last_start_at, task: row.task },
      previous: null,
    };
  }
}

function exists(db: Database.Database, id: string): boolean {
  return db.prepare('SELECT 1 FROM episodes WHERE episode_id = ?').get(id) !== undefined;
}

/** Close an episode, lazily: written when the deciding call lands. */
function end(db: Database.Database, id: string, reason: EpisodeEndReason, at: number): void {
  db.prepare(
    `UPDATE episodes SET ended_at = ?, end_reason = ? WHERE episode_id = ? AND end_reason IS NULL`,
  ).run(at, reason, id);
}

/** The report's episodes section. CLI only:
 * `summarizeActivity`, which MCP shares, is unchanged. */
export interface EpisodeSummary {
  episodes: number;
  by_end_reason: Record<EpisodeEndReason, number>;
  /** Not ended yet: still running, or left by a disconnect or a shutdown. */
  open: number;
  with_task: number;
  /** Episodes per session (`agent_id` of the episode), most first. */
  by_agent: { agent_id: string; episodes: number }[];
}

/** Episodes with at least one `activity` row matching `filters`. */
export function summarizeEpisodes(
  db?: Database.Database,
  filters: ActivitySummaryFilters = {},
): EpisodeSummary {
  const handle = db ?? getActivityDb();
  const clauses = ['a.episode_id = e.episode_id'];
  const params: unknown[] = [];
  if (filters.since !== undefined) {
    clauses.push('a.at >= ?');
    params.push(filters.since);
  }
  if (filters.agentId !== undefined) {
    clauses.push('a.agent_id = ?');
    params.push(filters.agentId);
  }
  const rows = handle
    .prepare(
      `SELECT e.agent_id AS agent_id, e.end_reason AS end_reason, e.task AS task
       FROM episodes e WHERE EXISTS (SELECT 1 FROM activity a WHERE ${clauses.join(' AND ')})`,
    )
    .all(...params) as {
    agent_id: string | null;
    end_reason: string | null;
    task: string | null;
  }[];
  const summary: EpisodeSummary = {
    episodes: rows.length,
    by_end_reason: { 'wrap-up': 0, idle: 0, retask: 0 },
    open: 0,
    with_task: 0,
    by_agent: [],
  };
  const perAgent = new Map<string, number>();
  for (const row of rows) {
    if (row.end_reason === 'wrap-up' || row.end_reason === 'idle' || row.end_reason === 'retask') {
      summary.by_end_reason[row.end_reason] += 1;
    } else {
      summary.open += 1;
    }
    if (row.task !== null) summary.with_task += 1;
    const agent = row.agent_id ?? '—';
    perAgent.set(agent, (perAgent.get(agent) ?? 0) + 1);
  }
  summary.by_agent = [...perAgent]
    .map(([agent_id, episodes]) => ({ agent_id, episodes }))
    .sort((a, b) => b.episodes - a.episodes || a.agent_id.localeCompare(b.agent_id));
  return summary;
}
