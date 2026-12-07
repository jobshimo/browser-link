import { describe, expect, test } from 'vitest';
import {
  ACTIVITY_FLAGS,
  ERROR_CLASSES,
  LEARNED_REASONS,
  SITUATIONAL_REASONS,
  STRUCTURAL_REASONS,
} from './error-class.js';

describe('error classes', () => {
  test("each existing list equals today's literal", () => {
    expect([...ACTIVITY_FLAGS]).toEqual([
      'retargeted',
      'ref-stale',
      'expect-failed',
      'timeout',
      'unmatched',
      'not-found',
      'multiple-matches',
      'flow-timeout',
      'download-timeout',
      'unsettled',
      'hit-mismatch',
    ]);
    expect([...LEARNED_REASONS]).toEqual([
      'retargeted',
      'ref-stale',
      'expect-failed',
      'not-found',
      'multiple-matches',
      'unmatched',
      'timeout',
      'unsettled',
      'hit-mismatch',
    ]);
    expect([...STRUCTURAL_REASONS]).toEqual([
      'not-found',
      'multiple-matches',
      'retargeted',
      'hit-mismatch',
    ]);
    expect([...SITUATIONAL_REASONS]).toEqual(['timeout', 'unsettled', 'unmatched', 'ref-stale']);
  });

  test('ERROR_CLASSES contains every list member', () => {
    const all = [
      ...ACTIVITY_FLAGS,
      ...LEARNED_REASONS,
      ...STRUCTURAL_REASONS,
      ...SITUATIONAL_REASONS,
    ];
    for (const member of all) expect(ERROR_CLASSES).toContain(member);
    expect([...ERROR_CLASSES]).toEqual([...ACTIVITY_FLAGS, 'dialog', 'other']);
    expect(ACTIVITY_FLAGS).not.toContain('dialog');
  });
});
