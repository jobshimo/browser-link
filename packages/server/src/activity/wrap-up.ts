/**
 * The structure of `browser.wrap_up` calls on the trail (map learning loop
 * design, step 0): which step each call was and, for step 2, how many items
 * were applied and how many were rejected by each curation rule.
 *
 * Structural only, like the rest of the measurement columns: a step number,
 * integer counts and rule ids from the closed set 1 to 8. No reader or flow
 * name, expression, selector, value, origin or feedback text is ever kept;
 * the JSON in `wrap_up_rejected` is built here from integers, so nothing a
 * caller hands in can reach the file as text. CLI only: `browser.activity`
 * never returns these columns.
 */
import type Database from 'better-sqlite3';
import { getActivityDb } from './db.js';
import type { ActivitySummaryFilters } from './summary.js';
import type { WrapUpTrail } from './types.js';

export const WRAP_UP_TOOL = 'browser.wrap_up';

/** The curation rules a step 2 rejection can name (`map/curation.ts`). */
const FIRST_RULE = 1;
const LAST_RULE = 8;

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

/** The `wrap_up_step`, `wrap_up_applied` and `wrap_up_rejected` column
 * values of a row. Null for every tool but `browser.wrap_up` and for
 * anything outside the closed set: an unknown step stores nothing, a rule
 * id outside 1-8 or a count that is not a positive integer is left out. */
export function wrapUpColumns(
  tool: string,
  raw: unknown,
): [number | null, number | null, string | null] {
  const none: [null, null, null] = [null, null, null];
  if (tool !== WRAP_UP_TOOL || typeof raw !== 'object' || raw === null) return none;
  const { step, applied, rejected } = raw as Record<string, unknown>;
  if (step === 1) return [1, null, null];
  if (step !== 2) return none;
  const counts: Record<string, number> = {};
  if (typeof rejected === 'object' && rejected !== null) {
    for (let rule = FIRST_RULE; rule <= LAST_RULE; rule += 1) {
      const n = (rejected as Record<string, unknown>)[String(rule)];
      if (isCount(n) && n > 0) counts[String(rule)] = n;
    }
  }
  return [2, isCount(applied) ? applied : null, JSON.stringify(counts)];
}

/** The trail structure of a successful `browser.wrap_up` result, or
 * undefined when the result has neither step shape. Reads only `step`, the
 * length of `applied` and the `rule` of each `rejected` entry. */
export function wrapUpTrailOf(result: unknown): WrapUpTrail | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const r = result as { step?: unknown; applied?: unknown; rejected?: unknown };
  if (r.step === 1) return { step: 1, applied: null, rejected: null };
  if (r.step !== 2) return undefined;
  const rejected: Record<number, number> = {};
  for (const entry of Array.isArray(r.rejected) ? r.rejected : []) {
    const rule = (entry as { rule?: unknown } | null)?.rule;
    if (
      typeof rule === 'number' &&
      Number.isInteger(rule) &&
      rule >= FIRST_RULE &&
      rule <= LAST_RULE
    ) {
      rejected[rule] = (rejected[rule] ?? 0) + 1;
    }
  }
  return { step: 2, applied: Array.isArray(r.applied) ? r.applied.length : 0, rejected };
}

export interface WrapUpSummary {
  step1: number;
  step2: number;
  applied: number;
  rejected: number;
  /** Rejections by rule id, only the rules that rejected something. */
  by_rule: Record<number, number>;
}

/**
 * The report's wrap_up section: step 1 and step 2 calls in range, items
 * applied and rejected, and rejections by rule. Rows recorded before the
 * columns existed (step NULL) are not counted.
 */
export function summarizeWrapUp(
  db?: Database.Database,
  filters: ActivitySummaryFilters = {},
): WrapUpSummary {
  const handle = db ?? getActivityDb();
  const clauses = ['tool = ?', 'wrap_up_step IS NOT NULL'];
  const params: unknown[] = [WRAP_UP_TOOL];
  if (filters.since !== undefined) {
    clauses.push('at >= ?');
    params.push(filters.since);
  }
  if (filters.agentId !== undefined) {
    clauses.push('agent_id = ?');
    params.push(filters.agentId);
  }
  const rows = handle
    .prepare(
      `SELECT wrap_up_step AS step, wrap_up_applied AS applied, wrap_up_rejected AS rejected
       FROM activity WHERE ${clauses.join(' AND ')}`,
    )
    .all(...params) as { step: number; applied: number | null; rejected: string | null }[];
  const summary: WrapUpSummary = { step1: 0, step2: 0, applied: 0, rejected: 0, by_rule: {} };
  for (const row of rows) {
    if (row.step === 1) summary.step1 += 1;
    else if (row.step === 2) summary.step2 += 1;
    else continue;
    summary.applied += row.applied ?? 0;
    for (const [rule, n] of Object.entries(parseRejected(row.rejected))) {
      summary.rejected += n;
      summary.by_rule[Number(rule)] = (summary.by_rule[Number(rule)] ?? 0) + n;
    }
  }
  return summary;
}

/** The stored rejection map, read back through the same closed set. */
function parseRejected(text: string | null): Record<string, number> {
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    const [, , json] = wrapUpColumns(WRAP_UP_TOOL, { step: 2, applied: 0, rejected: parsed });
    return json === null ? {} : (JSON.parse(json) as Record<string, number>);
  } catch {
    return {};
  }
}
