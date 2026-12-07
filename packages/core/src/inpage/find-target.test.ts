// @vitest-environment jsdom
// Where a text find lands: a text match counts
// on the element that carries the text, never on a generic container around
// it. A native control or a role named by its content (a button whose label
// sits in a <span>) still matches itself; a [tabindex] / [onclick] / landmark
// block that matches only because a descendant holds the text gives way to
// that descendant. The same target is what a flow `find` step hands on.
import { beforeEach, describe, expect, test } from 'vitest';
import { performFind, type FindParams } from '../actions/perform-find.js';
import { runFlow, type FlowDeps } from '../flow/flow-engine.js';
import { createManualClock } from '../ports/contract/index.js';
import type { Evaluator } from '../ports/page-driver.js';
import { buildFindJs } from './builders.js';

const globalEval = eval;
const evaluator: Evaluator = {
  evaluate: <T>(expression: string): Promise<T> => Promise.resolve(globalEval(expression) as T),
};

interface FindAnswer {
  matched: boolean;
  reason?: string;
  selector?: string;
  tag?: string;
  text?: string;
  candidates?: { selector: string; text: string; tag: string }[];
  __resolution?: { via_descendant: boolean | null; needle_share: string | null };
}

const find = (opts: Parameters<typeof buildFindJs>[0]): FindAnswer =>
  globalEval(buildFindJs(opts)) as FindAnswer;

/** Replace the body with `html`, every element of it visible (jsdom has no
 * layout, see `makeVisible` in builders.test.ts). */
function page(html: string): void {
  document.body.innerHTML = html;
  document.querySelectorAll('body *').forEach((el) => {
    Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true });
  });
}

/** The element a returned selector names. */
const at = (selector: string | undefined): Element | null =>
  selector === undefined ? null : document.querySelector(selector);

/** The reported shape: a page container whose text holds "closed", and a
 * modal whose close control is a plain <p>. */
const MODAL_PAGE = `
  <div id="content" tabindex="-1">
    <h1>Opening hours</h1>
    <p>The shop is closed on Sundays.</p>
    <div class="modal"><p id="close">Close</p></div>
  </div>`;

/** The same modal with nothing else holding the word. */
const MODAL_ONLY = `
  <div id="content" tabindex="-1">
    <h1>Opening hours</h1>
    <div class="modal"><p id="close">Close</p></div>
  </div>`;

beforeEach(() => page(''));

