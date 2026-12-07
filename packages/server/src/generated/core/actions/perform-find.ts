// GENERATED from packages/core/src/actions/perform-find.ts. Do not edit.
/**
 * `browser.find`: the body both the standalone tool (`tools/interaction.ts`)
 * and a flow's find step call. Shared by both transports.
 *
 * The in-page text scan adds its resolution record under `__resolution`. It is taken off here, on
 * every path, into `ActionOutcome.resolution`, so no find or flow answer ever
 * carries it.
 */
import { buildFindJs, type FindKey } from '../inpage/builders.js';
import type { Evaluator } from '../ports/page-driver.js';
import {
  refFailureMessage,
  type ActionOutcome,
  type FindStepResult,
} from '../support/action-results.js';
import { takeResolution, type ResolutionRecord } from '../support/measure.js';

export interface FindParams {
  text?: string;
  role?: string;
  exact?: boolean;
  ref?: string;
  key?: FindKey;
  offset?: { candidates?: number };
  /** The user's hide-password-values setting. */
  hide_password_values?: boolean;
  /** The server asked for the internal measurement carrier (read by the find
   * tool, not here). */
  measure?: boolean;
}

/** The page's find answer, without the internal resolution record. */
async function evaluateFind(
  evaluator: Evaluator,
  expression: string,
): Promise<{ value: FindStepResult; resolution: ResolutionRecord | null }> {
  return takeResolution(await evaluator.evaluate<FindStepResult>(expression));
}

export async function performFind(
  { evaluator }: { evaluator: Evaluator },
  params: FindParams,
): Promise<ActionOutcome<FindStepResult>> {
  try {
    const { text, ref } = params;
    const hide_password_values = params.hide_password_values === true;
    if (params.key !== undefined) {
      const { value } = await evaluateFind(
        evaluator,
        buildFindJs({ key: params.key, hide_password_values }),
      );
      return { ok: true, result: value };
    }
    if (ref !== undefined) {
      const { value: found } = await evaluateFind(
        evaluator,
        buildFindJs({ ref, hide_password_values }),
      );
      const refError = found.matched ? null : refFailureMessage(found, ref);
      if (refError) return { ok: false, error: refError };
      return { ok: true, result: found };
    }
    if (!text) return { ok: false, error: 'find: text required' };
    const { value, resolution } = await evaluateFind(
      evaluator,
      buildFindJs({
        text,
        role: params.role,
        exact: params.exact === true,
        offset: params.offset,
        hide_password_values,
      }),
    );
    return { ok: true, result: value, ...(resolution === null ? {} : { resolution }) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
