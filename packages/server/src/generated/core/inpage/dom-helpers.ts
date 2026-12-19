// GENERATED from packages/core/src/inpage/dom-helpers.ts. Do not edit.
/**
 * Shared in-page DOM helpers, injected verbatim into any JS template that
 * needs them (`buildSnapshotJs`, `buildFindJs`). Defining them once here
 * keeps the heuristics (visibility, selector generation, accessible text)
 * identical across tools so a selector returned by `snapshot` and a selector
 * returned by `find` follow the same rules.
 *
 * `genSelectorInfo` calls `deepQueryAll` to verify a candidate selector is
 * unique across the FULL deep search scope (top document + every open
 * shadow root + every same-origin iframe), not just `document`. That is a
 * runtime dependency, not an import-time one — these are plain string
 * templates concatenated at the CDP-expression build site, not real ES
 * modules. Always interpolate `DEEP_QUERY_JS` (from `./deep-query.js`)
 * BEFORE this constant in any expression that calls `genSelectorInfo`.
 *
 * When even a fully-qualified structural path stays ambiguous (two
 * structurally-identical twins in different roots — no CSS syntax can
 * scope to one root), `genSelectorInfo` returns `ambiguous: true` and the
 * snapshot/find builders surface it on the affected entry so agents know
 * that selector resolves first-match-wins and must not be cached.
 *
 * `interactiveCandidates` is the one definition of what snapshot lists and
 * what find adds to its own broad scan: the semantic controls of
 * `INTERACTIVE_SELECTOR` plus the pointer targets (see `isPointerTarget`).
 * It calls `deepWalkAll` and `hasVisibleBox` from `DEEP_QUERY_JS`.
 */

/** How many elements one snapshot or find checks for a pointer cursor (one
 * or two computed-style reads each). Elements past it are counted in
 * `truncated.not_scanned`, never checked. */
export const POINTER_SCAN_LIMIT = 20000;

