// The wrap_up structural columns (map learning loop design, step 0), at the
// recorder: `record` is where the bytes land, so the closed set is enforced
// here again, whatever the caller hands it. Only a step number (1 or 2), an
// applied count and rejected counts keyed by curation rule id (1 to 8).
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeActivityDb, getActivityDb } from './db.js';
import { record } from './queries.js';
import type { ActivityInput } from './types.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-activity-wrap-up-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

function wrapUpRow(wrapUp: unknown, tool = 'browser.wrap_up'): ActivityInput {
  return {
    tool,
    tabId: null,
    transport: null,
    url: null,
    title: null,
    agent: 'claude-code',
    agentPid: 1,
    selector: null,
    payload: null,
    outcome: 'ok',
    error: null,
    durationMs: 10,
    flowId: null,
    agentId: 's-1',
    wrapUp,
  } as unknown as ActivityInput;
}

function stored(): Record<string, unknown> {
  return getActivityDb()
    .prepare('SELECT wrap_up_step, wrap_up_applied, wrap_up_rejected FROM activity')
    .get() as Record<string, unknown>;
}

describe('record: wrap_up structural columns', () => {
  test('a step 2 record stores the step, the applied count and the rejections by rule', () => {
    expect(record(wrapUpRow({ step: 2, applied: 3, rejected: { 1: 2, 4: 1 } }))).not.toBeNull();
    const row = stored();
    expect(row).toMatchObject({ wrap_up_step: 2, wrap_up_applied: 3 });
    expect(JSON.parse(String(row.wrap_up_rejected))).toEqual({ '1': 2, '4': 1 });
  });

  test('a step 1 record stores the step and no counts', () => {
    record(wrapUpRow({ step: 1, applied: null, rejected: null }));
    expect(stored()).toEqual({ wrap_up_step: 1, wrap_up_applied: null, wrap_up_rejected: null });
  });

  test('rule ids outside 1-8 and non-integer or negative counts never reach the file', () => {
    record(
      wrapUpRow({
        step: 2,
        applied: 1,
        rejected: { 1: 2, 9: 5, 0: 1, 'page-title': 1, 4: 1.5, 3: -1, 7: '2' },
      }),
    );
    const row = stored();
    expect(row).toMatchObject({ wrap_up_step: 2, wrap_up_applied: 1 });
    expect(JSON.parse(String(row.wrap_up_rejected))).toEqual({ '1': 2 });
    expect(String(row.wrap_up_rejected)).not.toContain('page-title');
  });

  test('an unknown step stores nothing structural, and the row is still written', () => {
    expect(record(wrapUpRow({ step: 3, applied: 1, rejected: { 1: 1 } }))).not.toBeNull();
    expect(stored()).toEqual({
      wrap_up_step: null,
      wrap_up_applied: null,
      wrap_up_rejected: null,
    });
  });

  test('the fields are written for browser.wrap_up rows only', () => {
    record(wrapUpRow({ step: 2, applied: 1, rejected: { 1: 1 } }, 'browser.click'));
    expect(stored()).toEqual({
      wrap_up_step: null,
      wrap_up_applied: null,
      wrap_up_rejected: null,
    });
  });
});
