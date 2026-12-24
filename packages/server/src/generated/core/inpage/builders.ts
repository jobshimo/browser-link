// GENERATED from packages/core/src/inpage/builders.ts. Do not edit.
/**
 * Builders that assemble the CDP `Runtime.evaluate` expression strings for
 * `snapshot`, `find`, `click`, `type`, `press` and the shared post-action
 * `settle` wait. Lives in core so the produced JS source can be unit-tested
 * by evaluating it directly in a DOM environment (see the `*.test.ts` files
 * next to this module) — the exact same string the extension and cdp-direct
 * send over CDP. The server compiles a generated mirror of this file
 * (`scripts/sync-core.mjs`), so there is one copy.
 */
import { DEEP_QUERY_JS } from './deep-query.js';
import { DOM_HELPERS_JS, POINTER_SCAN_LIMIT } from './dom-helpers.js';
import { OBSERVER_GLOBAL } from './observer.js';

/**
 * In-page access to the page observer's element identity,
 * injected verbatim into `buildSnapshotJs`, `buildFindJs` and `buildStateJs`.
 * The observer global is looked up ONCE per evaluation and used only when it
 * is present, not torn down, and exposes `refFor`:
 *   - `refOf(el)` returns the observer's `<doc_tag>:e<N>` ref for `el`, or `null`;
 *   - `withDocId(result)` adds `doc_id` to `result` and returns it;
 *   - `snapshotStore()` returns the observer when it keeps snapshot records
 *     (`recordSnapshot` / `getSnapshot`, used by `snapshot({ since })`), else
 *     `null`.
 * Without the observer (injection failed, pre-observer document) all are
 * no-ops, so every result is byte-identical to the pre-ref output.
 */
/** Added as `not_walked` to a result built while the deep-query depth
 * guard refused to enter nested roots (see `DEEP_QUERY_JS`): part of the page
 * was not walked, so a miss may be a cut. Absent on the common path. */
export const NOT_WALKED_NOTE =
  'Part of the page was not walked: shadow roots or frames nest deeper than 20 levels. Target the inner part with within_selector or a ref.';

/** Hint of the settle `unobserved` marker, added only when the page holds
 * frames whose document cannot be read. */
export const UNOBSERVED_FRAMES_HINT =
  'Cross-origin frames cannot be watched: changes inside them are not in mutation_count and did not delay settled. Check that part of the page with browser.screenshot.';

/** Hint of the settle `unobserved.shadow_roots: 'open-only'` marker, added
 * when a document had no current page observer. */
export const UNOBSERVED_SHADOW_HINT =
  'No current page observer here, so settle watched only open shadow roots: changes inside closed shadow roots, and inside roots attached during the wait to elements already in the page, are not in mutation_count and did not delay settled.';

export const PAGE_OBSERVER_JS = `
  const pageObserver = (() => {
    try {
      const g = window[${JSON.stringify(OBSERVER_GLOBAL)}];
      if (g && !g.dead && typeof g.refFor === 'function') return g;
    } catch (e) {}
    return null;
  })();
  function refOf(el) {
    if (!pageObserver) return null;
    try {
      const ref = pageObserver.refFor(el);
      return typeof ref === 'string' ? ref : null;
    } catch (e) {
      return null;
    }
  }
  function withDocId(result) {
    if (typeof deepDepthLimited !== 'undefined' && deepDepthLimited) {
      result.not_walked = ${JSON.stringify(NOT_WALKED_NOTE)};
    }
    if (pageObserver && typeof pageObserver.doc_id === 'string') result.doc_id = pageObserver.doc_id;
    return result;
  }
  function snapshotStore() {
    if (
      pageObserver &&
      typeof pageObserver.recordSnapshot === 'function' &&
      typeof pageObserver.getSnapshot === 'function'
    ) {
      return pageObserver;
    }
    return null;
  }
`;

/**
 * In-page action-target resolution, injected after
 * `DEEP_QUERY_JS` and `PAGE_OBSERVER_JS` into the builders that take a
 * `selector` or a `ref` (click, type, focus, element rect, `wait_for` by
 * ref, `find` by ref):
 * `resolveTarget(opts)` with a non-empty `opts.ref` asks the observer
 * (`resolveRefDetailed`, which re-resolves a replaced node by its semantic
 * key) and answers `{ ok: true, el, reresolved }`, `{ ok: false, reason:
 * 'ref-stale', ref, doc_id }` or `{ ok: false, reason: 'observer-unavailable'
 * }`; otherwise it resolves `opts.selector` exactly as the selector builders
 * always did (`invalid-selector` checked against `document` first, then
 * `deepQueryFirst`, `not-found`). Kept out of `PAGE_OBSERVER_JS` so the
 * snapshot and state sources do not carry code they never call.
 */
export const RESOLVE_TARGET_JS = `
  function resolveTarget(opts) {
    if (typeof opts.ref === 'string' && opts.ref.length > 0) {
      if (!pageObserver || typeof pageObserver.resolveRefDetailed !== 'function') {
        return { ok: false, reason: 'observer-unavailable' };
      }
      let found = null;
      try {
        found = pageObserver.resolveRefDetailed(opts.ref);
      } catch (e) {
        found = null;
      }
      if (!found || !found.el) return withDocId({ ok: false, reason: 'ref-stale', ref: opts.ref });
      return { ok: true, el: found.el, reresolved: found.reresolved === true };
    }
    try {
      document.querySelector(opts.selector);
    } catch (e) {
      return { ok: false, reason: 'invalid-selector', error: e && e.message ? e.message : String(e) };
    }
    const el = deepQueryFirst(opts.selector);
    if (!el) {
      const missing = { ok: false, reason: 'not-found' };
      if (deepDepthLimited) missing.not_walked = ${JSON.stringify(NOT_WALKED_NOTE)};
      return missing;
    }
    return { ok: true, el: el, reresolved: false };
  }
`;

/** The target of an action builder: exactly one of a CSS `selector` or an
 * observer `ref` (`<doc_tag>:e<N>`, from `snapshot` / `find` / `state`). */
export interface TargetOpts {
  selector?: string;
  ref?: string;
}

/** JSON for the `selector` / `ref` pair, embedded as data in the built
 * source; `ref` is included only when given so a selector build keeps the
 * same options object as before. */
function targetJson(opts: TargetOpts): Record<string, string | undefined> {
  return typeof opts.ref === 'string' && opts.ref.length > 0
    ? { selector: opts.selector, ref: opts.ref }
    : { selector: opts.selector };
}

/**
 * Build the snapshot expression. Filters are applied INSIDE the page so the
 * server never receives the dropped material at all — that's where the token
 * win for `within_selector` / `only_interactive` / `exclude` actually lives.
 * The serializer omits empty-string fields per entry (token win that applies
 * unconditionally on every snapshot).
 *
 * The scan pierces open Shadow DOM roots and same-origin iframes via
 * `deepQueryAll` (see `deep-query.ts`). `within_selector` itself is resolved
 * with `deepQueryFirst`, so a subtree inside a shadow root or iframe can be
 * targeted too. Matched entries that live inside an iframe carry an
 * optional `frame` field with the innermost hosting iframe's selector, and
 * entries whose generated selector could not be made unique across the deep
 * search scope carry `ambiguous: true` (see `genSelectorInfo`).
 *
 * The interactive list is `interactiveCandidates` (see `dom-helpers.ts`):
 * the semantic controls plus the elements the page marks clickable only by a
 * computed `cursor: pointer`, which carry `role: 'pointer'`, are named by
 * `pointerNameOf` and are left out when that name is empty.
 *
 * Interactive entries are gated by `isClickTarget`, not bare `isVisible`:
 * a computed `pointer-events: none` element can never receive a real click
 * (see the helper's comment in `dom-helpers.ts`). Headings and the text
 * dump keep plain `isVisible`, so such elements still contribute text.
 *
 * With the page observer installed (see `PAGE_OBSERVER_JS`), each
 * interactive entry carries `ref` right after `selector`, and the result
 * carries `doc_id` and `snapshot_id` (`<doc_id>:s<N>`, one per call). Without
 * it the output is unchanged.
 *
 * Every snapshot taken with the observer is recorded by it (the last 4 per
 * document; the first 500 entries keyed by ref, each with a hash = the entry
 * serialised without `ref`). `since: <snapshot_id>` then answers with a diff
 * against that record instead of the full list:
 *   { title, url, doc_id, snapshot_id, since, added, removed, changed,
 *     overflow?, headings?, text? }
 * `added` are entries whose ref is new, `removed` are `{ ref, tag, text? }`
 * of refs gone (capped at 500), `changed` are current entries whose hash
 * differs. `max_interactive` applies AFTER diffing to `added` then `changed`;
 * `overflow` counts what it dropped. `headings` / `text` appear only when
 * `only_interactive` is false and they differ from the recorded ones.
 * When the diff cannot be made the result is the full snapshot plus `since`
 * and `since_status`:
 *   - `observer-unavailable`: no observer (no `doc_id` / `snapshot_id`);
 *   - `doc-changed`: `snapshot_id` is `<doc_id>:s<N>`, and the part of
 *     `since` before its LAST `:` is not the current `doc_id` (or `since` has
 *     no `:`), so it came from another document; the store is not consulted;
 *   - `evicted`: the prefix is the current `doc_id` but the id is not among
 *     the last 4 records (evicted, or never issued).
 * A `within_selector` miss ignores `since` and keeps the miss shape (plus
 * `doc_id`).
 *
 * Cuts: the interactive list (`max_interactive`, default
 * 120, at most 500; in a diff, `added` + `changed`), the headings (30) and
 * the text (4000 characters) are windows starting at `offset.<part>`
 * (default 0). When anything is left out AFTER a window, the result carries
 *   truncated: { interactive?, headings?, text?, not_compared?,
 *                not_compared_headings?, not_compared_text?, not_scanned?,
 *                next_offset?, hint }
 * where each part counts what it left out (entries; characters for text,
 * all counted exactly from the full scan, which runs anyway), `next_offset`
 * holds, for every non-empty part of the result, where the next call should
 * start (pass it back as `offset` to get the rest and nothing twice), and
 * `hint` says how to narrow or continue. `not_compared` (diff only) counts
 * the entries of this snapshot and of the recorded one past the first 500,
 * which a diff never compares; `not_compared_headings` / `not_compared_text`
 * (diff only, not with `only_interactive`) count the headings past the first
 * 30 and the characters past the first 4000 of this snapshot and of the
 * recorded one, which a diff never looks at for changes. `not_scanned`
 * counts the elements past `POINTER_SCAN_LIMIT` that were never checked for
 * a pointer cursor (offset does not page it). A result that left
 * nothing out carries no `truncated`, so it is unchanged. Any result built
 * while the deep-query depth guard fired also carries `not_walked`
 * (`NOT_WALKED_NOTE`).
 */
export interface SnapshotOffset {
  interactive?: number;
  headings?: number;
  text?: number;
}

export interface SnapshotOpts {
  within_selector?: string;
  only_interactive?: boolean;
  exclude?: string[];
  max_interactive?: number;
  /** `snapshot_id` of an earlier snapshot of this document to diff against. */
  since?: string;
  /** Where each window starts: `truncated.next_offset` of an earlier call. */
  offset?: SnapshotOffset;
  /** The user's hide-password-values setting: see
   * `SENSITIVE_FIELD_JS`. Off (absent or false) builds exactly what it
   * built before the setting existed. */
  hide_password_values?: boolean;
}

/** The `hint` of a cut snapshot (see `buildSnapshotJs`). */
export const SNAPSHOT_CUT_HINT =
  'Not everything was returned: truncated counts what was left out (entries; characters for text). Narrow the scope with within_selector, exclude or only_interactive, or get the rest by calling again with offset set to truncated.next_offset (max_interactive goes up to 500).';

/** The `hint` of a diff that could not compare every entry. */
export const SNAPSHOT_NOT_COMPARED_HINT =
  'A diff compares only the first 500 entries of each snapshot: not_compared were left out. Narrow the scope with within_selector to compare the rest.';

/** The `hint` of a diff whose headings or text were longer than the part
 * it compares (30 headings, 4000 characters). */
export const SNAPSHOT_NOT_COMPARED_TEXT_HINT =
  'A diff compares only the first 30 headings and the first 4000 characters of text of each snapshot: changes beyond them were not looked at. Take a snapshot without since (offset pages through the rest) or narrow the scope with within_selector.';

/** The `hint` of a snapshot whose pointer-cursor check stopped at
 * `POINTER_SCAN_LIMIT` elements (`truncated.not_scanned`). */
export const POINTER_SCAN_CUT_HINT = `The pointer-cursor check stopped after ${String(POINTER_SCAN_LIMIT)} elements: not_scanned counts the elements it skipped, so a clickable element among them that is not a semantic control is missing. Narrow the scope with within_selector.`;

/** The same cut on a find, which has no scope of its own. */
export const FIND_POINTER_SCAN_CUT_HINT = `The pointer-cursor check stopped after ${String(POINTER_SCAN_LIMIT)} elements: not_scanned counts the elements it skipped, so a clickable element among them that is not a semantic control can be missing. Snapshot within_selector reaches them.`;

/** The `hint` of a cut `multiple-matches` find (see `buildFindJs`). */
export const FIND_CUT_HINT =
  'More elements match than are listed: truncated counts the candidates left out. Narrow with exact, role or a longer text, or get the rest by calling again with offset set to truncated.next_offset.';

