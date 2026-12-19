import { describe, expect, test, vi } from 'vitest';
import { requireLsof } from './lsof.test-support.js';

describe('requireLsof', () => {
  const skip = (): ((note?: string) => never) =>
    vi.fn((note?: string) => {
      throw new Error(`skipped: ${String(note)}`);
    }) as unknown as (note?: string) => never;

  test('lsof installed: the test runs', () => {
    const s = skip();
    expect(() => requireLsof(s, { available: true, ci: true })).not.toThrow();
    expect(s).not.toHaveBeenCalled();
  });

  test('lsof missing on CI: the test fails', () => {
    const s = skip();
    expect(() => requireLsof(s, { available: false, ci: true })).toThrow(
      'lsof is not installed; CI must provide it for these tests.',
    );
    expect(s).not.toHaveBeenCalled();
  });

  test('lsof missing elsewhere: the test is skipped', () => {
    const s = skip();
    expect(() => requireLsof(s, { available: false, ci: false })).toThrow(
      'skipped: lsof is not installed',
    );
    expect(s).toHaveBeenCalledWith('lsof is not installed');
  });
});
