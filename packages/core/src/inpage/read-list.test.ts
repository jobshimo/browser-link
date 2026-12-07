// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest';
import {
  READ_LIST_COUNT_HINT,
  READ_LIST_CUT_HINT,
  READ_LIST_LIMITS,
  READ_LIST_ROW_TOO_BIG_HINT,
  READ_LIST_VALUES_HIDDEN_NOTE,
  buildReadListJs,
  type ReadListOpts,
} from './read-list.js';
import {
  OBSERVER_BINDING,
  OBSERVER_GLOBAL,
  buildObserverInstallJs,
  buildObserverTeardownJs,
} from './observer.js';

/**
 * The structural read's in-page expression, evaluated in
 * jsdom exactly as the transports send it to `Runtime.evaluate`.
 */
const globalEval = eval;

type Json = Record<string, unknown>;

function read(opts: ReadListOpts): Json {
  return globalEval(buildReadListJs(opts)) as Json;
}

/** jsdom computes no layout: `offsetParent` is always null, so snapshot's
 * `isVisible` would hide everything. Opt an element into "visible". */
function makeVisible(el: Element): void {
  Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true });
}

/** jsdom has no `innerText`: give an element the rendered text a browser
 * would compute (and opt it into "visible", since only a rendered element
 * has one). */
function rendered(el: Element, text: string): void {
  makeVisible(el);
  Object.defineProperty(el, 'innerText', { value: text, configurable: true });
}

/** Every element of the document rendered with its own text content. */
function renderAll(root: Document | ShadowRoot = document): void {
  root.querySelectorAll('*').forEach((el) => {
    rendered(el, (el.textContent ?? '').trim());
  });
}

const rowsOf = (result: Json): Json[] => (result.page_content as { rows: Json[] }).rows;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('buildReadListJs: rows and fields', () => {
  test('one row per match with fields by sub-selector, attribute and property', () => {
    document.body.innerHTML = `
      <table><tbody>
        <tr><td class="name">Alpha</td><td><a href="/a">open</a></td>
            <td><input type="checkbox" checked></td><td><button disabled>x</button></td>
            <td><span class="tag">t</span><span class="tag">u</span></td><td><input class="qty" value="3"></td></tr>
        <tr><td class="name">Beta</td><td><a href="/b">open</a></td>
            <td><input type="checkbox"></td><td><button>x</button></td>
            <td></td><td><input class="qty" value="5"></td></tr>
      </tbody></table>`;
    renderAll();
    const result = read({
      rows: 'tbody tr',
      fields: {
        name: { selector: '.name' },
        link: { selector: 'a', attr: 'href' },
        done: { selector: 'input[type=checkbox]', prop: 'checked' },
        off: { selector: 'button', prop: 'disabled' },
        tags: { selector: '.tag', prop: 'count' },
        qty: { selector: '.qty', prop: 'value' },
      },
    });
    expect(result).toEqual({
      total: 2,
      returned: 2,
      offset: 0,
      page_content: {
        rows: [
          { name: 'Alpha', link: '/a', done: true, off: true, tags: 2, qty: '3' },
          { name: 'Beta', link: '/b', done: false, off: false, tags: 0, qty: '5' },
        ],
      },
    });
  });

  test('without fields each row is its rendered text', () => {
    document.body.innerHTML = '<ul><li>one</li><li>two</li></ul>';
    renderAll();
    expect(rowsOf(read({ rows: 'li' }))).toEqual([{ text: 'one' }, { text: 'two' }]);
  });

  test('a missing sub-element is null, an element with no text is the empty string', () => {
    document.body.innerHTML = '<ul><li><b></b></li></ul>';
    renderAll();
    expect(
      rowsOf(read({ rows: 'li', fields: { bold: { selector: 'b' }, em: { selector: 'em' } } })),
    ).toEqual([{ bold: '', em: null }]);
  });

  test('zero matches is total 0, not an error', () => {
    expect(read({ rows: '.none' })).toEqual({
      total: 0,
      returned: 0,
      offset: 0,
      page_content: { rows: [] },
    });
  });

  test('within_selector scopes the rows; a miss is a failure without page text', () => {
    document.body.innerHTML =
      '<ul id="a"><li>in-a</li></ul><ul id="b"><li>in-b</li><li>in-b2</li></ul>';
    renderAll();
    expect(rowsOf(read({ rows: 'li', within_selector: '#b' }))).toEqual([
      { text: 'in-b' },
      { text: 'in-b2' },
    ]);
    const miss = read({ rows: 'li', within_selector: '#nope' });
    expect(miss).toEqual({ read_error: 'within-not-found' });
  });
});

