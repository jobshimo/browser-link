// performSelect on fakes: the order of its page steps, its
// refusals, the sensitive-field rule, and the tool through the registry.
import { describe, expect, test } from 'vitest';
import { buildSelectOptionJs, type SelectChoice } from '../inpage/builders.js';
import * as builderExports from '../inpage/builders.js';
import { createManualClock } from '../ports/contract/index.js';
import type { Settler } from '../ports/page-driver.js';
import { TOOL_REGISTRY } from '../tools/catalog.js';
import { dispatchTool, type Transport } from '../tools/registry.js';
import type { Requirement, ToolDeps } from '../tools/requirement.js';
import { performSelect } from './perform-select.js';

const BANANA: SelectChoice = { by: 'value', value: 'b' };
const check = (
  choice: SelectChoice = BANANA,
  target: { selector?: string; ref?: string } = { selector: '#fruit' },
) => buildSelectOptionJs({ ...target, choice, apply: false });
const apply = (
  choice: SelectChoice = BANANA,
  target: { selector?: string; ref?: string } = { selector: '#fruit' },
) => buildSelectOptionJs({ ...target, choice, apply: true });
/** The read-back after settle:
 * `buildSelectHeldJs` answers what the select holds. Looked up by name so
 * this file still compiles before it exists; a test that needs it fails. */
type HeldBuilder = (target: { selector?: string; ref?: string }) => string;
function heldBuilder(): HeldBuilder | undefined {
  return (builderExports as unknown as Record<string, HeldBuilder | undefined>).buildSelectHeldJs;
}
const held = (target: { selector?: string; ref?: string } = { selector: '#fruit' }): string => {
  const build = heldBuilder();
  if (!build) throw new Error('buildSelectHeldJs is not exported by inpage/builders.ts yet');
  return build(target);
};
const CHOSEN = { ok: true, value: 'b', label: 'Banana', index: 1, sensitive_field: false };
/** The read-back of a select whose page kept Banana. */
const HELD_BANANA = {
  ok: true,
  held: [{ value: 'b', label: 'Banana', index: 1 }],
  sensitive_field: false,
};
const ONLY_EVALUATOR = new Set<Requirement>(['evaluator', 'settler']);

interface Fake {
  deps: ToolDeps;
  log: string[];
}

/** A page: `answers` per expression (a thrown Error rejects). */
function fake(answers: Record<string, unknown>): Fake {
  const log: string[] = [];
  const evaluate = <T>(expression: string): Promise<T> => {
    for (const [name, choice, target] of [
      ['check', BANANA, { selector: '#fruit' }],
      ['check:ref', BANANA, { ref: 'k3x9ab:e7' }],
      ['check:label', { by: 'label', label: 'Banana' }, { selector: '#fruit' }],
      ['check:index', { by: 'index', index: 7 }, { selector: '#fruit' }],
    ] as const) {
      if (expression === check(choice, target)) log.push(name);
      if (expression === apply(choice, target)) log.push(name.replace('check', 'apply'));
    }
    const build = heldBuilder();
    if (build && expression === build({ selector: '#fruit' })) log.push('held');
    const answer = Object.hasOwn(answers, expression) ? answers[expression] : true;
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer as T);
  };
  const settler: Settler = {
    mark: () => {
      log.push('mark');
      return Promise.resolve({ kind: 'none' });
    },
    settle: () => {
      log.push('settle');
      return Promise.resolve(undefined);
    },
  };
  return {
    deps: {
      evaluator: { evaluate },
      keyboard: { key: () => Promise.resolve(), insertText: () => Promise.resolve() },
      pointer: { mouse: () => Promise.resolve() },
      settler,
      clock: createManualClock(),
    },
    log,
  };
}