/** A window start: a non-negative integer, anything else is 0. */
function offsetValue(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function buildSnapshotJs(opts: SnapshotOpts = {}): string {
  const offset = opts.offset ?? {};
  const hideValues = opts.hide_password_values === true;
  const optsJson = JSON.stringify({
    ...(hideValues ? { hideValues: true } : {}),
    withinSelector: typeof opts.within_selector === 'string' ? opts.within_selector : null,
    onlyInteractive: opts.only_interactive === true,
    exclude: Array.isArray(opts.exclude) ? opts.exclude : [],
    maxInteractive:
      typeof opts.max_interactive === 'number' &&
      Number.isFinite(opts.max_interactive) &&
      opts.max_interactive >= 0
        ? Math.min(Math.floor(opts.max_interactive), 500)
        : 120,
    since: typeof opts.since === 'string' ? opts.since : null,
    offset: {
      interactive: offsetValue(offset.interactive),
      headings: offsetValue(offset.headings),
      text: offsetValue(offset.text),
    },
    hints: {
      cut: SNAPSHOT_CUT_HINT,
      notCompared: SNAPSHOT_NOT_COMPARED_HINT,
      notComparedText: SNAPSHOT_NOT_COMPARED_TEXT_HINT,
      notScanned: POINTER_SCAN_CUT_HINT,
    },
  });
  const expression = `
(() => {
  ${DEEP_QUERY_JS}
  ${DOM_HELPERS_JS}
  ${PAGE_OBSERVER_JS}
  ${hideValues ? SENSITIVE_FIELD_JS : ''}
  const opts = ${optsJson};
  let root = document;
  let notice = '';
  if (opts.withinSelector) {
    const sub = deepQueryFirst(opts.withinSelector);
    if (!sub) {
      return withDocId({
        title: document.title,
        url: location.href,
        interactive: [],
        notice: 'within_selector did not match any element',
      });
    }
    root = sub;
  }
  const excludeSet = new Set((opts.exclude || []).map(s => String(s).toLowerCase()));
  function inExcludedLandmark(el) {
    // Composed-tree climb (same pattern as composedContains): walking via
    // parentElement alone would stop dead at a shadow boundary — a button
    // inside a web component slotted into <nav> would escape exclusion.
    // parentNode reaches the ShadowRoot; jumping to .host continues the
    // climb in the host document.
    if (excludeSet.size === 0) return false;
    let cur = el.parentNode;
    let guard = 0;
    while (cur && guard < 1000) {
      guard++;
      if (cur === root) return false;
      if (cur.nodeType === 1) {
        const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
        if (excludeSet.has(tag)) return true;
        if (cur === document.body) return false;
        cur = cur.parentNode;
        continue;
      }
      if (cur.host) {
        cur = cur.host;
        continue;
      }
      break;
    }
    return false;
  }
  let snapshotId = null;
  if (withDocId({}).doc_id && typeof pageObserver.nextSnapshotId === 'function') {
    const issued = pageObserver.nextSnapshotId();
    if (typeof issued === 'string') snapshotId = issued;
  }
  // Record every snapshot (with or without since) so a later call can diff
  // against it. Entries are keyed by ref; the hash is the entry serialised
  // without its ref, in emission order. Capped at the first 500 entries.
  const store = snapshotId ? snapshotStore() : null;
  // A snapshot_id is \`<doc_id>:s<N>\`: a since whose prefix (before the LAST
  // ':') is not this document's doc_id, or that has no ':', came from another
  // document and is never looked up.
  const sinceCut = opts.since === null ? -1 : opts.since.lastIndexOf(':');
  const sinceSameDoc =
    sinceCut >= 0 && withDocId({}).doc_id === opts.since.slice(0, sinceCut);
  const previous = store && sinceSameDoc ? store.getSnapshot(opts.since) : null;
  const current = new Map();
  // Entries with a ref past the first 500: recorded nowhere, never compared.
  let unrecorded = 0;
  const diffing = previous && previous.entries && typeof previous.entries.get === 'function';
  const shown = [];
  const windowStart = opts.offset.interactive;
  let interactiveTotal = 0;
  const scan = interactiveCandidates(root, null);
  scan.items.forEach((item) => {
    const el = item.el;
    // isClickTarget, not isVisible: a pointer-events:none element can
    // never receive a real click. Headings/text keep plain isVisible.
    if (!isClickTarget(el)) return;
    if (inExcludedLandmark(el)) return;
    // Unlike semantic controls, only named pointer targets count toward offsets.
    const pointerText = item.pointer && !(opts.hideValues === true && isSensitiveField(el))
      ? pointerNameOf(el) : '';
    if (item.pointer && !pointerText) return;
    const index = interactiveTotal++;
    const inWindow = !diffing && index >= windowStart && index < windowStart + opts.maxInteractive;
    // Preserve ref assignment order, including for entries no result emits.
    const ref = refOf(el);
    const record = store && ref && current.size < 500;
    if (store && ref && !record) unrecorded++;
    // Asked before the early return: isSensitiveField remembers a password
    // field, which must stay hidden if the page later turns it into a text
    // field, even when this call does not list it.
    const hidden = !item.pointer && opts.hideValues === true && isSensitiveField(el);
    if (!inWindow && !record) return;
    const txt = item.pointer ? pointerText : hidden ? '' : shortText(el);
    const tag = el.tagName.toLowerCase();
    const role = item.pointer ? 'pointer' : el.getAttribute('role') || tag;
    const selInfo = genSelectorInfo(el);
    const entry = { tag, role, selector: selInfo.selector };
    if (ref) entry.ref = ref;
    if (selInfo.ambiguous) entry.ambiguous = true;
    if (txt) entry.text = txt;
    if ('value' in el && el.value) {
      if (hidden) entry.value_hidden = filledLength(el.value);
      else entry.value = String(el.value);
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) entry.placeholder = placeholder;
    const aria_label = el.getAttribute('aria-label');
    if (aria_label) entry.aria_label = aria_label;
    const name = el.getAttribute('name');
    if (name) entry.name = name;
    const type = el.getAttribute('type');
    if (type) entry.type = type;
    const href = el.getAttribute('href');
    if (href) entry.href = href;
    if ('disabled' in el && el.disabled) entry.disabled = true;
    const frame = frameSelectorFor(el);
    if (frame) entry.frame = frame;
    if (inWindow) shown.push(entry);
    if (record) {
      const copy = {};
      for (const key of Object.keys(entry)) if (key !== 'ref') copy[key] = entry[key];
      current.set(ref, { hash: JSON.stringify(copy), entry });
    }
  });
  const HEADING_LIMIT = 30;
  const TEXT_LIMIT = 4000;
  let allHeadings = null;
  let headings = null;
  let allText = '';
  let visibleText = '';
  if (!opts.onlyInteractive) {
    const found = [];
    deepQueryAll('h1, h2, h3', root).forEach((h) => {
      if (!isVisible(h)) return;
      if (inExcludedLandmark(h)) return;
      const t = shortText(h);
      if (t) found.push({ level: h.tagName, text: t });
    });
    allHeadings = found;
    headings = found.slice(opts.offset.headings, opts.offset.headings + HEADING_LIMIT);
    const textRoot = (root === document) ? (document.body || document) : root;
    allText = (textRoot && textRoot.innerText) ? String(textRoot.innerText) : '';
    // The window never ends between the two halves of a surrogate pair: back
    // off one code unit, so the next page starts on the whole character and
    // the pages concatenate to the text exactly.
    let textEnd = opts.offset.text + TEXT_LIMIT;
    if (textEnd < allText.length) {
      const before = allText.charCodeAt(textEnd - 1);
      const after = allText.charCodeAt(textEnd);
      if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) textEnd--;
    }
    visibleText = allText.slice(opts.offset.text, textEnd);
  }
  // What a diff compares headings and text by: the first windows, whatever
  // the offset, exactly as before offsets existed.
  const headingsHash = allHeadings ? JSON.stringify(allHeadings.slice(0, HEADING_LIMIT)) : null;
  const textHash = opts.onlyInteractive ? null : allText.slice(0, TEXT_LIMIT);
  // One window of a part: total is the full count (entries, or characters
  // for text), returned what this result holds from offset on.
  function windowOf(name, total, returned) {
    return { name: name, total: total, from: opts.offset[name], returned: returned };
  }
  // The truncated report, or null when nothing after a
  // window was left out and no entry went uncompared.
  function cutReport(parts, notCompared) {
    const report = {};
    const next = {};
    let cut = false;
    const skipped = notCompared || {};
    const unscanned = scan.notScanned > 0;
    for (const part of parts) {
      const omitted = Math.max(0, part.total - part.from - part.returned);
      if (omitted > 0) {
        report[part.name] = omitted;
        cut = true;
      }
      if (part.total > 0) next[part.name] = part.from + part.returned;
    }
    let anySkipped = false;
    for (const key of ['not_compared', 'not_compared_headings', 'not_compared_text']) {
      if (skipped[key] > 0) {
        report[key] = skipped[key];
        anySkipped = true;
      }
    }
    if (unscanned) report.not_scanned = scan.notScanned;
    if (!cut && !anySkipped && !unscanned) return null;
    if (cut) report.next_offset = next;
    const hints = [];
    if (cut) hints.push(opts.hints.cut);
    if (skipped.not_compared > 0) hints.push(opts.hints.notCompared);
    if (skipped.not_compared_headings > 0 || skipped.not_compared_text > 0) {
      hints.push(opts.hints.notComparedText);
    }
    if (unscanned) hints.push(opts.hints.notScanned);
    report.hint = hints.join(' ');
    return report;
  }
  // An offset given and NOTHING returned in any requested part: the empty
  // answer is caused by the offsets and could be read as "the page has
  // nothing". Say which parts were asked at or past their end. Null when any
  // part returned items (the normal paging path, where finished parts sit at
  // offset == total) and for a call without an offset.
  function pastEnd(parts) {
    const past = {};
    let any = false;
    for (const part of parts) {
      if (part.returned > 0) return null;
      if (part.from > 0 && part.from >= part.total) {
        past[part.name] = { offset: part.from, total: part.total };
        any = true;
      }
    }
    return any ? past : null;
  }
  function fullResult() {
    const result = {
      title: document.title,
      url: location.href,
      interactive: shown,
    };
    const parts = [windowOf('interactive', interactiveTotal, shown.length)];
    if (headings) {
      result.headings = headings;
      parts.push(windowOf('headings', allHeadings.length, headings.length));
      parts.push(windowOf('text', allText.length, visibleText.length));
    }
    if (visibleText) result.text = visibleText;
    if (notice) result.notice = notice;
    const cut = cutReport(parts, null);
    if (cut) result.truncated = cut;
    const past = pastEnd(parts);
    if (past) result.offset_past_end = past;
    withDocId(result);
    if (snapshotId) result.snapshot_id = snapshotId;
    return result;
  }
  if (store) {
    store.recordSnapshot(snapshotId, {
      entries: current,
      headings_hash: headingsHash,
      text_hash: textHash,
      unrecorded: unrecorded,
      headings_beyond: allHeadings ? Math.max(0, allHeadings.length - HEADING_LIMIT) : 0,
      text_beyond: Math.max(0, allText.length - TEXT_LIMIT),
    });
  }
  if (opts.since === null) return fullResult();
  if (!store) {
    const result = fullResult();
    result.since = opts.since;
    result.since_status = 'observer-unavailable';
    return result;
  }
  if (!diffing) {
    const result = fullResult();
    result.since = opts.since;
    result.since_status = sinceSameDoc ? 'evicted' : 'doc-changed';
    return result;
  }
  const added = [];
  const changed = [];
  const removed = [];
  current.forEach((item, ref) => {
    const old = previous.entries.get(ref);
    if (!old) added.push(item.entry);
    else if (old.hash !== item.hash) changed.push(item.entry);
  });
  previous.entries.forEach((item, ref) => {
    if (current.has(ref) || removed.length >= 500) return;
    const gone = { ref, tag: item.entry.tag };
    if (item.entry.text) gone.text = item.entry.text;
    removed.push(gone);
  });
  // max_interactive applies after diffing (added first, then changed), so
  // a window shift never masquerades as change.
  const listed = added.concat(changed);
  const start = opts.offset.interactive;
  const kept = listed.slice(start, start + opts.maxInteractive);
  const diff = withDocId({ title: document.title, url: location.href });
  diff.snapshot_id = snapshotId;
  diff.since = opts.since;
  diff.added = kept.slice(0, Math.max(0, Math.min(added.length - start, kept.length)));
  diff.removed = removed;
  diff.changed = kept.slice(diff.added.length);
  const after = listed.length - start - kept.length;
  if (after > 0) diff.overflow = after;
  const parts = [windowOf('interactive', listed.length, kept.length)];
  if (!opts.onlyInteractive) {
    if (headingsHash !== previous.headings_hash) {
      diff.headings = headings;
      parts.push(windowOf('headings', allHeadings.length, headings.length));
    }
    if (textHash !== previous.text_hash) {
      diff.text = visibleText;
      parts.push(windowOf('text', allText.length, visibleText.length));
    }
  }
  const recorded = (key) => (typeof previous[key] === 'number' ? previous[key] : 0);
  // Headings and text are compared on their first windows only; what lies
  // beyond them in either snapshot was not looked at, and the diff says so.
  const skipped = { not_compared: unrecorded + recorded('unrecorded') };
  if (!opts.onlyInteractive) {
    skipped.not_compared_headings =
      Math.max(0, allHeadings.length - HEADING_LIMIT) + recorded('headings_beyond');
    skipped.not_compared_text = Math.max(0, allText.length - TEXT_LIMIT) + recorded('text_beyond');
  }
  const cut = cutReport(parts, skipped);
  if (cut) diff.truncated = cut;
  const past = pastEnd(parts);
  if (past) diff.offset_past_end = past;
  return diff;
})()
`;
  return hideValues ? withValuesHiddenNoteJs(expression) : expression;
}

/** Build the find-by-text expression. Returns one of:
 *   { matched: true, selector, ref?, coords:{x,y}, tag, role?, text, frame?, ambiguous?, doc_id? }
 *   { matched: false, reason: 'not-found', error?, near_misses?: [{text,selector,ref?,role?}], doc_id? }
 *   { matched: false, reason: 'multiple-matches', candidates: [{selector,ref?,text,tag,role?}], truncated?, doc_id? }
 *
 * `candidates` is a window of 5 matches starting at `offset.candidates`
 * (default 0). When matches are left out after it, the
 * answer carries `truncated: { candidates, next_offset: { candidates }, hint }`
 * with the exact count; pass `next_offset` back as `offset` for the rest.
 *
 * `ref`, `semantic_key` and `doc_id` are present only when the page observer
 * is installed (see `PAGE_OBSERVER_JS`). `semantic_key` is the observer's
 * `semanticKeyFor(el)` (`{ role, name, path }`) and is carried by single
 * matches only — candidates and near-misses stay small.
 *
 * With `ref` the text scan is skipped: `text`, `role` and
 * `exact` are ignored and the result describes the element the ref resolves
 * to, in the single-match shape plus `reresolved: true` when the node was
 * just re-resolved by its semantic key —
 *   { matched: true, selector, ref, coords, tag, text, ambiguous?, frame?, reresolved?, semantic_key, doc_id }
 *   { matched: false, reason: 'ref-stale', ref, doc_id }
 *   { matched: false, reason: 'observer-unavailable', ref }
 * The element is reported as is (no click-target gate): the caller named it.
 *
 * With `key` (`{ role, name, path? }`, the shape `semantic_key` and the map's
 * stored key carry) the text scan is skipped too: candidates are the
 * elements whose semantic key has the same `role` AND `name`. With `path`,
 * only candidates with the identical tag sequence count and exactly one must
 * exist (the observer's re-resolution rule; sibling indices select nothing);
 * without it, exactly one role + name candidate must exist. A unique match
 * answers in the single-match shape; otherwise
 *   { matched: false, reason: 'not-found', error?, doc_id }
 * where `error` is `key: <N> candidates share role, name and tag path` when
 * several share the tag path, else starts with `key: <N> candidates share
 * role and name` when N > 0, and `{ matched: false, reason:
 * 'observer-unavailable' }` without the observer. No click-target gate, as
 * for `ref`.
 *
 * Role-aware: when `role` is provided, only elements whose explicit ARIA
 * role or implicit role match are considered. When omitted, the search
 * scans a broad set of interactive + clickable elements plus the pointer
 * targets of `interactiveCandidates` (matched and quoted by `pointerNameOf`;
 * one inside or around another match adds nothing); a single match,
 * candidate or near miss that is a pointer target carries `role: 'pointer'`;
 * `role: 'pointer'` scans only the pointer targets. Among several matches,
 * a control hidden by the screen-reader-only pattern
 * (`isVisuallyHiddenPattern`) gives way to the others.
 * A radio or checkbox also matches the text of its labels, and a match made
 * that way quotes it. When the pointer check stopped at its bound, every
 * answer carries `truncated.not_scanned` and `POINTER_SCAN_CUT_HINT`. Candidates are
 * gated by `isClickTarget` — a pointer-events:none element is never a
 * match; it can still surface as a near-miss hint (plain `isVisible`).
 *
 * The scan pierces open Shadow DOM roots and same-origin iframes via
 * `deepQueryAll`. `coords` are mapped to TOP-LEVEL viewport coordinates
 * (accounting for ancestor iframe offsets) so they are directly usable by
 * `browser.drag` and other coordinate-based tools.
 *
 * `not-found` carries up to 3 `near_misses` — VISIBLE interactive-ish
 * elements ranked by (1) case-insensitive substring containment of the
 * query in the candidate's accessible text/name, then (2) token overlap —
 * so the agent gets a "did you mean" instead of a bare miss. Omitted
 * entirely when nothing scores (no junk suggestions). When `role` narrowed
 * the scan and the text DOES exist outside that role, `error` names the
 * exclusion explicitly (e.g. `text matched 2 elements but none with role
 * "button" — closest: <div onclick> "Filters popover"`) and `near_misses` is
 * populated from that broader, role-agnostic match set instead.
 *
 * Near-miss entries use `genSelector` (not `genSelectorInfo`), so the
 * `ambiguous` flag is intentionally NOT carried — a near-miss selector
 * that collides with structurally-identical twins in other roots resolves
 * first-match-wins silently. Documented on the tool as: hints for the
 * next `find`, never click targets.
 */
/** A semantic key to find by: the observer's `semanticKeyFor` shape, with
 * `path` optional (see `buildFindJs`). */
export interface FindKey {
  role: string;
  name: string;
  path?: Array<{ tag: string; index: number }>;
}

export interface FindOpts {
  /** Required unless `ref` or `key` is given. */
  text?: string;
  role?: string;
  exact?: boolean;
  ref?: string;
  key?: FindKey;
  /** Where the candidate window starts: `truncated.next_offset` of an
   * earlier `multiple-matches` answer (text mode). */
  offset?: { candidates?: number };
  /** The user's hide-password-values setting: see
   * `SENSITIVE_FIELD_JS`. Off builds exactly what it built before. */
  hide_password_values?: boolean;
}

/** Only the documented key fields reach the built source, as JSON data. */
function findKeyJson(key: FindKey): FindKey {
  return Array.isArray(key.path)
    ? {
        role: key.role,
        name: key.name,
        path: key.path.map((step) => ({ tag: step.tag, index: step.index })),
      }
    : { role: key.role, name: key.name };
}

export function buildFindJs(opts: FindOpts): string {
  const hideValues = opts.hide_password_values === true;
  const optsJson = JSON.stringify({
    ...(hideValues ? { hideValues: true } : {}),
    text: opts.text,
    role: typeof opts.role === 'string' && opts.role.length > 0 ? opts.role : null,
    exact: opts.exact === true,
    candidateLimit: 5,
    candidateOffset: offsetValue(opts.offset?.candidates),
    cutHint: FIND_CUT_HINT,
    scanCutHint: FIND_POINTER_SCAN_CUT_HINT,
    nearMissLimit: 3,
    ...(typeof opts.ref === 'string' && opts.ref.length > 0 ? { ref: opts.ref } : {}),
    ...(opts.key ? { key: findKeyJson(opts.key) } : {}),
  });
  const expression = `
(() => {
  ${DEEP_QUERY_JS}
  ${DOM_HELPERS_JS}
  ${PAGE_OBSERVER_JS}
  ${typeof opts.ref === 'string' && opts.ref.length > 0 ? RESOLVE_TARGET_JS : ''}
  ${hideValues ? SENSITIVE_FIELD_JS : ''}
  const opts = ${optsJson};
  // True for a field whose value the hide-password-values setting hides.
  function hides(el) {
    return opts.hideValues === true && isSensitiveField(el);
  }
  function textOf(el) {
    return hides(el) ? '' : shortText(el);
  }
  function semanticKeyOf(el) {
    if (!pageObserver || typeof pageObserver.semanticKeyFor !== 'function') return null;
    try {
      const key = pageObserver.semanticKeyFor(el);
      return key && typeof key === 'object' ? key : null;
    } catch (e) {
      return null;
    }
  }
  // text and pointer: given by the text scan (the text matched on, and
  // whether the match is a pointer target); absent, the element's own text.
  function singleMatch(el, ref, reresolved, text, pointer) {
    const center = viewportCenterOf(el);
    const selInfo = genSelectorInfo(el);
    const result = { matched: true, selector: selInfo.selector };
    if (ref) result.ref = ref;
    result.coords = {
      x: Math.round(center.x),
      y: Math.round(center.y),
    };
    result.tag = el.tagName.toLowerCase();
    if (pointer) result.role = 'pointer';
    result.text = text === undefined ? textOf(el) : text;
    if (selInfo.ambiguous) result.ambiguous = true;
    const frame = frameSelectorFor(el);
    if (frame) result.frame = frame;
    if (reresolved) result.reresolved = true;
    const key = semanticKeyOf(el);
    if (key) result.semantic_key = key;
    return withDocId(result);
  }
  if (typeof opts.ref === 'string') {
    const target = resolveTarget(opts);
    if (!target.ok) {
      const failure = { matched: false, reason: target.reason, ref: opts.ref };
      return withDocId(failure);
    }
    return singleMatch(target.el, opts.ref, target.reresolved);
  }
  if (opts.key) {
    if (!pageObserver || typeof pageObserver.semanticKeyFor !== 'function') {
      return { matched: false, reason: 'observer-unavailable' };
    }
    const wanted = opts.key;
    const candidates = [];
    for (const el of deepQueryAll('*')) {
      const key = semanticKeyOf(el);
      if (key && key.role === wanted.role && key.name === wanted.name) {
        candidates.push({ el: el, path: Array.isArray(key.path) ? key.path : [] });
      }
    }
    const count = candidates.length;
    const shared = 'key: ' + count + ' candidates share role and name; ';
    let picked = null;
    let error = count > 1 ? shared + 'pass path to disambiguate' : null;
    if (!Array.isArray(wanted.path)) {
      if (count === 1) picked = candidates[0].el;
    } else {
      // Same rule as the observer's re-resolution: identical tag path and
      // exactly one such candidate; identical rows are refused, never guessed.
      let sameTags = 0;
      let only = null;
      for (const c of candidates) {
        if (c.path.length !== wanted.path.length) continue;
        let same = true;
        for (let i = 0; i < c.path.length && same; i++) {
          if (c.path[i].tag !== wanted.path[i].tag) same = false;
        }
        if (!same) continue;
        sameTags++;
        only = c.el;
      }
      if (sameTags === 1) {
        picked = only;
      } else if (sameTags > 1) {
        error = 'key: ' + sameTags + ' candidates share role, name and tag path';
      } else if (count > 0) {
        error = shared + 'none has the same tag path';
      }
    }
    if (picked) return singleMatch(picked, refOf(picked), false);
    const failure = { matched: false, reason: 'not-found' };
    if (error) failure.error = error;
    return withDocId(failure);
  }
  const needle = opts.text.toLowerCase();
  const needleTokens = needle.split(/[^a-z0-9]+/).filter(Boolean);
  const ROLE_SELECTORS = {
    button: 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]',
    link: 'a[href], [role="link"]',
    textbox: 'input[type="text"], input[type="email"], input[type="password"], input[type="search"], input[type="url"], input[type="tel"], input:not([type]), textarea, [role="textbox"], [contenteditable="true"]',
    checkbox: 'input[type="checkbox"], [role="checkbox"]',
    tab: '[role="tab"]',
    menuitem: '[role="menuitem"]',
  };
  const BROAD_SELECTOR = 'button, a, input, textarea, select, [role], [onclick], [contenteditable="true"], [tabindex]';
  const selectorSet = opts.role && ROLE_SELECTORS[opts.role]
    ? ROLE_SELECTORS[opts.role]
    : BROAD_SELECTOR;
  // The resolution record, added
  // under __resolution on every exit of this text scan and taken off by
  // performFind: counts, a boolean and a bucket, never the needle, the
  // matched text or a selector.
  const NATIVE_TAGS = ['button', 'a', 'input', 'textarea', 'select'];
  // The match is named by its content: no aria-label, and the text the scan
  // matched came from innerText/textContent (see accessibleText).
  function namedByContent(el) {
    if (el.getAttribute('aria-label')) return false;
    if (hides(el)) return false;
    return (el.innerText || el.textContent || '').trim().length > 0;
  }
  // A non-native [role], [onclick] or [tabindex] match, named by its content,
  // whose needle is in none of its direct text nodes. A measurement only; it
  // does not define an element's own text.
  function viaDescendant(el) {
    if (NATIVE_TAGS.indexOf(el.tagName.toLowerCase()) !== -1) return false;
    if (!el.matches('[role], [onclick], [tabindex]')) return false;
    if (!namedByContent(el)) return false;
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && (node.textContent || '').toLowerCase().includes(needle)) {
        return false;
      }
    }
    return true;
  }
  function needleShare(el) {
    const length = matchedText(el).trim().length;
    const share = length > 0 ? needle.length / length : 0;
    if (share >= 0.9) return 'whole';
    if (share >= 0.5) return 'most';
    if (share >= 0.1) return 'part';
    return 'fragment';
  }
  function withResolution(result, count, el, weighed) {
    result.__resolution = {
      by: 'text',
      candidates: count,
      considered: weighed === undefined ? count : weighed,
      exact: opts.exact,
      via_descendant: el ? viaDescendant(el) : null,
      needle_share: el ? needleShare(el) : null,
    };
    return result;
  }
  function textMatches(text) {
    const lower = text.trim().toLowerCase();
    if (lower.length === 0) return false;
    return opts.exact ? lower === needle : lower.includes(needle);
  }
  // A text match counts on the element that carries the text. A control
  // names itself from its content (a native control, a contenteditable
  // field, or a role named by its content: a <button><span>Save</span>
  // keeps the button). Any other [role], [onclick] or [tabindex] element
  // (a page container, a region, a dialog) matched through its content is
  // a generic container: it gives way to the elements inside it that hold
  // the needle (see carriersIn).
  const NAMED_BY_CONTENT_ROLES = [
    'button', 'cell', 'checkbox', 'columnheader', 'gridcell', 'heading', 'link',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'row',
    'rowheader', 'switch', 'tab', 'tooltip', 'treeitem',
    'textbox', 'searchbox', 'combobox', 'spinbutton',
  ];
  function isNamedControl(el) {
    if (NATIVE_TAGS.indexOf(el.tagName.toLowerCase()) !== -1) return true;
    if (el.getAttribute('contenteditable') === 'true') return true;
    const role = (el.getAttribute('role') || '').trim().toLowerCase().split(/\\s+/)[0];
    return NAMED_BY_CONTENT_ROLES.indexOf(role) !== -1;
  }
  function ownTextMatches(el) {
    let own = '';
    for (const node of el.childNodes) {
      if (node.nodeType === 3) own += node.textContent || '';
    }
    return textMatches(own);
  }
  // The innermost visible elements under el whose text matches: el itself
  // when no child element matches or its own direct text does, else the
  // carriers of each matching child.
  function carriersIn(el, out) {
    const children = [];
    for (const child of el.children) {
      if (!isVisible(child)) continue;
      if (textMatches(child.innerText || child.textContent || '')) children.push(child);
    }
    if (children.length === 0 || ownTextMatches(el)) {
      out.push(el);
      return;
    }
    for (const child of children) carriersIn(child, out);
  }
  // What a generic container matched through its content is replaced by:
  // for each carrier, the nearest named control between it and the
  // container, else the carrier itself. The container stays when its own
  // text holds the needle, or when no carrier is a click target (text split
  // across elements, or held in a shadow root).
  function targetsFor(el) {
    if (isNamedControl(el) || !namedByContent(el)) return [el];
    const carriers = [];
    carriersIn(el, carriers);
    const targets = [];
    for (const carrier of carriers) {
      if (carrier === el) return [el];
      let target = carrier;
      for (let cur = carrier; cur && cur !== el; cur = cur.parentElement) {
        if (cur.matches(selectorSet) && isNamedControl(cur)) {
          target = cur;
          break;
        }
      }
      if (isClickTarget(target) && targets.indexOf(target) === -1) targets.push(target);
    }
    return targets.length > 0 ? targets : [el];
  }
  // The text of the <label>s of a radio or checkbox (for= or wrapping).
  function checkLabelText(el) {
    if (el.tagName !== 'INPUT') return '';
    const type = String(el.type).toLowerCase();
    if (type !== 'radio' && type !== 'checkbox') return '';
    const parts = [];
    try {
      for (const label of el.labels || []) {
        const t = (label.innerText || label.textContent || '').trim();
        if (t) parts.push(t);
      }
    } catch (e) {}
    return parts.join(' ');
  }
  // Without role, the pointer targets (see interactiveCandidates) join the
  // scan; role 'pointer' scans them alone, exactly the set snapshot marks.
  // They are matched and quoted by the text a user reads on them.
  const pointerRole = opts.role === 'pointer';
  const scan = pointerRole
    ? interactiveCandidates(document, null)
    : opts.role
      ? null
      : interactiveCandidates(document, BROAD_SELECTOR);
  const pointerTargets = [];
  if (scan) for (const item of scan.items) if (item.pointer) pointerTargets.push(item.el);
  const pointerSet = new Set(pointerTargets);
  function isPointer(el) {
    return pointerSet.has(el);
  }
  function textFor(el) {
    if (isPointer(el)) return hides(el) ? '' : pointerNameOf(el);
    return accessibleText(el, hides(el));
  }
  // The text a match was made on: its own, else its label's.
  const byLabel = [];
  function matchedText(el) {
    return byLabel.indexOf(el) !== -1 ? checkLabelText(el) : textFor(el);
  }
  function shownText(el) {
    if (isPointer(el)) return textFor(el);
    return byLabel.indexOf(el) !== -1 ? checkLabelText(el) : textOf(el);
  }
  // A candidate that is a pointer target says how it was found.
  function marked(entry, el) {
    if (isPointer(el)) entry.role = 'pointer';
    return entry;
  }
  // A pointer-check cut is said on every answer of the text scan.
  function scanned(result) {
    if (!scan || scan.notScanned === 0) return result;
    const cut = result.truncated || {};
    cut.not_scanned = scan.notScanned;
    cut.hint = cut.hint ? cut.hint + ' ' + opts.scanCutHint : opts.scanCutHint;
    result.truncated = cut;
    return result;
  }
  const all = pointerRole ? [] : deepQueryAll(selectorSet);
  const matches = [];
  for (const el of all) {
    // isClickTarget, not isVisible: find returns CLICK TARGETS. Near-miss
    // ranking below keeps plain isVisible — hints, never click targets.
    if (!isClickTarget(el)) continue;
    if (!textMatches(accessibleText(el, hides(el)))) {
      if (!textMatches(checkLabelText(el))) continue;
      byLabel.push(el);
    }
    for (const target of targetsFor(el)) {
      if (matches.indexOf(target) === -1) matches.push(target);
    }
  }
  // A pointer target inside a match, or holding one, adds nothing.
  const semanticMatches = matches.slice();
  for (const el of pointerTargets) {
    if (!textMatches(textFor(el))) continue;
    let overlaps = false;
    for (const m of semanticMatches) {
      if (composedContains(m, el) || composedContains(el, m)) overlaps = true;
    }
    if (!overlaps) matches.push(el);
  }
  // A control hidden by the screen-reader-only pattern gives way to the
  // visible matches; alone, it stays the match.
  if (matches.length > 1) {
    const shown = matches.filter((el) => !isVisuallyHiddenPattern(el));
    if (shown.length > 0 && shown.length < matches.length) {
      matches.length = 0;
      for (const el of shown) matches.push(el);
    }
  }
  // Not exact, several matches: candidates holding the needle as a whole
  // word (or words) come first; a match inside a longer word ("close" in
  // "closed") still counts, after them, in document order. Exactly one
  // whole-word match among substring-only matches is the match (wholePick);
  // two or more whole-word matches, or substring-only matches, stay
  // multiple-matches. exact:true never picks.
  let wholePick = null;
  if (!opts.exact && matches.length > 1) {
    const escaped = needle.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
    const wholeWord = new RegExp('(^|[^a-z0-9])' + escaped + '($|[^a-z0-9])');
    const ranked = matches.map((el, i) => ({
      el: el,
      i: i,
      whole: wholeWord.test(matchedText(el).trim().toLowerCase()) ? 0 : 1,
    }));
    ranked.sort((a, b) => a.whole - b.whole || a.i - b.i);
    matches.length = 0;
    for (const r of ranked) matches.push(r.el);
    if (ranked[0].whole === 0 && ranked[1].whole === 1) wholePick = ranked[0].el;
  }
  if (wholePick) {
    // Recorded as the single match it is (candidates 1) with the matches
    // weighed in considered, so a pick differs from a lone match.
    return withResolution(
      scanned(singleMatch(wholePick, refOf(wholePick), false, shownText(wholePick), isPointer(wholePick))),
      1,
      wholePick,
      matches.length,
    );
  }
  if (matches.length === 0) {
    // Near-miss ranking: containment beats token overlap; anything scoring
    // 0 is dropped so the suggestion list never pads itself with noise.
    function snippetOf(el) {
      const t = textFor(el).trim();
      return t.length > 60 ? t.slice(0, 60) + '...' : t;
    }
    function scoreText(text) {
      const lower = text.toLowerCase();
      const contains = lower.includes(needle);
      const candTokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
      let overlap = 0;
      for (let i = 0; i < needleTokens.length; i++) {
        if (candTokens.indexOf(needleTokens[i]) !== -1) overlap++;
      }
      if (!contains && overlap === 0) return -1;
      return (contains ? 1000 : 0) + overlap * 10;
    }
    function rankCandidates(elements) {
      const scored = [];
      for (const el of elements) {
        if (!isVisible(el)) continue;
        const text = textFor(el).trim();
        if (text.length === 0) continue;
        const score = scoreText(text);
        if (score < 0) continue;
        scored.push({ el: el, score: score });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, opts.nearMissLimit).map((s) => s.el);
    }
    function toNearMiss(el) {
      const entry = { text: snippetOf(el), selector: genSelector(el) };
      const ref = refOf(el);
      if (ref) entry.ref = ref;
      const roleAttr = isPointer(el) ? 'pointer' : el.getAttribute('role');
      if (roleAttr) entry.role = roleAttr;
      return entry;
    }
    function describeForError(el) {
      const tag = el.tagName.toLowerCase();
      if (el.hasAttribute('onclick')) return '<' + tag + ' onclick>';
      const role = el.getAttribute('role');
      if (role) return '<' + tag + ' role="' + role + '">';
      return '<' + tag + '>';
    }
    const result = { matched: false, reason: 'not-found' };
    if (opts.role) {
      // Role narrowed the scan — check whether the text exists OUTSIDE the
      // role filter so the error can name the exclusion explicitly instead
      // of reporting a bare not-found.
      const broadAll = deepQueryAll(BROAD_SELECTOR);
      const broadTextMatches = [];
      for (const el of broadAll) {
        if (!isVisible(el)) continue;
        const text = accessibleText(el, hides(el)).trim();
        if (text.length === 0) continue;
        if (text.toLowerCase().includes(needle)) broadTextMatches.push(el);
      }
      if (broadTextMatches.length > 0) {
        const ranked = rankCandidates(broadTextMatches);
        const closest = ranked[0];
        result.error = 'text matched ' + broadTextMatches.length + ' element' +
          (broadTextMatches.length === 1 ? '' : 's') +
          ' but none with role "' + opts.role + '"' +
          (closest ? ' — closest: ' + describeForError(closest) + ' "' + snippetOf(closest) + '"' : '');
        result.near_misses = ranked.map(toNearMiss);
        return withResolution(withDocId(result), 0, null);
      }
      const ranked = rankCandidates(broadAll);
      if (ranked.length > 0) result.near_misses = ranked.map(toNearMiss);
      return withResolution(withDocId(result), 0, null);
    }
    const ranked = rankCandidates(all.concat(pointerTargets));
    if (ranked.length > 0) result.near_misses = ranked.map(toNearMiss);
    return withResolution(scanned(withDocId(result)), 0, null);
  }
  if (matches.length > 1) {
    const from = opts.candidateOffset;
    const shown = matches.slice(from, from + opts.candidateLimit);
    const result = {
      matched: false,
      reason: 'multiple-matches',
      candidates: shown.map((el) => {
        const candidate = { selector: genSelector(el) };
        const ref = refOf(el);
        if (ref) candidate.ref = ref;
        candidate.text = shownText(el);
        candidate.tag = el.tagName.toLowerCase();
        return marked(candidate, el);
      }),
    };
    // An offset at or past the end lists nothing: say so, so the empty list
    // is not read as "no candidates".
    if (from > 0 && from >= matches.length) {
      result.offset_past_end = { candidates: { offset: from, total: matches.length } };
    }
    // The count is exact (every match was scanned).
    const omitted = matches.length - from - shown.length;
    if (omitted > 0) {
      result.truncated = {
        candidates: omitted,
        next_offset: { candidates: from + shown.length },
        hint: opts.cutHint,
      };
    }
    return withResolution(scanned(withDocId(result)), matches.length, null);
  }
  const el = matches[0];
  return withResolution(scanned(singleMatch(el, refOf(el), false, shownText(el), isPointer(el))), 1, el);
})()
`;
  return hideValues ? withValuesHiddenNoteJs(expression) : expression;
}

/**
 * Build the click-resolution expression: resolves the selector across the
 * deep search scope, scrolls the element (and every ancestor iframe) into
 * view, computes the TOP-LEVEL viewport click point, and — unless `force`
 * is set — hit-tests that point before returning it, so a covering overlay
 * is caught before background.ts dispatches CDP mouse events. Returns:
 *   { ok: true, x, y, tag, hit_element?, reresolved? }
 *   { ok: true, no_box: true, tag, reresolved? }   (force, no visible box)
 *   { ok: false, reason: 'no-box' }                (no force, no visible box)
 *   { ok: false, reason: 'invalid-selector', error }
 *   { ok: false, reason: 'not-found' }
 *   { ok: false, reason: 'occluded', blocker }
 *   { ok: false, reason: 'retargeted', hit_element }
 *   { ok: false, reason: 'ref-stale', ref, doc_id }
 *   { ok: false, reason: 'observer-unavailable' }
 *
 * The target is `selector` or `ref` (see `resolveTarget` in
 * `PAGE_OBSERVER_JS`); `reresolved: true` is present only when a `ref`'s
 * node was gone and was just re-resolved by its semantic key.
 *
 * A target with no visible box (see `hasVisibleBox` in
 * `deep-query.ts`) never gets a click point, since it would be (0,0) plus
 * frame offsets, and is not scrolled; an empty rect whose point is exactly
 * the top viewport origin is treated the same (checked after the scroll).
 * A zero-size rect elsewhere keeps the hit-test path. Without `force` it fails 'no-box';
 * with `force` the answer is `no_box: true` and the transport clicks it with
 * `buildProgrammaticClickJs` instead of the mouse.
 *
 * `hit_element` is present ONLY when the dispatched click will land on a
 * DIFFERENT element than the resolved target (neither the target nor a
 * descendant): a pointer-events:none target whose real hit-target (its
 * own ancestor, or a sibling) takes the click (allowed, not 'occluded' —
 * see checkOcclusion), or a `force` click landing on whatever covers the
 * point — the hit-test runs under `force` too, which skips the BLOCK,
 * not the truth-telling. Any other ancestor hit (the target is clipped by
 * an overflow container, zero-size, or covered by its own parent) fails
 * as 'retargeted' with the ancestor in `hit_element` unless `force`.
 *
 * The `invalid-selector` check runs BEFORE `deepQueryFirst` — a malformed
 * CSS selector throws the identical `SyntaxError` from every root's own
 * `querySelector`, which `deepQueryFirst`'s per-root try/catch otherwise
 * swallows into an indistinguishable "not-found". Checking once against
 * `document` up front separates "the selector text is broken" from "the
 * selector is valid but nothing on the page matches it".
 */
export interface ClickResolveOpts extends TargetOpts {
  force: boolean;
}

export function buildClickResolveJs(opts: ClickResolveOpts): string {
  const optsJson = JSON.stringify({ ...targetJson(opts), force: opts.force });
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  const tag = el.tagName.toLowerCase();
  // Never a point for a target with no box (it would be
  // (0,0)): fail without force, a programmatic click with it.
  function noBox() {
    // An option of a closed <select> has no box, and neither a pointer nor
    // its own click() selects it: refused, force or not.
    if (tag === 'option' || tag === 'optgroup') {
      return { ok: false, reason: 'not-clickable', why: 'option' };
    }
    if (!opts.force) return { ok: false, reason: 'no-box' };
    const programmatic = { ok: true, no_box: true, tag };
    if (target.reresolved) programmatic.reresolved = true;
    return programmatic;
  }
  if (!hasVisibleBox(el)) return noBox();
  const chain = frameElementChain(el);
  for (const fe of chain) {
    if (fe.scrollIntoView) fe.scrollIntoView({ block: 'center', inline: 'center' });
  }
  if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
  const center = viewportCenterOf(el);
  if (isEmptyRectAtOrigin(el, center)) return noBox();
  const occlusion = checkOcclusion(el, center.localX, center.localY);
  if (!occlusion.allowed && !opts.force) {
    if (occlusion.retargeted) {
      return { ok: false, reason: 'retargeted', hit_element: occlusion.hit };
    }
    return { ok: false, reason: 'occluded', blocker: occlusion.blocker };
  }
  const result = { ok: true, x: center.x, y: center.y, tag };
  const hit = occlusion.hit || occlusion.blocker;
  if (hit) result.hit_element = hit;
  if (target.reresolved) result.reresolved = true;
  return result;
})()
`;
}

/** Where `buildClickAimJs` leaves the armed hit watch for
 * `buildClickHitCheckJs` (a non-enumerable property of the top window). */
export const CLICK_WATCH_GLOBAL = '__browserLinkClickWatch';

/** How long `buildClickAimJs` waits for the target to hold still. */
export const CLICK_AIM_STABLE_MS = 500;

/**
 * Build the aim of a pointer click, run after `buildClickResolveJs` answered
 * a point (it scrolled the target into view) and before the mouse events are
 * dispatched. The browser routes a dispatched mouse event by the last frame
 * it composited, so right after a scroll it can still deliver the event at
 * the OLD position (into another element, or into another frame entirely)
 * while the page already reports the new layout. So the aim:
 *   1. waits until the target's click point is the same over two
 *      consecutive animation frames (at most `CLICK_AIM_STABLE_MS`; a
 *      throttled frame falls back to a 50 ms timer), so a frame with the
 *      new layout was produced;
 *   2. recomputes the point and runs the same occlusion check as the resolve
 *      (the page may have moved meanwhile), failing with the same reasons;
 *   3. arms a hit watch: capture listeners on the target's own window for
 *      `pointermove` / `mousemove`, which `buildClickMoveCheckJs` reads
 *      after the move is dispatched (the press is sent only once a move was
 *      seen on the target, so it cannot be delivered by a stale frame into
 *      something else), and for `pointerdown` / `mousedown`, which
 *      `buildClickHitCheckJs` reads after the press, so a click is reported
 *      only once its press was seen landing on the target (or on the element
 *      the hit test said it lands on: a pointer-events:none target, or a
 *      forced click on a cover).
 * A frame element (`iframe`, `frame`, `embed`, `object`) is not watched:
 * its press is delivered into the document inside it, so the answer carries
 * `hit_check: 'not_verifiable'` instead. With `force`, a target whose box
 * vanished since the resolve answers `no_box: true`.
 * Returns `{ ok: true, x, y, tag, hit_element?, reresolved?, hit_check? }`,
 * `{ ok: true, no_box: true, tag, reresolved? }`, or the failures of
 * `buildClickResolveJs`.
 */
export function buildClickAimJs(opts: ClickResolveOpts): string {
  const optsJson = JSON.stringify({
    ...targetJson(opts),
    force: opts.force,
    key: CLICK_WATCH_GLOBAL,
    stableMs: CLICK_AIM_STABLE_MS,
    frameTags: ['iframe', 'frame', 'embed', 'object'],
  });
  return `