describe('a text match lands on the element that carries the text', () => {
  test('the page container is never the match for a word one of its children holds', () => {
    page(MODAL_PAGE);
    const answer = find({ text: 'Close' });
    expect(at(answer.selector)?.id).not.toBe('content');
    // Two children hold the needle; only the close control as a whole word.
    expect(answer).toMatchObject({ matched: true, tag: 'p', text: 'Close' });
    expect(at(answer.selector)?.id).toBe('close');
    expect(answer.__resolution).toMatchObject({ candidates: 1, via_descendant: false });
  });

  test('with one child holding the needle, that child is the match', () => {
    page(MODAL_ONLY);
    const answer = find({ text: 'Close' });
    expect(answer).toMatchObject({ matched: true, tag: 'p', text: 'Close' });
    expect(at(answer.selector)?.id).toBe('close');
    // exact:true: a dialog whose whole text is the needle gives way too.
    page('<div role="dialog" id="d"><p id="x">Close</p></div>');
    const exact = find({ text: 'Close', exact: true });
    expect(exact).toMatchObject({ matched: true, tag: 'p' });
    expect(at(exact.selector)?.id).toBe('x');
  });

  test('a button named by a span inside it is still the match', () => {
    page('<button id="b"><span>Save</span></button>');
    const answer = find({ text: 'Save' });
    expect(answer).toMatchObject({ matched: true, tag: 'button' });
    expect(at(answer.selector)?.id).toBe('b');
    page('<div role="button" id="rb"><span>Save</span></div>');
    expect(at(find({ text: 'Save' }).selector)?.id).toBe('rb');
    page('<a href="/s" id="l"><b>Save</b></a>');
    expect(at(find({ text: 'Save' }).selector)?.id).toBe('l');
  });

  test('a region around a button gives way to the button', () => {
    page('<div role="region" aria-labelledby="h" id="r"><button id="b">Save</button></div>');
    const answer = find({ text: 'Save' });
    expect(answer).toMatchObject({ matched: true, tag: 'button' });
    expect(at(answer.selector)?.id).toBe('b');
    // A button with a span inside a region: the button, not the span.
    page('<div role="main"><button id="b2"><span>Save</span></button></div>');
    expect(at(find({ text: 'Save' }).selector)?.id).toBe('b2');
  });

  test('a container named by its own direct text is still the match', () => {
    page('<div tabindex="0" id="t">Save <span>now</span></div>');
    expect(at(find({ text: 'Save' }).selector)?.id).toBe('t');
    // A name from aria-label is the container's own name.
    page('<div tabindex="0" aria-label="Save" id="a"><span>Save</span></div>');
    expect(at(find({ text: 'Save' }).selector)?.id).toBe('a');
  });

  test('the resolution record moves: the carrier is not via a descendant', () => {
    page(MODAL_ONLY);
    expect(find({ text: 'Close' }).__resolution).toMatchObject({
      via_descendant: false,
      needle_share: 'whole',
    });
  });

  test('one whole-word match among substring-only matches is the match', () => {
    page(
      '<button id="c1">Closed tickets</button><button id="c2">Close</button><button id="c3">Enclosed</button>',
    );
    const answer = find({ text: 'close' });
    expect(answer).toMatchObject({ matched: true, tag: 'button', text: 'Close' });
    expect(at(answer.selector)?.id).toBe('c2');
    // Recorded as a single match: the measurement contract (single match,
    // candidates 1) has no field yet for a pick among several.
    expect(answer.__resolution).toMatchObject({ candidates: 1, needle_share: 'whole' });
    // Substring matching itself is kept: a fragment alone still matches.
    expect(find({ text: 'ticket' })).toMatchObject({ matched: true, tag: 'button' });
  });

  test('two or more whole-word matches stay multiple-matches, whole words listed first', () => {
    page(
      '<button id="a">Closed</button><button id="b">Close</button><button id="c">Close all</button>',
    );
    const answer = find({ text: 'close' });
    expect(answer).toMatchObject({ matched: false, reason: 'multiple-matches' });
    expect(answer.candidates?.map((c) => at(c.selector)?.id)).toEqual(['b', 'c', 'a']);
  });

  test('only substring matches, more than one, stay multiple-matches, never the first', () => {
    page('<button id="a">Closed</button><button id="b">Enclosed</button>');
    const answer = find({ text: 'close' });
    expect(answer).toMatchObject({ matched: false, reason: 'multiple-matches' });
    expect(answer.candidates?.map((c) => at(c.selector)?.id)).toEqual(['a', 'b']);
  });

  test('exact:true never picks: several exact matches stay multiple-matches', () => {
    page(
      '<button id="a">Close</button><button id="b">Close</button><button id="c">Closed</button>',
    );
    const answer = find({ text: 'close', exact: true });
    expect(answer).toMatchObject({ matched: false, reason: 'multiple-matches' });
    expect(answer.candidates?.map((c) => at(c.selector)?.id)).toEqual(['a', 'b']);
  });
});

describe('a flow find step hands the carrier to the next step', () => {
  test('the click after find("Close") gets the close control, not the container', async () => {
    page(MODAL_ONLY);
    const clicked: (string | undefined)[] = [];
    const deps = {
      performFind: (params: FindParams) => performFind({ evaluator }, params),
      performClick: (params: { selector?: string }) => {
        clicked.push(params.selector);
        return Promise.resolve({ ok: true, result: { clicked: params.selector, tag: 'p' } });
      },
      buildRecoverySnapshot: () => Promise.resolve({ title: 'recovery' }),
      clock: createManualClock(),
    } as unknown as FlowDeps;
    const result = await runFlow([{ find: { text: 'Close' } }, { click: {} }], deps);
    expect(JSON.stringify(result)).not.toContain('"ok":false');
    expect(clicked).toHaveLength(1);
    expect(at(clicked[0])?.id).toBe('close');
  });
});
