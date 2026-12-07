// GENERATED from packages/core/src/tools/read-list.ts. Do not edit.
/**
 * Registry entry of `read_list`, the wire tool of `browser.read`'s
 * structural mode. Both transports read its params the same way and run
 * `performReadList` through their evaluator; the server validates the
 * arguments before they reach either (`tools/browser-dispatch.ts`).
 */
import { performReadList, type ReadListParams } from '../actions/perform-read-list.js';
import type { ReadListField } from '../inpage/read-list.js';
import { fromActionOutcome } from './failure.js';
import type { ToolEntry } from './registry.js';

type Params = Record<string, unknown>;

const optStr = (p: Params, key: string): string | undefined =>
  typeof p[key] === 'string' ? p[key] : undefined;
const optNum = (p: Params, key: string): number | undefined =>
  typeof p[key] === 'number' ? p[key] : undefined;

function coerceFields(raw: unknown): Record<string, ReadListField> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const fields: Record<string, ReadListField> = {};
  for (const [name, spec] of Object.entries(raw as Record<string, unknown>)) {
    const s = typeof spec === 'object' && spec !== null ? (spec as Params) : {};
    const field: ReadListField = {};
    const selector = optStr(s, 'selector');
    const attr = optStr(s, 'attr');
    const prop = optStr(s, 'prop');
    if (selector !== undefined) field.selector = selector;
    if (attr !== undefined) field.attr = attr;
    if (prop !== undefined) field.prop = prop as ReadListField['prop'];
    fields[name] = field;
  }
  return fields;
}

function coerceReadList(p: Params): ReadListParams {
  return {
    rows: typeof p.rows === 'string' ? p.rows : String(p.rows),
    within_selector: optStr(p, 'within_selector'),
    within_ref: optStr(p, 'within_ref'),
    fields: coerceFields(p.fields),
    visible_only: p.visible_only !== false,
    max_rows: optNum(p, 'max_rows'),
    max_chars: optNum(p, 'max_chars'),
    max_bytes: optNum(p, 'max_bytes'),
    offset: optNum(p, 'offset'),
    min_rows: optNum(p, 'min_rows'),
    timeout_ms: optNum(p, 'timeout_ms'),
    hide_password_values: p.hide_password_values === true,
  };
}

/** The text prefix of every failure: the agent called `browser.read`. */
const PREFIX = 'browser.read: ';

export const readListTool: ToolEntry<ReadListParams, 'evaluator'> = {
  name: 'read_list',
  requires: ['evaluator'],
  listed: true,
  coerce: { extension: coerceReadList, 'cdp-direct': coerceReadList },
  handler: async (deps, params) => {
    const outcome = await performReadList(deps, params);
    // Only the text: the class and the count are a flow step's.
    return fromActionOutcome(outcome.ok ? outcome : { ok: false, error: PREFIX + outcome.error });
  },
};
