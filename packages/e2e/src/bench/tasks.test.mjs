// Every task's judge: the right end state passes, a deliberately wrong one
// fails with its code, and the untouched start state fails.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL_SETTINGS } from './fixture-server.mjs';
import { selectTasks, TASKS } from './tasks.mjs';

const state = (records = [], settings = {}) => ({
  records: records.map(([name, body]) => ({ name, body })),
  settings: { ...INITIAL_SETTINGS, ...settings },
});
/** The base tier; the hard tier has its own file (hard-tasks.test.mjs). */
const BASE = TASKS.filter((t) => t.tier === 'base');
const judge = (id, s) => TASKS.find((t) => t.id === id).judge(s);

/** Per task: a right end state, and a wrong one with the code it must fail with. */
const CASES = {
  'noop-continue': {
    right: state([['cart-proceed', {}]]),
    // The no-op Continue button was clicked: nothing reached the server.
    wrong: [state([['cart-update', { lamp_qty: 1, tote_qty: 1 }]]), 'checkout-not-reached'],
  },
  'cart-quantity': {
    right: state([['cart-update', { lamp_qty: 3, tote_qty: 1 }]]),
    wrong: [state([['cart-update', { lamp_qty: 1, tote_qty: 3 }]]), 'wrong-lamp-quantity'],
  },
  'checkout-wizard': {
    right: state([['order', { name: ' Alex  Doe', street: '12 Elm Road', delivery: 'pickup' }]]),
    // The listbox was never changed: the default delivery went out.
    wrong: [
      state([['order', { name: 'Alex Doe', street: '12 Elm Road', delivery: 'standard' }]]),
      'wrong-delivery',
    ],
  },
  'native-select': {
    right: state([['shipping-prefs', { country: 'PT', speed: 'standard' }]]),
    wrong: [state([['shipping-prefs', { country: 'CA', speed: 'standard' }]]), 'wrong-country'],
  },
  'custom-listbox': {
    right: state([['shipping-prefs', { country: 'CA', speed: 'express' }]]),
    wrong: [state([['shipping-prefs', { country: 'CA', speed: 'standard' }]]), 'wrong-speed'],
  },
  'dialog-confirm': {
    right: state([['address-delete', { label: 'Warehouse' }]]),
    // The first "Delete" button was pressed.
    wrong: [state([['address-delete', { label: 'Home' }]]), 'other-address-deleted'],
  },
  'dialog-prompt': {
    right: state([['giftcard', { code: 'gc-7731 ' }]]),
    wrong: [
      state([
        ['giftcard', { code: 'GC-7731' }],
        ['giftcard', { code: 'GC-7731' }],
      ]),
      'redeemed-twice',
    ],
  },
  'late-render': {
    right: state([['cart-add', { sku: 'LANTERN', qty: 1 }]]),
    wrong: [state([['cart-add', { sku: 'TOTE', qty: 1 }]]), 'other-product-added'],
  },
  'hidden-duplicate': {
    right: state([
      ['cart-add', { sku: 'TOTE', qty: 1 }],
      ['cart-add', { sku: 'TOTE', qty: 1 }],
    ]),
    wrong: [state([['cart-add', { sku: 'TOTE', qty: 1 }]]), 'wrong-quantity'],
  },
  'load-more': {
    right: state([['order-received', { order: 1019 }]]),
    // A visible row from the first page was marked instead.
    wrong: [state([['order-received', { order: 1001 }]]), 'other-order-marked'],
  },
  'rejecting-field': {
    right: state([['profile', { email: 'sam@example.com', phone: '555-0142' }]]),
    // The typed text was rejected: the old number was saved.
    wrong: [state([['profile', { email: 'sam@example.com', phone: '555 0100' }]]), 'wrong-phone'],
  },
  'reload-mid': {
    right: state([], { weekly: true, day: 'fri' }),
    // The day was never set after the reload.
    wrong: [state([], { weekly: true, day: 'mon' }), 'wrong-day'],
  },
  'late-search': {
    right: state([['article-view', { id: 'return-window' }]]),
    // The first result was opened.
    wrong: [state([['article-view', { id: 'gift-returns' }]]), 'wrong-article'],
  },
};

test('every task has its judge cases, and there are at least 12 tasks', () => {
  assert.ok(BASE.length >= 12);
  assert.deepEqual(Object.keys(CASES).sort(), BASE.map((t) => t.id).sort());
  for (const t of BASE) {
    assert.equal(typeof t.goal, 'string');
    assert.ok(t.start.startsWith('/bench/'), t.id);
    assert.ok(t.traps.length > 0, t.id);
  }
});

for (const t of BASE) {
  test(`${t.id}: the right end state passes`, () => {
    assert.deepEqual(judge(t.id, CASES[t.id].right), { pass: true, code: 'ok' });
  });
  test(`${t.id}: a wrong end state fails`, () => {
    const [wrong, code] = CASES[t.id].wrong;
    assert.deepEqual(judge(t.id, wrong), { pass: false, code });
  });
  test(`${t.id}: the untouched start state fails`, () => {
    assert.equal(judge(t.id, state()).pass, false);
  });
}

test('judges never echo values in their code', () => {
  const v = judge('rejecting-field', state([['profile', { email: 'x@y', phone: '999' }]]));
  assert.ok(!v.code.includes('999') && !v.code.includes('x@y'));
});

test('selectTasks keeps all, filters by id, and refuses an unknown id', () => {
  assert.equal(selectTasks([]).length, TASKS.length);
  assert.deepEqual(
    selectTasks(['load-more']).map((t) => t.id),
    ['load-more'],
  );
  assert.throws(() => selectTasks(['nope']), /unknown task id\(s\): nope/);
});