describe('performSelect', () => {
  test('check, mark, apply, settle; the result names the option chosen', async () => {
    const { deps, log } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: HELD_BANANA,
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: {
        ok: true,
        selector: '#fruit',
        value: 'b',
        label: 'Banana',
        index: 1,
        changed: true,
        sensitive_field: false,
        watched_ms: 0,
      },
    });
    expect(log).toEqual(['check', 'mark', 'apply', 'settle', 'held']);
  });

  test('by ref: the ref is echoed, and reresolved / multiple are carried', async () => {
    const target = { ref: 'k3x9ab:e7' };
    const { deps } = fake({
      [check(BANANA, target)]: CHOSEN,
      [apply(BANANA, target)]: {
        ...CHOSEN,
        multiple: true,
        reresolved: true,
        changed: false,
        before: [1],
      },
      [held(target)]: { ...HELD_BANANA, multiple: true },
    });
    expect(await performSelect(deps, { ref: 'k3x9ab:e7', value: 'b' })).toEqual({
      ok: true,
      result: {
        ok: true,
        ref: 'k3x9ab:e7',
        value: 'b',
        label: 'Banana',
        index: 1,
        multiple: true,
        reresolved: true,
        changed: false,
        sensitive_field: false,
        watched_ms: 0,
      },
    });
  });

  test('not a <select>: refused before anything changes, naming the tag only', async () => {
    const { deps, log } = fake({ [check()]: { ok: false, reason: 'not-select', tag: 'input' } });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error:
        'Element #fruit is a <input>, not a native <select>, so nothing was selected: browser.select only sets a native <select>; for a custom dropdown, click it open, then click the option',
    });
    expect(log).toEqual(['check']);
  });

  test('an <option> as the target: points at its <select>', async () => {
    const { deps } = fake({ [check()]: { ok: false, reason: 'not-select', tag: 'option' } });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error:
        'Element #fruit is an <option>, not a <select>, so nothing was selected: target the <select> that holds it and name the option by value, label or index',
    });
  });

  test('a disabled select', async () => {
    const { deps } = fake({ [check()]: { ok: false, reason: 'disabled', sensitive_field: false } });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error:
        'Element #fruit is disabled, so no option was selected: wait until it is enabled, or find the control that enables it',
    });
  });

  test('a disabled option, by what the agent asked for', async () => {
    const { deps } = fake({
      [check()]: { ok: false, reason: 'option-disabled', index: 1, sensitive_field: false },
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error: 'The option with value "b" of #fruit is disabled, so nothing was selected',
    });
  });

  test('no such value, label or index: the count, never another option text', async () => {
    const none = { ok: false, reason: 'no-option', count: 3, sensitive_field: false };
    const label: SelectChoice = { by: 'label', label: 'Banana' };
    const index: SelectChoice = { by: 'index', index: 7 };
    const { deps } = fake({
      [check()]: none,
      [check(label)]: none,
      [check(index)]: none,
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error: 'No option of #fruit has value "b" (it has 3 options), so nothing was selected',
    });
    expect(await performSelect(deps, { selector: '#fruit', label: 'Banana' })).toEqual({
      ok: false,
      error: 'No option of #fruit is labelled "Banana" (it has 3 options), so nothing was selected',
    });
    expect(await performSelect(deps, { selector: '#fruit', index: 7 })).toEqual({
      ok: false,
      error: 'No option of #fruit is at index 7 (it has 3 options), so nothing was selected',
    });
  });

  test('not found, invalid selector and a stale ref read as for type', async () => {
    const { deps } = fake({
      [check()]: { ok: false, reason: 'not-found' },
      [check(BANANA, { ref: 'k3x9ab:e7' })]: {
        ok: false,
        reason: 'ref-stale',
        ref: 'k3x9ab:e7',
        doc_id: 'k3x9ab',
      },
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error: 'Element not found: #fruit',
    });
    expect(await performSelect(deps, { ref: 'k3x9ab:e7', value: 'b' })).toEqual({
      ok: false,
      error:
        'ref-stale: k3x9ab:e7 not found in document k3x9ab: the element is gone, take a new snapshot',
    });
  });

  test('exactly one of value, label or index; exactly one target; a whole index', async () => {
    const { deps, log } = fake({});
    const one = 'select: give exactly one of value, label or index';
    expect(await performSelect(deps, { selector: '#fruit' })).toEqual({ ok: false, error: one });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', index: 1 })).toEqual({
      ok: false,
      error: one,
    });
    expect(await performSelect(deps, { value: 'b' })).toEqual({
      ok: false,
      error: 'select: give exactly one of selector or ref',
    });
    expect(await performSelect(deps, { selector: '#fruit', index: 1.5 })).toEqual({
      ok: false,
      error: 'select: index must be a non-negative integer',
    });
    expect(log).toEqual([]);
  });

  test('a sensitive select: a failure after the check carries sensitive_field: true', async () => {
    const sensitive = { ...CHOSEN, sensitive_field: true };
    const { deps } = fake({
      [check()]: sensitive,
      [apply()]: new Error('Runtime.evaluate failed'),
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error: 'Runtime.evaluate failed',
      sensitive_field: true,
    });
  });

  test('the page changed between check and apply: the apply refusal is reported', async () => {
    const { deps, log } = fake({
      [check()]: CHOSEN,
      [apply()]: { ok: false, reason: 'option-disabled', index: 1, sensitive_field: false },
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: false,
      error: 'The option with value "b" of #fruit is disabled, so nothing was selected',
    });
    expect(log).toEqual(['check', 'mark', 'apply']);
  });
  test('inert or outside an open modal: refused with the reason, nothing applied', async () => {
    for (const [reason, error] of [
      [
        'inert',
        'Element #fruit is inside an inert part of the page, so no option was selected: the page has made it non-interactive (behind a modal, or while it loads); act on what is active first',
      ],
      [
        'outside-modal',
        'Element #fruit is outside the open modal dialog, so no option was selected: answer or close the dialog first, or target a select inside it',
      ],
    ] as const) {
      const { deps, log } = fake({ [check()]: { ok: false, reason, sensitive_field: false } });
      expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
        ok: false,
        error,
      });
      expect(log).toEqual(['check']);
    }
  });

  test('a hidden native select is set, and the result says hidden: true', async () => {
    const { deps } = fake({
      [check()]: { ...CHOSEN, hidden: true },
      [apply()]: { ...CHOSEN, hidden: true, changed: true, before: [0] },
      [held()]: HELD_BANANA,
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: {
        ok: true,
        selector: '#fruit',
        value: 'b',
        label: 'Banana',
        index: 1,
        hidden: true,
        changed: true,
        sensitive_field: false,
        watched_ms: 0,
      },
    });
  });
});