(async () => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  const tag = el.tagName.toLowerCase();
  // Also when the box vanished after the resolve: never
  // a point without a box; with force, the element's own click().
  function noBox() {
    // An option of a closed <select> has no box, and neither a pointer nor
    // its own click() selects it: refused, force or not.
    if (tag === 'option' || tag === 'optgroup') {
      return { ok: false, reason: 'not-clickable', why: 'option' };
    }
    if (!opts.force) return { ok: false, reason: 'no-box' };
    const programmatic = { ok: true, no_box: true, tag };
    if (target.reresolved) programmatic.reresolved = true;
    return programmatic;
  }
  if (!hasVisibleBox(el)) return noBox();
  function nextFrame() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        requestAnimationFrame(finish);
      } catch (e) {}
      setTimeout(finish, 50);
    });
  }
  function pointKey() {
    const c = viewportCenterOf(el);
    return String(c.x) + ',' + String(c.y);
  }
  let last = pointKey();
  let same = 0;
  const deadline = Date.now() + opts.stableMs;
  while (same < 2 && Date.now() < deadline) {
    await nextFrame();
    const now = pointKey();
    if (now === last) same++;
    else {
      same = 0;
      last = now;
    }
  }
  const center = viewportCenterOf(el);
  if (isEmptyRectAtOrigin(el, center)) return noBox();
  const occlusion = checkOcclusion(el, center.localX, center.localY);
  if (!occlusion.allowed && !opts.force) {
    if (occlusion.retargeted) {
      return { ok: false, reason: 'retargeted', hit_element: occlusion.hit };
    }
    return { ok: false, reason: 'occluded', blocker: occlusion.blocker };
  }
  const root = el.getRootNode ? el.getRootNode() : document;
  const expected = hitTestDeep(root, center.localX, center.localY);
  const previous = window[opts.key];
  if (previous && typeof previous.stop === 'function') {
    try {
      previous.stop();
    } catch (e) {}
  }
  try {
    delete window[opts.key];
  } catch (e) {}
  const result = { ok: true, x: center.x, y: center.y, tag };
  const hit = occlusion.hit || occlusion.blocker;
  if (hit) result.hit_element = hit;
  if (target.reresolved) result.reresolved = true;
  // A press on a frame element is delivered into the document inside it,
  // which a watch on this window never sees: not armed, and said so.
  if (opts.frameTags.indexOf(tag) !== -1) {
    result.hit_check = 'not_verifiable';
    return result;
  }
  const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const watch = {
    el: el,
    expected: expected,
    received: null,
    moved: false,
    movedOn: null,
    stop: null,
  };
  const firstOf = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path[0] || event.target || null;
  };
  const onDown = (event) => {
    if (watch.received) return;
    watch.received = firstOf(event);
  };
  // A move counts once it reaches the target, an element inside it, or the
  // element the hit test said the click lands on; another element is kept
  // only to name it.
  const onMove = (event) => {
    if (watch.moved) return;
    const got = firstOf(event);
    const inside = (outer) => !!outer && !!got && (got === outer || composedContains(outer, got));
    if (inside(watch.el) || inside(watch.expected)) watch.moved = true;
    else if (got) watch.movedOn = got;
  };
  win.addEventListener('pointermove', onMove, true);
  win.addEventListener('mousemove', onMove, true);
  win.addEventListener('pointerdown', onDown, true);
  win.addEventListener('mousedown', onDown, true);
  watch.stop = () => {
    win.removeEventListener('pointermove', onMove, true);
    win.removeEventListener('mousemove', onMove, true);
    win.removeEventListener('pointerdown', onDown, true);
    win.removeEventListener('mousedown', onDown, true);
  };
  Object.defineProperty(window, opts.key, {
    value: watch,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  return result;
})()
`;
}

/** How many times a pointer click moves the mouse to its point, one
 * animation frame apart, before giving up without a press. */
export const CLICK_MOVE_TRIES = 10;

/** Result of `buildClickMoveCheckJs`. */
export type ClickMoveCheck =
  | { armed: false }
  | { armed: true; moved: true }
  | { armed: true; moved: false; moved_on?: string };

/**
 * Build the read of the move half of the hit watch `buildClickAimJs` armed,
 * run after each `mouseMoved` of a pointer click and before its press; it
 * leaves the watch armed. The browser may hand a move to the page only with
 * the next animation frame, so when none was seen yet it waits one frame
 * (a throttled frame falls back to a 50 ms timer) and looks again. Returns
 *   { armed: false } — no watch here (the document was replaced): nothing
 *     can be said either way;
 *   { armed: true, moved: true } — a move reached the target, an element
 *     inside it, or the element the hit test said it lands on;
 *   { armed: true, moved: false } — no move arrived in the target's
 *     document: the browser routed it elsewhere (another frame, typically
 *     by a frame drawn before the page scrolled);
 *   { armed: true, moved: false, moved_on } — the move reached another
 *     element of that document (`moved_on` describes it; it is forgotten,
 *     so the next check sees only the next move).
 */
export function buildClickMoveCheckJs(): string {
  return `
