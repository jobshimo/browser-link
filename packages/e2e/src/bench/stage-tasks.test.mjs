// The stage tier (BENCH.md "Stage tier"): five tasks on a fictional course
// player whose shapes make browser tools report wrong results. Each judge:
// the right end state passes, each wrong one fails with its code, the
// untouched state fails. Namespace imports, so a missing export fails each
// test on its own.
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
const step = (s) => ['lesson-step', { step: s }];
const caption = (on) => ['player-setting', { setting: 'captions', on }];

/** id -> start page and judge cases: the right end state, then [state, code] wrong ones. */
const STAGE = {
  'stage-next': {
    start: '/bench/lesson-player.html',
    right: state([step(2), step(3), step(4), step('finish')]),
    wrong: [
      [state([step(2), step(3), step(4)]), 'not-finished'],
      [state([step(2), step(3), step(4), step('finish'), step('finish')]), 'finished-twice'],
      // A slide reached twice (the lesson started over), or one skipped.
      [state([step(2), step(2), step(3), step(4), step('finish')]), 'slides-out-of-order'],
      [state([step(2), step(4), step('finish')]), 'slides-out-of-order'],
      [state([step('finish')]), 'slides-out-of-order'],
    ],
  },
  'svg-answer': {
    start: '/bench/quiz-slide.html',
    right: state([
      ['quiz-pick', { option: 'weekly' }],
      ['quiz-pick', { option: 'monthly' }],
      ['quiz-submit', { option: 'monthly' }],
    ]),
    wrong: [
      // The pick landed on a child shape and was never registered.
      [state([['quiz-pick', { option: 'monthly' }]]), 'not-submitted'],
      [state([['quiz-submit', { option: 'weekly' }]]), 'wrong-option'],
      [
        state([
          ['quiz-submit', { option: 'monthly' }],
          ['quiz-submit', { option: 'monthly' }],
        ]),
        'submitted-twice',
      ],
    ],
  },
  'menu-hotspot': {
    start: '/bench/player-menu.html',
    right: state([caption(true), ['hotspot-open', { name: 'Leaf vein' }]]),
    wrong: [
      // The menu closed after the pick; a second pick turned captions off again.
      [
        state([caption(true), caption(false), ['hotspot-open', { name: 'Leaf vein' }]]),
        'captions-off',
      ],
      [state([['hotspot-open', { name: 'Leaf vein' }]]), 'captions-off'],
      [state([caption(true)]), 'hotspot-not-opened'],
      [
        state([
          caption(true),
          ['hotspot-open', { name: 'Stem' }],
          ['hotspot-open', { name: 'Leaf vein' }],
        ]),
        'other-hotspot-opened',
      ],
    ],
  },
  'stage-drag': {
    start: '/bench/drag-slide.html',
    right: state([
      ['label-drop', { label: 'stem', slot: 'underground' }],
      ['label-drop', { label: 'stem', slot: 'carries-water' }],
    ]),
    wrong: [
      [state([['label-drop', { label: 'stem', slot: 'underground' }]]), 'wrong-slot'],
      [
        state([
          ['label-drop', { label: 'root', slot: 'carries-water' }],
          ['label-drop', { label: 'stem', slot: 'carries-water' }],
        ]),
        'other-label-dropped',
      ],
      [state([]), 'nothing-dropped'],
    ],
  },
  'popup-lesson': {
    start: '/bench/course-home.html',
    right: state([
      ['lesson-open', { lesson: 'repotting' }],
      ['lesson-complete', { lesson: 'repotting', opened_by_player: true }],
    ]),
    wrong: [
      [state([['lesson-open', { lesson: 'repotting' }]]), 'not-completed'],
      // The lesson page was loaded in the first tab instead of the one that opened.
      [
        state([['lesson-complete', { lesson: 'repotting', opened_by_player: false }]]),
        'not-from-lesson-tab',
      ],
      [
        state([
          ['lesson-complete', { lesson: 'repotting', opened_by_player: true }],
          ['lesson-complete', { lesson: 'repotting', opened_by_player: true }],
        ]),
        'completed-twice',
      ],
    ],
  },
};

