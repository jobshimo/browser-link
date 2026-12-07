// GENERATED from packages/core/src/tools/interaction.ts. Do not edit.
/**
 * Registry entries of the interaction tools: `find`, `click`, `type`,
 * `press`, `select` and `scroll`. Each `coerce` is the
 * argument coercion of the extension (the reference transport), shared by
 * both transports: a missing or non-string `text` or `selector` reads as
 * `String(p[key])`.
 *
 * `type` and `press` can fail on a sensitive field: `fromActionOutcome`
 * maps a failure carrying `sensitive_field: true` to the `sensitive`
 * kind, which each transport's mapping marks on its wire.
 */
import { performClick, type ClickParams } from '../actions/perform-click.js';
import { performFind, type FindParams } from '../actions/perform-find.js';
import { performPress, type PressParams } from '../actions/perform-press.js';
import { performScroll, type ScrollParams } from '../actions/perform-scroll.js';
import { performSelect, type SelectParams } from '../actions/perform-select.js';
import { performType, type TypeParams } from '../actions/perform-type.js';
import type { FindKey } from '../inpage/builders.js';
import type { ExpectParams } from '../support/expect.js';
import { attachMeasure } from '../support/measure.js';
import { fromActionOutcome } from './failure.js';
import type { ToolEntry } from './registry.js';

type Params = Record<string, unknown>;

/** The extension's reads: a string as is, anything else through `String`. */
const str = (p: Params, key: string): string =>
  typeof p[key] === 'string' ? p[key] : String(p[key]);
const optStr = (p: Params, key: string): string | undefined =>
  typeof p[key] === 'string' ? p[key] : undefined;
const optNum = (p: Params, key: string): number | undefined =>
  typeof p[key] === 'number' ? p[key] : undefined;
const optObject = (p: Params, key: string): object | undefined => {
  const value = p[key];
  return typeof value === 'object' && value !== null ? value : undefined;
};

/** What both transports read the same way for a find. */
function findRest(p: Params): Omit<FindParams, 'text'> {
  return {
    role: optStr(p, 'role'),
    exact: p.exact === true,
    ref: optStr(p, 'ref'),
    key: optObject(p, 'key') as FindKey | undefined,
    offset: optObject(p, 'offset'),
    hide_password_values: p.hide_password_values === true,
  };
}

function coerceFind(p: Params): FindParams {
  const { role, exact, ref, key, offset, hide_password_values } = findRest(p);
  return {
    text: ref !== undefined || p.key !== undefined ? optStr(p, 'text') : str(p, 'text'),
    role,
    exact,
    ref,
    key,
    offset,
    hide_password_values,
    // Strict `=== true`: only a server that strips the carrier asks for it,
    // so an older server never sees the reserved key.
    measure: p.measure === true,
  };
}

export const findTool: ToolEntry<FindParams, 'evaluator'> = {
  name: 'find',
  requires: ['evaluator'],
  listed: true,
  coerce: {
    extension: coerceFind,
    'cdp-direct': coerceFind,
  },
  handler: async (deps, params) => {
    const outcome = await performFind(deps, params);
    // The resolution record rides
    // the internal carrier only when the server asked; the answer itself is
    // the same either way.
    if (params.measure === true && outcome.ok && outcome.resolution !== undefined) {
      return {
        ok: true,
        result: attachMeasure(outcome.result, { v: 1, resolution: outcome.resolution }),
      };
    }
    return fromActionOutcome(outcome);
  },
};

/** What both transports read the same way for a click. */
function clickRest(p: Params): Omit<ClickParams, 'selector' | 'ref'> {
  return {
    force: p.force === true,
    settle_ms: optNum(p, 'settle_ms'),
    settle_timeout_ms: optNum(p, 'settle_timeout_ms'),
    expect: p.expect as ExpectParams | undefined,
  };
}

function coerceClick(p: Params): ClickParams {
  const ref = optStr(p, 'ref');
  return {
    selector: ref !== undefined ? optStr(p, 'selector') : str(p, 'selector'),
    ref,
    ...clickRest(p),
  };
}

export const clickTool: ToolEntry<ClickParams, 'evaluator' | 'pointer' | 'settler'> = {
  name: 'click',
  requires: ['evaluator', 'pointer', 'settler'],
  listed: true,
  coerce: {
    extension: coerceClick,
    'cdp-direct': coerceClick,
  },
  handler: async (deps, params) => fromActionOutcome(await performClick(deps, params)),
};

