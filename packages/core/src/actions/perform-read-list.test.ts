import { describe, expect, test } from 'vitest';
import type { Clock } from '../ports/clock.js';
import type { Evaluator } from '../ports/page-driver.js';
import { readListTool } from '../tools/read-list.js';
import { performReadList, READ_LIST_POLL_MS } from './perform-read-list.js';

/** A clock whose sleep moves time at once. */
function fakeClock(): Clock & { slept: number[] } {
  let now = 1_000;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
    after: () => () => undefined,
  };
}

/** An evaluator answering each call with the next of `answers` (the last
 * repeats), recording the expressions. */
function fakeEvaluator(answers: unknown[]): Evaluator & { expressions: string[] } {
  const expressions: string[] = [];
  return {
    expressions,
    evaluate<T>(expression: string): Promise<T> {
      expressions.push(expression);
      const answer = answers[Math.min(expressions.length - 1, answers.length - 1)];
      return Promise.resolve(answer as T);
    },
  };
}

const page = (total: number) => ({
  total,
  returned: total,
  offset: 0,
  page_content: { rows: Array.from({ length: total }, () => ({ text: 'page words' })) },
});

describe('performReadList', () => {
  test('one read without min_rows', async () => {
    const evaluator = fakeEvaluator([page(2)]);
    const clock = fakeClock();
    const outcome = await performReadList({ evaluator, clock }, { rows: 'li' });
    expect(outcome).toEqual({ ok: true, result: page(2) });
    expect(evaluator.expressions).toHaveLength(1);
    expect(clock.slept).toEqual([]);
  });

  test('min_rows reads again every poll until total reaches it', async () => {
    const evaluator = fakeEvaluator([page(0), page(1), page(3)]);
    const clock = fakeClock();
    const outcome = await performReadList(
      { evaluator, clock },
      { rows: 'li', min_rows: 2, timeout_ms: 1_000 },
    );
    expect(outcome).toEqual({ ok: true, result: page(3) });
    expect(clock.slept).toEqual([READ_LIST_POLL_MS, READ_LIST_POLL_MS]);
  });

  test('min_rows not reached within timeout_ms fails with counts only', async () => {
    const evaluator = fakeEvaluator([page(1)]);
    const clock = fakeClock();
    const outcome = await performReadList(
      { evaluator, clock },
      { rows: 'li', min_rows: 4, timeout_ms: 250 },
    );
    expect(outcome).toEqual({
      ok: false,
      error: 'found 1 rows, fewer than min_rows 4 after 250ms',
      errorClass: 'timeout',
      found: { count: 1, elapsed_ms: 250 },
    });
    expect(clock.slept).toEqual([100, 100, 50]);
  });

  test('a flow stop ends a min_rows wait at the next poll, like a wait_for', async () => {
    const evaluator = fakeEvaluator([page(0)]);
    const clock = fakeClock();
    let stop = false;
    const outcome = await performReadList(
      { evaluator, clock: { ...clock, sleep: (ms) => ((stop = true), clock.sleep(ms)) } },
      { rows: 'li', min_rows: 2, timeout_ms: 30_000 },
      () => stop,
    );
    expect(outcome).toEqual({
      ok: false,
      error: 'cancelled',
      errorClass: 'other',
      cancelled: true,
    });
    expect(evaluator.expressions).toHaveLength(1);
    expect(clock.slept).toEqual([READ_LIST_POLL_MS]);
  });

  test('min_rows without timeout_ms reads once', async () => {
    const evaluator = fakeEvaluator([page(0)]);
    const outcome = await performReadList(
      { evaluator, clock: fakeClock() },
      { rows: 'li', min_rows: 1 },
    );
    expect(outcome).toEqual({
      ok: false,
      error: 'found 0 rows, fewer than min_rows 1 after 0ms',
      errorClass: 'unmatched',
      found: { count: 0, elapsed_ms: 0 },
    });
    expect(evaluator.expressions).toHaveLength(1);
  });

  test.each([
    [
      { read_error: 'invalid-selector', field: null, message: "'li[[' is not a valid selector." },
      "rows is not a valid selector: 'li[[' is not a valid selector.",
      'other',
      undefined,
    ],
    [
      { read_error: 'invalid-selector', field: 'name', message: "'>>' is not a valid selector." },
      `field "name": selector is not a valid selector: '>>' is not a valid selector.`,
      'other',
      undefined,
    ],
    [
      { read_error: 'invalid-selector', field: 'within_selector', message: 'bad' },
      'within_selector is not a valid selector: bad',
      'other',
      undefined,
    ],
    [
      { read_error: 'within-not-found' },
      'within_selector matched nothing',
      'not-found',
      { count: 0 },
    ],
    [
      { read_error: 'ref', reason: 'ref-stale', ref: 'k3:e7', doc_id: 'k3' },
      'ref-stale: k3:e7 not found in document k3: the element is gone, take a new snapshot',
      'ref-stale',
      undefined,
    ],
  ])('a page failure %j is the action failure %s, class %s', async (answer, error, cls, found) => {
    const outcome = await performReadList(
      { evaluator: fakeEvaluator([answer]), clock: fakeClock() },
      { rows: 'li', within_ref: 'k3:e7' },
    );
    // The class and the count are for a flow step's `failure` only; the
    // tool entry maps only `error` (see the readListTool test below).
    expect(outcome).toEqual({
      ok: false,
      error,
      errorClass: cls,
      ...(found === undefined ? {} : { found }),
    });
  });
});

describe('readListTool (both transports)', () => {
  const raw = {
    rows: 'tr',
    within_selector: '#t',
    fields: { name: { selector: '.n' }, href: { selector: 'a', attr: 'href' } },
    visible_only: false,
    max_rows: 10,
    max_chars: 50,
    max_bytes: 4096,
    offset: 2,
    min_rows: 1,
    timeout_ms: 500,
    hide_password_values: true,
  };

  test('both transports read the params the same way', () => {
    expect(readListTool.coerce.extension(raw)).toEqual(readListTool.coerce['cdp-direct'](raw));
    expect(readListTool.coerce.extension(raw)).toMatchObject({
      rows: 'tr',
      fields: { name: { selector: '.n' }, href: { selector: 'a', attr: 'href' } },
      visible_only: false,
      hide_password_values: true,
    });
    expect(readListTool.requires).toEqual(['evaluator']);
  });

  test('a failure carries the browser.read prefix', async () => {
    const outcome = await readListTool.handler(
      { evaluator: fakeEvaluator([{ read_error: 'within-not-found' }]), clock: fakeClock() },
      readListTool.coerce.extension({ rows: 'li', within_selector: '#x' }),
    );
    expect(outcome).toEqual({
      ok: false,
      failure: { kind: 'action', message: 'browser.read: within_selector matched nothing' },
    });
  });
});