(async () => {
  ${DEEP_QUERY_JS}
  const key = ${JSON.stringify(CLICK_WATCH_GLOBAL)};
  const watch = window[key];
  if (!watch || typeof watch.stop !== 'function' || !('moved' in watch)) return { armed: false };
  if (!watch.moved) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        requestAnimationFrame(finish);
      } catch (e) {}
      setTimeout(finish, 50);
    });
  }
  if (watch.moved) return { armed: true, moved: true };
  const other = watch.movedOn;
  watch.movedOn = null;
  if (other) return { armed: true, moved: false, moved_on: describeElement(other) };
  return { armed: true, moved: false };
})()
`;
}

/** Why a pointer click sent no press (`moveOntoTarget` in both transports):
 *   'not-seen'  — every move check answered that no move reached the
 *                 target's document;
 *   'elsewhere' — the last move seen reached another element (`moved_on`);
 *   'no-answer' — the move check threw, timed out or answered nothing usable;
 *   'replaced'  — the watch was gone: the document was replaced between the
 *                 aim and the move, so the aimed point is stale. */
export type ClickMoveMiss =
  | { why: 'not-seen' }
  | { why: 'elsewhere'; moved_on: string }
  | { why: 'no-answer' }
  | { why: 'replaced' };

/** The error of a pointer click whose move was never confirmed on the
 * target (see `ClickMoveMiss`): no press was sent. Shared by both
 * transports. */
export function clickMoveMissedMessage(
  target: string,
  point: { x: number; y: number },
  tries: number,
  miss: ClickMoveMiss,
): string {
  const at = `(${String(Math.round(point.x))}, ${String(Math.round(point.y))})`;
  const moved = `the mouse was moved to ${at} ${String(tries)} time${tries === 1 ? '' : 's'}, but `;
  let why: string;
  if (miss.why === 'elsewhere') {
    why = `it reached ${miss.moved_on} instead`;
  } else if (miss.why === 'no-answer') {
    why =
      'the page did not answer the move check (it threw, timed out or answered nothing usable), so whether the move reached the target is unknown';
  } else if (miss.why === 'replaced') {
    why =
      'the document was replaced between aiming and the move (it navigated), so the aimed point is stale';
  } else {
    why =
      "no move was seen in the target's document. Either the browser routed it elsewhere (possibly into another frame drawn there before the page scrolled), or a page listener stopped pointermove/mousemove before anything else saw it (stopImmediatePropagation at window capture)";
  }
  return (
    `Click on ${target} did not reach it: ${moved}${why}; no press was sent and nothing was clicked. ` +
    'Check the page (browser.snapshot or browser.screenshot) before retrying'
  );
}

/** Result of `buildClickHitCheckJs`. */
export type ClickHitCheck =
  | { armed: false }
  | { armed: true; landed: true }
  | { armed: true; landed: false; landed_on?: string };

/**
 * Build the read of the hit watch `buildClickAimJs` armed, run right after
 * the mouse events were dispatched; it disarms the watch. Returns
 *   { armed: false } — no watch here (the document was replaced, typically
 *     because the click navigated): nothing can be said either way;
 *   { armed: true, landed: true } — the press reached the target, an element
 *     inside it, or the element the hit test said it lands on;
 *   { armed: true, landed: false } — no press arrived in the target's
 *     document: the browser delivered it elsewhere;
 *   { armed: true, landed: false, landed_on } — the press reached another
 *     element of that document (`landed_on` describes it).
 */
export function buildClickHitCheckJs(): string {
  return `