/** What both transports read the same way for a type. */
function typeRest(p: Params): Omit<TypeParams, 'selector' | 'ref' | 'text'> {
  return {
    clear: p.clear === true,
    settle_ms: optNum(p, 'settle_ms'),
    settle_timeout_ms: optNum(p, 'settle_timeout_ms'),
    expect: p.expect as ExpectParams | undefined,
  };
}

function coerceType(p: Params): TypeParams {
  const ref = optStr(p, 'ref');
  return {
    selector: ref !== undefined ? optStr(p, 'selector') : str(p, 'selector'),
    ref,
    text: str(p, 'text'),
    ...typeRest(p),
  };
}

export const typeTool: ToolEntry<TypeParams, 'evaluator' | 'keyboard' | 'settler'> = {
  name: 'type',
  requires: ['evaluator', 'keyboard', 'settler'],
  listed: true,
  coerce: {
    extension: coerceType,
    'cdp-direct': coerceType,
  },
  handler: async (deps, params) => fromActionOutcome(await performType(deps, params)),
};

/** Both transports read a press the same way. */
function coercePress(p: Params): PressParams {
  return {
    key: optStr(p, 'key'),
    modifiers: Array.isArray(p.modifiers)
      ? p.modifiers.filter((m): m is string => typeof m === 'string')
      : [],
    selector: optStr(p, 'selector'),
    ref: optStr(p, 'ref'),
    settle_ms: optNum(p, 'settle_ms'),
    settle_timeout_ms: optNum(p, 'settle_timeout_ms'),
    expect: p.expect as ExpectParams | undefined,
  };
}

export const pressTool: ToolEntry<PressParams, 'evaluator' | 'keyboard' | 'settler'> = {
  name: 'press',
  requires: ['evaluator', 'keyboard', 'settler'],
  listed: true,
  coerce: { extension: coercePress, 'cdp-direct': coercePress },
  handler: async (deps, params) => fromActionOutcome(await performPress(deps, params)),
};

/** Both transports read a select the same way: only a
 * string `selector`, `ref`, `value` or `label` and a number `index` count;
 * `performSelect` refuses anything but exactly one target and one choice. */
function coerceSelect(p: Params): SelectParams {
  return {
    selector: optStr(p, 'selector'),
    ref: optStr(p, 'ref'),
    value: optStr(p, 'value'),
    label: optStr(p, 'label'),
    index: optNum(p, 'index'),
    settle_ms: optNum(p, 'settle_ms'),
    settle_timeout_ms: optNum(p, 'settle_timeout_ms'),
    expect: p.expect as ExpectParams | undefined,
  };
}

/** `select`: the evaluator and the settle wait only, so both transports
 * provide it. A sensitive select that then fails maps to `sensitive`, as
 * type does. */
export const selectTool: ToolEntry<SelectParams, 'evaluator' | 'settler'> = {
  name: 'select',
  requires: ['evaluator', 'settler'],
  listed: true,
  coerce: { extension: coerceSelect, 'cdp-direct': coerceSelect },
  handler: async (deps, params) => fromActionOutcome(await performSelect(deps, params)),
};

/** Both transports read a scroll the same way: a string
 * `to` or `within`, and of `by` only its number `x` and `y` (a `by` that
 * is not an object reads as one with neither, which `performScroll` refuses). */
function coerceScroll(p: Params): ScrollParams {
  const by = p.by === undefined ? undefined : (optObject(p, 'by') ?? {});
  return {
    to: optStr(p, 'to'),
    by:
      by === undefined ? undefined : { x: optNum(by as Params, 'x'), y: optNum(by as Params, 'y') },
    within: optStr(p, 'within'),
    settle_ms: optNum(p, 'settle_ms'),
    settle_timeout_ms: optNum(p, 'settle_timeout_ms'),
    expect: p.expect as ExpectParams | undefined,
  };
}

/** `scroll`: the evaluator and the settle wait only, so both transports
 * provide it. */
export const scrollTool: ToolEntry<ScrollParams, 'evaluator' | 'settler'> = {
  name: 'scroll',
  requires: ['evaluator', 'settler'],
  listed: true,
  coerce: { extension: coerceScroll, 'cdp-direct': coerceScroll },
  handler: async (deps, params) => fromActionOutcome(await performScroll(deps, params)),
};
