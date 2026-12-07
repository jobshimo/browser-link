import type Database from 'better-sqlite3';
import { getActivityDb } from './db.js';
import type { ActivitySummaryFilters } from './summary.js';

/**
 * The reading-without-evaluate numbers of `browser-link activity report`:
 * what an agent does right after a flow, how much
 * of each episode is `browser.evaluate`, and how much the structural read
 * and the `read_list` flow step are used.
 *
 * CLI only: `summarizeActivity`, which `browser.activity` shares, is
 * unchanged. Structural data only: the numbers come from the `tool`,
 * `agent_id`, `episode_id` and `selector` IS NULL / IS NOT NULL columns and
 * the `flow_steps.kind` enum. No payload, URL, title or page text is read
 * or returned; the only text that leaves is an episode id.
 */

/** Episodes listed, the most evaluate-heavy first. */
export const MAX_POST_FLOW_EPISODES = 50;

export interface EpisodeEvaluateShare {
  episode_id: string;
  /** Rows of the episode in range. */
  total: number;
  /** Of those, `browser.evaluate` calls. */
  evaluate: number;
  /** evaluate / total, 0-1 (3 decimals). */
  share: number;
  /** Flow rows of the episode followed by a next row of the same agent. */
  flows_followed: number;
  /** Of those next rows, `browser.evaluate` calls. */
  evaluate_after_flow: number;
}

export interface PostFlowSummary {
  /** Denominator: flow rows (`browser.flow`) followed by a next row of the
   * same `agent_id` in the same episode. A flow that closes its episode, or
   * the agent's last call, has none and is not counted. */
  flows_followed: number;
  /** Numerator: those next rows that are `browser.evaluate`. */
  evaluate_after_flow: number;
  /** numerator / denominator, 0-1 (3 decimals); null when there is no
   * denominator (never a division by zero). */
  share: number | null;
  /** Flow rows with an episode, followed or not. */
  flow_rows: number;
  /** Episodes with a row in range, most evaluate-heavy first, at most
   * `MAX_POST_FLOW_EPISODES`. */
  episodes: EpisodeEvaluateShare[];
  /** Episodes with a row in range, listed or not. */
  episode_count: number;
  /** Of those, the ones with at least one evaluate call. */
  episodes_with_evaluate: number;
  /** `browser.read` calls with `rows` (the structural mode). The trail
   * stores `rows` as the call's selector; a read by name or id has none. */
  structural_reads: number;
  /** `browser.read` calls without `rows`: stored readers run by name or id.
   * `structural_reads + stored_reader_runs` is `readers_run`. */
  stored_reader_runs: number;
  /** Measured flows in range with at least one `read_list` step. */
  flows_with_read_list: number;
}

const share3 = (n: number, of: number): number => Math.round((n / of) * 1000) / 1000;

export function summarizePostFlow(
  db?: Database.Database,
  filters: ActivitySummaryFilters = {},
): PostFlowSummary {
  const handle = db ?? getActivityDb();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.sinceId !== undefined) {
    clauses.push('id > ?');
    params.push(filters.sinceId);
  }
  if (filters.since !== undefined) {
    clauses.push('at >= ?');
    params.push(filters.since);
  }
  if (filters.agentId !== undefined) {
    clauses.push('agent_id = ?');
    params.push(filters.agentId);
  }
  const where = (...extra: string[]): string => {
    const all = [...clauses, ...extra];
    return all.length > 0 ? `WHERE ${all.join(' AND ')}` : '';
  };

  // LEAD over (episode, agent) ordered by id is "the next row of the same
  // agent_id in the same episode": rows of another agent in between are
  // skipped, and the last row of an episode has no next.
  const perEpisode = handle
    .prepare(
      `WITH seq AS (
         SELECT episode_id, tool,
                LEAD(tool) OVER (PARTITION BY episode_id, agent_id ORDER BY id) AS next_tool
         FROM activity ${where('episode_id IS NOT NULL')}
       )
       SELECT episode_id,
              COUNT(*) AS total,
              COALESCE(SUM(tool = 'browser.evaluate'), 0) AS evaluate,
              COALESCE(SUM(tool = 'browser.flow'), 0) AS flow_rows,
              COALESCE(SUM(tool = 'browser.flow' AND next_tool IS NOT NULL), 0) AS flows_followed,
              COALESCE(SUM(tool = 'browser.flow' AND next_tool = 'browser.evaluate'), 0)
                AS evaluate_after_flow
       FROM seq GROUP BY episode_id`,
    )
    .all(...params) as {
    episode_id: string;
    total: number;
    evaluate: number;
    flow_rows: number;
    flows_followed: number;
    evaluate_after_flow: number;
  }[];

  const reads = handle
    .prepare(
      `SELECT COALESCE(SUM(selector IS NOT NULL), 0) AS structural,
              COALESCE(SUM(selector IS NULL), 0) AS stored
       FROM activity ${where("tool = 'browser.read'")}`,
    )
    .get(...params) as { structural: number; stored: number };

  const readListFlows = handle
    .prepare(
      `SELECT COUNT(DISTINCT flow_id) AS n FROM activity
       ${where(
         "tool = 'browser.flow'",
         'flow_id IS NOT NULL',
         `EXISTS (
         SELECT 1 FROM flow_steps s WHERE s.flow_id = activity.flow_id AND s.kind = 'read_list')`,
       )}`,
    )
    .get(...params) as { n: number };

  const sum = (key: 'flows_followed' | 'evaluate_after_flow' | 'flow_rows'): number =>
    perEpisode.reduce((total, e) => total + e[key], 0);
  const followed = sum('flows_followed');
  const evaluateAfter = sum('evaluate_after_flow');

  const episodes = perEpisode
    .map((e) => ({
      episode_id: e.episode_id,
      total: e.total,
      evaluate: e.evaluate,
      share: share3(e.evaluate, e.total),
      flows_followed: e.flows_followed,
      evaluate_after_flow: e.evaluate_after_flow,
    }))
    .sort(
      (a, b) => b.share - a.share || b.total - a.total || a.episode_id.localeCompare(b.episode_id),
    );

  return {
    flows_followed: followed,
    evaluate_after_flow: evaluateAfter,
    share: followed === 0 ? null : share3(evaluateAfter, followed),
    flow_rows: sum('flow_rows'),
    episodes: episodes.slice(0, MAX_POST_FLOW_EPISODES),
    episode_count: episodes.length,
    episodes_with_evaluate: episodes.filter((e) => e.evaluate > 0).length,
    structural_reads: reads.structural,
    stored_reader_runs: reads.stored,
    flows_with_read_list: readListFlows.n,
  };
}