(() => {
  ${DEEP_QUERY_JS}
  const key = ${JSON.stringify(CLICK_WATCH_GLOBAL)};
  const watch = window[key];
  if (!watch || typeof watch.stop !== 'function') return { armed: false };
  try {
    watch.stop();
  } catch (e) {}
  try {
    delete window[key];
  } catch (e) {}
  const got = watch.received;
  if (!got) return { armed: true, landed: false };
  const inside = (outer) => !!outer && (got === outer || composedContains(outer, got));
  if (inside(watch.el) || inside(watch.expected)) return { armed: true, landed: true };
  return { armed: true, landed: false, landed_on: describeElement(got) };
})()
`;
}

/** The error of a pointer click whose press was not seen on the target
 * (`buildClickHitCheckJs` answered `landed: false`). Shared by both
 * transports. */
export function clickMissedMessage(
  target: string,
  point: { x: number; y: number },
  landedOn?: string,
): string {
  const at = `(${String(Math.round(point.x))}, ${String(Math.round(point.y))})`;
  if (typeof landedOn === 'string' && landedOn.length > 0) {
    return (
      `Click on ${target} did not reach it: the press at ${at} landed on ${landedOn} instead ` +
      '(the page moved between aiming and clicking). That element may have reacted; ' +
      'check the page before retrying'
    );
  }
  return (
    `Click on ${target} did not reach it: the mouse events were sent at ${at}, but no press ` +
    "was seen in the target's document. Either the browser delivered them elsewhere (another " +
    'frame, possibly a cross-origin one, may have received them), or a page listener stopped ' +
    'the press before anything else saw it (stopImmediatePropagation at window capture). ' +
    'Check whether the click had its effect (browser.snapshot or browser.screenshot) before retrying'
  );
}

/** Optional fields of a click result whose landing could not be checked:
 * `hit_check: 'not_verifiable'` and `hit_check_note` saying why. */
export interface ClickHitCheckFields {
  hit_check?: 'not_verifiable';
  hit_check_note?: string;
}

/** `hit_check_note`: the target is a frame element. */
export const HIT_CHECK_FRAME_NOTE =
  'the target is a frame element (iframe, frame, embed or object): the press is delivered into the document inside it, where it cannot be watched, so where the click landed was not verified';

/** `hit_check_note`: a JavaScript dialog opened during the click. */
export const HIT_CHECK_DIALOG_NOTE =
  'a JavaScript dialog opened during the click and the page is paused until it is answered (browser.dialog_respond), so where the click landed was not verified';

/** `hit_check_note`: the page did not answer the landing check in time. */
export const HIT_CHECK_NO_ANSWER_NOTE =
  'the page did not answer the landing check in time (a JavaScript dialog may have opened; see browser.events), so where the click landed was not verified';

/** `hit_check_note`: the document was replaced during the click. */
export const HIT_CHECK_REPLACED_NOTE =
  'the document was replaced during the click (it navigated), so where the click landed was not verified';

/** How long the landing check may take before the click is reported as
 * not verifiable (a JavaScript dialog pauses the page). */
export const HIT_CHECK_TIMEOUT_MS = 1500;

/** Where `buildFrameWatchStartJs` keeps its watch on the top window. */
export const FRAME_WATCH_GLOBAL = '__browserLinkFrameWatch';

/**
 * Build the start of the frame watch: a MutationObserver on every
 * same-origin frame document (and the open shadow roots inside them)
 * reachable from the top document, armed with the action mark. The page
 * observer covers only the top document and its shadow roots, and the
 * settle wait watches frames only from its own start, so a change an action
 * makes inside a same-origin frame at once (before settle starts) was
 * counted by neither (same-origin frames are observed).
 * `buildFrameWatchReadJs` reads and stops it right before settle starts.
 * Returns `{ ok: true, frames }`.
 */
export function buildFrameWatchStartJs(): string {
  return `
(() => {
  ${DEEP_QUERY_JS}
  const key = ${JSON.stringify(FRAME_WATCH_GLOBAL)};
  const previous = window[key];
  if (previous && typeof previous.stop === 'function') {
    try {
      previous.stop();
    } catch (e) {}
  }
  const roots = collectSearchRoots(document).filter((root) => {
    if (root === document) return false;
    const owner = root.nodeType === 9 ? root : root.host && root.host.ownerDocument;
    return owner !== document;
  });
  const watch = { records: 0, observers: [], stop: null };
  for (const root of roots) {
    try {
      const owner = root.nodeType === 9 ? root : root.host.ownerDocument;
      const view = owner && owner.defaultView;
      const Observer = (view && view.MutationObserver) || MutationObserver;
      const observer = new Observer((records) => {
        watch.records += records.length;
      });
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      watch.observers.push(observer);
    } catch (e) {}
  }
  watch.stop = () => {
    for (const observer of watch.observers) {
      try {
        watch.records += observer.takeRecords().length;
        observer.disconnect();
      } catch (e) {}
    }
    watch.observers = [];
  };
  Object.defineProperty(window, key, {
    value: watch,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  return { ok: true, frames: roots.length };
})()
`;
}

/**
 * Build the read of the frame watch: stops it and returns the mutation
 * records it saw, `{ ok: true, records }`, or `{ ok: false }` when there is
 * no watch (the document was replaced, or none was armed).
 */
export function buildFrameWatchReadJs(): string {
  return `
(() => {
  const key = ${JSON.stringify(FRAME_WATCH_GLOBAL)};
  const watch = window[key];
  if (!watch || typeof watch.stop !== 'function') return { ok: false };
  try {
    watch.stop();
  } catch (e) {}
  try {
    delete window[key];
  } catch (e) {}
  return { ok: true, records: watch.records };
})()
`;
}

/**
 * Build the programmatic click: a `force` click on a
 * target with no visible box (`buildClickResolveJs` answered `no_box`) calls
 * the element's own `click()`, with no pointer, no mouse events and no
 * coordinates. The transports run it where they would dispatch the mouse
 * events, so the settle mark and the `expect` baseline are taken before it
 * exactly as before a pointer click. An element without its own `click()`
 * (SVG) gets the same single bubbling `click` event. A target on which
 * `click()` cannot do anything is refused before it is called. Returns:
 *   { ok: true }
 *   { ok: false, reason: 'not-clickable', why: 'disabled' | 'option' }
 *     (`:disabled`, which includes a disabling ancestor fieldset; an
 *     `<option>` or `<optgroup>`, which click() never selects)
 *   or the target failure of `resolveTarget`, unchanged.
 */
export function buildProgrammaticClickJs(opts: TargetOpts): string {
  const optsJson = JSON.stringify(targetJson(opts));
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  // click() does nothing on these: refuse before calling it, so the tool
  // never reports as clicked something that cannot have been.
  const tagName = el.tagName ? el.tagName.toLowerCase() : '';
  if (tagName === 'option' || tagName === 'optgroup') {
    return { ok: false, reason: 'not-clickable', why: 'option' };
  }
  let disabled = false;
  try {
    disabled = el.matches(':disabled');
  } catch (e) {}
  if (disabled) return { ok: false, reason: 'not-clickable', why: 'disabled' };
  if (typeof el.click === 'function') {
    el.click();
  } else {
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    el.dispatchEvent(new view.MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
  }
  return { ok: true };
})()
`;
}

/**
 * Build the type-resolution expression: resolves the selector across the
 * deep search scope, focuses it, optionally clears its value, and reports
 * success so background.ts can follow up with CDP `Input.insertText`
 * (which types into whatever currently has focus at the browser level —
 * works the same whether that focus target lives in the top document, a
 * shadow root, or a same-origin iframe). Returns:
 *   { ok: true, reresolved? }
 *   { ok: false, reason: 'invalid-selector', error }
 *   { ok: false, reason: 'not-found' }
 *   { ok: false, reason: 'ref-stale', ref, doc_id }
 *   { ok: false, reason: 'observer-unavailable' }
 *
 * Same invalid-selector pre-check and `selector` / `ref` target as
 * `buildClickResolveJs` — see its doc comment.
 */
export interface TypeResolveOpts extends TargetOpts {
  clear: boolean;
}

export function buildTypeResolveJs(opts: TypeResolveOpts): string {
  const optsJson = JSON.stringify(targetJson(opts));
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  ${DEEP_ACTIVE_ELEMENT_JS}
  ${FOCUS_REFUSAL_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  el.focus();
  const refused = focusRefusal(el);
  if (refused) return refused;
  ${opts.clear ? "if ('value' in el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }" : ''}
  return target.reresolved ? { ok: true, reresolved: true } : { ok: true };
})()`;
}

/**
 * Build the focus-resolution expression for `browser.press`'s optional
 * `selector`: resolves the selector across the deep search scope and
 * focuses it, reporting success so background.ts can follow up with the
 * CDP key event sequence (which — like `Input.insertText` — targets
 * whatever currently has focus at the browser level). Intentionally
 * separate from `buildTypeResolveJs`: press never clears a value, and
 * naming it distinctly keeps the press code path readable on its own.
 *
 * The return shape depends on the target. With `selector` it stays a
 * boolean (`true` focused, `false` not found — a malformed selector is
 * also `false`, as before). With `ref` it is an object, so the caller can
 * tell a stale ref from a missing selector without a second evaluation:
 * `{ ok: true, reresolved? }`, `{ ok: false, reason: 'ref-stale', ref,
 * doc_id }` or `{ ok: false, reason: 'observer-unavailable' }`.
 */
export type FocusResolveOpts = TargetOpts;

export function buildFocusJs(opts: FocusResolveOpts): string {
  const optsJson = JSON.stringify(targetJson(opts));
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  ${DEEP_ACTIVE_ELEMENT_JS}
  ${FOCUS_REFUSAL_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  const byRef = typeof opts.ref === 'string';
  if (!target.ok) return byRef ? target : false;
  target.el.focus();
  const refused = focusRefusal(target.el);
  if (refused) return refused;
  if (!byRef) return true;
  return target.reresolved ? { ok: true, reresolved: true } : { ok: true };
})()`;
}

/** What `browser.select` chooses an option by: exactly one of the three. */
export type SelectChoice =
  { by: 'value'; value: string } | { by: 'label'; label: string } | { by: 'index'; index: number };

export interface SelectOptionOpts extends TargetOpts {
  choice: SelectChoice;
  /** false: only check what would be chosen (nothing changes, no event);
   * true: check again, then choose it. */
  apply: boolean;
}

/**
 * Build the expression of `browser.select`: choose one
 * option of a native `<select>` the way a user's pick is observed by the
 * page. The target is resolved like click / type (`selector` or `ref`, the
 * same deep search); the option is the one whose `value` equals `value`,
 * whose label (its `label` attribute, or its text) equals `label` with
 * white space collapsed, or the one at `index`. With `apply` the select is
 * focused, its `selectedIndex` set, and `input` (bubbling, composed) then
 * `change` (bubbling) are dispatched, the order Chrome fires them for a
 * user's pick; when that option was already the selection nothing is set
 * or dispatched (`changed: false`). On a `multiple` select the option
 * becomes the only one selected, as a plain click in the list does. The
 * events are synthetic (`isTrusted: false`). Returns:
 *   { ok: true, value, label, index, hidden?, multiple?, reresolved?, changed?, before?, sensitive_field }
 *     (`hidden: true` when the select has no visible box: still set)
 *     (`changed` and `before`, the indices selected before anything was
 *     set, only with `apply`)
 *   { ok: false, reason: 'not-select', tag }
 *   { ok: false, reason: 'disabled', sensitive_field }   (`:disabled`, a
 *     disabling fieldset included)
 *   { ok: false, reason: 'inert' | 'outside-modal', sensitive_field }
 *     (inside an `inert` subtree; outside an open modal `<dialog>` or a
 *     rendered `[aria-modal=true]`, in its document or a parent one)
 *   { ok: false, reason: 'no-option', count, sensitive_field }
 *   { ok: false, reason: 'option-disabled', index, sensitive_field }
 *     (the option, or its optgroup, is disabled)
 *   or the target failure of `resolveTarget`, unchanged.
 * A refusal never carries page text: the tag, the option count and index.
 * `sensitive_field` is the select's `autocomplete` read against
 * `SENSITIVE_AUTOCOMPLETE_TOKENS`, the rule of `buildFocusedFieldJs`.
 */