describe('buildReadListJs: caps and cut markers', () => {
  function list(n: number, text: (i: number) => string = (i) => `row ${String(i)}`): void {
    document.body.innerHTML = `<ul>${Array.from({ length: n }, (_, i) => `<li>${text(i)}</li>`).join('')}</ul>`;
    renderAll();
  }

  test('rows past max_rows are counted, with next_offset; offset pages on', () => {
    list(5);
    const first = read({ rows: 'li', max_rows: 2 });
    expect(rowsOf(first)).toEqual([{ text: 'row 0' }, { text: 'row 1' }]);
    expect(first.total).toBe(5);
    expect(first.truncated).toEqual({ rows: 3, next_offset: 2, hint: READ_LIST_CUT_HINT });
    const last = read({ rows: 'li', max_rows: 2, offset: 4 });
    expect(rowsOf(last)).toEqual([{ text: 'row 4' }]);
    expect(last).toMatchObject({ total: 5, returned: 1, offset: 4 });
    expect('truncated' in last).toBe(false);
  });

  test('max_rows 0 is a count read: no next_offset that would not advance', () => {
    list(3);
    const count = read({ rows: 'li', max_rows: 0, offset: 1 });
    expect(count).toMatchObject({ total: 3, returned: 0, page_content: { rows: [] } });
    expect(count.truncated).toEqual({
      rows: 2,
      reason: 'max_rows_zero',
      hint: READ_LIST_COUNT_HINT,
    });
  });

  test('a first row larger than max_bytes alone: no next_offset, the reason and how to get it', () => {
    list(3, (i) => `${String(i)}${'x'.repeat(400)}`);
    const result = read({ rows: 'li', max_bytes: 256, max_chars: 2000, offset: 1 });
    expect(result).toMatchObject({ total: 3, returned: 0, offset: 1 });
    expect(result.truncated).toEqual({
      bytes: 2,
      reason: 'row_exceeds_max_bytes',
      hint: READ_LIST_ROW_TOO_BIG_HINT,
    });
  });

  test('an offset past the end says so', () => {
    list(2);
    expect(read({ rows: 'li', offset: 5 })).toMatchObject({
      total: 2,
      returned: 0,
      offset_past_end: { offset: 5, total: 2 },
    });
  });

  test('the byte cap cuts at a whole row and counts the rows it dropped', () => {
    list(10, (i) => `${String(i)}${'x'.repeat(98)}`);
    const result = read({ rows: 'li', max_bytes: 256 });
    // Each row is {"text":"<99 chars>"}, 110 bytes, plus a comma: two fit.
    expect(result.returned).toBe(2);
    expect(Buffer.byteLength(JSON.stringify(rowsOf(result)))).toBeLessThanOrEqual(256);
    expect(result.truncated).toEqual({ bytes: 8, next_offset: 2, hint: READ_LIST_CUT_HINT });
  });

  test('a field longer than max_chars is cut and named per row', () => {
    document.body.innerHTML =
      '<ul><li><b>short</b><i>abcdefghij</i></li><li><b>longer text</b><i>ok</i></li></ul>';
    renderAll();
    const result = read({
      rows: 'li',
      max_chars: 5,
      fields: { b: { selector: 'b' }, i: { selector: 'i' } },
    });
    expect(rowsOf(result)).toEqual([
      { b: 'short', i: 'abcde' },
      { b: 'longe', i: 'ok' },
    ]);
    expect(result.truncated).toEqual({
      fields: [
        { row: 0, fields: ['i'] },
        { row: 1, fields: ['b'] },
      ],
      hint: READ_LIST_CUT_HINT,
    });
  });

  test('the cut never splits a surrogate pair', () => {
    list(1, () => 'ab\u{1F600}cd');
    expect(rowsOf(read({ rows: 'li', max_chars: 3 }))).toEqual([{ text: 'ab' }]);
  });
});

describe('buildReadListJs: visibility and totals', () => {
  test('visible_only (default) skips rows that are not visible and total counts the visible ones', () => {
    document.body.innerHTML = '<ul><li>a</li><li>b</li><li>c</li></ul>';
    const items = document.querySelectorAll('li');
    rendered(items[0], 'a');
    rendered(items[2], 'c');
    const visible = read({ rows: 'li' });
    expect(visible).toMatchObject({ total: 2, returned: 2 });
    expect(rowsOf(visible)).toEqual([{ text: 'a' }, { text: 'c' }]);
    expect(read({ rows: 'li', visible_only: false }).total).toBe(3);
  });

  test('rows come per search root: the start root first, then nested roots in the order their hosts are met', () => {
    document.body.innerHTML = '<div id="host"></div><ul><li>doc</li></ul>';
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<ul><li>shadow</li></ul>';
    const iframe = document.createElement('iframe');
    document.body.insertBefore(iframe, document.body.firstChild);
    const idoc = iframe.contentDocument!;
    idoc.body.innerHTML = '<ul><li>frame</li></ul>';
    renderAll();
    renderAll(shadow);
    idoc.querySelectorAll('li').forEach((el) => {
      Object.defineProperty(el, 'innerText', { value: 'frame', configurable: true });
    });
    const result = read({ rows: 'li' });
    expect(rowsOf(result)).toEqual([{ text: 'doc' }, { text: 'frame' }, { text: 'shadow' }]);
    expect(result.frames).toEqual([{ row: 1, frame: expect.any(String) as unknown }]);
  });

  test('a sub-selector resolves through a shadow root inside the row', () => {
    document.body.innerHTML = '<ul><li><x-cell></x-cell></li></ul>';
    const shadow = document.querySelector('x-cell')!.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<span class="v">deep</span>';
    renderAll();
    renderAll(shadow);
    expect(rowsOf(read({ rows: 'li', fields: { v: { selector: '.v' } } }))).toEqual([
      { v: 'deep' },
    ]);
  });
});