describe('select through the registry: both transports, evaluator and settler only', () => {
  const transports: Transport[] = ['extension', 'cdp-direct'];
  for (const transport of transports) {
    test(`${transport}: a select by value`, async () => {
      const { deps } = fake({
        [check()]: CHOSEN,
        [apply()]: { ...CHOSEN, changed: true, before: [0] },
        [held()]: HELD_BANANA,
      });
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'select', {
          selector: '#fruit',
          value: 'b',
          settle_ms: 0,
        }),
      ).toEqual({
        ok: true,
        result: {
          ok: true,
          selector: '#fruit',
          value: 'b',
          label: 'Banana',
          index: 1,
          changed: true,
          sensitive_field: false,
          watched_ms: 0,
        },
      });
    });

    test(`${transport}: a sensitive select that then fails is the \`sensitive\` kind`, async () => {
      const { deps } = fake({
        [check()]: { ...CHOSEN, sensitive_field: true },
        [apply()]: new Error('gone'),
      });
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'select', {
          selector: '#fruit',
          value: 'b',
        }),
      ).toEqual({ ok: false, failure: { kind: 'sensitive', message: 'gone' } });
    });
  }
});

/*
 * The read-back: after the apply and the
 * settle wait, the select is read again (`buildSelectHeldJs`) and the answer
 * is what it holds. The apply reports the selection it found (`before`, the
 * selected indices) so `changed` compares what the control held before the
 * call with what it holds after.
 */