export function buildSelectOptionJs(opts: SelectOptionOpts): string {
  const optsJson = JSON.stringify({ ...targetJson(opts), choice: opts.choice, apply: opts.apply });
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const sensitiveTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE_TOKENS)};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag !== 'select') return { ok: false, reason: 'not-select', tag: tag };
  let sensitive = false;
  const tokens = String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
  for (let i = 0; i < tokens.length; i++) {
    if (sensitiveTokens.indexOf(tokens[i]) !== -1) sensitive = true;
  }
  const isDisabled = (node) => {
    try {
      return node.matches(':disabled');
    } catch (e) {
      return node.disabled === true;
    }
  };
  if (isDisabled(el)) return { ok: false, reason: 'disabled', sensitive_field: sensitive };
  // What click and type would refuse is refused here too: an inert part of
  // the page, or anything outside an open modal (a <dialog> shown with
  // showModal(), or a rendered [aria-modal=true]). Checked in the select's
  // own document, then in each same-origin parent with its frame element.
  function inertAncestor(node) {
    let cur = node;
    let guard = 0;
    while (cur && guard < 1000) {
      guard++;
      if (cur.nodeType === 1 && cur.hasAttribute('inert')) return true;
      if (cur.parentNode) cur = cur.parentNode;
      else if (cur.host) cur = cur.host;
      else {
        let frame = null;
        try {
          frame = cur.defaultView ? cur.defaultView.frameElement : null;
        } catch (e) {
          frame = null;
        }
        cur = frame;
      }
    }
    return false;
  }
  function isOpenModal(node) {
    if (node.tagName === 'DIALOG') {
      try {
        return node.open === true && node.matches(':modal');
      } catch (e) {
        return false;
      }
    }
    return hasVisibleBox(node);
  }
  function outsideModal(node) {
    let inner = node;
    let guard = 0;
    while (inner && guard < 20) {
      guard++;
      const doc = inner.ownerDocument;
      if (!doc) return false;
      const modals = doc.querySelectorAll('dialog[open], [aria-modal="true"]');
      for (let i = 0; i < modals.length; i++) {
        if (isOpenModal(modals[i]) && !composedContains(modals[i], inner)) return true;
      }
      let frame = null;
      try {
        frame = doc.defaultView ? doc.defaultView.frameElement : null;
      } catch (e) {
        frame = null;
      }
      inner = frame;
    }
    return false;
  }
  if (inertAncestor(el)) return { ok: false, reason: 'inert', sensitive_field: sensitive };
  if (outsideModal(el)) return { ok: false, reason: 'outside-modal', sensitive_field: sensitive };
  const options = Array.prototype.slice.call(el.options);
  const collapse = (text) => String(text).replace(/\\s+/g, ' ').trim();
  const choice = opts.choice;
  let index = -1;
  if (choice.by === 'value') {
    index = options.findIndex((o) => o.value === choice.value);
  } else if (choice.by === 'label') {
    const wanted = collapse(choice.label);
    index = options.findIndex((o) => collapse(o.label) === wanted || collapse(o.text) === wanted);
  } else if (Number.isInteger(choice.index) && choice.index >= 0 && choice.index < options.length) {
    index = choice.index;
  }
  if (index < 0) {
    return { ok: false, reason: 'no-option', count: options.length, sensitive_field: sensitive };
  }
  const option = options[index];
  const group = option.parentElement;
  const groupDisabled =
    group && group.tagName === 'OPTGROUP' && (group.disabled === true || group.hasAttribute('disabled'));
  if (isDisabled(option) || groupDisabled) {
    return { ok: false, reason: 'option-disabled', index: index, sensitive_field: sensitive };
  }
  const result = { ok: true, value: option.value, label: option.label, index: index };
  // A hidden native select (a custom widget keeps one behind its own UI) is
  // set all the same; the result says so.
  if (!hasVisibleBox(el)) result.hidden = true;
  if (el.multiple) result.multiple = true;
  if (target.reresolved) result.reresolved = true;
  if (opts.apply) {
    const before = [];
    for (let i = 0; i < options.length; i++) if (options[i].selected) before.push(i);
    result.before = before;
    const changed = el.multiple
      ? !(option.selected && el.selectedOptions.length === 1)
      : el.selectedIndex !== index;
    try {
      el.focus();
    } catch (e) {}
    if (changed) {
      el.selectedIndex = index;
      const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      el.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
    }
    result.changed = changed;
  }
  result.sensitive_field = sensitive;
  return result;
})()`;
}

/**
 * Build the `browser.select` read-back:
 * evaluated after the apply and the settle wait, it reads what the select
 * holds once the page's handlers ran. Changes nothing, fires nothing.
 * Returns:
 *   { ok: true, held: [{ value, label, index }], multiple?, sensitive_field }
 *     (every selected option, in document order)
 *   { ok: false, reason: 'not-select', tag }
 *   or the target failure of `resolveTarget`, unchanged.
 * `sensitive_field` is read as `buildSelectOptionJs` reads it; the caller
 * never quotes `held` for a sensitive select.
 */
export function buildSelectHeldJs(opts: TargetOpts): string {
  const optsJson = JSON.stringify(targetJson(opts));
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const sensitiveTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE_TOKENS)};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag !== 'select') return { ok: false, reason: 'not-select', tag: tag };
  let sensitive = false;
  const tokens = String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
  for (let i = 0; i < tokens.length; i++) {
    if (sensitiveTokens.indexOf(tokens[i]) !== -1) sensitive = true;
  }
  const options = Array.prototype.slice.call(el.options);
  const held = [];
  for (let i = 0; i < options.length; i++) {
    if (options[i].selected) held.push({ value: options[i].value, label: options[i].label, index: i });
  }
  const result = { ok: true, held: held };
  if (el.multiple) result.multiple = true;
  result.sensitive_field = sensitive;
  return result;
})()`;
}

/** What `browser.scroll` does: exactly one of `to` (an
 * edge of the scroller, or an element to bring into view) and `by`. */
export interface ScrollOpts {
  to?: 'top' | 'bottom' | TargetOpts;
  /** Pixels from the current position; positive goes right / down. */
  by?: { x: number; y: number };
  /** The container that scrolls instead of the page. */
  within?: TargetOpts;
  /** false: only check the targets (nothing moves); true: check again,
   * then scroll. */
  apply: boolean;
}

/**
 * Build the expression of `browser.scroll`. The scroller
 * is the page (the top document's `scrollingElement`) or, with `within`, that
 * container (the `<html>` or `<body>` of a document counts as its page).
 * `within` and an element `to` are resolved like click's target (`selector`
 * or `ref`, the same deep search across open shadow roots and same-origin
 * iframes). `to: 'top'` / `'bottom'` sets the vertical position to 0 / its
 * end; `by` adds pixels to where it is; both clamped to the extent. An
 * element `to` without `within` is scrolled into view centred, frames first,
 * the way click brings its target into view; with `within` the container
 * alone is scrolled so the element sits in its middle. Scrolls are instant,
 * never smooth. Returns:
 *   { ok: true }   (without `apply`)
 *   { ok: true, x, y, max_x, max_y, moved, reresolved? }   (the scroller's
 *     position and extent after the scroll, in whole pixels; `moved`: the
 *     position changed or, for an element `to`, the element moved on screen)
 *   { ok: false, reason: 'not-scrollable', why: 'overflow', overflow }
 *     (`within`'s overflow is not auto / scroll / overlay on either axis)
 *   { ok: false, reason: 'not-scrollable', why: 'fits' }   (it could scroll,
 *     but its content fits in it)
 *   { ok: false, reason: 'no-box' }   (an element `to` that is not rendered)
 *   { ok: false, reason: 'not-inside' }   (an element `to` outside `within`)
 *   or the target failure of `resolveTarget` with `target: 'to' | 'within'`.
 * No page text is returned: positions, sizes and a CSS keyword.
 */
export function buildScrollJs(opts: ScrollOpts): string {
  const optsJson = JSON.stringify({
    edge: opts.to === 'top' || opts.to === 'bottom' ? opts.to : undefined,
    to: typeof opts.to === 'object' ? targetJson(opts.to) : undefined,
    by: opts.by,
    within: opts.within ? targetJson(opts.within) : undefined,
    apply: opts.apply,
  });
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  let reresolved = false;
  function resolveOne(which) {
    const found = resolveTarget(opts[which]);
    if (!found.ok) {
      found.target = which;
      return found;
    }
    if (found.reresolved) reresolved = true;
    return found;
  }
  function pageOf(doc) {
    return doc.scrollingElement || doc.documentElement;
  }
  let box = null;
  let scroller = pageOf(document);
  let pageBox = true;
  if (opts.within) {
    const found = resolveOne('within');
    if (!found.ok) return found;
    box = found.el;
    const doc = box.ownerDocument || document;
    pageBox = box === pageOf(doc) || box === doc.documentElement || box === doc.body;
    scroller = pageBox ? pageOf(doc) : box;
  }
  let el = null;
  if (opts.to) {
    const found = resolveOne('to');
    if (!found.ok) return found;
    el = found.el;
  }
  function extentOf(s) {
    return {
      x: Math.round(s.scrollLeft || 0),
      y: Math.round(s.scrollTop || 0),
      max_x: Math.max(0, Math.round((s.scrollWidth || 0) - (s.clientWidth || 0))),
      max_y: Math.max(0, Math.round((s.scrollHeight || 0) - (s.clientHeight || 0))),
    };
  }
  if (box && !pageBox) {
    const view = (box.ownerDocument && box.ownerDocument.defaultView) || window;
    const style = view.getComputedStyle(box);
    const scrolls = (value) => value === 'auto' || value === 'scroll' || value === 'overlay';
    const overflowX = scrolls(style.overflowX);
    const overflowY = scrolls(style.overflowY);
    if (!overflowX && !overflowY) {
      return { ok: false, reason: 'not-scrollable', why: 'overflow', overflow: style.overflowY };
    }
    const room = extentOf(box);
    if (!((overflowX && room.max_x > 0) || (overflowY && room.max_y > 0))) {
      return { ok: false, reason: 'not-scrollable', why: 'fits' };
    }
  }
  if (el) {
    if (!hasVisibleBox(el)) return { ok: false, reason: 'no-box' };
    if (box && !pageBox && !composedContains(box, el)) return { ok: false, reason: 'not-inside' };
  }
  if (!opts.apply) return { ok: true };
  const before = extentOf(scroller);
  function moveTo(left, top) {
    const l = Math.max(0, Math.min(left, before.max_x));
    const t = Math.max(0, Math.min(top, before.max_y));
    if (typeof scroller.scrollTo === 'function') {
      try {
        scroller.scrollTo({ left: l, top: t, behavior: 'instant' });
        return;
      } catch (e) {}
    }
    scroller.scrollLeft = l;
    scroller.scrollTop = t;
  }
  let elMoved = false;
  if (opts.edge === 'top') moveTo(before.x, 0);
  else if (opts.edge === 'bottom') moveTo(before.x, before.max_y);
  else if (opts.by) moveTo(before.x + opts.by.x, before.y + opts.by.y);
  else if (el && box && !pageBox) {
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const left = before.x + (r.left - b.left - (box.clientLeft || 0)) - ((box.clientWidth || 0) - r.width) / 2;
    const top = before.y + (r.top - b.top - (box.clientTop || 0)) - ((box.clientHeight || 0) - r.height) / 2;
    moveTo(Math.round(left), Math.round(top));
  } else if (el) {
    const start = el.getBoundingClientRect();
    const jump = { block: 'center', inline: 'center', behavior: 'instant' };
    const chain = frameElementChain(el);
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].scrollIntoView) chain[i].scrollIntoView(jump);
    }
    if (el.scrollIntoView) el.scrollIntoView(jump);
    const end = el.getBoundingClientRect();
    elMoved = start.top !== end.top || start.left !== end.left;
  }
  const after = extentOf(scroller);
  const result = {
    ok: true,
    x: after.x,
    y: after.y,
    max_x: after.max_x,
    max_y: after.max_y,
    moved: elMoved || after.x !== before.x || after.y !== before.y,
  };
  if (reresolved) result.reresolved = true;
  return result;
})()`;
}

/**
 * The innermost focused element, as a JS source fragment defining
 * `deepActiveElement()`: it descends through `document.activeElement` past
 * open shadow roots and same-origin iframes, where the browser keeps focus
 * one level at a time (a shadow host or an `<iframe>` being "active" is not
 * the element that receives `Input.insertText` or a key event). Closed shadow
 * roots and cross-origin iframes stop the walk at their host, the same scope
 * limit as `deepQueryFirst`. Shared by `buildStateJs` and
 * `buildFocusedFieldJs`.
 */
export const DEEP_ACTIVE_ELEMENT_JS = `
  function deepActiveElement() {
    let el = document.activeElement;
    let guard = 0;
    while (el && guard < 20) {
      guard++;
      if (el.shadowRoot && el.shadowRoot.activeElement) {
        el = el.shadowRoot.activeElement;
        continue;
      }
      if (el.tagName === 'IFRAME') {
        let innerDoc = null;
        try {
          innerDoc = el.contentDocument;
        } catch (_) {
          innerDoc = null;
        }
        if (innerDoc && innerDoc.activeElement && innerDoc.activeElement !== innerDoc.body) {
          el = innerDoc.activeElement;
          continue;
        }
      }
      break;
    }
    return el;
  }
`;

/**
 * `focusRefusal(el)`, as a JS source fragment, run right after `el.focus()`
 * by `buildTypeResolveJs` and `buildFocusJs`: `Input.insertText` and key
 * events go to the deep active element, so when the element asked for did
 * not take focus the text or key would land in whatever had focus before.
 * Returns null when focus is where it should be: the element itself, an
 * element inside it (a shadow root that delegates focus, a wrapper that
 * moves focus inward), the control of a `<label>`, or the editing host that
 * contains it. Otherwise `{ ok: false, reason: 'not-focused', why }`, `why`
 * naming the likely cause. Needs `DEEP_QUERY_JS` and `DEEP_ACTIVE_ELEMENT_JS`.
 */
export const FOCUS_REFUSAL_JS = `
  function focusRefusal(el) {
    const active = deepActiveElement();
    if (active) {
      if (active === el || composedContains(el, active)) return null;
      if (el.control && active === el.control) return null;
      if (active.isContentEditable === true && composedContains(active, el)) return null;
    }
    let why = 'it is not focusable';
    if (el.disabled === true) why = 'it is disabled';
    else if (!hasVisibleBox(el)) why = 'it has no visible box';
    return { ok: false, reason: 'not-focused', why: why };
  }
