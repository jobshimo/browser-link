// GENERATED from packages/core/src/flow/flow-read.ts. Do not edit.
/**
 * The byte cap a flow's `read_list` steps share: ONE cap for the whole flow result, not one per step,
 * so a read inside a `repeat` cannot multiply the answer by
 * `max_iterations`. The runner charges each read as it lands, which is what
 * makes the cap also bound the partial results of a `stopped_by` timeout or
 * cancel: those only ever hold reads that were already charged.
 *
 * A read that would cross the cap is cut here at a whole row, from the end,
 * and the cut is marked, never silent: `truncated.flow_bytes`
 * counts the rows left out, `next_offset` is given only when it advances,
 * otherwise `truncated.reason` is `flow_max_bytes`. Notes that name a row
 * (`frames`, `hidden`, `truncated.fields`, `counts_capped`) follow their
 * rows out. The hint is given once per flow. A read keeps its counts and no
 * row while that mark still fits; once even that does not, the step fails
 * the flow (`FLOW_READ_SPENT_ERROR`), so the entries never pass the cap.
 */
import type { ReadListResult } from '../support/action-results.js';
import { utf8ByteLength } from '../support/utf8.js';

/** UTF-8 bytes, as JSON, of everything the read_list steps of one flow put
 * in its result: each `{ ok: true, read }` entry, marks and hint included.
 * The ceiling of one standalone read's `max_bytes`. */
export const MAX_FLOW_READ_BYTES = 65_536;

/** The `hint` of the first read the flow's cap cut; later cuts carry none. */
export const FLOW_READ_CAP_HINT =
  "The flow's read_list steps share one cap of 65536 bytes (repeat iterations included), and this read crossed it: truncated.flow_bytes counts the rows left out. Read the rest with browser.read after the flow (offset: truncated.next_offset when given), or read fewer rows or fields per step.";

/** The error of a read_list step that found no room left, not even for a
 * row-less mark: the flow fails there instead of growing past the cap. */
export const FLOW_READ_SPENT_ERROR =
  "read_list: the flow's read budget of 65536 bytes is spent: read the rest with browser.read and offset";

function jsonBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

/** What a read costs in the result: its `{ ok, read }` entry. */
function entryBytes(read: ReadListResult): number {
  return jsonBytes({ ok: true, read });
}

/** The entries of a row-indexed list whose row is kept. */
function keptRows(list: unknown, kept: number): unknown[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out = list.filter(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { row?: unknown }).row === 'number' &&
      (entry as { row: number }).row < kept,
  );
  return out.length > 0 ? out : undefined;
}

/** `read` with its first `kept` rows only, marked as cut by the flow cap;
 * with `hint`, the cap's hint too. */
function cutTo(read: ReadListResult, kept: number, hint: boolean): ReadListResult {
  const rows = read.page_content.rows;
  const out: ReadListResult = {
    ...read,
    returned: kept,
    page_content: { rows: rows.slice(0, kept) },
  };
  const frames = keptRows(read.frames, kept);
  const hidden = keptRows(read.hidden, kept);
  const countsCapped = keptRows(read.counts_capped, kept);
  delete out.frames;
  delete out.hidden;
  delete out.counts_capped;
  if (frames !== undefined) out.frames = frames;
  if (hidden !== undefined) out.hidden = hidden;
  if (countsCapped !== undefined) out.counts_capped = countsCapped;
  const previous =
    typeof read.truncated === 'object' && read.truncated !== null
      ? (read.truncated as Record<string, unknown>)
      : {};
  // The page's own counts stay (rows after max_rows, rows its max_bytes
  // dropped, values cut at max_chars of the kept rows); its next_offset,
  // reason and hint described the uncut read, so they are replaced.
  const { next_offset: _next, reason: _reason, hint: _hint, fields, ...counts } = previous;
  const keptFields = keptRows(fields, kept);
  out.truncated = {
    ...counts,
    ...(keptFields === undefined ? {} : { fields: keptFields }),
    flow_bytes: rows.length - kept,
    ...(kept > 0 ? { next_offset: read.offset + kept } : { reason: 'flow_max_bytes' }),
    ...(hint ? { hint: FLOW_READ_CAP_HINT } : {}),
  };
  return out;
}

/** What a read became against the flow's cap: the entry's read and its cost,
 * `hinted` when it carries the cap's hint; or `spent` when not even a
 * row-less mark fits. */
export type FlowReadCharge =
  { spent: false; read: ReadListResult; bytes: number; hinted: boolean } | { spent: true };

/**
 * Charge `read` against the `remaining` bytes of the flow's cap: the read
 * itself when its entry fits, else the longest prefix of its rows whose
 * marked entry fits (with the hint only when `hintGiven` is false), else
 * spent. A charged entry never costs more than `remaining`.
 */
export function capFlowRead(
  read: ReadListResult,
  remaining: number,
  hintGiven: boolean,
): FlowReadCharge {
  const bytes = entryBytes(read);
  if (bytes <= remaining) return { spent: false, read, bytes, hinted: false };
  const hint = !hintGiven;
  const fits = (kept: number): boolean => entryBytes(cutTo(read, kept, hint)) <= remaining;
  if (!fits(0)) return { spent: true };
  const rows = read.page_content.rows;
  // The cost grows with the rows kept: find the most that fit.
  let lo = 0;
  let hi = Math.max(0, rows.length - 1);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  // The marks' digits can make the cost step back by a byte or two: walk
  // down until the cut fits (0 is known to fit).
  while (lo > 0 && !fits(lo)) lo -= 1;
  const cut = cutTo(read, lo, hint);
  return { spent: false, read: cut, bytes: entryBytes(cut), hinted: hint };
}