describe('performSelect reads the select back after settle', () => {
  const APPLE = { value: 'a', label: 'Apple', index: 0 };
  const BANANA_OPTION = { value: 'b', label: 'Banana', index: 1 };
  const holds = (options: object[], sensitive = false) => ({
    ok: true,
    held: options,
    sensitive_field: sensitive,
  });

  test('(a) the change handler puts the old option back: a select-reverted failure naming asked and held', async () => {
    const { deps, log } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: holds([APPLE]),
    });
    const outcome = await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome).not.toHaveProperty('sensitive_field');
    expect(outcome.error.startsWith('select-reverted: ')).toBe(true);
    // What was asked: value, label and index of the requested option.
    for (const part of ['"b"', '"Banana"', 'index 1']) expect(outcome.error).toContain(part);
    // What the control holds after the handlers ran.
    for (const part of ['"a"', '"Apple"', 'index 0']) expect(outcome.error).toContain(part);
    expect(log).toEqual(['check', 'mark', 'apply', 'settle', 'held']);
  });

  test('(b) the choice sticks: ok as today, plus watched_ms', async () => {
    const { deps, log } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: holds([BANANA_OPTION]),
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: {
        ok: true,
        selector: '#fruit',
        value: 'b',
        label: 'Banana',
        index: 1,
        changed: true,
        sensitive_field: false,
        watched_ms: expect.any(Number),
      },
    });
    expect(log).toEqual(['check', 'mark', 'apply', 'settle', 'held']);
  });

  test('(b) the page rebuilt its options: the asked option held at another index is not a revert', async () => {
    const { deps } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: holds([{ value: 'b', label: 'Banana', index: 2 }]),
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: expect.objectContaining({ ok: true, value: 'b', label: 'Banana', index: 2 }),
    });
  });

  test('(c) changed compares what the control held before the call with what it holds after', async () => {
    // The apply claims a change, but the option asked for already was the
    // selection and still is: nothing changed.
    const same = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [1] },
      [held()]: holds([BANANA_OPTION]),
    });
    expect(
      await performSelect(same.deps, { selector: '#fruit', value: 'b', settle_ms: 0 }),
    ).toEqual({ ok: true, result: expect.objectContaining({ changed: false, index: 1 }) });
    // Apple before, Banana after: changed.
    const moved = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: false, before: [0] },
      [held()]: holds([BANANA_OPTION]),
    });
    expect(
      await performSelect(moved.deps, { selector: '#fruit', value: 'b', settle_ms: 0 }),
    ).toEqual({ ok: true, result: expect.objectContaining({ changed: true, index: 1 }) });
  });

  test('(d) multiple: the whole selection is compared, a partial revert is a failure', async () => {
    const { deps } = fake({
      [check()]: { ...CHOSEN, multiple: true },
      [apply()]: { ...CHOSEN, multiple: true, changed: true, before: [0, 2] },
      // The handler selected Apple again next to Banana.
      [held()]: holds([APPLE, BANANA_OPTION]),
    });
    const outcome = await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.startsWith('select-reverted: ')).toBe(true);
    for (const part of ['"Apple"', '"Banana"', 'index 0', 'index 1']) {
      expect(outcome.error).toContain(part);
    }
    // Only the asked option held: ok, multiple carried.
    const whole = fake({
      [check()]: { ...CHOSEN, multiple: true },
      [apply()]: { ...CHOSEN, multiple: true, changed: true, before: [0, 2] },
      [held()]: holds([BANANA_OPTION]),
    });
    expect(
      await performSelect(whole.deps, { selector: '#fruit', value: 'b', settle_ms: 0 }),
    ).toEqual({
      ok: true,
      result: expect.objectContaining({ multiple: true, changed: true, index: 1 }),
    });
  });

  test('(f) watched_ms is the window the read-back covers, a whole number of ms', async () => {
    const { deps } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: holds([BANANA_OPTION]),
    });
    const outcome = await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const watched = (outcome.result as unknown as Record<string, unknown>).watched_ms;
    expect(Number.isInteger(watched) && (watched as number) >= 0).toBe(true);
  });

  test('(g) a sensitive select that reverts: sensitive_field, and the held option is never quoted', async () => {
    const { deps } = fake({
      [check()]: { ...CHOSEN, sensitive_field: true },
      [apply()]: { ...CHOSEN, sensitive_field: true, changed: true, before: [0] },
      [held()]: holds([APPLE], true),
    });
    const outcome = await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 });
    expect(outcome).toMatchObject({ ok: false, sensitive_field: true });
    if (outcome.ok) return;
    expect(outcome.error.startsWith('select-reverted: ')).toBe(true);
    expect(outcome.error).toContain('"b"');
    for (const part of ['"a"', 'Apple', 'index 0']) expect(outcome.error).not.toContain(part);
  });

  test('(g) a sensitive select that sticks answers what it answers today', async () => {
    const { deps } = fake({
      [check()]: { ...CHOSEN, sensitive_field: true },
      [apply()]: { ...CHOSEN, sensitive_field: true, changed: true, before: [0] },
      [held()]: holds([BANANA_OPTION], true),
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: {
        ok: true,
        selector: '#fruit',
        value: 'b',
        label: 'Banana',
        index: 1,
        changed: true,
        sensitive_field: true,
        watched_ms: expect.any(Number),
      },
    });
  });

  test('the select is gone at read-back: the apply happened, so ok, with read_back unavailable and no watched_ms', async () => {
    const { deps, log } = fake({
      [check()]: CHOSEN,
      [apply()]: { ...CHOSEN, changed: true, before: [0] },
      [held()]: { ok: false, reason: 'not-found' },
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b', settle_ms: 0 })).toEqual({
      ok: true,
      result: {
        ok: true,
        selector: '#fruit',
        value: 'b',
        label: 'Banana',
        index: 1,
        changed: true,
        sensitive_field: false,
        read_back: 'unavailable',
      },
    });
    expect(log).toEqual(['check', 'mark', 'apply', 'settle', 'held']);
  });

  test('unrelated to reverts: a refused option is neither applied nor read back', async () => {
    const { deps, log } = fake({
      [check()]: { ok: false, reason: 'no-option', count: 3, sensitive_field: false },
    });
    expect(await performSelect(deps, { selector: '#fruit', value: 'b' })).toEqual({
      ok: false,
      error: 'No option of #fruit has value "b" (it has 3 options), so nothing was selected',
    });
    expect(log).toEqual(['check']);
  });
});

