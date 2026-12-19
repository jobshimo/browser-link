import { describe, expect, test } from 'vitest';
import { BROWSER_TOOL_DEFINITIONS } from './browser-definitions.js';

/*
 * browser.select reads the control back:
 * the description says what the result answers, the typed failure reason,
 * and what the read-back cannot see.
 */
describe('browser.select description: the read-back', () => {
  const definition = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.select');
  const text = (): string => JSON.stringify(definition);

  test('(f) it names watched_ms and says a revert later than the watched window cannot be seen', () => {
    expect(definition).toBeDefined();
    expect(definition?.description).toContain('watched_ms');
    expect(text()).toMatch(/later than (the )?(watched|`watched_ms`)/i);
  });

  test('(a) it names the select-reverted failure and says it quotes what was asked and what the select holds', () => {
    expect(text()).toContain('select-reverted:');
    expect(text()).toMatch(/holds/);
  });

  test('unrelated to reverts: it still says a select is not a browser.flow step', () => {
    expect(text()).toContain('Not a browser.flow step');
  });
});
