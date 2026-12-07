import type Database from 'better-sqlite3';
import { ERROR_CLASSES, type ErrorClass } from '../generated/core/support/error-class.js';
import {
  MEASURE_STEP_KINDS,
  NEEDLE_SHARES,
  STEP_OUTCOMES,
  STEP_STOPS,
  parseResolutionRecord,
  type MeasureCarrier,
  type MeasureStepKind,
  type NeedleShare,
  type ResolutionRecord,
  type StepOutcome,
  type StepStop,
} from '../generated/core/support/measure.js';
import { getActivityDb } from './db.js';
import type { ActivitySummaryFilters } from './summary.js';

/**
 * Per-step flow outcomes, and the resolution columns a find step and a
 * `browser.find` row share.
 *
 * Written from the measurement carrier the server lifts off a flow's
 * transport result or its `flow-finished` event; read only by the CLI
 * (`browser-link activity --flow <id> --steps`, the report's flow steps
 * section). Nothing here reaches `browser.activity` or `toRecord`.
 *
 * Structural only: integers, null and closed enums, keyed by the flow id.
 */

export interface FlowStepRow {
  flowId: string;
  seq: number;
  step: number;
  iteration: number | null;
  inner: number | null;
  kind: MeasureStepKind;
  outcome: StepOutcome;
  stoppedBy: StepStop | null;
  errorClass: ErrorClass | null;
  durationMs: number | null;
  /** A find step's resolution record; null on every other step. */
  candidates: number | null;
  viaDescendant: boolean | null;
  needleShare: NeedleShare | null;
  considered: number | null;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

/** The `candidates`, `via_descendant` (0/1), `needle_share` and `considered`
 * column values of a resolution record, all NULL without one. Shared by the `activity`
 * row of a `browser.find` (`record`) and a find step's `flow_steps` row. */
export function resolutionColumns(
  r: ResolutionRecord | null | undefined,
): [number | null, number | null, NeedleShare | null, number | null] {
  if (r === null || r === undefined) return [null, null, null, null];
  return [
    r.candidates,
    r.via_descendant === null ? null : r.via_descendant ? 1 : 0,
    oneOf(NEEDLE_SHARES, r.needle_share),
    r.considered ?? null,
  ];
}

/**
 * Store a flow's step records and the count its producer dropped. One
 * transaction: every record `INSERT OR IGNORE` on `(flow_id, seq)`, so the
 * same event re-sent after a reconnect writes nothing twice, then
 * `steps_dropped` on the flow's own `browser.flow` row (none yet: no row
 * changes). Returns the step rows written.
 *
 * NEVER THROWS, like `record`: measuring a flow must not fail anything.
 * The carrier was narrowed by `parseMeasureCarrier`; the enums are checked
 * again here, where the bytes land, and a record outside them is skipped.
 */
export function recordFlowSteps(
  flowId: string,
  carrier: MeasureCarrier,
  db?: Database.Database,
): number {
  try {
    if (flowId.length === 0) return 0;
    const handle = db ?? getActivityDb();
    const insert = handle.prepare(
      `INSERT OR IGNORE INTO flow_steps
         (flow_id, seq, step, iteration, inner, kind, outcome, stopped_by, error_class, duration_ms,
          candidates, via_descendant, needle_share, considered)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const dropped = handle.prepare(
      `UPDATE activity SET steps_dropped = ? WHERE flow_id = ? AND tool = 'browser.flow'`,
    );
    return handle.transaction(() => {
      let written = 0;
      for (const r of carrier.steps ?? []) {
        const kind = oneOf(MEASURE_STEP_KINDS, r.kind);
        const outcome = oneOf(STEP_OUTCOMES, r.outcome);
        if (kind === null || outcome === null) continue;
        written += insert.run(
          flowId,
          r.seq,
          r.step,
          r.iteration,
          r.inner,
          kind,
          outcome,
          oneOf(STEP_STOPS, r.stopped_by),
          oneOf(ERROR_CLASSES, r.error_class),
          r.duration_ms,
          ...resolutionColumns(kind === 'find' ? parseResolutionRecord(r.resolution) : null),
        ).changes;
      }
      dropped.run(carrier.steps_dropped ?? 0, flowId);
      return written;
    })();
  } catch {
    return 0;
  }
}

interface StepDbRow {
  flow_id: string;
  seq: number;
  step: number;
  iteration: number | null;
  inner: number | null;
  kind: string;
  outcome: string;
  stopped_by: string | null;
  error_class: string | null;
  duration_ms: number | null;
  candidates: number | null;
  via_descendant: number | null;
  needle_share: string | null;
  considered: number | null;
}

/** A flow's step records, in emission order (CLI `--flow <id> --steps`). */
export function flowSteps(flowId: string, db?: Database.Database): FlowStepRow[] {
  const handle = db ?? getActivityDb();
  const rows = handle
    .prepare(
      `SELECT flow_id, seq, step, iteration, inner, kind, outcome, stopped_by, error_class,
              duration_ms, candidates, via_descendant, needle_share, considered
       FROM flow_steps WHERE flow_id = ? ORDER BY seq`,
    )
    .all(flowId) as StepDbRow[];
  return rows.map((r) => ({
    flowId: r.flow_id,
    seq: r.seq,
    step: r.step,
    iteration: r.iteration,
    inner: r.inner,
    kind: oneOf(MEASURE_STEP_KINDS, r.kind) ?? 'click',
    outcome: oneOf(STEP_OUTCOMES, r.outcome) ?? 'ok',
    stoppedBy: oneOf(STEP_STOPS, r.stopped_by),
    errorClass: oneOf(ERROR_CLASSES, r.error_class),
    durationMs: r.duration_ms,
    candidates: r.candidates,
    viaDescendant: r.via_descendant === null ? null : r.via_descendant === 1,
    needleShare: oneOf(NEEDLE_SHARES, r.needle_share),
    considered: r.considered,
  }));
}

/** The `steps_dropped` of a flow's own row; null when none was recorded. */
export function flowStepsDropped(flowId: string, db?: Database.Database): number | null {
  const handle = db ?? getActivityDb();
  const row = handle
    .prepare(
      `SELECT MAX(steps_dropped) AS dropped FROM activity
       WHERE flow_id = ? AND tool = 'browser.flow'`,
    )
    .get(flowId) as { dropped: number | null } | undefined;
  return row?.dropped ?? null;
}

export interface MeasurementSummary {
  /** Flow rows with at least one step record. */
  flows: number;
  steps: number;
  by_outcome: Partial<Record<StepOutcome, number>>;
  by_error_class: Partial<Record<ErrorClass, number>>;
  /** Sum of `steps_dropped` over those flows. */
  steps_dropped: number;
}

/**
 * The report's flow steps section: step
 * outcomes and error classes of the flows whose `browser.flow` row is in
 * range. CLI only; `summarizeActivity`, which MCP shares, is unchanged.
 */
export function summarizeMeasurement(
  db?: Database.Database,
  filters: ActivitySummaryFilters = {},
): MeasurementSummary {
  const handle = db ?? getActivityDb();
  const clauses = [`a.tool = 'browser.flow'`, 'a.flow_id IS NOT NULL'];
  const params: unknown[] = [];
  if (filters.since !== undefined) {
    clauses.push('a.at >= ?');
    params.push(filters.since);
  }
  if (filters.agentId !== undefined) {
    clauses.push('a.agent_id = ?');
    params.push(filters.agentId);
  }
  const flows = `SELECT flow_id, MAX(COALESCE(steps_dropped, 0)) AS dropped
                 FROM activity a WHERE ${clauses.join(' AND ')} GROUP BY flow_id`;
  const counts = handle
    .prepare(
      `SELECT s.outcome AS outcome, s.error_class AS error_class, COUNT(*) AS n
       FROM flow_steps s JOIN (${flows}) f ON f.flow_id = s.flow_id
       GROUP BY s.outcome, s.error_class`,
    )
    .all(...params) as { outcome: string; error_class: string | null; n: number }[];
  const totals = handle
    .prepare(
      `SELECT COUNT(*) AS flows, COALESCE(SUM(f.dropped), 0) AS dropped
       FROM (${flows}) f WHERE EXISTS (SELECT 1 FROM flow_steps s WHERE s.flow_id = f.flow_id)`,
    )
    .get(...params) as { flows: number; dropped: number };

  const summary: MeasurementSummary = {
    flows: totals.flows,
    steps: 0,
    by_outcome: {},
    by_error_class: {},
    steps_dropped: totals.dropped,
  };
  for (const outcome of STEP_OUTCOMES) {
    const n = counts.filter((c) => c.outcome === outcome).reduce((sum, c) => sum + c.n, 0);
    if (n > 0) summary.by_outcome[outcome] = n;
    summary.steps += n;
  }
  for (const errorClass of ERROR_CLASSES) {
    const n = counts
      .filter((c) => c.outcome === 'error' && c.error_class === errorClass)
      .reduce((sum, c) => sum + c.n, 0);
    if (n > 0) summary.by_error_class[errorClass] = n;
  }
  return summary;
}

export interface ResolutionSummary {
  /** Text finds with a resolution record: `browser.find` rows plus find
   * steps of the flows in range. */
  finds: number;
  /** By match count: no match, exactly one, several. */
  none: number;
  one: number;
  several: number;
  /** Single matches named through a descendant (`via_descendant`). */
  via_descendant: number;
  /** Single matches by needle share bucket. */
  by_needle_share: Partial<Record<NeedleShare, number>>;
  /** Picks (one result out of several text matches) by matches weighed. */
  by_picked_among: Record<number, number>;
}

/**
 * The report's find resolution section: how
 * text finds resolved, over the `browser.find` rows in range and the find
 * steps of the flows whose `browser.flow` row is in range. CLI only.
 */
export function summarizeResolution(
  db?: Database.Database,
  filters: ActivitySummaryFilters = {},
): ResolutionSummary {
  const handle = db ?? getActivityDb();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.since !== undefined) {
    clauses.push('a.at >= ?');
    params.push(filters.since);
  }
  if (filters.agentId !== undefined) {
    clauses.push('a.agent_id = ?');
    params.push(filters.agentId);
  }
  const and = clauses.map((c) => ` AND ${c}`).join('');
  const rows = handle
    .prepare(
      `SELECT a.candidates AS candidates, a.via_descendant AS via_descendant,
              a.needle_share AS needle_share, a.considered AS considered
       FROM activity a
       WHERE a.tool = 'browser.find' AND a.candidates IS NOT NULL${and}
       UNION ALL
       SELECT s.candidates, s.via_descendant, s.needle_share, s.considered
       FROM flow_steps s
       WHERE s.candidates IS NOT NULL AND s.flow_id IN (
         SELECT a.flow_id FROM activity a
         WHERE a.tool = 'browser.flow' AND a.flow_id IS NOT NULL${and}
       )`,
    )
    .all(...params, ...params) as {
    candidates: number;
    via_descendant: number | null;
    needle_share: string | null;
    considered: number | null;
  }[];
  const summary: ResolutionSummary = {
    finds: rows.length,
    none: 0,
    one: 0,
    several: 0,
    via_descendant: 0,
    by_needle_share: {},
    by_picked_among: {},
  };
  for (const r of rows) {
    if (r.candidates === 0) summary.none += 1;
    else if (r.candidates === 1) summary.one += 1;
    else summary.several += 1;
    if (r.via_descendant === 1) summary.via_descendant += 1;
    if (r.candidates === 1 && r.considered !== null && r.considered > 1) {
      summary.by_picked_among[r.considered] = (summary.by_picked_among[r.considered] ?? 0) + 1;
    }
  }
  for (const share of NEEDLE_SHARES) {
    const n = rows.filter((r) => r.needle_share === share).length;
    if (n > 0) summary.by_needle_share[share] = n;
  }
  return summary;
}