/* (h) Both transports run performSelect through the core registry
 * (`selectTool`, tools/interaction.ts): the extension (`app/connect.ts`) and
 * cdp-direct (server `cdp/transport.ts`, on the generated copy of core). */
describe('select read-back through the registry: both transports', () => {
  const transports: Transport[] = ['extension', 'cdp-direct'];
  const reverted = (sensitive: boolean) => ({
    [check()]: { ...CHOSEN, sensitive_field: sensitive },
    [apply()]: { ...CHOSEN, sensitive_field: sensitive, changed: true, before: [0] },
    [held()]: {
      ok: true,
      held: [{ value: 'a', label: 'Apple', index: 0 }],
      sensitive_field: sensitive,
    },
  });
  for (const transport of transports) {
    test(`(h) ${transport}: a reverted select is an action failure with the select-reverted reason`, async () => {
      const { deps } = fake(reverted(false));
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'select', {
          selector: '#fruit',
          value: 'b',
          settle_ms: 0,
        }),
      ).toEqual({
        ok: false,
        failure: { kind: 'action', message: expect.stringMatching(/^select-reverted: /) },
      });
    });

    test(`(h) ${transport}: a reverted sensitive select is the sensitive kind`, async () => {
      const { deps } = fake(reverted(true));
      expect(
        await dispatchTool(TOOL_REGISTRY, ONLY_EVALUATOR, deps, transport, 'select', {
          selector: '#fruit',
          value: 'b',
          settle_ms: 0,
        }),
      ).toEqual({
        ok: false,
        failure: { kind: 'sensitive', message: expect.stringMatching(/^select-reverted: /) },
      });
    });
  }
});