describe('buildReadListJs: rendered text only', () => {
  test('text is innerText, never textContent (no script body, no hidden text)', () => {
    document.body.innerHTML =
      '<ul><li>Shown<script>var secretScript = 1;</script><span style="display:none">hidden-text</span></li></ul>';
    const li = document.querySelector('li')!;
    rendered(li, 'Shown');
    const result = read({ rows: 'li' });
    expect(rowsOf(result)).toEqual([{ text: 'Shown' }]);
    expect(JSON.stringify(result)).not.toContain('secretScript');
    expect(JSON.stringify(result)).not.toContain('hidden-text');
  });

  test('a field element that is not rendered reads as empty, not as its textContent', () => {
    document.body.innerHTML = '<ul><li>row<span class="h">invisible words</span></li></ul>';
    const li = document.querySelector('li')!;
    rendered(li, 'row');
    const span = document.querySelector('.h')!;
    Object.defineProperty(span, 'innerText', { value: 'invisible words', configurable: true });
    expect(rowsOf(read({ rows: 'li', fields: { h: { selector: '.h' } } }))).toEqual([{ h: '' }]);
  });
});

describe('buildReadListJs: sensitive fields', () => {
  function form(): void {
    document.body.innerHTML = `
      <form class="row">
        <input id="pw" type="password" value="hunter2">
        <input id="csrf" type="hidden" value="tok-123" data-token="tok-456" name="csrf">
        <input id="card" autocomplete="cc-number" value="4111">
        <input id="plain" value="visible-value">
      </form>`;
    renderAll();
  }
  const FIELDS = {
    pw_prop: { selector: '#pw', prop: 'value' as const },
    pw_attr: { selector: '#pw', attr: 'value' },
    csrf_prop: { selector: '#csrf', prop: 'value' as const },
    csrf_attr: { selector: '#csrf', attr: 'value' },
    csrf_data: { selector: '#csrf', attr: 'data-token' },
    card: { selector: '#card', prop: 'value' as const },
    plain: { selector: '#plain', prop: 'value' as const },
  };

  test('with the setting on: password by prop and by attr, a hidden input and an autocomplete-token field are hidden', () => {
    form();
    const result = read({ rows: '.row', fields: FIELDS, hide_password_values: true });
    expect(rowsOf(result)).toEqual([
      {
        pw_prop: null,
        pw_attr: null,
        csrf_prop: null,
        csrf_attr: null,
        csrf_data: null,
        card: null,
        plain: 'visible-value',
      },
    ]);
    expect(result.hidden).toEqual([
      { row: 0, field: 'pw_prop', reason: 'sensitive', filled: 'filled, 7 characters' },
      { row: 0, field: 'pw_attr', reason: 'sensitive', filled: 'filled, 7 characters' },
      { row: 0, field: 'csrf_prop', reason: 'hidden-input' },
      { row: 0, field: 'csrf_attr', reason: 'hidden-input' },
      { row: 0, field: 'csrf_data', reason: 'hidden-input' },
      { row: 0, field: 'card', reason: 'sensitive', filled: 'filled, 4 characters' },
    ]);
    expect(result.values_hidden).toBe(READ_LIST_VALUES_HIDDEN_NOTE);
    const text = JSON.stringify(result);
    for (const secret of ['hunter2', 'tok-123', 'tok-456', '4111']) {
      expect(text).not.toContain(secret);
    }
  });

  test('with the setting off: password values are returned as snapshot does, a hidden input never is', () => {
    form();
    const result = read({ rows: '.row', fields: FIELDS });
    expect(rowsOf(result)[0]).toMatchObject({
      pw_prop: 'hunter2',
      pw_attr: 'hunter2',
      card: '4111',
      csrf_prop: null,
      csrf_attr: null,
      csrf_data: null,
    });
    // A hidden input's value is withheld without its length (snapshot reports
    // a length only for a password field).
    expect(result.hidden).toEqual([
      { row: 0, field: 'csrf_prop', reason: 'hidden-input' },
      { row: 0, field: 'csrf_attr', reason: 'hidden-input' },
      { row: 0, field: 'csrf_data', reason: 'hidden-input' },
    ]);
    expect('values_hidden' in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain('tok-');
  });

  test('checked, disabled and count of a protected element are still read', () => {
    document.body.innerHTML = '<div class="row"><input type="password" disabled></div>';
    renderAll();
    const result = read({
      rows: '.row',
      fields: {
        off: { selector: 'input', prop: 'disabled' },
        n: { selector: 'input', prop: 'count' },
      },
      hide_password_values: true,
    });
    expect(rowsOf(result)).toEqual([{ off: true, n: 1 }]);
    expect('hidden' in result).toBe(false);
  });
});

describe('buildReadListJs: failures quote no page text', () => {
  test('an invalid rows selector fails before reading anything', () => {
    document.body.innerHTML = '<ul><li>page words</li></ul>';
    renderAll();
    const failure = read({ rows: 'li[[' });
    expect(failure).toMatchObject({ read_error: 'invalid-selector', field: null });
    expect(JSON.stringify(failure)).not.toContain('page words');
  });

  test('an invalid field selector names the field', () => {
    document.body.innerHTML = '<ul><li>page words</li></ul>';
    renderAll();
    const failure = read({ rows: 'li', fields: { bad: { selector: '>>' } } });
    expect(failure).toMatchObject({ read_error: 'invalid-selector', field: 'bad' });
    expect(JSON.stringify(failure)).not.toContain('page words');
  });
});

describe('buildReadListJs: within_ref (the observer ref of the scope)', () => {
  const win = window as unknown as Record<string, unknown>;

  function withObserver(run: (refFor: (el: Element) => string | null) => void): void {
    win[OBSERVER_BINDING] = () => undefined;
    try {
      globalEval(buildObserverInstallJs());
      const handle = win[OBSERVER_GLOBAL] as { refFor: (el: Element) => string | null };
      run((el) => handle.refFor(el));
    } finally {
      globalEval(buildObserverTeardownJs());
      delete win[OBSERVER_BINDING];
    }
  }

  test('a live ref scopes the rows to its element', () => {
    document.body.innerHTML = '<ul id="a"><li>a1</li><li>a2</li></ul><ul id="b"><li>b1</li></ul>';
    renderAll();
    withObserver((refFor) => {
      const ref = refFor(document.getElementById('b')!)!;
      const result = read({ rows: 'li', within_ref: ref });
      expect(result.total).toBe(1);
      expect(rowsOf(result)).toEqual([{ text: 'b1' }]);
    });
  });

  test('a ref that resolves to nothing is a ref failure naming only the ref', () => {
    document.body.innerHTML = '<ul><li>page words</li></ul>';
    renderAll();
    withObserver((refFor) => {
      const ref = refFor(document.querySelector('ul')!)!;
      const stale = ref.replace(/:e\d+$/, ':e9999');
      const failure = read({ rows: 'li', within_ref: stale });
      expect(failure).toMatchObject({ read_error: 'ref', reason: 'ref-stale', ref: stale });
      expect(JSON.stringify(failure)).not.toContain('page words');
    });
  });
});

describe('buildReadListJs: the page-side bound on matches (READ_LIST_LIMITS.maxCandidates)', () => {
  const cap = READ_LIST_LIMITS.maxCandidates;

  test('rows past the bound are not weighed: total is a lower bound, flagged total_capped', () => {
    document.body.innerHTML = `<ul>${'<li>r</li>'.repeat(cap + 50)}</ul>`;
    renderAll();
    const result = read({ rows: 'li', max_rows: 2 });
    expect(result).toMatchObject({ total: cap, returned: 2, total_capped: true });
    expect(result.truncated).toMatchObject({ rows: cap - 2, next_offset: 2 });
  });

  test('a list within the bound is not flagged', () => {
    document.body.innerHTML = `<ul>${'<li>r</li>'.repeat(cap)}</ul>`;
    renderAll();
    const result = read({ rows: 'li', max_rows: 1 });
    expect(result.total).toBe(cap);
    expect('total_capped' in result).toBe(false);
  });

  test('a count stops at the bound and its field is named in counts_capped', () => {
    document.body.innerHTML = `<div class="row"><span>a</span></div><div class="row">${'<i></i>'.repeat(cap + 5)}</div>`;
    renderAll();
    const result = read({
      rows: '.row',
      fields: { n: { selector: 'i', prop: 'count' }, s: { selector: 'span', prop: 'count' } },
    });
    expect(rowsOf(result)).toEqual([
      { n: 0, s: 1 },
      { n: cap, s: 0 },
    ]);
    expect(result.counts_capped).toEqual([{ row: 1, fields: ['n'] }]);
  });
});