export const DOM_HELPERS_JS = `
  function isVisible(el) {
    if (!(el instanceof HTMLElement)) return true;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    if (el.offsetParent === null && style.position !== 'fixed') return false;
    return true;
  }
  function isClickTarget(el) {
    // A computed pointer-events:none element can never be the browser's
    // hit-test result — frameworks with an invisible accessibility layer
    // (an invisible accessibility layer of buttons, say) stack such elements
    // over the real hit-target sibling, so advertising one produces
    // clicks that report success but land elsewhere. Per-element computed
    // check, NOT a subtree prune: a descendant can re-enable itself with
    // pointer-events: auto and IS a valid target. Only the interactive
    // collections use this gate — headings/text keep plain isVisible.
    if (!isVisible(el)) return false;
    try {
      const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      if (view.getComputedStyle(el).pointerEvents === 'none') return false;
    } catch (_) {}
    return true;
  }
  function shortText(el) {
    const t = (el.innerText || el.textContent || '').trim();
    return t.length > 120 ? t.slice(0, 120) + '...' : t;
  }
  function safeCss(s) {
    return s.replace(/"/g, '\\\\"');
  }
  function genSelectorInfo(el) {
    // Uniqueness is verified with deepQueryAll — an id/testid/aria-label/
    // name that is unique in the top document can still collide with an
    // identically-attributed element inside a shadow root or same-origin
    // iframe, since each root has its own independent attribute namespace.
    if (el.id && !/^[\\d]/.test(el.id) && !/\\s/.test(el.id)) {
      try {
        const candidate = '#' + CSS.escape(el.id);
        if (deepQueryAll(candidate).length === 1) return { selector: candidate, ambiguous: false };
      } catch (_) {}
    }
    const tid = el.getAttribute('data-testid');
    if (tid) {
      const candidate = '[data-testid="' + safeCss(tid) + '"]';
      if (deepQueryAll(candidate).length === 1) return { selector: candidate, ambiguous: false };
    }
    const al = el.getAttribute('aria-label');
    if (al && al.length < 60) {
      const candidate = el.tagName.toLowerCase() + '[aria-label="' + safeCss(al) + '"]';
      if (deepQueryAll(candidate).length === 1) return { selector: candidate, ambiguous: false };
    }
    const name = el.getAttribute('name');
    if (name && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA')) {
      const candidate = el.tagName.toLowerCase() + '[name="' + safeCss(name) + '"]';
      if (deepQueryAll(candidate).length === 1) return { selector: candidate, ambiguous: false };
    }
    // Structural fallback, verified like every shortcut above. The short
    // form (6 parts, indexed only where siblings force it) is preferred
    // for stability; when it matches more than one element across roots,
    // retry with a fully-qualified path (every level :nth-of-type-indexed,
    // climbed all the way to the root boundary).
    const structural = buildStructuralSelector(el, 6, false);
    try {
      if (deepQueryAll(structural).length === 1) return { selector: structural, ambiguous: false };
    } catch (_) {}
    const qualified = buildStructuralSelector(el, 32, true);
    try {
      if (deepQueryAll(qualified).length === 1) return { selector: qualified, ambiguous: false };
    } catch (_) {}
    // Still ambiguous: structurally-identical twins in different roots.
    // No CSS syntax can scope a selector to one shadow root / iframe, so
    // return the most qualified path and flag it — deepQueryFirst will
    // resolve it first-match-wins (deterministic traversal order), and
    // the flag tells agents not to cache it.
    return { selector: qualified, ambiguous: true };
  }
  function genSelector(el) {
    return genSelectorInfo(el).selector;
  }
  function buildStructuralSelector(el, maxParts, alwaysIndex) {
    // Local-root-scoped structural path: CLIMBING stops at a shadow root or
    // document boundary (parentElement is null for a shadow root's direct
    // children) — matches how deepQueryAll scopes each root's own
    // querySelectorAll call, so the path resolves back to the same element
    // when re-queried through deepQueryFirst. Sibling lookup for the
    // :nth-of-type qualifier uses parentNode rather than parentElement so a
    // shadow root's own top-level children (parentNode = the ShadowRoot,
    // which still exposes .children) get disambiguated too, even though we
    // do not climb past that boundary. With alwaysIndex, every level gets
    // an explicit :nth-of-type — maximum qualification for the retry pass.
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < maxParts) {
      let part = cur.tagName.toLowerCase();
      const parentNode = cur.parentNode;
      if (parentNode && parentNode.children) {
        const sib = Array.from(parentNode.children).filter(s => s.tagName === cur.tagName);
        if (sib.length > 1 || alwaysIndex) {
          part += ':nth-of-type(' + (sib.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }
  function accessibleText(el, hideValue) {
    // hideValue (find with the hide-password-values setting, on a field the
    // page marks sensitive): what the user typed, or a textarea's own text,
    // is never matched or quoted.
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return aria;
    const txt = hideValue ? '' : (el.innerText || el.textContent || '').trim();
    if (txt) return txt;
    if (!hideValue && 'value' in el && el.value) return String(el.value);
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph) return ph;
    const title = el.getAttribute && el.getAttribute('title');
    if (title) return title;
    return '';
  }
  function frameSelectorFor(el) {
    // Lightweight context field for snapshot/find entries: the selector of
    // the innermost same-origin <iframe> hosting el, or null when el lives
    // in the top document. Computed via genSelector so it benefits from the
    // same deep-uniqueness verification.
    if (el.ownerDocument === document) return null;
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    let fe = null;
    try {
      fe = win && win.frameElement;
    } catch (_) {
      fe = null;
    }
    if (!fe) return null;
    return genSelector(fe);
  }
  // The semantic controls. var, not const: this source may be evaluated more
  // than once in the same scope.
  var INTERACTIVE_SELECTOR = 'a[href], button, input, select, textarea, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [contenteditable=true]';
  var POINTER_SCAN_LIMIT = ${String(POINTER_SCAN_LIMIT)};
  var SVG_NS = 'http://www.w3.org/2000/svg';
  function cursorOf(el) {
    try {
      const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      return view.getComputedStyle(el).cursor;
    } catch (_) {
      return '';
    }
  }
  function composedParent(el) {
    if (el.parentElement) return el.parentElement;
    const parent = el.parentNode;
    return parent && parent.host ? parent.host : null;
  }
  function insideInteractive(el) {
    let cur = composedParent(el);
    let guard = 0;
    while (cur && guard < 100) {
      guard++;
      try {
        if (cur.closest(INTERACTIVE_SELECTOR)) return true;
      } catch (_) {}
      const top = cur.getRootNode ? cur.getRootNode() : null;
      cur = top && top.host ? top.host : null;
    }
    return false;
  }
  function coversMostOfView(el) {
    try {
      const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const rect = el.getBoundingClientRect();
      const viewArea = view.innerWidth * view.innerHeight;
      return viewArea > 0 && rect.width * rect.height >= viewArea / 2;
    } catch (_) {
      return false;
    }
  }
  // A click target the page marks only by its computed cursor: a listener
  // added with addEventListener cannot be seen from the DOM, the pointer
  // cursor is what the page shows the user. The cursor is inherited, so only
  // the outermost element of a pointer run counts (its parent is not
  // pointer), and not when it is the page itself, a semantic control, a
  // label (its control is listed), inside a control, wraps a control, or
  // covers half the viewport or more.
  function isPointerTarget(el) {
    if (cursorOf(el) !== 'pointer') return false;
    const parent = composedParent(el);
    if (parent && cursorOf(parent) === 'pointer') return false;
    const doc = el.ownerDocument;
    if (el === doc.documentElement || el === doc.body) return false;
    try {
      if (el.matches(INTERACTIVE_SELECTOR)) return false;
      if (el.localName === 'label' && el.control) return false;
      if (el.querySelector(INTERACTIVE_SELECTOR)) return false;
    } catch (_) {
      return false;
    }
    if (insideInteractive(el)) return false;
    if (!isClickTarget(el)) return false;
    if (el.namespaceURI === SVG_NS && !hasVisibleBox(el)) return false;
    return !coversMostOfView(el);
  }
  // The screen-reader-only pattern, on el or one of its nearest 10
  // ancestors: an empty or 1px clip (Chrome computes rect(0px, 0px, 0px,
  // 0px), jsdom rect(0px 0px 0px 0px)), clip-path inset(50%) or inset(100%),
  // or an absolutely or fixed positioned box at most 1px wide or high with
  // overflow hidden. Such a control is in the page for assistive technology;
  // a pointer at its centre lands on whatever is behind it.
  function isVisuallyHiddenPattern(el) {
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth <= 10; depth++) {
      let style = null;
      try {
        const view = (cur.ownerDocument && cur.ownerDocument.defaultView) || window;
        style = view.getComputedStyle(cur);
      } catch (_) {}
      if (style) {
        const clip = /^rect\\((.*)\\)$/.exec(String(style.clip || '').trim());
        if (clip) {
          const sides = clip[1].split(/[\\s,]+/).filter(Boolean).map((v) => parseFloat(v));
          if (sides.length === 4 && sides.every((v) => v === sides[0] && (v === 0 || v === 1))) return true;
        }
        const clipPath = String(style.clipPath || '').replace(/\\s+/g, '');
        if (clipPath === 'inset(50%)' || clipPath === 'inset(100%)') return true;
        if (
          (style.position === 'absolute' || style.position === 'fixed') &&
          (parseFloat(style.width) <= 1 || parseFloat(style.height) <= 1) &&
          (style.overflow === 'hidden' || style.overflowX === 'hidden' || style.overflowY === 'hidden')
        ) {
          return true;
        }
      }
      cur = composedParent(cur);
    }
    return false;
  }
  // The text a user reads on a pointer target: its aria-label; for SVG its
  // own <title>, else its <text> elements; for HTML its text; then title.
  function pointerNameOf(el) {
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) return aria;
    let text = '';
    if (el.namespaceURI === SVG_NS) {
      let title = null;
      for (const child of el.children) {
        if (child.localName === 'title') {
          title = child;
          break;
        }
      }
      const parts = [];
      const texts = title ? [title] : el.localName === 'text' ? [el] : el.querySelectorAll('text');
      for (const t of texts) {
        const s = (t.textContent || '').replace(/\\s+/g, ' ').trim();
        if (s) parts.push(s);
      }
      text = parts.join(' ');
      if (text.length > 120) text = text.slice(0, 120) + '...';
    } else {
      text = shortText(el);
    }
    return text || (el.getAttribute('title') || '').trim();
  }
  // One walk of root's deep scope, in deepQueryAll order: the semantic
  // controls and the pointer targets, as { el, pointer }. Only the first
  // POINTER_SCAN_LIMIT other elements are checked for a pointer cursor;
  // notScanned counts the rest. skipSelector: elements the caller already
  // scans itself, never reported as pointer targets.
  function interactiveCandidates(root, skipSelector) {
    const items = [];
    let checked = 0;
    let notScanned = 0;
    deepWalkAll(function (el) {
      let semantic = false;
      try {
        semantic = el.matches(INTERACTIVE_SELECTOR);
      } catch (_) {}
      if (semantic) {
        items.push({ el: el, pointer: false });
        return;
      }
      if (checked >= POINTER_SCAN_LIMIT) {
        notScanned++;
        return;
      }
      checked++;
      try {
        if (skipSelector && el.matches(skipSelector)) return;
      } catch (_) {}
      if (isPointerTarget(el)) items.push({ el: el, pointer: true });
    }, root);
    return { items: items, notScanned: notScanned };
  }
`;
