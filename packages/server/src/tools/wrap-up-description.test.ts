import { describe, expect, test } from 'vitest';
import { BROWSER_TOOL_DEFINITIONS } from './browser-definitions.js';

describe('browser.wrap_up description states both call shapes', () => {
  const description =
    BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.wrap_up')?.description ?? '';

  test('the first call takes no arguments and the second carries the decisions as top-level fields', () => {
    const head = description.slice(0, 400);
    expect(head).toMatch(/no arguments/);
    expect(head).toMatch(/top-level/);
    expect(head).toContain('readers');
    expect(head).toContain('{ readers: { keep: [{ id: 12, name: "invoice-total" }]');
  });

  test('it says there is no step or tab_id argument', () => {
    expect(description).toMatch(/no `?step`? or `?tab_id`? (argument|field)/);
  });

  test('it still reports both result shapes and the pending marker', () => {
    expect(description).toContain('{ step: 1, apps:');
    expect(description).toContain('{ step: 2, applied:');
    expect(description).toContain('pending_wrap_up: n');
  });

  test('it is no longer than before', () => {
    expect(description.length).toBeLessThanOrEqual(973);
  });
});
