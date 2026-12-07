// The report's reading numbers: post-flow evaluate
// share with its denominator, evaluate share per episode, adoption counts and
// the split of `readers_run`. Seeded on a real store, like the other
// activity tests.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeActivityDb, getActivityDb } from './db.js';
import { recordFlowSteps } from './flow-steps.js';
import { record } from './queries.js';
import { summarizePostFlow } from './post-flow.js';
import { summarizeActivity } from './summary.js';
import type { ActivityInput } from './types.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-post-flow-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

/** One row of `agentId`, stamped with `episode` (null: no episode). */
function add(
  tool: string,
  episode: string | null,
  agentId = 'a-1',
  over: Partial<ActivityInput> = {},
): number {
  const written = record({
    tool,
    tabId: 'tab_1',
    transport: 'extension',
    url: null,
    title: null,
    agent: 'claude-code',
    agentPid: 1,
    selector: null,
    payload: null,
    outcome: 'ok',
    error: null,
    durationMs: 5,
    flowId: null,
    agentId,
    ...over,
  });
  expect(written).not.toBeNull();
  if (episode !== null) {
    getActivityDb()
      .prepare('UPDATE activity SET episode_id = ? WHERE id = ?')
      .run(episode, written!.id);
  }
  return written!.id;
}

describe('post-flow evaluate share', () => {
  test('a trail with no flows has no denominator and no share, not a division by zero', () => {
    add('browser.click', 'ep_1');
    add('browser.evaluate', 'ep_1');
    const s = summarizePostFlow();
    expect(s.flows_followed).toBe(0);
    expect(s.evaluate_after_flow).toBe(0);
    expect(s.share).toBeNull();
  });

  test('counts the next row after a flow: numerator is the evaluate ones, denominator all followed flows', () => {
    add('browser.flow', 'ep_1');
    add('browser.evaluate', 'ep_1');
    add('browser.flow', 'ep_1');
    add('browser.click', 'ep_1');
    add('browser.flow', 'ep_1');
    add('browser.read', 'ep_1');
    add('browser.flow', 'ep_1');
    add('browser.evaluate', 'ep_1');
    const s = summarizePostFlow();
    expect(s).toMatchObject({ flows_followed: 4, evaluate_after_flow: 2, share: 0.5 });
  });

  test('a flow that is the last row of its episode has no next row and is not counted', () => {
    add('browser.flow', 'ep_1');
    add('browser.evaluate', 'ep_1');
    add('browser.flow', 'ep_1'); // last of ep_1
    add('browser.evaluate', 'ep_2'); // a different episode: not "the next row"
    const s = summarizePostFlow();
    expect(s).toMatchObject({ flows_followed: 1, evaluate_after_flow: 1, share: 1 });
  });

  test('the next row of another agent is skipped: the same agent_id decides', () => {
    add('browser.flow', 'ep_1', 'a-1');
    add('browser.evaluate', 'ep_1', 'a-2'); // another agent: skipped
    add('browser.click', 'ep_1', 'a-1'); // a-1's own next row
    const s = summarizePostFlow();
    expect(s).toMatchObject({ flows_followed: 1, evaluate_after_flow: 0, share: 0 });
  });

  test('rows without an episode never count', () => {
    add('browser.flow', null);
    add('browser.evaluate', null);
    expect(summarizePostFlow()).toMatchObject({ flows_followed: 0, share: null });
  });

  test('--agent narrows it to one session, as the rest of the report does', () => {
    add('browser.flow', 'ep_1', 'a-1');
    add('browser.evaluate', 'ep_1', 'a-1');
    add('browser.flow', 'ep_2', 'a-2');
    add('browser.click', 'ep_2', 'a-2');
    expect(summarizePostFlow(undefined, { agentId: 'a-2' })).toMatchObject({
      flows_followed: 1,
      evaluate_after_flow: 0,
    });
  });
});

describe('evaluate share per episode', () => {
  test('lists counts and share per episode, most evaluate-heavy first, and the post-flow split', () => {
    add('browser.flow', 'ep_1');
    add('browser.evaluate', 'ep_1');
    add('browser.click', 'ep_1');
    add('browser.evaluate', 'ep_1');
    add('browser.click', 'ep_2');
    add('browser.click', 'ep_2');
    add('browser.flow', 'ep_3');
    add('browser.click', 'ep_3');
    const s = summarizePostFlow();
    expect(s.episode_count).toBe(3);
    expect(s.episodes_with_evaluate).toBe(1);
    expect(s.episodes).toEqual([
      {
        episode_id: 'ep_1',
        total: 4,
        evaluate: 2,
        share: 0.5,
        flows_followed: 1,
        evaluate_after_flow: 1,
      },
      {
        episode_id: 'ep_2',
        total: 2,
        evaluate: 0,
        share: 0,
        flows_followed: 0,
        evaluate_after_flow: 0,
      },
      {
        episode_id: 'ep_3',
        total: 2,
        evaluate: 0,
        share: 0,
        flows_followed: 1,
        evaluate_after_flow: 0,
      },
    ]);
  });
});

describe('adoption and the readers_run split', () => {
  test('structural reads (rows) and stored-reader runs add up to readers_run, which keeps its meaning', () => {
    add('browser.read', null, 'a-1', { selector: 'li.item' });
    add('browser.read', null, 'a-1', { selector: 'table tr' });
    add('browser.read', null);
    add('browser.click', null, 'a-1', { selector: '#go' });
    const s = summarizePostFlow();
    expect(s.structural_reads).toBe(2);
    expect(s.stored_reader_runs).toBe(1);
    expect(summarizeActivity().readers_run).toBe(3);
  });

  test('counts the flows that contain a read_list step, once each', () => {
    const step = (seq: number, kind: 'read_list' | 'click') => ({
      seq,
      step: seq,
      iteration: null,
      inner: null,
      kind,
      outcome: 'ok' as const,
      stopped_by: null,
      error_class: null,
      duration_ms: 3,
    });
    add('browser.flow', 'ep_1', 'a-1', { flowId: 'flow_a' });
    add('browser.flow', 'ep_1', 'a-1', { flowId: 'flow_b' });
    recordFlowSteps('flow_a', { v: 1, steps: [step(0, 'read_list'), step(1, 'read_list')] });
    recordFlowSteps('flow_b', { v: 1, steps: [step(0, 'click')] });
    expect(summarizePostFlow().flows_with_read_list).toBe(1);
  });
});
