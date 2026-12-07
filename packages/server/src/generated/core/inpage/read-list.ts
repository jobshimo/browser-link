// GENERATED from packages/core/src/inpage/read-list.ts. Do not edit.
/**
 * The in-page expression of `browser.read`'s structural mode (wire tool
 * `read_list`):
 * one row per element matching `rows`, each row a set of named fields read
 * from the row or from a sub-element of it. A separate code path: it runs no
 * agent-written JS and is not tied to the map's kept readers.
 *
 * - Order: rows come per search root, from `deepQueryAll` — the start
 *   root (the document, or the `within` element) in document order, then each
 *   open shadow root and same-origin iframe document in the order
 *   `collectSearchRoots` meets their hosts, depth first. `total` counts the
 *   matches, only the visible ones when `visible_only` is on (snapshot's
 *   `isVisible`). Sub-selectors resolve per row with the deep query.
 * - Text: rendered text, the element's `innerText` trimmed; `""` for an
 *   element that is not rendered (its `innerText` would fall back to
 *   `textContent`) or has none. Never `textContent`.
 * - Sensitive data: a string read (`text`, `value`, any attribute) of a
 *   protected element is `null` in the row and listed in `hidden`: an
 *   `<input type="hidden">` always, and with the hide-password-values setting
 *   on, an element `isSensitiveField` matches. `checked`, `disabled` and
 *   `count` are returned. Like snapshot, only a password-like field's entry
 *   gives its length (`filled`); a hidden input's never does.
 * - Cuts: never silent. A value over `max_chars` is cut and named
 *   per row in `truncated.fields`; rows after the `max_rows` window are counted
 *   in `truncated.rows`; the byte cap stops at a whole row and counts the rows
 *   it dropped in `truncated.bytes`. `next_offset` is given only when it
 *   advances: a count read (`max_rows: 0`) or a first row over `max_bytes`
 *   returns no row, so `truncated.reason` says why instead.
 * - Bound: at most `READ_LIST_LIMITS.maxCandidates` matches are weighed for
 *   the rows (before the visibility filter) and for each `count` field; past
 *   it, `total` is a lower bound (`total_capped`) and a count stops there
 *   (named per row in `counts_capped`).
 * - Everything under `page_content` is page text. `frames` (generated
 *   selectors) and the failures are outside it, and a failure never carries
 *   page text: only the agent's own selector and field names, and the
 *   browser's selector syntax message.
 */
import { DEEP_QUERY_JS } from './deep-query.js';
import { DOM_HELPERS_JS } from './dom-helpers.js';
import { PAGE_OBSERVER_JS, RESOLVE_TARGET_JS, SENSITIVE_FIELD_JS } from './builders.js';

export type ReadListProp = 'text' | 'value' | 'checked' | 'disabled' | 'count';

export interface ReadListField {
  /** Relative to the row, first deep match; absent: the row itself. */
  selector?: string;
  /** An attribute name; exclusive with `prop`. */
  attr?: string;
  /** Default `text`. `count` counts the sub-selector's deep matches. */
  prop?: ReadListProp;
}

export interface ReadListOpts {
  rows: string;
  within_selector?: string;
  within_ref?: string;
  /** Field name → how to read it; absent or empty: `{ text: {} }`. */
  fields?: Record<string, ReadListField>;
  visible_only?: boolean;
  max_rows?: number;
  max_chars?: number;
  max_bytes?: number;
  offset?: number;
  /** The user's hide-password-values setting. */
  hide_password_values?: boolean;
}

/** The caps: defaults and ceilings. */
export const READ_LIST_LIMITS = {
  maxRows: { default: 50, min: 0, max: 500 },
  maxChars: { default: 200, min: 1, max: 2000 },
  maxBytes: { default: 16_384, min: 256, max: 65_536 },
  maxFields: 12,
  maxSelectorLength: 500,
  maxAttrLength: 64,
  /** Matches weighed in the page: rows (before the visibility filter) and
   * each `count` field stop here, so page work stays bounded. */
  maxCandidates: 10_000,
} as const;