`;

/**
 * The `autocomplete` tokens that mark a field sensitive. Only what the
 * page itself declares counts — never a guess from a name, id, label or
 * selector — so an unmarked field is reported as not sensitive.
 */
export const SENSITIVE_AUTOCOMPLETE_TOKENS: readonly string[] = [
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
];

/**
 * The user's hide-password-values setting, on by default, hides password
 * values from `snapshot` and `find`. Added as
 * `values_hidden` to every snapshot and find result built with the setting
 * on, so the agent knows a field showing `value_hidden` is not broken.
 * Absent when the setting is off.
 */
export const PASSWORD_VALUES_HIDDEN_NOTE =
  'The user\'s setting hide-password-values is on: a filled password field shows value_hidden ("filled, N characters") instead of its value, and find neither matches nor quotes that value. The field works as usual; ask the user if you need the value.';

/**
 * In-page helpers of the hide-password-values setting, injected into
 * `buildSnapshotJs` / `buildFindJs` only when it is on (so with it off
 * nothing runs and nothing is written to the page):
 *   - `isSensitiveField(el)`: the same rule as `buildFocusedFieldJs` (an
 *     `<input type="password">`, or an `autocomplete` token of
 *     `SENSITIVE_AUTOCOMPLETE_TOKENS`), plus a field seen as a password by
 *     an earlier call with the setting on and since turned into a text
 *     field (a "show password" button). Those are remembered in a WeakSet
 *     on the page's window, which holds nothing else;
 *   - `filledLength(value)`: `filled, N characters`, N counting characters
 *     (code points), never the text.
 */
export const SENSITIVE_FIELD_JS = `
  const sensitiveFieldTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE_TOKENS)};
  const passwordFieldsSeen = (() => {
    const key = '__browserLinkPasswordFields';
    try {
      if (!(window[key] instanceof WeakSet)) {
        Object.defineProperty(window, key, { value: new WeakSet(), configurable: true });
      }
      return window[key];
    } catch (_) {
      return new WeakSet();
    }
  })();
  function isSensitiveField(el) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') {
      passwordFieldsSeen.add(el);
      return true;
    }
    if (passwordFieldsSeen.has(el)) return true;
    const attr = el.getAttribute ? el.getAttribute('autocomplete') : '';
    const tokens = String(attr || '').toLowerCase().split(/\\s+/);
    for (let i = 0; i < tokens.length; i++) {
      if (sensitiveFieldTokens.indexOf(tokens[i]) !== -1) return true;
    }
    return false;
  }
  function filledLength(value) {
    const n = Array.from(String(value)).length;
    return 'filled, ' + n + (n === 1 ? ' character' : ' characters');
  }
`;

/** Wrap a snapshot / find expression so its result carries `values_hidden`. */
function withValuesHiddenNoteJs(expression: string): string {
  return `
(() => {
  const result = ${expression.trim()};
  if (result && typeof result === 'object') {
    result.values_hidden = ${JSON.stringify(PASSWORD_VALUES_HIDDEN_NOTE)};
  }
  return result;
})()`;
}

/**
 * `result` with `values_hidden` added, when `hidden` and `result` is a plain
 * object; otherwise `result` unchanged. For the answers a flow builds itself
 * (`browser.flow`), whose find steps and recovery snapshot already carry
 * their own note.
 */
export function withValuesHiddenNote<T>(result: T, hidden: boolean): T {
  if (!hidden || typeof result !== 'object' || result === null || Array.isArray(result)) {
    return result;
  }
  return { ...result, values_hidden: PASSWORD_VALUES_HIDDEN_NOTE };
}

/** What `buildFocusedFieldJs` evaluates to. */
export interface FocusedField {
  sensitive_field: boolean;
}

/**
 * Build the focused-field probe `browser.type` / `browser.press` evaluate
 * AFTER focusing their target and BEFORE dispatching input: the text and key
 * events go to the focused element, so that is the field the call acts on —
 * whether it was focused by `selector`, by `ref`, or (press, or a flow `type`
 * step with no target) left focused by the page. Evaluates to
 * `{ sensitive_field: true }` when that element is an
 * `<input type="password">` or its `autocomplete` attribute holds one of
 * `SENSITIVE_AUTOCOMPLETE_TOKENS` (case-insensitive, among any other
 * tokens), `{ sensitive_field: false }` otherwise, including when nothing
 * is focused. Never throws: a probe that cannot read the page says false.
 */
export function buildFocusedFieldJs(): string {
  const tokensJson = JSON.stringify(SENSITIVE_AUTOCOMPLETE_TOKENS);
  return `
(() => {
  ${DEEP_ACTIVE_ELEMENT_JS}
  const sensitiveTokens = ${tokensJson};
  try {
    const el = deepActiveElement();
    if (!el || !el.tagName) return { sensitive_field: false };
    if (el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password') {
      return { sensitive_field: true };
    }
    const tokens = String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    for (let i = 0; i < tokens.length; i++) {
      if (sensitiveTokens.indexOf(tokens[i]) !== -1) return { sensitive_field: true };
    }
    return { sensitive_field: false };
  } catch (_) {
    return { sensitive_field: false };
  }
})()`;
}

/** True when an evaluation answered with the `FocusedField` shape. Anything
 * else (a failed probe, an older page script) means the executor reports no
 * field type, and the trail stores the row as it always has. */
export function isFocusedField(value: unknown): value is FocusedField {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { sensitive_field?: unknown }).sensitive_field === 'boolean'
  );
}

/**
 * The failure a `type` / `press` returns once its focused-field probe has
 * run: the same error text, plus `sensitive_field: true` when the probe
 * found the field sensitive, so the trail does not store the input of a
 * call that failed after acting on it. A plain field, or a probe that
 * answered nothing usable, gives the plain failure.
 */
export function actionFailure(
  error: string,
  field: unknown,
): { ok: false; error: string; sensitive_field?: true } {
  return isFocusedField(field) && field.sensitive_field
    ? { ok: false, error, sensitive_field: true }
    : { ok: false, error };
}

/**
 * Build the `wait_for` selector probe: one poll tick of `browser.wait_for`
 * in selector mode, evaluating to a boolean. The element is resolved with
 * `deepQueryFirst` — the same deep search scope `find` / `click` / `type`
 * use (open Shadow DOM roots and same-origin iframes) — so an element `find`
 * reports can also be waited for.
 *
 * Visibility keeps the probe `wait_for` always used — computed `display` /
 * `visibility` / `opacity` plus a non-empty box — rather than `isVisible`,
 * whose `offsetParent` test reports `<body>` as hidden and accepts
 * zero-size elements; light-DOM results stay what they were. A missing
 * element is `hidden` and `detached`. A malformed selector throws (checked
 * once against `document`, before the deep search swallows the error per
 * root), so the caller's poll counts it as "not matched" for every
 * condition, as before.
 *
 * `target` is a selector string (the source built for it is unchanged) or
 * `{ ref }`. A ref resolves through the page observer on
 * every tick, re-resolving a replaced node by its semantic key; a stale ref
 * counts as a MISSING element for `detached` and `hidden` (true), so waiting
 * for a row to disappear by its ref works. For `visible` and `attached` it
 * answers `{ ok: false, reason: 'ref-stale', ref, doc_id, doc_changed }`:
 * `doc_changed` true means the ref belongs to another document (it can never
 * come back, the caller fails at once); false means the node is only gone and
 * may be re-rendered (the caller keeps polling and, at the timeout, says the
 * element is gone). Without the observer a ref can never resolve, so the probe answers
 * `{ ok: false, reason: 'observer-unavailable' }` instead of a boolean and
 * the caller fails the wait rather than reporting a misleading match.
 */
export type WaitForSelectorCondition = 'visible' | 'hidden' | 'attached' | 'detached';

export function buildWaitForSelectorJs(
  target: string | { ref: string },
  condition: WaitForSelectorCondition,
): string {
  if (typeof target !== 'string') {
    const refOptsJson = JSON.stringify({ ref: target.ref, condition });
    return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${refOptsJson};
  const target = resolveTarget(opts);
  if (!target.ok && target.reason === 'observer-unavailable') return target;
  if (!target.ok && (opts.condition === 'visible' || opts.condition === 'attached')) {
    // A gone ref can never be visible or attached as it stands: answer the
    // failure (not false) so the caller says so instead of a bare timeout.
    // doc_changed: the ref belongs to another document (its prefix is not the
    // current observer's), which can never come back; false: the node is
    // only detached and may be re-rendered, so the caller keeps polling.
    target.doc_changed = !(
      pageObserver &&
      typeof pageObserver.doc_id === 'string' &&
      opts.ref.startsWith(pageObserver.doc_id.slice(0, 6) + ':e')
    );
    return target;
  }
  const el = target.ok ? target.el : null;
  ${WAIT_FOR_CONDITION_JS}
})()`;
  }
  const selector = target;
  const optsJson = JSON.stringify({ selector, condition });
  return `
(() => {
  ${DEEP_QUERY_JS}
  const opts = ${optsJson};
  document.querySelector(opts.selector);
  const el = deepQueryFirst(opts.selector);
  ${WAIT_FOR_CONDITION_JS}
})()`;
}

/** The condition check shared by both `wait_for` probe targets; `el` is
 * the resolved element or `null`. */
const WAIT_FOR_CONDITION_JS = `if (opts.condition === 'attached') return Boolean(el);
  if (opts.condition === 'detached') return !el;
  const wantHidden = opts.condition === 'hidden';
  if (!el) return wantHidden;
  const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
  const s = view.getComputedStyle(el);
  if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return wantHidden;
  const r = el.getBoundingClientRect();
  const shown = r.width > 0 && r.height > 0;
  return wantHidden ? !shown : shown;`;

/**
 * Build the element-rect probe for `browser.screenshot`'s element mode.
 * Resolves the selector with the same deep search scope as click/find,
 * scrolls it into view (frames first), and returns its border-box rect in
 * TOP-document page coordinates (viewport rect + accumulated iframe content
 * origins + top-window scroll) — the space `Page.captureScreenshot`'s
 * `clip` expects. Returns:
 *   { ok: true, x, y, width, height, reresolved? }
 *   { ok: false, reason: 'invalid-selector', error }
 *   { ok: false, reason: 'not-found' }
 *   { ok: false, reason: 'ref-stale', ref, doc_id }
 *   { ok: false, reason: 'observer-unavailable' }
 *
 * The target is `selector` or `ref`, as for `buildClickResolveJs`.
 */
export type ElementRectOpts = TargetOpts;

export function buildElementRectJs(opts: ElementRectOpts): string {
  const optsJson = JSON.stringify(targetJson(opts));
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${PAGE_OBSERVER_JS}
  ${RESOLVE_TARGET_JS}
  const opts = ${optsJson};
  const target = resolveTarget(opts);
  if (!target.ok) return target;
  const el = target.el;
  const chain = frameElementChain(el);
  // behavior 'instant' overrides CSS scroll-behavior: smooth, which would
  // leave the rect below stale while the scroll is still animating.
  const jump = { block: 'center', inline: 'center', behavior: 'instant' };
  for (const fe of chain) {
    if (fe.scrollIntoView) fe.scrollIntoView(jump);
  }
  if (el.scrollIntoView) el.scrollIntoView(jump);
  const rect = el.getBoundingClientRect();
  let offsetX = 0;
  let offsetY = 0;
  for (const fe of chain) {
    const fr = fe.getBoundingClientRect();
    const origin = frameViewportOriginOffset(fe);
    offsetX += fr.left + origin.x;
    offsetY += fr.top + origin.y;
  }
  let scrollX = 0;
  let scrollY = 0;
  try {
    const top = window.top || window;
    scrollX = top.scrollX || 0;
    scrollY = top.scrollY || 0;
  } catch (_) {}
  const result = {
    ok: true,
    x: offsetX + rect.left + scrollX,
    y: offsetY + rect.top + scrollY,
    width: rect.width,
    height: rect.height,
  };
  if (target.reresolved) result.reresolved = true;
  return result;
})()`;
}

/**
 * Build the drag endpoint-resolution probe for `browser.drag`. Resolves
 * `from_selector`/`to_selector` across the SAME deep search scope
 * `snapshot`/`find`/`click`/`type` use (`deepQueryFirst` — open Shadow DOM
 * roots and same-origin iframes, nested arbitrarily), so an endpoint that
 * lives inside a web component or an iframe no longer fails with
 * `not_found` the way a plain `document.querySelector` did before v0.20.0.
 *
 * Coordinates for a selector-based endpoint use `viewportCenterOf` — the
 * exact same first-client-rect + accumulated-iframe-offset mapping
 * `buildClickResolveJs` uses — so a drag endpoint inside a styled iframe
 * lands on the correct TOP-LEVEL point CDP `Input.dispatchMouseEvent`
 * expects, not the endpoint's own local-document coordinates.
 *
 * `in_viewport` is derived from the same mapped center point plus the
 * element's own (unscaled) width/height from `clickRectOf`, reproducing
 * the pre-v0.20.0 "does any part of the rect intersect the viewport"
 * check — now evaluated in top-level space so it stays correct for
 * iframe-hosted endpoints too.
 *
 * A coordinate-based endpoint (`from_x`/`from_y` or `to_x`/`to_y`) is
 * untouched by any of this — those are already top-level viewport
 * coordinates supplied by the caller, exactly as before.
 *
 * Deliberately scoped to ENDPOINT RESOLUTION only. The interpolated drag
 * gesture itself (wiggle distance, HTML5 intercept handshake, per-step
 * timing) lives entirely in background.ts, downstream of this probe's
 * `{ from, to, draggable }` result, and is untouched here.
 */
export interface DragProbeOpts {
  from_selector?: string;
  to_selector?: string;
  from_x?: number;
  from_y?: number;
  to_x?: number;
  to_y?: number;
}

export function buildDragProbeJs(opts: DragProbeOpts): string {
  const optsJson = JSON.stringify({
    from_selector: opts.from_selector,
    to_selector: opts.to_selector,
    from_x: opts.from_x,
    from_y: opts.from_y,
    to_x: opts.to_x,
    to_y: opts.to_y,
  });
  return `
