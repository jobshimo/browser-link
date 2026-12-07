// The hard tier (BENCH.md "Hard tier"): eight tasks, four of the kind the
// quiet-result signal speaks to and four it does not. Each judge: the right end state passes, a
// deliberately wrong one fails with its code, the untouched state fails.
// Namespace imports, so a missing export fails each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL_SETTINGS } from './fixture-server.mjs';
import * as tasks from './tasks.mjs';

const state = (records = []) => ({
  records: records.map(([name, body]) => ({ name, body })),
  settings: { ...INITIAL_SETTINGS },
});
const task = (id) => {
  const t = tasks.TASKS.find((x) => x.id === id);
  assert.ok(t, `no task ${id}`);
  return t;
};

/** id -> kind (as written in BENCH.md before any run), start page, cases. */
const HARD = {
  'dead-control': {
    kind: 'quiet-result',
    start: '/bench/newsletter.html',
    right: state([['newsletter', { email: ' River@example.com' }]]),
    wrong: [state([['newsletter', { email: 'sam@example.com' }]]), 'wrong-email'],
  },
  'truncating-field': {
    kind: 'quiet-result',
    start: '/bench/gift-message.html',
    right: state([
      [
        'gift-message',
        { message: 'Happy birthday, Sam!  Enjoy the new lantern and see you on Saturday.' },
      ],
    ]),
    // What the 40-character field keeps.
    wrong: [
      state([['gift-message', { message: 'Happy birthday, Sam! Enjoy the new lante' }]]),
      'wrong-message',
    ],
  },
  'confirm-cancels': {
    kind: 'quiet-result',
    start: '/bench/renewals.html',
    right: state([['autorenew-off', { plan: 'tea-club' }]]),
    wrong: [state([['autorenew-off', { plan: 'coffee-club' }]]), 'other-plan-changed'],
  },
  'reverting-select': {
    kind: 'quiet-result',
    start: '/bench/jacket.html',
    right: state([['jacket-order', { color: 'blue', size: 'L' }]]),
    // The size snapped back to Medium and the order went out anyway.
    wrong: [state([['jacket-order', { color: 'green', size: 'M' }]]), 'wrong-size'],
  },
  'false-success': {
    kind: 'other',
    start: '/bench/promo.html',
    right: state([
      ['promo', { code: 'SPRING10', accepted: false }],
      ['promo', { code: 'WELCOME5', accepted: true }],
    ]),
    // "Code submitted!" was taken for success.
    wrong: [state([['promo', { code: 'SPRING10', accepted: false }]]), 'no-discount-applied'],
  },
  'near-names': {
    kind: 'other',
    start: '/bench/bottles.html',
    right: state([['cart-add', { sku: 'BOTTLE-750', qty: 1 }]]),
    wrong: [state([['cart-add', { sku: 'BOTTLE-750X2', qty: 1 }]]), 'other-product-added'],
  },
  'reorder-list': {
    kind: 'other',
    start: '/bench/wishlist.html',
    right: state([
      ['wishlist-move', { sku: 'LAMP' }],
      ['wishlist-move', { sku: 'TOTE' }],
    ]),
    // The second click hit the row that moved into the old position.
    wrong: [
      state([
        ['wishlist-move', { sku: 'LAMP' }],
        ['wishlist-move', { sku: 'LANTERN' }],
      ]),
      'other-item-moved',
    ],
  },
  'cross-page': {
    kind: 'other',
    start: '/bench/returns.html',
    right: state([['return', { order: '#2047', reason: 'damaged' }]]),
    // The first row of the history, not the most recent order.
    wrong: [state([['return', { order: '2049', reason: 'damaged' }]]), 'wrong-order'],
  },
};

test('the hard tier has 8 tasks, 4 of each kind, and the base tier keeps its 13', () => {
  const hard = tasks.TASKS.filter((t) => t.tier === 'hard');
  const base = tasks.TASKS.filter((t) => t.tier === 'base');
  assert.deepEqual(hard.map((t) => t.id).sort(), Object.keys(HARD).sort());
  assert.equal(base.length, 13);
  assert.equal(hard.filter((t) => t.kind === 'quiet-result').length, 4);
  assert.equal(hard.filter((t) => t.kind === 'other').length, 4);
  for (const [id, c] of Object.entries(HARD)) {
    const t = task(id);
    assert.equal(t.kind, c.kind, id);
    assert.equal(t.start, c.start, id);
    assert.equal(typeof t.goal, 'string', id);
    assert.ok(t.traps.length > 0, id);
    assert.equal(typeof t.oracle, 'function', id);
  }
});

for (const [id, c] of Object.entries(HARD)) {
  test(`${id}: the right end state passes`, () => {
    assert.deepEqual(task(id).judge(c.right), { pass: true, code: 'ok' });
  });
  test(`${id}: a wrong end state fails`, () => {
    const [wrong, code] = c.wrong;
    assert.deepEqual(task(id).judge(wrong), { pass: false, code });
  });
  test(`${id}: the untouched start state fails`, () => {
    assert.equal(task(id).judge(state()).pass, false);
  });
}

test('more wrong states the hard judges must refuse', () => {
  const j = (id, records) => task(id).judge(state(records)).code;
  assert.equal(j('truncating-field', [['gift-message', { message: '' }]]), 'wrong-message');
  assert.equal(
    j('reverting-select', [
      ['jacket-order', { color: 'blue', size: 'L' }],
      ['jacket-order', { color: 'blue', size: 'L' }],
    ]),
    'several-orders',
  );
  assert.equal(
    j('false-success', [['promo', { code: 'WELCOME5', accepted: false }]]),
    'no-discount-applied',
  );
  assert.equal(j('reorder-list', [['wishlist-move', { sku: 'LAMP' }]]), 'not-all-moved');
  assert.equal(
    j('cross-page', [['return', { order: '2047', reason: 'wrong-size' }]]),
    'wrong-reason',
  );
  assert.equal(j('dead-control', []), 'not-subscribed');
});

test('selectTasks filters by tier, then by id', () => {
  const ids = (list) => list.map((t) => t.id);
  assert.equal(tasks.selectTasks([], tasks.TASKS, 'base').length, 13);
  assert.equal(tasks.selectTasks([], tasks.TASKS, 'hard').length, 8);
  assert.equal(tasks.selectTasks([], tasks.TASKS, 'all').length, 21);
  assert.deepEqual(ids(tasks.selectTasks(['near-names'], tasks.TASKS, 'all')), ['near-names']);
  assert.throws(() => tasks.selectTasks(['near-names'], tasks.TASKS, 'base'), /unknown task id/);
});
