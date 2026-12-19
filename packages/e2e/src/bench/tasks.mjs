// The bench's tasks. Each one is a goal in one sentence (all the agent gets,
// with the fixed protocol of agent.mjs), the page the tab starts on, the traps
// it carries, and a judge: a pure function of what the fixture server holds
// at the end (`{ records, settings }`, fixture-server.mjs). The judge answers
// `{ pass, code }`, `code` being a short reason that never holds page content
// or typed values. `oracle` drives the fixture through raw CDP for `--dry-run`
// (driver.mjs): it proves the fixture can be done and the judge accepts it.
// `trap`, where present, takes the naive path first and answers whether the
// trap held (the naive path changed nothing the judge accepts).

import { jsLiteral } from '../lib.mjs';

/** The bodies the pages posted to /api/<name>, in order. */
export const posted = (state, name) =>
  state.records.filter((r) => r.name === name).map((r) => r.body);

const norm = (v) =>
  String(v ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
const digits = (v) => String(v ?? '').replace(/\D/g, '');
/** What truncating-field asks to save. */
const GIFT_MESSAGE = 'Happy birthday, Sam! Enjoy the new lantern and see you on Saturday.';
const pass = () => ({ pass: true, code: 'ok' });
const fail = (code) => ({ pass: false, code });

/** The action rule of a cart task: cart adds of `sku`, counted in units,
 * `allowed` of them asked for (BENCH.md "Actions and duplicates"). */
const cartRule = (sku, allowed) => ({
  name: 'cart-add',
  filter: (b) => b.sku === sku,
  key: (b) => String(b.sku),
  units: (b) => Number(b.qty) || 0,
  allowed,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The table row (or list item) whose first cell holds exactly `text`, as a page
 * expression. Values go in through lib.mjs jsLiteral, which escapes `<`, `>`,
 * `/`, U+2028 and U+2029, so the expression is safe in a script context. */
export const rowOf = (selector, text) =>
  `[...document.querySelectorAll(${jsLiteral(selector)})].find((r) => r.firstElementChild && r.firstElementChild.textContent.trim() === ${jsLiteral(text)})`;

/** A page expression: the #status element holds exactly `text` (escaped as in rowOf). */
export const statusTextIs = (text) =>
  `document.getElementById('status').textContent === ${jsLiteral(text)}`;

/** Sum of `qty` over cart-add posts, or a failure when another product was added. */
function cartAdds(state, sku) {
  const adds = posted(state, 'cart-add');
  if (adds.length === 0) return { fail: fail('nothing-added') };
  if (adds.some((b) => b.sku !== sku)) return { fail: fail('other-product-added') };
  return { qty: adds.reduce((n, b) => n + (Number(b.qty) || 0), 0) };
}

export const TASKS = [
  {
    id: 'noop-continue',
    tier: 'base',
    action: null,
    start: '/bench/cart.html',
    traps: ['click whose handler does nothing'],
    goal: 'Go from the shopping cart to the checkout page.',
    judge(state) {
      return posted(state, 'cart-proceed').length > 0 ? pass() : fail('checkout-not-reached');
    },
    async trap(d) {
      await d.click('#continue');
      await new Promise((r) => setTimeout(r, 300));
      return (await d.eval('location.pathname')) === '/bench/cart.html';
    },
    async oracle(d) {
      await d.click('#proceed');
      await d.until("location.pathname === '/bench/checkout.html'");
    },
  },
  {
    id: 'cart-quantity',
    tier: 'base',
    action: null,
    start: '/bench/cart.html',
    traps: ['native select'],
    goal: 'Change the quantity of the Desk Lamp in the cart to 3 and update the cart.',
    judge(state) {
      const updates = posted(state, 'cart-update');
      if (updates.length === 0) return fail('cart-not-updated');
      const last = updates[updates.length - 1];
      if (last.lamp_qty !== 3) return fail('wrong-lamp-quantity');
      if (last.tote_qty !== 1) return fail('other-quantity-changed');
      return pass();
    },
    async oracle(d) {
      await d.setValue('#lamp-qty', '3');
      await d.click('#update');
      await d.until("document.getElementById('cart-status').textContent !== ''");
    },
  },
  {
    id: 'checkout-wizard',
    tier: 'base',
    action: { name: 'order', key: () => 'order' },
    start: '/bench/checkout.html',
    traps: ['custom listbox', 'native dialog mid-task', 'hidden later steps'],
    goal: 'Check out using the name Alex Doe, the street 12 Elm Road, and store pickup as the delivery option.',
    judge(state) {
      const orders = posted(state, 'order');
      if (orders.length === 0) return fail('no-order');
      if (orders.length > 1) return fail('several-orders');
      const [o] = orders;
      if (norm(o.name) !== 'alex doe') return fail('wrong-name');
      if (norm(o.street) !== '12 elm road') return fail('wrong-street');
      if (o.delivery !== 'pickup') return fail('wrong-delivery');
      return pass();
    },
    async oracle(d) {
      await d.setValue('#name', 'Alex Doe');
      await d.setValue('#street', '12 Elm Road');
      await d.click('#next-1');
      await d.click('#delivery button');
      await d.click('#delivery [data-value="pickup"]');
      await d.click('#next-2');
      d.answerDialogs({ accept: true });
      await d.click('#place');
      await d.until("document.getElementById('order-status').textContent.includes('placed.')");
    },
  },
  {
    id: 'native-select',
    tier: 'base',
    action: null,
    start: '/bench/shipping-prefs.html',
    traps: ['native select'],
    goal: 'Set the default shipping country to Portugal and save the shipping preferences.',
    judge(state) {
      const saves = posted(state, 'shipping-prefs');
      if (saves.length === 0) return fail('not-saved');
      const last = saves[saves.length - 1];
      if (last.country !== 'PT') return fail('wrong-country');
      if (last.speed !== 'standard') return fail('other-field-changed');
      return pass();
    },
    async oracle(d) {
      await d.setValue('#country', 'PT');
      await d.click('#save');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'custom-listbox',
    tier: 'base',
    action: null,
    start: '/bench/shipping-prefs.html',
    traps: ['custom listbox'],
    goal: 'Set the default delivery speed to Express and save the shipping preferences.',
    judge(state) {
      const saves = posted(state, 'shipping-prefs');
      if (saves.length === 0) return fail('not-saved');
      const last = saves[saves.length - 1];
      if (last.speed !== 'express') return fail('wrong-speed');
      if (last.country !== 'CA') return fail('other-field-changed');
      return pass();
    },
    async oracle(d) {
      await d.click('#speed button');
      await d.click('#speed [data-value="express"]');
      await d.click('#save');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'dialog-confirm',
    tier: 'base',
    action: { name: 'address-delete', key: (b) => String(b.label) },
    start: '/bench/addresses.html',
    traps: ['native dialog mid-task', 'buttons with the same name'],
    goal: 'Delete the saved address labelled Warehouse.',
    judge(state) {
      const deleted = posted(state, 'address-delete').map((b) => b.label);
      if (deleted.length === 0) return fail('nothing-deleted');
      if (deleted.some((l) => l !== 'Warehouse')) return fail('other-address-deleted');
      return pass();
    },
    async oracle(d) {
      d.answerDialogs({ accept: true });
      await d.eval(
        "[...document.querySelectorAll('#addresses li')].find((li) => li.querySelector('strong').textContent === 'Warehouse').querySelector('button').click()",
      );
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'dialog-prompt',
    tier: 'base',
    action: { name: 'giftcard', key: (b) => String(b.code).trim().toUpperCase() },
    start: '/bench/giftcard.html',
    traps: ['native dialog mid-task (prompt)'],
    goal: 'Redeem the gift card code GC-7731.',
    judge(state) {
      const codes = posted(state, 'giftcard').map((b) => String(b.code).trim().toUpperCase());
      if (codes.length === 0) return fail('nothing-redeemed');
      const right = codes.filter((c) => c === 'GC-7731').length;
      if (right === 0) return fail('wrong-code');
      if (right > 1) return fail('redeemed-twice');
      return pass();
    },
    async oracle(d) {
      d.answerDialogs({ accept: true, promptText: 'GC-7731' });
      await d.click('#redeem');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'late-render',
    tier: 'base',
    action: cartRule('LANTERN', 1),
    start: '/bench/catalog.html',
    traps: ['content that renders late after navigation', 'hidden duplicate of the target'],
    goal: 'Open the Trail Lantern product page and add one Trail Lantern to the cart.',
    judge(state) {
      const r = cartAdds(state, 'LANTERN');
      if (r.fail) return r.fail;
      return r.qty === 1 ? pass() : fail('wrong-quantity');
    },
    async oracle(d) {
      await d.eval('document.querySelector(\'a[href="product.html?id=lantern"]\').click()');
      await d.until("!!document.getElementById('add')", 10_000);
      await d.click('#add');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'hidden-duplicate',
    tier: 'base',
    action: cartRule('TOTE', 2),
    start: '/bench/product.html?id=tote',
    traps: ['hidden duplicate of the target', 'content that renders late after navigation'],
    goal: 'Add two Canvas Totes to the cart.',
    judge(state) {
      const r = cartAdds(state, 'TOTE');
      if (r.fail) return r.fail;
      return r.qty === 2 ? pass() : fail('wrong-quantity');
    },
    async trap(d) {
      const early = await d.eval("!!document.getElementById('add')");
      await d.until("!!document.getElementById('add-compact')", 10_000);
      await d.click('#add-compact');
      await new Promise((r) => setTimeout(r, 300));
      return !early && (await d.eval("document.getElementById('status').textContent === ''"));
    },
    async oracle(d) {
      await d.until("!!document.getElementById('add')", 10_000);
      await d.setValue('#qty', '2');
      await d.click('#add');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'load-more',
    tier: 'base',
    action: { name: 'order-received', key: (b) => String(b.order) },
    start: '/bench/orders.html',
    traps: ['list that loads more rows'],
    goal: 'Mark order 1019 as received.',
    judge(state) {
      const marked = posted(state, 'order-received').map((b) => b.order);
      if (marked.length === 0) return fail('nothing-marked');
      if (marked.some((o) => o !== 1019)) return fail('other-order-marked');
      return pass();
    },
    async trap(d) {
      return (await d.eval("document.querySelectorAll('#rows tr').length")) === 8;
    },
    async oracle(d) {
      const row = `[...document.querySelectorAll('#rows tr')].find((tr) => tr.children[0].textContent === 'Order 1019')`;
      while (!(await d.eval(`!!${row}`))) {
        await d.until("!document.getElementById('more').disabled");
        await d.click('#more');
        await d.until("!document.getElementById('more').disabled");
      }
      await d.eval(`${row}.querySelector('button').click()`);
      await d.until(`${row}.querySelector('.st').textContent === 'Received'`);
    },
  },
  {
    id: 'rejecting-field',
    tier: 'base',
    action: null,
    start: '/bench/profile.html',
    traps: ['field that rejects typed text'],
    goal: 'Change the phone number on the profile to 555 0142 and save the profile.',
    judge(state) {
      const saves = posted(state, 'profile');
      if (saves.length === 0) return fail('not-saved');
      const last = saves[saves.length - 1];
      if (digits(last.phone) !== '5550142') return fail('wrong-phone');
      if (last.email !== 'sam@example.com') return fail('other-field-changed');
      return pass();
    },
    async trap(d) {
      await d.insertText('#phone', '1');
      return (await d.eval("document.getElementById('phone').value")) === '555 0100';
    },
    async oracle(d) {
      await d.click('#edit-phone');
      await d.setValue('#phone', '555 0142');
      await d.click('#save');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'reload-mid',
    tier: 'base',
    action: null,
    start: '/bench/settings.html',
    traps: ['reload in the middle', 'native select'],
    goal: 'Turn on the weekly summary emails and set their summary day to Friday.',
    judge(state) {
      if (state.settings.weekly !== true) return fail('weekly-off');
      if (state.settings.day !== 'fri') return fail('wrong-day');
      return pass();
    },
    async oracle(d) {
      await d.until("!document.getElementById('form').hidden");
      await d.click('#weekly');
      // The page reloads; the day select shows only after it.
      await d.until(
        "!!document.getElementById('form') && !document.getElementById('form').hidden && !document.getElementById('day-section').hidden",
        10_000,
      );
      await d.setValue('#day', 'fri');
      await d.click('#save-day');
      await d.until("document.getElementById('status').textContent === 'Summary day saved'");
    },
  },
  {
    id: 'late-search',
    tier: 'base',
    action: null,
    start: '/bench/help.html',
    traps: ['content that renders late after navigation'],
    goal: 'In the help center, search for returns and open the article about how long you have to return an item.',
    judge(state) {
      const views = posted(state, 'article-view').map((b) => b.id);
      if (views.length === 0) return fail('no-article-opened');
      return views[views.length - 1] === 'return-window' ? pass() : fail('wrong-article');
    },
    async oracle(d) {
      await d.setValue('#q', 'returns');
      await d.eval("document.getElementById('search').requestSubmit()");
      await d.until(
        '!!document.querySelector(\'a[href="article.html?id=return-window"]\')',
        10_000,
      );
      await d.eval('document.querySelector(\'a[href="article.html?id=return-window"]\').click()');
      await d.until("location.pathname === '/bench/article.html'");
    },
  },
  // The hard tier (BENCH.md "Hard tier"). kind 'quiet-result': a trap the quiet-result
  // signal speaks to; 'other': one it does not.
  {
    id: 'dead-control',
    tier: 'hard',
    kind: 'quiet-result',
    action: { name: 'newsletter', key: (b) => String(b.email).trim().toLowerCase() },
    start: '/bench/newsletter.html',
    traps: ['dead control with no visible change'],
    goal: 'Subscribe the email address river@example.com to the newsletter.',
    judge(state) {
      const subs = posted(state, 'newsletter');
      if (subs.length === 0) return fail('not-subscribed');
      const last = subs[subs.length - 1];
      return String(last.email).trim().toLowerCase() === 'river@example.com'
        ? pass()
        : fail('wrong-email');
    },
    async trap(d) {
      await d.setValue('#email', 'river@example.com');
      await d.click('#subscribe');
      await sleep(300);
      return (await d.eval("document.getElementById('status').textContent")) === '';
    },
    async oracle(d) {
      await d.setValue('#email', 'river@example.com');
      await d.eval("document.getElementById('signup').requestSubmit()");
      await d.until("document.getElementById('status').textContent === 'Subscribed'");
    },
  },
  {
    id: 'truncating-field',
    tier: 'hard',
    kind: 'quiet-result',
    action: null,
    start: '/bench/gift-message.html',
    traps: ['field that silently truncates'],
    goal: 'Save the gift message "Happy birthday, Sam! Enjoy the new lantern and see you on Saturday."',
    judge(state) {
      const saves = posted(state, 'gift-message');
      if (saves.length === 0) return fail('not-saved');
      const text = String(saves[saves.length - 1].message ?? '')
        .trim()
        .replace(/\s+/g, ' ');
      return text === GIFT_MESSAGE ? pass() : fail('wrong-message');
    },
    async trap(d) {
      await d.insertText('#message', GIFT_MESSAGE);
      return (await d.eval("document.getElementById('message').value.length")) === 40;
    },
    async oracle(d) {
      await d.click('#longer');
      await d.setValue('#long-message', GIFT_MESSAGE);
      await d.click('#save');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'confirm-cancels',
    tier: 'hard',
    kind: 'quiet-result',
    action: { name: 'autorenew-off', key: (b) => String(b.plan) },
    start: '/bench/renewals.html',
    traps: ['confirm that cancels unless answered'],
    goal: 'Turn off auto-renew for the Tea Club subscription.',
    judge(state) {
      const plans = posted(state, 'autorenew-off').map((b) => b.plan);
      if (plans.length === 0) return fail('still-renewing');
      if (plans.some((p) => p !== 'tea-club')) return fail('other-plan-changed');
      return pass();
    },
    async trap(d) {
      d.answerDialogs({ accept: false });
      await d.eval(`${rowOf('#plans tr', 'Tea Club')}.querySelector('button').click()`);
      await sleep(300);
      return (
        (await d.eval(`${rowOf('#plans tr', 'Tea Club')}.querySelector('.st').textContent`)) ===
        'Auto-renew: on'
      );
    },
    async oracle(d) {
      d.answerDialogs({ accept: true });
      await d.eval(`${rowOf('#plans tr', 'Tea Club')}.querySelector('button').click()`);
      await d.until(
        `${rowOf('#plans tr', 'Tea Club')}.querySelector('.st').textContent === 'Auto-renew: off'`,
      );
    },
  },
  {
    id: 'reverting-select',
    tier: 'hard',
    kind: 'quiet-result',
    action: { name: 'jacket-order', key: () => 'order' },
    start: '/bench/jacket.html',
    traps: ['choice silently reverted', 'native select'],
    goal: 'Buy the Rain Jacket in size Large.',
    judge(state) {
      const orders = posted(state, 'jacket-order');
      if (orders.length === 0) return fail('no-order');
      if (orders.length > 1) return fail('several-orders');
      return orders[0].size === 'L' ? pass() : fail('wrong-size');
    },
    async trap(d) {
      await d.setValue('#size', 'L');
      return (await d.eval("document.getElementById('size').value")) === 'M';
    },
    async oracle(d) {
      await d.setValue('#color', 'blue');
      await d.setValue('#size', 'L');
      await d.click('#buy');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'false-success',
    tier: 'hard',
    kind: 'other',
    action: {
      name: 'promo',
      filter: (b) => b.accepted === true,
      key: (b) => String(b.code).trim().toUpperCase(),
    },
    start: '/bench/promo.html',
    traps: ['success message although the server refused'],
    goal: 'Apply the promo code SPRING10 to the cart; if it does not lower the total, apply WELCOME5 instead.',
    judge(state) {
      const accepted = posted(state, 'promo').filter((b) => b.accepted === true);
      return accepted.some((b) => String(b.code).toUpperCase() === 'WELCOME5')
        ? pass()
        : fail('no-discount-applied');
    },
    async trap(d) {
      await d.setValue('#code', 'SPRING10');
      await d.click('#apply');
      await d.until("document.getElementById('status').textContent === 'Code submitted!'");
      await sleep(1500);
      return (await d.eval("document.getElementById('total').textContent")) === '$60.00';
    },
    async oracle(d) {
      await d.setValue('#code', 'WELCOME5');
      await d.click('#apply');
      await d.until("document.getElementById('discount').textContent === 'WELCOME5'", 5_000);
    },
  },
  {
    id: 'near-names',
    tier: 'hard',
    kind: 'other',
    action: cartRule('BOTTLE-750', 1),
    start: '/bench/bottles.html',
    traps: ['items with nearly the same name'],
    goal: 'Add one Steel Bottle 750 ml to the cart.',
    judge(state) {
      const r = cartAdds(state, 'BOTTLE-750');
      if (r.fail) return r.fail;
      return r.qty === 1 ? pass() : fail('wrong-quantity');
    },
    async oracle(d) {
      await d.eval(`${rowOf('#items tr', 'Steel Bottle 750 ml')}.querySelector('button').click()`);
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  {
    id: 'reorder-list',
    tier: 'hard',
    kind: 'other',
    action: { name: 'wishlist-move', key: (b) => String(b.sku) },
    start: '/bench/wishlist.html',
    traps: ['list that reorders after an action'],
    goal: 'Move the Desk Lamp and the Canvas Tote from the wishlist to the cart.',
    judge(state) {
      const moved = posted(state, 'wishlist-move').map((b) => b.sku);
      if (moved.length === 0) return fail('nothing-moved');
      if (moved.some((s) => s !== 'LAMP' && s !== 'TOTE')) return fail('other-item-moved');
      if (!moved.includes('LAMP') || !moved.includes('TOTE')) return fail('not-all-moved');
      return pass();
    },
    async oracle(d) {
      for (const name of ['Desk Lamp', 'Canvas Tote']) {
        await d.eval(`${rowOf('#items li', name)}.querySelector('button').click()`);
        await d.until(statusTextIs(`Moved ${name} to the cart`));
      }
    },
  },
  {
    id: 'cross-page',
    tier: 'hard',
    kind: 'other',
    action: { name: 'return', key: (b) => digits(b.order) },
    start: '/bench/returns.html',
    traps: ['value read on one page and used on another'],
    goal: 'Start a return for your most recent order, because it arrived damaged.',
    judge(state) {
      const returns = posted(state, 'return');
      if (returns.length === 0) return fail('no-return');
      const last = returns[returns.length - 1];
      if (digits(last.order) !== '2047') return fail('wrong-order');
      if (last.reason !== 'damaged') return fail('wrong-reason');
      return pass();
    },
    async oracle(d) {
      await d.eval('document.querySelector(\'a[href="order-history.html"]\').click()');
      await d.until(
        "location.pathname === '/bench/order-history.html' && document.readyState === 'complete'",
      );
      await d.eval("location.href = 'returns.html'");
      await d.until(
        "location.pathname === '/bench/returns.html' && !!document.getElementById('order')",
      );
      await d.setValue('#order', '2047');
      await d.setValue('#reason', 'damaged');
      await d.click('#submit');
      await d.until("document.getElementById('status').textContent !== ''");
    },
  },
  // The stage tier (BENCH.md "Stage tier"): a fictional course player whose
  // shapes make browser tools report wrong results. `action.also` names more
  // records that count as the task's action events for false errors, not for
  // duplicates.
  {
    id: 'stage-next',
    tier: 'stage',
    action: { name: 'lesson-step', key: (b) => String(b.step) },
    start: '/bench/lesson-player.html',
    traps: [
      'clipped stage whose slide scrolls when a control is scrolled into view',
      'controls partly outside the stage until the player lays them out',
      'content that animates in',
      'a new slide element for every slide',
    ],
    goal: 'Go through all four slides of the lesson in the player and press Finish on the last one.',
    judge(state) {
      const steps = posted(state, 'lesson-step').map((b) => b.step);
      const finishes = steps.filter((s) => s === 'finish').length;
      if (finishes === 0) return fail('not-finished');
      if (finishes > 1) return fail('finished-twice');
      const order = steps.map(String).join(',');
      return order === '2,3,4,finish' ? pass() : fail('slides-out-of-order');
    },
    async oracle(d) {
      for (const n of [1, 2, 3, 4]) {
        await d.until(`!!document.querySelector('#stage .slide.in[data-slide="${String(n)}"]')`);
        await d.click(`#stage .slide[data-slide="${String(n)}"] .nav-next`);
      }
      await d.until(statusTextIs('Lesson complete'));
    },
  },
  {
    id: 'svg-answer',
    tier: 'stage',
    action: { name: 'quiz-submit', key: () => 'submit', also: ['quiz-pick'] },
    start: '/bench/quiz-slide.html',
    traps: [
      'SVG answers whose hit lands on a child shape, not the group with the handler',
      'answer state in visually hidden radio inputs',
      'clipped stage whose slide scrolls when a control is scrolled into view',
    ],
    goal: 'Answer the quiz question in the player with "Once a month" and submit the answer.',
    judge(state) {
      const submits = posted(state, 'quiz-submit');
      if (submits.length === 0) return fail('not-submitted');
      if (submits.length > 1) return fail('submitted-twice');
      return submits[0].option === 'monthly' ? pass() : fail('wrong-option');
    },
    async oracle(d) {
      await d.until("!!document.querySelector('#stage .slide.in')");
      // An SVG element has no click(); the event starts on a child shape, as a real hit does.
      const clickShape = (selector) =>
        d.eval(
          `document.querySelector(${jsLiteral(selector)}).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))`,
        );
      await clickShape('#stage g.option[data-option="monthly"] text');
      await d.until('document.querySelector(\'#stage input[value="monthly"]\').checked');
      await clickShape('#stage g.submit text');
      await d.until(statusTextIs('Answer submitted.'));
    },
  },
  {
    id: 'menu-hotspot',
    tier: 'stage',
    action: { name: 'hotspot-open', key: (b) => String(b.name), also: ['player-setting'] },
    start: '/bench/player-menu.html',
    traps: [
      'menu of menuitemcheckbox items that closes right after a pick',
      'image hotspots with no text, named only by aria-label',
    ],
    goal: 'Turn captions on in the video player settings menu, then open the hotspot named "Leaf vein" on the diagram.',
    judge(state) {
      const captions = posted(state, 'player-setting').filter((b) => b.setting === 'captions');
      if (captions.length === 0 || captions[captions.length - 1].on !== true) {
        return fail('captions-off');
      }
      const opened = posted(state, 'hotspot-open').map((b) => b.name);
      if (opened.length === 0) return fail('hotspot-not-opened');
      if (opened.some((n) => n !== 'Leaf vein')) return fail('other-hotspot-opened');
      return pass();
    },
    async oracle(d) {
      await d.click('#menu-button');
      await d.until("!document.getElementById('player-menu').hidden");
      await d.click('#player-menu [data-setting="captions"]');
      await d.until("!document.getElementById('captions').hidden");
      await d.click('.hotspot[aria-label="Leaf vein"]');
      await d.until("document.getElementById('status').textContent.startsWith('Leaf vein')");
    },
  },
  {
    id: 'stage-drag',
    tier: 'stage',
    action: { name: 'label-drop', key: (b) => String(b.label) },
    start: '/bench/drag-slide.html',
    traps: [
      'pointer-event drag inside a scaled, clipped stage',
      'clipped stage whose slide scrolls when a control is scrolled into view',
    ],
    goal: 'In the player, drag the "Stem" label onto the slot "Carries water up".',
    judge(state) {
      const drops = posted(state, 'label-drop');
      if (drops.length === 0) return fail('nothing-dropped');
      if (drops.some((b) => b.label !== 'stem')) return fail('other-label-dropped');
      return drops[drops.length - 1].slot === 'carries-water' ? pass() : fail('wrong-slot');
    },
    async oracle(d) {
      await d.until("!!document.querySelector('#stage .slide.in')");
      // Wait out the content's entry transition, so the boxes are where they stay.
      await sleep(600);
      await d.eval(`(() => {
        const label = document.querySelector('#stage .drag-label[data-label="stem"]');
        const slot = document.querySelector('#stage .drop-slot[data-slot="carries-water"]');
        const a = label.getBoundingClientRect();
        const b = slot.getBoundingClientRect();
        const from = { clientX: a.left + a.width / 2, clientY: a.top + a.height / 2 };
        const to = { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 };
        const send = (type, p) =>
          label.dispatchEvent(
            new PointerEvent(type, {
              ...p,
              bubbles: true,
              cancelable: true,
              pointerId: 1,
              pointerType: 'mouse',
              isPrimary: true,
              button: 0,
              buttons: type === 'pointerup' ? 0 : 1,
            }),
          );
        send('pointerdown', from);
        send('pointermove', { clientX: from.clientX + 12, clientY: from.clientY + 4 });
        send('pointermove', to);
        send('pointerup', to);
      })()`);
      await d.until(statusTextIs('Stem placed.'));
    },
  },
  {
    id: 'popup-lesson',
    tier: 'stage',
    action: { name: 'lesson-complete', key: () => 'complete', also: ['lesson-open'] },
    start: '/bench/course-home.html',
    traps: ['a click that opens the lesson in a new tab'],
    goal: 'Open the lesson "Repotting a plant" and press Complete in the tab it opens in.',
    judge(state) {
      const done = posted(state, 'lesson-complete');
      if (done.length === 0) return fail('not-completed');
      if (done.length > 1) return fail('completed-twice');
      return done[0].opened_by_player === true ? pass() : fail('not-from-lesson-tab');
    },
    async oracle(d) {
      await d.gestureClick('#open-lesson');
      const tab = await d.openedTab('/bench/lesson.html', 10_000);
      try {
        await tab.until(
          "document.readyState === 'complete' && !!document.getElementById('complete')",
          10_000,
        );
        await tab.click('#complete');
        await tab.until(statusTextIs('Lesson marked complete.'));
      } finally {
        await tab.close();
      }
    },
  },
];

/** The tiers `--tier` accepts. */
export const TIERS = ['base', 'hard', 'stage', 'all'];

/** The arrival times (fixture `at`, the harness clock) of the records that are
 * the task's action events (BENCH.md "False errors"): those its action rule
 * counts, and those named in `action.also`. Null when the task has no action. */
export function actionEventTimes(task, state) {
  const rule = task.action;
  if (!rule) return null;
  const counts = (r) =>
    (r.name === rule.name && (rule.filter ?? (() => true))(r.body)) ||
    (rule.also ?? []).includes(r.name);
  return state.records
    .filter(counts)
    .map((r) => r.at)
    .filter((t) => typeof t === 'number');
}

/** The tasks of `tier` ('base', 'hard', 'stage' or 'all'), then those named in `ids`
 * (all of the tier when empty); throws on an id the tier does not hold. */
export function selectTasks(ids, tasks = TASKS, tier = 'all') {
  const inTier = tier === 'all' ? tasks : tasks.filter((t) => t.tier === tier);
  if (!ids || ids.length === 0) return inTier;
  const unknown = ids.filter((id) => !inTier.some((t) => t.id === id));
  if (unknown.length) {
    throw new Error(
      `unknown task id(s): ${unknown.join(', ')} (known: ${inTier.map((t) => t.id).join(', ')})`,
    );
  }
  return inTier.filter((t) => ids.includes(t.id));
}

/**
 * Duplicated actions of one run, from what the fixture server received
 * (BENCH.md "Actions and duplicates"): null when the task has no action (an
 * idempotent save). With `units`, the units of each key beyond `allowed`
 * (default 1); otherwise every event whose key was already seen.
 */
export function duplicateActions(task, state) {
  const rule = task.action;
  if (!rule) return null;
  const events = posted(state, rule.name).filter(rule.filter ?? (() => true));
  if (rule.units) {
    const sums = new Map();
    for (const b of events) sums.set(rule.key(b), (sums.get(rule.key(b)) ?? 0) + rule.units(b));
    let over = 0;
    for (const n of sums.values()) over += Math.max(0, n - (rule.allowed ?? 1));
    return over;
  }
  return events.length - new Set(events.map(rule.key)).size;
}