(() => {
  ${DEEP_QUERY_JS}
  const P = ${optsJson};
  function scrollAndProbe(sel) {
    const el = deepQueryFirst(sel);
    if (!el) return { err: 'not_found' };
    // An endpoint with no visible box would be dragged
    // at (0,0) plus its frame offsets; refuse it, nothing scrolled.
    if (!hasVisibleBox(el)) return { err: 'no_box' };
    const chain = frameElementChain(el);
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].scrollIntoView) {
        chain[i].scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
    }
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    // The click resolver's last guard, checked after the scroll: an empty rect
    // whose point is exactly the top viewport origin is no real box either.
    if (isEmptyRectAtOrigin(el, viewportCenterOf(el))) return { err: 'no_box' };
    return {
      draggable:
        el.tagName === 'IMG' ||
        (el.tagName === 'A' && !!el.href) ||
        el.draggable === true,
    };
  }
  function readCenter(sel) {
    const el = deepQueryFirst(sel);
    if (!el) return null;
    const center = viewportCenterOf(el);
    const rect = clickRectOf(el);
    const halfW = rect.width / 2;
    const halfH = rect.height / 2;
    const top = center.y - halfH;
    const left = center.x - halfW;
    const bottom = center.y + halfH;
    const right = center.x + halfW;
    return {
      x: center.x,
      y: center.y,
      in_viewport: bottom > 0 && right > 0 && top < innerHeight && left < innerWidth,
    };
  }
  function endpointError(name, sel, err, direction) {
    if (err === 'no_box') {
      return name + ' ' + sel + ' has no visible box (not rendered or visibility-hidden), ' +
        'so there is no point to drag ' + direction + ': make it visible first';
    }
    return name + ' not found: ' + sel;
  }
  let fromHint = null;
  if (P.from_selector) {
    fromHint = scrollAndProbe(P.from_selector);
    if (fromHint.err) return { err: endpointError('from_selector', P.from_selector, fromHint.err, 'from') };
  }
  if (P.to_selector) {
    const t = scrollAndProbe(P.to_selector);
    if (t.err) return { err: endpointError('to_selector', P.to_selector, t.err, 'to') };
  }
  const from = P.from_selector
    ? readCenter(P.from_selector)
    : { x: P.from_x, y: P.from_y, in_viewport: true };
  const to = P.to_selector
    ? readCenter(P.to_selector)
    : { x: P.to_x, y: P.to_y, in_viewport: true };
  if (!from) return { err: 'from element disappeared between probes' };
  if (!to) return { err: 'to element disappeared between probes' };
  return { from: from, to: to, draggable: fromHint ? fromHint.draggable : false };
})()
`;
}

/**
 * Build the settle-await expression shared by `browser.click`, `.type` and
 * `.press`. Called AFTER the action's CDP input events have been
 * dispatched: installs one `MutationObserver` (subtree, childList,
 * attributes, characterData) on `document`, its shadow roots and every
 * same-origin iframe document, including those that appear during the wait,
 * and resolves once no mutation has
 * landed for `settle_ms` consecutive milliseconds, or once `settle_timeout_ms`
 * total has elapsed — whichever comes first. Returned as a Promise so
 * background.ts's `evaluateInTab` (CDP `Runtime.evaluate` with
 * `awaitPromise: true`) waits for it naturally.
 *
 * Shadow roots: in a document whose page observer is
 * current (version >= `SETTLE_OBSERVER_MIN_VERSION`, full coverage), the
 * roots come from it (`liveRoots`, open and closed), roots it observes during
 * the wait arrive through `onRoot`, and only iframes are looked for inside
 * each root. Without one (absent, older, or partial coverage) settle scans
 * for open roots itself and patches nothing, so it cannot see closed roots
 * or roots attached during the wait to elements already in the page: the
 * result then carries `unobserved.shadow_roots: 'open-only'`. A closed root
 * attached before the observer was installed, or created by the parser
 * (`shadowrootmode="closed"`), cannot be known at all and is not reported.
 *
 * Baseline `url`/`activeElement` are captured at the TOP of this
 * expression — i.e. right after the action's own focus/navigation side
 * effects have already landed (dispatch already happened by the time this
 * runs), so `focus_moved`/`url_changed` report drift that happened DURING
 * the settle window, not the action's own expected effect.
 *
 * The result omits `url_changed` / `focus_moved` when they did not change
 * — token-lean by construction, no post-filtering needed. Also absent on
 * the common path: `frame_mutation_count` (the part of `mutation_count` seen
 * inside frame documents, for the host to add to the observer's count),
 * present only when it is not 0, and `unobserved: { cross_origin_frames?,
 * shadow_roots?, hint }`, present only when part of the page was not watched.
 */
export interface SettleOpts {
  /** Quiet-period length in ms. Caller is expected to have already
   * clamped this to (0, 2000] — 0 means "don't call this builder at all". */
  settle_ms: number;
  /** Overall cap in ms. Caller is expected to have already clamped this
   * to [0, 10000]. */
  settle_timeout_ms: number;
}

/** The first page observer version that gives settle its roots
 * (`liveRoots`, `shadowRootOf`, `onRoot`). */
export const SETTLE_OBSERVER_MIN_VERSION = 5;

export function buildSettleJs(opts: SettleOpts): string {
  const optsJson = JSON.stringify({
    settleMs: Math.max(0, opts.settle_ms),
    timeoutMs: Math.max(0, opts.settle_timeout_ms),
    key: OBSERVER_GLOBAL,
    minVersion: SETTLE_OBSERVER_MIN_VERSION,
    framesHint: UNOBSERVED_FRAMES_HINT,
    shadowHint: UNOBSERVED_SHADOW_HINT,
  });
  return `
(() => {
  const opts = ${optsJson};
  const startUrl = location.href;
  const startActiveEl = document.activeElement;
  const state = { mutationCount: 0, frameMutationCount: 0, lastMutationAt: Date.now() };
  let done = false;
  let openOnly = false;
  const watched = new Set();
  const frames = new Set();
  const observers = new Map();
  const stops = [];
  const observer = new MutationObserver((mutations) => {
    state.mutationCount += mutations.length;
    state.lastMutationAt = Date.now();
    for (const m of mutations) {
      const owner = m.target.nodeType === 9 ? m.target : m.target.ownerDocument;
      if (owner !== document) state.frameMutationCount++;
      if (m.type !== 'childList') continue;
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) discover(n);
      }
    }
  });
  // The page observer of a document when it can give settle its roots, else
  // null; settle then scans for open roots itself and says so.
  function observerOf(doc) {
    if (observers.has(doc)) return observers.get(doc);
    let g = null;
    try { g = doc.defaultView ? doc.defaultView[opts.key] : null; } catch (e) { g = null; }
    const usable = !!g && !g.dead && typeof g.version === 'number' && g.version >= opts.minVersion &&
      g.coverage === 'full' && typeof g.liveRoots === 'function' &&
      typeof g.shadowRootOf === 'function' && typeof g.onRoot === 'function';
    if (!usable) {
      g = null;
      openOnly = true;
    }
    observers.set(doc, g);
    return g;
  }
  function frameDoc(frame) {
    try { return frame.contentDocument || null; } catch (e) { return null; }
  }
  // Watch every root reachable from start (a document, a shadow root, or an
  // added element), iteratively and each root once. With the observer, a
  // document's roots come from it and only iframes are looked for inside a
  // root; without it, every element is checked for an open root.
  function discover(start) {
    const queue = [start];
    for (let i = 0; i < queue.length; i++) {
      const scope = queue[i];
      const isRoot = scope.nodeType === 9 || scope.nodeType === 11;
      if (isRoot) {
        if (watched.has(scope)) continue;
        watched.add(scope);
        try {
          observer.observe(scope, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (e) {}
      }
      const g = observerOf(scope.nodeType === 9 ? scope : scope.ownerDocument);
      if (scope.nodeType === 9 && g) {
        try {
          for (const r of g.liveRoots()) queue.push(r);
          stops.push(g.onRoot((r) => {
            if (!done) {
              try { discover(r); } catch (e) {}
            }
          }));
        } catch (e) {}
      }
      let els;
      try { els = scope.querySelectorAll(isRoot && g ? 'iframe' : '*'); } catch (e) { continue; }
      if (!isRoot) els = [scope].concat(Array.from(els));
      for (const el of els) {
        if (!(isRoot && g)) {
          let sr = el.shadowRoot;
          if (!sr && g) {
            try { sr = g.shadowRootOf(el); } catch (e) { sr = null; }
          }
          if (sr) queue.push(sr);
        }
        if (el.tagName === 'IFRAME') {
          frames.add(el);
          const doc = frameDoc(el);
          if (doc) queue.push(doc);
        }
      }
    }
  }
  // A frame that loaded a new document since it was seen: watch the new one.
  function refreshFrames() {
    for (const frame of frames) {
      const doc = frameDoc(frame);
      if (doc && !watched.has(doc)) discover(doc);
    }
  }
  // Frames in the page now whose document cannot be read: cross-origin (or
  // sandboxed without same-origin). A frame counts while it is connected to
  // the top document or to a frame document reachable from it.
  function crossOriginFrames() {
    if (frames.size === 0) return 0;
    const live = new Set([document]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const frame of frames) {
        if (!frame.isConnected || !live.has(frame.ownerDocument)) continue;
        const doc = frameDoc(frame);
        if (doc && !live.has(doc)) {
          live.add(doc);
          grew = true;
        }
      }
    }
    let count = 0;
    for (const frame of frames) {
      if (frame.isConnected && live.has(frame.ownerDocument) && !frameDoc(frame)) count++;
    }
    return count;
  }
  discover(document);
  const start = Date.now();
  return new Promise((resolve) => {
    function finish(settled) {
      done = true;
      observer.disconnect();
      for (const stop of stops) {
        try { stop(); } catch (e) {}
      }
      const result = {
        settled: settled,
        duration_ms: Date.now() - start,
        mutation_count: state.mutationCount,
      };
      if (state.frameMutationCount > 0) result.frame_mutation_count = state.frameMutationCount;
      const unobserved = {};
      const hints = [];
      const hidden = crossOriginFrames();
      if (hidden > 0) {
        unobserved.cross_origin_frames = hidden;
        hints.push(opts.framesHint);
      }
      if (openOnly) {
        unobserved.shadow_roots = 'open-only';
        hints.push(opts.shadowHint);
      }
      if (hints.length > 0) {
        unobserved.hint = hints.join(' ');
        result.unobserved = unobserved;
      }
      if (location.href !== startUrl) result.url_changed = location.href;
      if (document.activeElement !== startActiveEl) result.focus_moved = true;
      resolve(result);
    }
    if (opts.settleMs <= 0) {
      finish(true);
      return;
    }
    (function check() {
      refreshFrames();
      const now = Date.now();
      const quietFor = now - state.lastMutationAt;
      if (quietFor >= opts.settleMs) {
        finish(true);
        return;
      }
      if (now - start >= opts.timeoutMs) {
        finish(false);
        return;
      }
      setTimeout(check, Math.min(opts.settleMs - quietFor, 50));
    })();
  });
})()`;
}

export interface ExpectProbeOpts {
  selector_appears?: string;
  selector_disappears?: string;
  text_appears?: string;
}

/**
 * Build the `expect` probe: ONE cheap in-page sample of everything an
 * action's `expect` may ask about, polled by `verifyExpect` (expect.ts)
 * until its conditions hold or its window closes. Returns
 * `{ url, selector_appears?, selector_disappears?, text_appears?,
 * invalid_selector? }` — only the keys that were requested are present.
 *
 * - `selector_appears` / `selector_disappears` resolve through
 *   `deepQueryAll` (open Shadow DOM + same-origin iframes, like click and
 *   find) and count only VISIBLE matches (`isVisible`, the same notion
 *   find/snapshot use). "Disappears" holds when no visible match remains.
 * - `text_appears` is a case-insensitive, whitespace-collapsed substring
 *   test over the rendered text of the document, every open shadow root
 *   and every same-origin iframe.
 * - A selector the parser rejects is reported as `invalid_selector`
 *   (naming the condition) instead of silently reading as "absent" —
 *   which would make `selector_disappears` trivially, wrongly true.
 */
export function buildExpectProbeJs(opts: ExpectProbeOpts): string {
  const optsJson = JSON.stringify({
    selectorAppears: opts.selector_appears,
    selectorDisappears: opts.selector_disappears,
    textAppears: opts.text_appears,
  });
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${DOM_HELPERS_JS}
  const opts = ${optsJson};
  const out = { url: location.href };
  function selectorIsValid(sel) {
    try {
      document.querySelector(sel);
      return true;
    } catch (_) {
      return false;
    }
  }
  function normalized(s) {
    return String(s).replace(/\\s+/g, ' ').trim().toLowerCase();
  }
  function ownText(node) {
    const t = node.innerText;
    return typeof t === 'string' ? t : node.textContent || '';
  }
  function elementText(el) {
    const tag = el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') return '';
    if (!isVisible(el)) return '';
    return ownText(el);
  }
  function rootText(root) {
    if (root.nodeType === 9) {
      let frame = null;
      try {
        frame = root.defaultView && root.defaultView.frameElement;
      } catch (_) {}
      if (frame && !isVisible(frame)) return '';
      return root.body ? ownText(root.body) : '';
    }
    if (root.host && !isVisible(root.host)) return '';
    const kids = root.children || [];
    const parts = [];
    for (let j = 0; j < kids.length; j++) parts.push(elementText(kids[j]));
    return parts.join(' ');
  }
  function renderedText() {
    const roots = collectSearchRoots(document);
    const parts = [];
    for (let i = 0; i < roots.length; i++) parts.push(rootText(roots[i]));
    return normalized(parts.join(' '));
  }
  // One deep query per selector: whether a visible element matches, and
  // whether any does at all (a failure's selector_state tells the two apart).
  function matchesOf(sel) {
    const all = deepQueryAll(sel);
    return { visible: all.some(isVisible), attached: all.length > 0 };
  }
  if (opts.selectorAppears !== undefined) {
    if (selectorIsValid(opts.selectorAppears)) {
      const m = matchesOf(opts.selectorAppears);
      out.selector_appears = m.visible;
      out.selector_appears_attached = m.attached;
    } else out.invalid_selector = 'selector_appears';
  }
  if (opts.selectorDisappears !== undefined) {
    if (selectorIsValid(opts.selectorDisappears)) {
      const m = matchesOf(opts.selectorDisappears);
      out.selector_disappears = !m.visible;
      out.selector_disappears_attached = m.attached;
    } else out.invalid_selector = 'selector_disappears';
  }
  if (opts.textAppears !== undefined) {
    out.text_appears = renderedText().indexOf(normalized(opts.textAppears)) !== -1;
  }
  return out;
})()
`;
}

/**
 * Build the `browser.state` expression: a compact orientation snapshot —
 * current url/title, the deep-resolved focused element, visible dialog-role
 * elements, scroll position, and viewport size. Cheaper than a full
 * `browser.snapshot` when the agent only needs "where am I right now".
 *
 * `focused` descends through `document.activeElement` past shadow-root and
 * same-origin-iframe boundaries to the real innermost focused element (a
 * shadow host or an <iframe> being "active" at one level is not the actual
 * focus target the agent cares about). Its `selector` goes through the same
 * `genSelectorInfo` uniqueness check `snapshot`/`find` use, so it carries
 * `ambiguous: true` under the same structurally-identical-twins condition.
 *
 * `dialogs` matches visible `[role=dialog]`, `[role=alertdialog]` and open
 * `<dialog>` elements found via the same deep walk, with a best-effort
 * `label` resolved from aria-label / aria-labelledby / the first heading
 * inside the dialog.
 *
 * Every optional field is omitted when there is nothing to report: no
 * `focused` beyond `<body>`, no `dialogs` when none are open, and no
 * `scroll` when the page is at its default (0,0) position — token-lean by
 * construction, matching the omit-falsy convention the other builders use.
 *
 * With the page observer installed (see `PAGE_OBSERVER_JS`), `focused`
 * carries `ref` right after `selector` and the result carries `doc_id`.
 */
export function buildStateJs(): string {
  return `
(() => {
  ${DEEP_QUERY_JS}
  ${DOM_HELPERS_JS}
  ${PAGE_OBSERVER_JS}
  ${DEEP_ACTIVE_ELEMENT_JS}
  function dialogLabel(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const ids = labelledby.split(/\\s+/);
      const parts = [];
      for (let i = 0; i < ids.length; i++) {
        if (!ids[i]) continue;
        const target = deepQueryFirst('#' + CSS.escape(ids[i]));
        if (target) {
          const t = shortText(target);
          if (t) parts.push(t);
        }
      }
      const joined = parts.join(' ').trim();
      if (joined) return joined;
    }
    const heading = deepQueryFirst('h1, h2, h3', el);
    if (heading) {
      const t = shortText(heading);
      if (t) return t;
    }
    return '';
  }

  const result = {
    url: location.href,
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  };

  const active = deepActiveElement();
  if (active && active !== document.body && active.tagName) {
    const selInfo = genSelectorInfo(active);
    const focused = { selector: selInfo.selector };
    const ref = refOf(active);
    if (ref) focused.ref = ref;
    focused.tag = active.tagName.toLowerCase();
    if (selInfo.ambiguous) focused.ambiguous = true;
    result.focused = focused;
  }

  const dialogs = [];
  deepQueryAll('[role="dialog"], [role="alertdialog"], dialog[open]').forEach((el) => {
    if (!isVisible(el)) return;
    const role = el.getAttribute('role') || 'dialog';
    const entry = { selector: genSelector(el), role: role };
    const label = dialogLabel(el);
    if (label) entry.label = label;
    dialogs.push(entry);
  });
  if (dialogs.length > 0) result.dialogs = dialogs;

  const scrollX = Math.round(window.scrollX);
  const scrollY = Math.round(window.scrollY);
  if (scrollX !== 0 || scrollY !== 0) result.scroll = { x: scrollX, y: scrollY };

  return withDocId(result);
})()
`;
}
