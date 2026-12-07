// GENERATED from packages/core/src/support/error-class.ts. Do not edit.
/**
 * The closed vocabulary of failure classes.
 *
 * `ERROR_CLASSES` is today's activity flags in their order, then `dialog`
 * (reserved for a later behaviour change) and `other` (unclassified).
 * Each list below is the attribute of its own use and is written out
 * literally, never derived from another list: the server re-exports them from
 * their historical modules and every one keeps exactly its previous members
 * and order.
 */
export const ERROR_CLASSES = [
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
  'dialog',
  'other',
] as const;

export type ErrorClass = (typeof ERROR_CLASSES)[number];

/** The activity trail's `flag` values (server `activity/types.ts`). */
export const ACTIVITY_FLAGS = [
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
] as const satisfies readonly ErrorClass[];

/** The map learner's `last_reason` values (server `map/learning.ts`). */
export const LEARNED_REASONS = [
  'retargeted',
  'ref-stale',
  'expect-failed',
  'not-found',
  'multiple-matches',
  'unmatched',
  'timeout',
  'unsettled',
  'hit-mismatch',
] as const satisfies readonly ErrorClass[];

/** Failures that say the target itself is wrong (server `map/confidence.ts`). */
export const STRUCTURAL_REASONS = [
  'not-found',
  'multiple-matches',
  'retargeted',
  'hit-mismatch',
] as const satisfies readonly ErrorClass[];

/** Failures that say the moment was wrong (server `map/confidence.ts`). */
export const SITUATIONAL_REASONS = [
  'timeout',
  'unsettled',
  'unmatched',
  'ref-stale',
] as const satisfies readonly ErrorClass[];
