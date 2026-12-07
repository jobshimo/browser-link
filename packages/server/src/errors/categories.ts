/**
 * The error-category table and `categorise` live in core
 * (`@browser-link/core`, `support/error-categories`); this module keeps the
 * server's import path. See the core module for the rules and the overrides.
 */
export {
  ERROR_CATEGORIES,
  categorise,
  type ErrorCategory,
  type ErrorCategoryConsumer,
  type ErrorCategoryOverride,
  type ErrorCategoryRule,
} from '../generated/core/support/error-categories.js';