/** A field name: what a row's key can be. */
export const READ_LIST_FIELD_NAME = /^[a-z][a-z0-9_]{0,39}$/;

export const READ_LIST_PROPS: readonly ReadListProp[] = [
  'text',
  'value',
  'checked',
  'disabled',
  'count',
];

/** The `hint` of a cut read. */
export const READ_LIST_CUT_HINT =
  'Not everything was returned: truncated counts the rows left out (rows: after max_rows, bytes: dropped by max_bytes) and names per row the fields cut at max_chars. Get the next rows with offset set to truncated.next_offset, or raise max_rows, max_bytes or max_chars, or read fewer fields.';

/** The `hint` of a count read (`max_rows: 0`): no `next_offset`, it would not advance. */
export const READ_LIST_COUNT_HINT =
  'max_rows is 0, so this was a count read and no row was returned: pass max_rows above 0 (and offset) to read rows.';

/** The `hint` when the first row of the window alone is over `max_bytes`. */
export const READ_LIST_ROW_TOO_BIG_HINT =
  'The first row of this window alone is larger than max_bytes, so no row was returned and paging on would not advance: raise max_bytes (up to 65536), lower max_chars, or read fewer fields.';

/** `values_hidden` of a read built with the hide-password-values setting on. */
export const READ_LIST_VALUES_HIDDEN_NOTE =
  "The user's setting hide-password-values is on: a field read of a password field (by text, value or any attribute) is null and listed in hidden. The field works as usual; ask the user if you need the value.";

/** What the page answers when the read could not be made. */
export type ReadListPageFailure =
  | { read_error: 'invalid-selector'; field: string | null; message: string }
  | { read_error: 'within-not-found' }
  | { read_error: 'ref'; reason: string; ref: string; doc_id?: string };

function clampInt(value: unknown, limits: { default: number; min: number; max: number }): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return limits.default;
  return Math.min(limits.max, Math.max(limits.min, value));
}

/** The fields in order, with their defaults applied. */
export function readListFields(
  fields: Record<string, ReadListField> | undefined,
): { name: string; selector: string | null; attr: string | null; prop: ReadListProp }[] {
  const entries = fields ? Object.entries(fields) : [];
  if (entries.length === 0) return [{ name: 'text', selector: null, attr: null, prop: 'text' }];
  return entries.map(([name, f]) => ({
    name,
    selector: typeof f.selector === 'string' ? f.selector : null,
    attr: typeof f.attr === 'string' ? f.attr : null,
    prop: f.prop && READ_LIST_PROPS.includes(f.prop) ? f.prop : 'text',
  }));
}