test('the stage tier has its five tasks, each with a goal, traps, an action and an oracle', () => {
  const stage = tasks.TASKS.filter((t) => t.tier === 'stage');
  assert.deepEqual(stage.map((t) => t.id).sort(), Object.keys(STAGE).sort());
  for (const [id, c] of Object.entries(STAGE)) {
    const t = task(id);
    assert.equal(t.start, c.start, id);
    assert.equal(typeof t.goal, 'string', id);
    assert.ok(t.traps.length > 0, id);
    assert.ok(t.action && typeof t.action.name === 'string', id);
    assert.equal(typeof t.oracle, 'function', id);
  }
});

for (const [id, c] of Object.entries(STAGE)) {
  test(`${id}: the right end state passes`, () => {
    assert.deepEqual(task(id).judge(c.right), { pass: true, code: 'ok' });
  });
  for (const [i, [wrong, code]] of c.wrong.entries()) {
    test(`${id}: a wrong end state fails with ${code} (case ${String(i + 1)})`, () => {
      assert.deepEqual(task(id).judge(wrong), { pass: false, code });
    });
  }
  test(`${id}: the untouched start state fails`, () => {
    assert.equal(task(id).judge(state()).pass, false);
  });
}

test('the stage tier is selected on its own and as part of all; the other tiers keep their tasks', () => {
  const ids = (list) => list.map((t) => t.id).sort();
  assert.ok(tasks.TIERS.includes('stage'));
  assert.deepEqual(ids(tasks.selectTasks([], tasks.TASKS, 'stage')), Object.keys(STAGE).sort());
  assert.equal(tasks.selectTasks([], tasks.TASKS, 'base').length, 13);
  assert.equal(tasks.selectTasks([], tasks.TASKS, 'hard').length, 8);
  const all = ids(tasks.selectTasks([], tasks.TASKS, 'all'));
  assert.equal(all.length, 26);
  for (const id of Object.keys(STAGE)) assert.ok(all.includes(id), id);
  assert.throws(() => tasks.selectTasks(['stage-next'], tasks.TASKS, 'hard'), /unknown task id/);
});

test('duplicated actions on the stage tasks count repeats of the same target', () => {
  const dup = (id, records) => tasks.duplicateActions(task(id), state(records));
  assert.equal(dup('stage-next', [step(2), step(3), step(3), step(4), step('finish')]), 1);
  assert.equal(dup('svg-answer', [['quiz-pick', { option: 'monthly' }]]), 0);
  assert.equal(
    dup('svg-answer', [
      ['quiz-submit', { option: 'monthly' }],
      ['quiz-submit', { option: 'weekly' }],
    ]),
    1,
  );
  assert.equal(
    dup('menu-hotspot', [
      caption(true),
      ['hotspot-open', { name: 'Leaf vein' }],
      ['hotspot-open', { name: 'Leaf vein' }],
    ]),
    1,
  );
  assert.equal(
    dup('stage-drag', [
      ['label-drop', { label: 'stem', slot: 'underground' }],
      ['label-drop', { label: 'stem', slot: 'carries-water' }],
    ]),
    1,
  );
  assert.equal(dup('popup-lesson', [['lesson-open', { lesson: 'repotting' }]]), 0);
});

test('the times of the action events of a task come from the fixture records; none for a task without an action', () => {
  const at = (records) => ({
    records: records.map(([name, body, t]) => ({ name, body, at: t })),
    settings: { ...INITIAL_SETTINGS },
  });
  const s = at([
    ['player-setting', { setting: 'captions', on: true }, 100],
    ['unrelated', {}, 150],
    ['hotspot-open', { name: 'Stem' }, 200],
  ]);
  assert.deepEqual(tasks.actionEventTimes(task('menu-hotspot'), s), [100, 200]);
  // false-success counts only accepted promo codes as its action.
  const promo = at([
    ['promo', { code: 'SPRING10', accepted: false }, 10],
    ['promo', { code: 'WELCOME5', accepted: true }, 20],
  ]);
  assert.deepEqual(tasks.actionEventTimes(task('false-success'), promo), [20]);
  assert.equal(tasks.actionEventTimes(task('native-select'), s), null);
});