export function buildReadListJs(opts: ReadListOpts): string {
  const hideValues = opts.hide_password_values === true;
  const within =
    typeof opts.within_ref === 'string' && opts.within_ref.length > 0
      ? { ref: opts.within_ref }
      : typeof opts.within_selector === 'string'
        ? { selector: opts.within_selector }
        : null;
  const optsJson = JSON.stringify({
    rows: opts.rows,
    within,
    fields: readListFields(opts.fields),
    visibleOnly: opts.visible_only !== false,
    maxRows: clampInt(opts.max_rows, READ_LIST_LIMITS.maxRows),
    maxChars: clampInt(opts.max_chars, READ_LIST_LIMITS.maxChars),
    maxBytes: clampInt(opts.max_bytes, READ_LIST_LIMITS.maxBytes),
    offset:
      typeof opts.offset === 'number' && Number.isInteger(opts.offset) && opts.offset > 0
        ? opts.offset
        : 0,
    hideValues,
    hint: READ_LIST_CUT_HINT,
    countHint: READ_LIST_COUNT_HINT,
    rowTooBigHint: READ_LIST_ROW_TOO_BIG_HINT,
    maxCandidates: READ_LIST_LIMITS.maxCandidates,
  });
  const expression = `
(() => {
  ${DEEP_QUERY_JS}
  ${DOM_HELPERS_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  ${hideValues ? SENSITIVE_FIELD_JS : ''}
  const opts = ${optsJson};
  function selectorProblem(sel) {
    try {
      document.querySelector(sel);
      return null;
    } catch (e) {
      return e && e.message ? String(e.message) : String(e);
    }
  }
  let problem = selectorProblem(opts.rows);
  if (problem !== null) return { read_error: 'invalid-selector', field: null, message: problem };
  for (const f of opts.fields) {
    if (f.selector === null) continue;
    problem = selectorProblem(f.selector);
    if (problem !== null) return { read_error: 'invalid-selector', field: f.name, message: problem };
  }
  let root = document;
  if (opts.within) {
    const target = resolveTarget(opts.within);
    if (!target.ok) {
      if (target.reason === 'invalid-selector') {
        return { read_error: 'invalid-selector', field: 'within_selector', message: String(target.error) };
      }
      if (target.reason === 'not-found') return withDocId({ read_error: 'within-not-found' });
      const failure = { read_error: 'ref', reason: target.reason, ref: opts.within.ref };
      if (typeof target.doc_id === 'string') failure.doc_id = target.doc_id;
      return failure;
    }
    root = target.el;
  }
  // The page-side bound: at most opts.maxCandidates matches are collected,
  // per search root in deepQueryAll's order; capped says more existed.
  function collectBounded(selector, start) {
    const roots = collectSearchRoots(start);
    const out = [];
    for (let r = 0; r < roots.length; r++) {
      let found;
      try {
        found = roots[r].querySelectorAll(selector);
      } catch (_) {
        continue;
      }
      for (let i = 0; i < found.length; i++) {
        if (out.length === opts.maxCandidates) return { list: out, capped: true };
        out.push(found[i]);
      }
    }
    return { list: out, capped: false };
  }
  function rendered(el) {
    if (typeof el.checkVisibility === 'function') {
      try {
        return el.checkVisibility();
      } catch (_) {}
    }
    return isVisible(el);
  }
  // Rendered text only; an element that is not rendered answers its
  // textContent from innerText, so it reads as empty here.
  function renderedText(el) {
    if (typeof el.innerText !== 'string') return '';
    if (!rendered(el)) return '';
    return el.innerText.trim();
  }
  // Why a string read of el is withheld, or null.
  function protectedReason(el) {
    if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'hidden') return 'hidden-input';
    if (opts.hideValues && isSensitiveField(el)) return 'sensitive';
    return null;
  }
  function stringRead(el, f) {
    if (f.attr !== null) return el.getAttribute ? el.getAttribute(f.attr) : null;
    if (f.prop === 'value') return typeof el.value === 'string' ? el.value : null;
    return renderedText(el);
  }
  function readField(row, f) {
    if (f.attr === null && f.prop === 'count') {
      if (f.selector === null) return { value: null };
      const counted = collectBounded(f.selector, row);
      return { value: counted.list.length, capped: counted.capped };
    }
    const el = f.selector === null ? row : deepQueryFirst(f.selector, row);
    if (!el) return { value: null };
    if (f.attr === null && f.prop === 'checked') {
      return { value: typeof el.checked === 'boolean' ? el.checked : null };
    }
    if (f.attr === null && f.prop === 'disabled') {
      return { value: typeof el.disabled === 'boolean' ? el.disabled : false };
    }
    const value = stringRead(el, f);
    const reason = protectedReason(el);
    if (reason !== null) {
      const hidden = { reason: reason };
      // Like snapshot: a length only for a password-like field, never for a
      // hidden input (a CSRF or session token's length is not shown).
      if (reason === 'sensitive' && typeof value === 'string' && value.length > 0) {
        const n = Array.from(value).length;
        hidden.filled = 'filled, ' + n + (n === 1 ? ' character' : ' characters');
      }
      return { value: null, hidden: hidden };
    }
    return { value: value };
  }
  function cutText(value) {
    let end = opts.maxChars;
    const before = value.charCodeAt(end - 1);
    const after = value.charCodeAt(end);
    if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) end--;
    return value.slice(0, end);
  }
  function utf8Bytes(text) {
    try {
      return new TextEncoder().encode(text).length;
    } catch (_) {
      return unescape(encodeURIComponent(text)).length;
    }
  }
  const collected = collectBounded(opts.rows, root);
  const all = collected.list;
  const matched = opts.visibleOnly ? all.filter(isVisible) : all;
  const total = matched.length;
  const end = Math.min(total, opts.offset + opts.maxRows);
  const rows = [];
  const frames = [];
  const hidden = [];
  const cutFields = [];
  const cappedCounts = [];
  let bytes = 2;
  let droppedByBytes = 0;
  for (let i = opts.offset; i < end; i++) {
    const rowEl = matched[i];
    const row = {};
    const cut = [];
    const capped = [];
    const rowHidden = [];
    for (const f of opts.fields) {
      const read = readField(rowEl, f);
      let value = read.value;
      if (read.capped) capped.push(f.name);
      if (read.hidden) rowHidden.push(Object.assign({ field: f.name }, read.hidden));
      if (typeof value === 'string' && value.length > opts.maxChars) {
        value = cutText(value);
        cut.push(f.name);
      }
      row[f.name] = value;
    }
    const size = utf8Bytes(JSON.stringify(row)) + (rows.length > 0 ? 1 : 0);
    if (bytes + size > opts.maxBytes) {
      droppedByBytes = end - i;
      break;
    }
    bytes += size;
    const index = rows.length;
    rows.push(row);
    rowHidden.forEach((h) => hidden.push(Object.assign({ row: index }, h)));
    if (cut.length > 0) cutFields.push({ row: index, fields: cut });
    if (capped.length > 0) cappedCounts.push({ row: index, fields: capped });
    const frame = frameSelectorFor(rowEl);
    if (frame) frames.push({ row: index, frame: frame });
  }
  const result = {
    total: total,
    returned: rows.length,
    offset: opts.offset,
    page_content: { rows: rows },
  };
  if (collected.capped) result.total_capped = true;
  if (frames.length > 0) result.frames = frames;
  if (cappedCounts.length > 0) result.counts_capped = cappedCounts;
  if (hidden.length > 0) result.hidden = hidden;
  const afterWindow = Math.max(0, total - end);
  if (afterWindow > 0 || droppedByBytes > 0 || cutFields.length > 0) {
    const truncated = {};
    if (afterWindow > 0) truncated.rows = afterWindow;
    if (droppedByBytes > 0) truncated.bytes = droppedByBytes;
    if (cutFields.length > 0) truncated.fields = cutFields;
    // Never a next_offset that does not advance: with no row returned, say why.
    if (rows.length > 0 && opts.offset + rows.length < total) {
      truncated.next_offset = opts.offset + rows.length;
      truncated.hint = opts.hint;
    } else if (rows.length === 0 && opts.maxRows === 0) {
      truncated.reason = 'max_rows_zero';
      truncated.hint = opts.countHint;
    } else if (rows.length === 0 && droppedByBytes > 0) {
      truncated.reason = 'row_exceeds_max_bytes';
      truncated.hint = opts.rowTooBigHint;
    } else {
      truncated.hint = opts.hint;
    }
    result.truncated = truncated;
  }
  if (opts.offset > 0 && opts.offset >= total) {
    result.offset_past_end = { offset: opts.offset, total: total };
  }
  return withDocId(result);
})()`;
  if (!hideValues) return expression;
  return `
(() => {
  const result = ${expression.trim()};
  if (result && typeof result === 'object' && !('read_error' in result)) {
    result.values_hidden = ${JSON.stringify(READ_LIST_VALUES_HIDDEN_NOTE)};
  }
  return result;
})()`;
}
