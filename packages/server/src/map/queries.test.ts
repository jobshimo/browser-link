import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, getDb } from './db.js';
import { recordOutcome } from './learning.js';
import {
  deleteFlow,
  findApp,
  findAppByOriginAndKey,
  findAppCandidates,
  forget,
  getActionHint,
  getKnowledge,
  getMapHint,
  listApps,
  listAppsWithCounts,
  listEntries,
  listFlows,
  recall,
  recordAppBuild,
  recordUse,
  renameApp,
  restoreEntry,
  restoreFlow,
  saveEntry,
  saveFlow,
  saveInsight,
  upsertApp,
  wholeAppMap,
  bumpFlowUse,
  currentAppBuild,
  findFlow,
  winnerApp,
} from './queries.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-test-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('upsertApp', () => {
  test('creates an app with a derived app_key from the title', () => {
    const app = upsertApp({ origin: 'http://localhost:3030', title: 'My App' });
    expect(app.origin).toBe('http://localhost:3030');
    expect(app.app_key).toBe('my-app');
  });

  test('falls back to the origin host when no title is provided', () => {
    const app = upsertApp({ origin: 'http://example.com' });
    expect(app.app_key).toBe('example-com');
  });

  test('does not duplicate when called twice with the same (origin, key)', () => {
    upsertApp({ origin: 'http://x', title: 'A' });
    upsertApp({ origin: 'http://x', title: 'A' });
    expect(listApps()).toHaveLength(1);
  });
});

describe('saveEntry and recall', () => {
  test('save + recall round-trips the payload as a parsed object', () => {
    const saved = saveEntry({
      origin: 'http://localhost:3030',
      title: 'My App',
      url_pattern: '/items',
      kind: 'selector',
      purpose: 'open task detail',
      payload: { selector: 'div[aria-label]', evidence: 'snapshot' },
    });
    expect(saved.entry.payload).toEqual({
      selector: 'div[aria-label]',
      evidence: 'snapshot',
    });

    const recalled = recall({ origin: 'http://localhost:3030', url: 'http://x/items' });
    expect(recalled.entries).toHaveLength(1);
    expect(recalled.entries[0]?.purpose).toBe('open task detail');
  });

  test('save is an upsert keyed by (app, url_pattern, kind, purpose)', () => {
    saveEntry({
      origin: 'http://localhost:3030',
      title: 'My App',
      url_pattern: '/items',
      kind: 'selector',
      purpose: 'open task detail',
      payload: { selector: 'div.first' },
    });
    saveEntry({
      origin: 'http://localhost:3030',
      title: 'My App',
      url_pattern: '/items',
      kind: 'selector',
      purpose: 'open task detail',
      payload: { selector: 'div.second' },
    });

    const { entries } = recall({ origin: 'http://localhost:3030' });
    expect(entries).toHaveLength(1);
    expect((entries[0]?.payload as { selector: string }).selector).toBe('div.second');
  });

  test('recall filters by pathname when a url is provided', () => {
    saveEntry({
      origin: 'http://localhost:3030',
      title: 'My App',
      url_pattern: '/items',
      kind: 'gotcha',
      purpose: 'a',
      payload: { body: 'one' },
    });
    saveEntry({
      origin: 'http://localhost:3030',
      title: 'My App',
      url_pattern: '/realtime',
      kind: 'gotcha',
      purpose: 'b',
      payload: { body: 'two' },
    });

    const onlyItems = recall({ origin: 'http://localhost:3030', url: 'http://x/items' });
    expect(onlyItems.entries.map((e) => e.url_pattern)).toEqual(['/items']);
  });
});

describe('recordUse', () => {
  test('ok=true stamps verified_at and clears failed_at', () => {
    const { entry } = saveEntry({
      origin: 'http://x',
      title: 't',
      url_pattern: '/p',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: 'a' },
    });
    recordUse({ entry_id: entry.id, ok: false });
    const after = recordUse({ entry_id: entry.id, ok: true });
    expect(after?.verified_at).toBeTruthy();
    expect(after?.failed_at).toBeNull();
  });

  test('ok=false stamps failed_at and keeps the historical verified_at', () => {
    const { entry } = saveEntry({
      origin: 'http://x',
      title: 't',
      url_pattern: '/p',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: 'a' },
    });
    const verifiedBefore = recall({ origin: 'http://x' }).entries[0]?.verified_at;
    const after = recordUse({ entry_id: entry.id, ok: false });
    expect(after?.failed_at).toBeTruthy();
    expect(after?.verified_at).toBe(verifiedBefore);
  });
});

describe('forget', () => {
  test('deletes a single entry by id', () => {
    const { entry } = saveEntry({
      origin: 'http://x',
      title: 't',
      url_pattern: '/p',
      kind: 'gotcha',
      purpose: 'p',
      payload: { body: 'x' },
    });
    expect(forget({ entry_id: entry.id })).toEqual({
      deleted_entries: 1,
      deleted_apps: 0,
      deleted_insights: 0,
    });
    expect(recall({ origin: 'http://x' }).entries).toHaveLength(0);
  });

  test('deleting an app cascades to its entries', () => {
    const a = saveEntry({
      origin: 'http://x',
      title: 't',
      url_pattern: '/p',
      kind: 'gotcha',
      purpose: 'p',
      payload: { body: 'x' },
    });
    const b = forget({ app_id: a.app.id });
    expect(b).toEqual({ deleted_entries: 1, deleted_apps: 1, deleted_insights: 0 });
    expect(listApps()).toHaveLength(0);
  });
});

describe('renameApp', () => {
  test('updates the app_key in place', () => {
    const a = upsertApp({ origin: 'http://x', title: 'Bad Key' });
    const renamed = renameApp(a.id, 'better-key');
    expect(renamed?.app_key).toBe('better-key');
  });
});

describe('saveFlow, listFlows and recall', () => {
  const STEPS = [{ find: { text: '<QUERY>', role: 'textbox' } }, { click: {} }];

  test('save + listFlows round-trips steps as a parsed array', () => {
    const { flow } = saveFlow({
      origin: 'http://x',
      title: 'My App',
      name: 'open search',
      description: 'Opens the search box and focuses it',
      steps: STEPS,
    });
    expect(flow.steps).toEqual(STEPS);
    expect(flow.use_count).toBe(0);

    const flows = listFlows(flow.app_id);
    expect(flows).toHaveLength(1);
    expect(flows[0]?.name).toBe('open search');
  });

  test('save is an upsert keyed by (app, name) — steps/description replaced, use_count untouched', () => {
    const first = saveFlow({ origin: 'http://x', name: 'login', steps: STEPS });
    const second = saveFlow({
      origin: 'http://x',
      name: 'login',
      description: 'updated',
      steps: [{ click: { selector: '#new' } }],
    });
    expect(second.flow.id).toBe(first.flow.id);
    expect(second.flow.description).toBe('updated');
    expect(second.flow.steps).toEqual([{ click: { selector: '#new' } }]);
    expect(listFlows(first.flow.app_id)).toHaveLength(1);
  });

  test('two different names for the same app both persist', () => {
    const { flow: a } = saveFlow({ origin: 'http://x', name: 'flow a', steps: STEPS });
    saveFlow({ origin: 'http://x', name: 'flow b', steps: STEPS });
    expect(
      listFlows(a.app_id)
        .map((f) => f.name)
        .sort(),
    ).toEqual(['flow a', 'flow b']);
  });

  test('recall returns saved flows alongside entries for the app', () => {
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    saveFlow({ origin: 'http://x', title: 'My App', name: 'open search', steps: STEPS });

    const recalled = recall({ origin: 'http://x' });
    expect(recalled.entries).toHaveLength(1);
    expect(recalled.flows).toHaveLength(1);
    expect(recalled.flows[0]?.name).toBe('open search');
    expect(recalled.flows[0]?.steps).toEqual(STEPS);
  });

  test('recall returns an empty flows array when the app has none', () => {
    upsertApp({ origin: 'http://x', title: 'My App' });
    const recalled = recall({ origin: 'http://x' });
    expect(recalled.flows).toEqual([]);
  });

  test('recall on an unknown origin returns flows: []', () => {
    const recalled = recall({ origin: 'http://does-not-exist' });
    expect(recalled).toEqual({ app: null, pitfalls: [], mechanisms: [], entries: [], flows: [] });
  });
});

describe('getMapHint', () => {
  const STEPS = [{ find: { text: '<QUERY>', role: 'textbox' } }, { click: {} }];

  test('returns null for an origin with no app', () => {
    expect(getMapHint('http://does-not-exist')).toBeNull();
  });

  test('returns null for an origin with an app but zero entries and zero flows', () => {
    upsertApp({ origin: 'http://x', title: 'My App' });
    expect(getMapHint('http://x')).toBeNull();
  });

  test('returns app_key + counts when the app has entries', () => {
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    expect(getMapHint('http://x')).toMatchObject({ app_key: 'my-app', entries: 1, flows: 0 });
  });

  test('returns app_key + counts when the app has flows', () => {
    saveFlow({ origin: 'http://x', title: 'My App', name: 'login', steps: STEPS });
    expect(getMapHint('http://x')).toMatchObject({ app_key: 'my-app', entries: 0, flows: 1 });
  });

  test('counts both entries and flows together', () => {
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    saveFlow({ origin: 'http://x', title: 'My App', name: 'login', steps: STEPS });
    saveFlow({ origin: 'http://x', title: 'My App', name: 'logout', steps: STEPS });
    expect(getMapHint('http://x')).toMatchObject({ app_key: 'my-app', entries: 1, flows: 2 });
  });

  test('does not bump last_seen_at (unlike recall, listing tabs is passive)', () => {
    const app = upsertApp({ origin: 'http://x', title: 'My App' });
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    const before = listApps().find((a) => a.id === app.id)?.last_seen_at;
    getMapHint('http://x');
    const after = listApps().find((a) => a.id === app.id)?.last_seen_at;
    expect(after).toBe(before);
  });

  test('finds an app saved with a trailing-slash origin (write-path canonicalization)', () => {
    saveEntry({
      origin: 'https://myapp.example.com/',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    // Lookup key is what handleListTabs computes: new URL(tab.url).origin.
    expect(getMapHint('https://myapp.example.com')).toMatchObject({
      app_key: 'my-app',
      entries: 1,
      flows: 0,
    });
  });

  test('finds a canonical save when the lookup itself carries free text (defense in depth)', () => {
    saveEntry({
      origin: 'https://myapp.example.com',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    expect(getMapHint('https://myapp.example.com/some/path')).toMatchObject({
      app_key: 'my-app',
      entries: 1,
      flows: 0,
    });
  });
});

describe('origin canonicalization across save and recall', () => {
  test('a recall with a trailing-slash origin finds what a canonical save stored', () => {
    saveEntry({
      origin: 'https://myapp.example.com',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
    const recalled = recall({ origin: 'https://myapp.example.com/' });
    expect(recalled.app?.app_key).toBe('my-app');
    expect(recalled.entries).toHaveLength(1);
  });

  test('saving the same app with and without a trailing slash upserts ONE app row', () => {
    upsertApp({ origin: 'https://myapp.example.com/', title: 'My App' });
    upsertApp({ origin: 'https://myapp.example.com', title: 'My App' });
    expect(listApps()).toHaveLength(1);
    expect(listApps()[0]?.origin).toBe('https://myapp.example.com');
  });
});

describe('listAppsWithCounts', () => {
  test('reports zero counts for an app with no entries or flows', () => {
    upsertApp({ origin: 'http://x', title: 'My App' });
    const [summary] = listAppsWithCounts();
    expect(summary).toMatchObject({ app_key: 'my-app', entries: 0, flows: 0 });
  });

  test('counts entries and flows independently per app', () => {
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/a',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: '#a' },
    });
    saveFlow({ origin: 'http://y', title: 'Other App', name: 'f', steps: [{ click: {} }] });

    const byKey = Object.fromEntries(listAppsWithCounts().map((a) => [a.app_key, a]));
    expect(byKey['my-app']).toMatchObject({ entries: 1, flows: 0 });
    expect(byKey['other-app']).toMatchObject({ entries: 0, flows: 1 });
  });
});

describe('findApp', () => {
  test('resolves by exact app_key', () => {
    upsertApp({ origin: 'http://x', app_key: 'custom-key', title: 'My App' });
    expect(findApp('custom-key')?.origin).toBe('http://x');
  });

  test('resolves by canonicalized origin when no app_key matches', () => {
    upsertApp({ origin: 'https://myapp.example.com', title: 'My App' });
    expect(findApp('https://myapp.example.com/')?.app_key).toBe('my-app');
  });

  test('returns null when nothing matches either identifier', () => {
    expect(findApp('nope')).toBeNull();
  });
});

describe('findAppByOriginAndKey', () => {
  test('finds the exact (origin, app_key) pair', () => {
    const app = upsertApp({ origin: 'http://x', app_key: 'k', title: 'My App' });
    expect(findAppByOriginAndKey('http://x', 'k')?.id).toBe(app.id);
  });

  test('does not fall back to a different origin sharing the same app_key', () => {
    upsertApp({ origin: 'http://x', app_key: 'k', title: 'A' });
    expect(findAppByOriginAndKey('http://y', 'k')).toBeNull();
  });
});

describe('listEntries', () => {
  test('returns every entry for an app regardless of url_pattern, without touching last_seen_at', () => {
    const app = upsertApp({ origin: 'http://x', title: 'My App' });
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/a',
      kind: 'selector',
      purpose: 'p1',
      payload: { selector: '#a' },
    });
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/b',
      kind: 'gotcha',
      purpose: 'p2',
      payload: { body: 'x' },
    });
    const before = listApps().find((a) => a.id === app.id)?.last_seen_at;
    const entries = listEntries(app.id);
    expect(entries).toHaveLength(2);
    const after = listApps().find((a) => a.id === app.id)?.last_seen_at;
    expect(after).toBe(before);
  });
});

describe('deleteFlow', () => {
  test('deletes a flow by (app_id, name) and returns true', () => {
    const { app } = saveFlow({ origin: 'http://x', name: 'login', steps: [{ click: {} }] });
    expect(deleteFlow(app.id, 'login')).toBe(true);
    expect(listFlows(app.id)).toHaveLength(0);
  });

  test('returns false and leaves other flows untouched when the name does not exist', () => {
    const { app } = saveFlow({ origin: 'http://x', name: 'login', steps: [{ click: {} }] });
    expect(deleteFlow(app.id, 'does-not-exist')).toBe(false);
    expect(listFlows(app.id)).toHaveLength(1);
  });
});

describe('findAppCandidates', () => {
  test('returns every app sharing an app_key, later-created first on a timestamp tie', () => {
    const a = upsertApp({ origin: 'http://a', app_key: 'shared' });
    const b = upsertApp({ origin: 'http://b', app_key: 'shared' });
    const candidates = findAppCandidates('shared');
    expect(candidates.map((c) => c.id)).toEqual([b.id, a.id]);
  });

  test('falls back to a canonicalized-origin match when no app_key matches', () => {
    upsertApp({ origin: 'https://myapp.example.com', title: 'My App' });
    const candidates = findAppCandidates('https://myapp.example.com/');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.app_key).toBe('my-app');
  });

  test('returns an empty array when nothing matches', () => {
    expect(findAppCandidates('nope')).toEqual([]);
  });
});

describe('restoreEntry', () => {
  test('writes verified_at and failed_at exactly as given, unlike saveEntry', () => {
    const { entry } = restoreEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/a',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: '#a' },
      verified_at: '2026-01-01T00:00:00.000Z',
      failed_at: '2026-02-01T00:00:00.000Z',
    });
    expect(entry.verified_at).toBe('2026-01-01T00:00:00.000Z');
    expect(entry.failed_at).toBe('2026-02-01T00:00:00.000Z');
  });

  test('restores a never-verified entry with both timestamps null', () => {
    const { entry } = restoreEntry({
      origin: 'http://x',
      url_pattern: '/a',
      kind: 'gotcha',
      purpose: 'p',
      payload: { body: 'x' },
    });
    expect(entry.verified_at).toBeNull();
    expect(entry.failed_at).toBeNull();
  });

  test('on update, overwrites the existing track record with the restored one', () => {
    // A live save stamps verified_at=now; restoring on top of it must
    // carry the imported timestamps, not keep the fresher local ones —
    // an explicit restore is the user saying "this file is the truth".
    saveEntry({
      origin: 'http://x',
      url_pattern: '/a',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: '#old' },
    });
    const { entry } = restoreEntry({
      origin: 'http://x',
      url_pattern: '/a',
      kind: 'selector',
      purpose: 'p',
      payload: { selector: '#new' },
      verified_at: null,
      failed_at: '2026-02-01T00:00:00.000Z',
    });
    expect(entry.verified_at).toBeNull();
    expect(entry.failed_at).toBe('2026-02-01T00:00:00.000Z');
    expect((entry.payload as { selector: string }).selector).toBe('#new');
  });
});

describe('restoreFlow', () => {
  const STEPS = [{ click: { selector: '#a' } }];

  test('inserts with the imported use_count, unlike saveFlow which starts at 0', () => {
    const { flow } = restoreFlow({ origin: 'http://x', name: 'login', steps: STEPS, use_count: 7 });
    expect(flow.use_count).toBe(7);
  });

  test('on update, never lowers an existing use_count (MAX wins)', () => {
    restoreFlow({ origin: 'http://x', name: 'login', steps: STEPS, use_count: 5 });
    const lower = restoreFlow({ origin: 'http://x', name: 'login', steps: STEPS, use_count: 2 });
    expect(lower.flow.use_count).toBe(5);
    const higher = restoreFlow({ origin: 'http://x', name: 'login', steps: STEPS, use_count: 9 });
    expect(higher.flow.use_count).toBe(9);
  });

  test('a missing or invalid use_count falls back to 0', () => {
    const missing = restoreFlow({ origin: 'http://x', name: 'a', steps: STEPS });
    expect(missing.flow.use_count).toBe(0);
    const negative = restoreFlow({ origin: 'http://x', name: 'b', steps: STEPS, use_count: -3 });
    expect(negative.flow.use_count).toBe(0);
  });
});

describe('learned outcomes in getMapHint and recall', () => {
  const learn = (target: string, ok: boolean, n = 1): void => {
    for (let i = 0; i < n; i++) {
      recordOutcome(getDb(), {
        origin: 'http://x',
        pathname: '/search',
        target,
        target_kind: 'selector',
        action: 'click',
        outcome: ok ? { ok: true } : { ok: false, reason: 'not-found' },
      });
    }
  };
  const saveSearchBox = (): void => {
    saveEntry({
      origin: 'http://x',
      title: 'My App',
      url_pattern: '/search',
      kind: 'selector',
      purpose: 'search box',
      payload: { selector: '#q' },
    });
  };

  test('nothing learned: the hint is exactly as before (no learned fields)', () => {
    saveSearchBox();
    const hint = getMapHint('http://x');
    expect(hint).not.toHaveProperty('learned_failures');
    expect(hint?.inline).toEqual({
      pitfalls: [],
      mechanisms: [],
      entries: [
        {
          url_pattern: '/search',
          kind: 'selector',
          purpose: 'search box',
          payload: { selector: '#q' },
        },
      ],
      flows: [],
    });
  });

  test('inline carries up to 3 learned items, failures first, then most used', () => {
    saveSearchBox();
    learn('#a', true, 4);
    learn('#b', true, 2);
    learn('#c', true, 1);
    learn('#broken', false);
    const learned = getMapHint('http://x')?.inline?.learned;
    expect(learned).toEqual([
      {
        target: '#broken',
        target_kind: 'selector',
        action: 'click',
        ok_n: 0,
        fail_n: 1,
        last_reason: 'not-found',
      },
      {
        target: '#a',
        target_kind: 'selector',
        action: 'click',
        ok_n: 4,
        fail_n: 0,
        last_reason: null,
      },
      {
        target: '#b',
        target_kind: 'selector',
        action: 'click',
        ok_n: 2,
        fail_n: 0,
        last_reason: null,
      },
    ]);
  });

  test('learned items do not count toward the inline item limit', () => {
    // 5 saved items is the item limit; learned rows must not push it over.
    for (let i = 0; i < 5; i++) {
      saveEntry({
        origin: 'http://x',
        title: 'My App',
        url_pattern: '/s',
        kind: 'selector',
        purpose: `p${i}`,
        payload: { selector: `#p${i}` },
      });
    }
    learn('#a', true);
    const hint = getMapHint('http://x');
    expect(hint?.inline?.entries).toHaveLength(5);
    expect(hint?.inline?.learned).toHaveLength(1);
  });

  test('learned items are trimmed to stay within the 2048-byte inline cap', () => {
    saveSearchBox();
    const long = (c: string): string => `#${c.repeat(700)}`;
    learn(long('a'), false);
    learn(long('b'), false);
    learn(long('c'), false);
    const hint = getMapHint('http://x');
    expect(hint?.inline).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(hint?.inline), 'utf8')).toBeLessThanOrEqual(2048);
    expect(hint?.inline?.learned?.length ?? 0).toBeLessThan(3);
  });

  test('a map too big to inline still reports learned_failures', () => {
    for (let i = 0; i < 6; i++) {
      saveEntry({
        origin: 'http://x',
        title: 'My App',
        url_pattern: '/s',
        kind: 'selector',
        purpose: `p${i}`,
        payload: { selector: `#p${i}` },
      });
    }
    learn('#broken', false);
    learn('#also-broken', false);
    learn('#fine', true);
    const hint = getMapHint('http://x');
    expect(hint?.inline).toBeUndefined();
    expect(hint?.learned_failures).toBe(2);
  });

  test('an app known only through learning still gets a hint', () => {
    learn('#broken', false);
    const hint = getMapHint('http://x');
    expect(hint).toMatchObject({ app_key: 'x', entries: 0, flows: 0 });
    expect(hint?.inline?.learned).toHaveLength(1);
  });

  test('recall without learned rows is unchanged (no learned key)', () => {
    saveSearchBox();
    const result = recall({ origin: 'http://x' });
    expect(Object.keys(result)).toEqual(['app', 'pitfalls', 'mechanisms', 'entries', 'flows']);
  });

  test('recall returns learned after entries, same order, at most 50', () => {
    saveSearchBox();
    for (let i = 0; i < 55; i++) learn(`#t${i}`, true);
    learn('#t3', true, 3);
    learn('#broken', false);
    const result = recall({ origin: 'http://x' });
    expect(Object.keys(result)).toEqual([
      'app',
      'pitfalls',
      'mechanisms',
      'entries',
      'learned',
      'flows',
    ]);
    expect(result.learned).toHaveLength(50);
    expect(result.learned?.[0]).toMatchObject({ target: '#broken', fail_n: 1 });
    expect(result.learned?.[1]).toMatchObject({ target: '#t3', ok_n: 4, url_pattern: '/search' });
  });
});

describe('knowledge-loop: builds, start pack, action hints, recall scope', () => {
  const ORIGIN = 'https://app.example.com';
  const learn = (
    target: string,
    outcome: { ok: true } | { ok: false; reason: 'not-found' | 'timeout' },
    opts: { path?: string; build?: string | null; action?: string; n?: number } = {},
  ): void => {
    for (let i = 0; i < (opts.n ?? 1); i++) {
      recordOutcome(getDb(), {
        origin: ORIGIN,
        pathname: opts.path ?? '/invoices/:id',
        target,
        target_kind: 'selector',
        action: opts.action ?? 'click',
        outcome,
        build: opts.build === undefined ? 'B2' : opts.build,
      });
    }
  };
  const OK = { ok: true } as const;
  const NOT_FOUND = { ok: false, reason: 'not-found' } as const;

  describe('recordAppBuild', () => {
    test('upserts one row per (app, fingerprint) and moves last_seen_at', () => {
      recordAppBuild(ORIGIN, 'B1');
      const first = getDb().prepare('SELECT * FROM app_builds').all() as {
        fingerprint: string;
        first_seen_at: string;
        last_seen_at: string;
      }[];
      expect(first).toHaveLength(1);
      recordAppBuild(`${ORIGIN}/`, 'B1');
      recordAppBuild(ORIGIN, 'B2');
      const rows = getDb()
        .prepare('SELECT fingerprint, first_seen_at FROM app_builds ORDER BY id')
        .all() as { fingerprint: string; first_seen_at: string }[];
      expect(rows.map((r) => r.fingerprint)).toEqual(['B1', 'B2']);
      expect(rows[0]!.first_seen_at).toBe(first[0]!.first_seen_at);
    });

    test('never resolves the app from a title and ignores empty fingerprints', () => {
      upsertApp({ origin: ORIGIN, title: 'My App' });
      recordAppBuild(ORIGIN, '');
      recordAppBuild(ORIGIN, 'B1');
      expect(listApps()).toHaveLength(1);
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM app_builds').get()).toEqual({ n: 1 });
    });
  });

  describe('getKnowledge', () => {
    const at = { origin: ORIGIN, pathname: '/invoices/48213', build: 'B2' };

    test('null when the origin has no app or nothing with evidence', () => {
      expect(getKnowledge(at)).toBeNull();
      upsertApp({ origin: ORIGIN, title: 'My App' });
      expect(getKnowledge(at)).toBeNull();
      learn('#never-worked', NOT_FOUND);
      expect(getKnowledge(at)).toBeNull();
    });

    test('ranks pitfalls first, then fresh, then unverified, each with evidence', () => {
      saveInsight({
        origin: ORIGIN,
        title: 'My App',
        kind: 'pitfall',
        key: 'next-link',
        description: 'click on the next link returns ok but does not navigate',
      });
      saveInsight({
        origin: ORIGIN,
        title: 'My App',
        kind: 'mechanism',
        key: 'get-marks-read',
        description: 'a GET of an item URL marks it read',
      });
      saveFlow({
        origin: ORIGIN,
        title: 'My App',
        name: 'pay',
        description: 'pay one invoice',
        steps: [],
      });
      learn('#old', OK, { build: 'B1', n: 5 });
      learn('#pay', OK, { n: 2 });
      const k = getKnowledge(at)!;
      expect(k.app_key).toBe('my-app');
      expect(k.path).toBe('/invoices/:id');
      expect(k.pitfalls).toEqual([
        {
          key: 'next-link',
          description: 'click on the next link returns ok but does not navigate',
          confidence: 'unverified',
          evidence: { saved_at: expect.any(String) },
        },
      ]);
      expect(k.mechanisms?.[0]).toMatchObject({ key: 'get-marks-read', confidence: 'unverified' });
      expect(k.flows).toEqual([
        {
          name: 'pay',
          description: 'pay one invoice',
          confidence: 'unverified',
          evidence: { use_count: 0, saved_at: expect.any(String) },
        },
      ]);
      expect(k.selectors?.map((s) => [s.target, s.confidence])).toEqual([
        ['#pay', 'fresh'],
        ['#old', 'unverified'],
      ]);
      expect(k.selectors?.[0]?.evidence).toEqual({
        ok_n: 2,
        fail_n: 0,
        last_reason: null,
        last_ok_build: 'B2',
        last_fail_build: null,
        last_ok_at: expect.any(String),
      });
      expect(Object.keys(k)).toEqual([
        'app_key',
        'path',
        'pitfalls',
        'mechanisms',
        'flows',
        'selectors',
      ]);
    });

    test('failing targets appear only as warnings', () => {
      learn('#gone', OK, { n: 3, build: 'B1' });
      learn('#gone', NOT_FOUND, { n: 2 });
      learn('#pay', OK);
      const k = getKnowledge(at)!;
      expect(k.selectors?.map((s) => s.target)).toEqual(['#pay']);
      expect(k.warnings).toEqual([
        expect.objectContaining({ target: '#gone', confidence: 'failing' }),
      ]);
    });

    test('on a page with no build, repeated structural failures still make a target failing', () => {
      learn('#modal-save', OK, { build: null, n: 3 });
      learn('#modal-save', NOT_FOUND, { build: null, n: 2 });
      learn('#pay', OK, { build: null });
      const k = getKnowledge({ ...at, build: null })!;
      expect(k.selectors?.map((s) => [s.target, s.confidence])).toEqual([['#pay', 'unverified']]);
      expect(k.warnings).toEqual([
        expect.objectContaining({ target: '#modal-save', confidence: 'failing' }),
      ]);
    });

    test('a target that worked on this build and then failed structurally is not fresh', () => {
      learn('#modal-save', OK, { n: 3 });
      learn('#modal-save', NOT_FOUND);
      learn('#pay', OK);
      const k = getKnowledge(at)!;
      expect(k.selectors?.map((s) => [s.target, s.confidence])).toEqual([
        ['#pay', 'fresh'],
        ['#modal-save', 'unverified'],
      ]);
      learn('#modal-save', OK);
      expect(getKnowledge(at)!.selectors?.map((s) => [s.target, s.confidence])).toEqual([
        ['#modal-save', 'fresh'],
        ['#pay', 'fresh'],
      ]);
    });

    test('situational failures never demote a target that works on this build', () => {
      learn('#slow', OK);
      learn('#slow', { ok: false, reason: 'timeout' }, { n: 5 });
      expect(getKnowledge(at)!.selectors).toEqual([
        expect.objectContaining({ target: '#slow', confidence: 'fresh' }),
      ]);
    });

    test('falls back to the whole app when the path has no selectors', () => {
      learn('#search', OK, { path: '/search' });
      const k = getKnowledge(at)!;
      expect(k.selectors).toEqual([
        expect.objectContaining({ target: '#search', url_pattern: '/search' }),
      ]);
      expect(k.selectors_from).toBe('app');
      learn('#pay', OK);
      const scoped = getKnowledge(at)!;
      expect(scoped.selectors?.map((s) => s.target)).toEqual(['#pay']);
      expect(scoped.selectors_from).toBeUndefined();
    });

    test('rows stored under a raw pathname still match their path pattern', () => {
      learn('#legacy', OK, { path: '/invoices/777' });
      expect(getKnowledge(at)!.selectors?.map((s) => s.target)).toEqual(['#legacy']);
    });

    test('kept, named readers are offered; pending, dropped and unnamed ones are not', () => {
      const app = upsertApp({ origin: ORIGIN, title: 'My App' });
      const insert = getDb().prepare(
        `INSERT INTO js_readers (app_id, hash, expression, kind, name, ok_n, last_ok_build, status, created_at)
         VALUES (?, ?, 'x', 'reader', ?, 3, 'B2', ?, 't')`,
      );
      insert.run(app.id, 'h1', 'invoice-total', 'kept');
      insert.run(app.id, 'h2', 'draft', 'pending');
      insert.run(app.id, 'h3', null, 'kept');
      insert.run(app.id, 'h4', 'old', 'dropped');
      const k = getKnowledge(at)!;
      expect(k.readers).toEqual([
        {
          name: 'invoice-total',
          kind: 'reader',
          confidence: 'fresh',
          evidence: {
            ok_n: 3,
            fail_n: 0,
            last_reason: null,
            last_ok_build: 'B2',
            last_fail_build: null,
            last_ok_at: null,
          },
        },
      ]);
    });

    test('stays within 2048 bytes by dropping from the tail', () => {
      for (let i = 0; i < 12; i++) {
        saveInsight({
          origin: ORIGIN,
          title: 'My App',
          kind: 'pitfall',
          key: `p${String(i).padStart(2, '0')}`,
          description: 'x'.repeat(150),
        });
      }
      learn('#pay', OK);
      const k = getKnowledge(at)!;
      expect(Buffer.byteLength(JSON.stringify(k), 'utf8')).toBeLessThanOrEqual(2048);
      expect(k.selectors).toBeUndefined();
      expect(k.pitfalls?.[0]?.key).toBe('p00');
      expect(k.dropped).toBeGreaterThan(0);
    });

    test('never touches last_seen_at', () => {
      const app = upsertApp({ origin: ORIGIN, title: 'My App' });
      learn('#pay', OK);
      getKnowledge(at);
      expect(listApps()[0]!.last_seen_at).toBe(app.last_seen_at);
    });
  });

  describe('getActionHint', () => {
    const at = {
      origin: ORIGIN,
      pathname: '/invoices/1',
      build: 'B2',
      target: '#pay',
      target_kind: 'selector' as const,
      action: 'click',
    };

    test('null without a row for the target', () => {
      expect(getActionHint(at)).toBeNull();
      learn('#other', OK);
      expect(getActionHint(at)).toBeNull();
    });

    test('carries confidence and counters, and the best fresh alternative', () => {
      learn('#pay', NOT_FOUND, { n: 2 });
      learn('#pay-v2', OK, { n: 3 });
      learn('#pay-v3', OK, { n: 1 });
      learn('#typed', OK, { n: 9, action: 'type' });
      expect(getActionHint(at)).toEqual({
        confidence: 'failing',
        ok_n: 0,
        fail_n: 2,
        last_reason: 'not-found',
        alternative: { target: '#pay-v2', target_kind: 'selector', ok_n: 3 },
      });
    });

    test('no alternative when the target itself is the best fresh one', () => {
      learn('#pay', OK, { n: 4 });
      learn('#pay-v2', OK, { n: 1 });
      expect(getActionHint(at)).toEqual({
        confidence: 'fresh',
        ok_n: 4,
        fail_n: 0,
        last_reason: null,
      });
    });

    test('uses a row of another route when the current one has none', () => {
      learn('#pay', OK, { path: '/checkout', build: 'B1' });
      expect(getActionHint(at)).toMatchObject({ confidence: 'unverified', ok_n: 1 });
    });
  });

  describe('recall scope', () => {
    const seed = (): void => {
      saveEntry({
        origin: ORIGIN,
        title: 'My App',
        url_pattern: '/a',
        kind: 'selector',
        purpose: 'go',
        payload: { selector: '#go' },
      });
      saveEntry({
        origin: ORIGIN,
        title: 'My App',
        url_pattern: '/b',
        kind: 'gotcha',
        purpose: 'slow',
        payload: 'it is slow',
      });
      learn('#pay', OK);
      learn('#gone', NOT_FOUND, { n: 2 });
      recordAppBuild(ORIGIN, 'B1');
      recordAppBuild(ORIGIN, 'B2');
    };

    test("scope 'path' is the default and reads exactly as before", () => {
      seed();
      const plain = recall({ origin: ORIGIN, url: `${ORIGIN}/a` });
      const scoped = recall({ origin: ORIGIN, url: `${ORIGIN}/a`, scope: 'path' });
      expect({ ...scoped, app: null }).toEqual({ ...plain, app: null });
      expect(Object.keys(plain)).toEqual([
        'app',
        'pitfalls',
        'mechanisms',
        'entries',
        'learned',
        'flows',
      ]);
    });

    test("scope 'app' returns everything for the app with confidence and builds", () => {
      seed();
      const app = upsertApp({ origin: ORIGIN, title: 'My App' });
      getDb()
        .prepare(
          `INSERT INTO js_readers (app_id, hash, expression, kind, status, ok_n, created_at)
           VALUES (?, 'h1', 'document.title', 'reader', 'pending', 1, 't')`,
        )
        .run(app.id);
      const r = recall({ origin: ORIGIN, url: `${ORIGIN}/a`, scope: 'app' }) as unknown as Record<
        string,
        unknown
      > & {
        entries: unknown[];
        outcomes: { target: string; confidence: string }[];
        builds: { fingerprint: string }[];
        readers: { expression: string; status: string }[];
        learned_failures: number;
        current_build: string | null;
      };
      expect(r.scope).toBe('app');
      expect(r.entries).toHaveLength(2);
      expect(r.current_build).toBe('B2');
      expect(r.outcomes.map((o) => [o.target, o.confidence])).toEqual([
        ['#gone', 'failing'],
        ['#pay', 'fresh'],
      ]);
      expect(r.builds.map((b) => b.fingerprint)).toEqual(['B1', 'B2']);
      expect(r.readers).toEqual([
        expect.objectContaining({ expression: 'document.title', status: 'pending' }),
      ]);
      expect(r.learned_failures).toBe(1);
      expect(r.learned).toBeUndefined();
    });

    test("scope 'all' returns every app of the origin", () => {
      seed();
      saveEntry({
        origin: ORIGIN,
        app_key: 'admin',
        url_pattern: '/admin',
        kind: 'gotcha',
        purpose: 'x',
        payload: 'y',
      });
      const r = recall({ origin: ORIGIN, scope: 'all' }) as unknown as {
        scope: string;
        apps: { app: { app_key: string } }[];
      };
      expect(r.scope).toBe('all');
      expect(r.apps.map((a) => a.app.app_key).sort()).toEqual(['admin', 'my-app']);
    });

    test('wholeAppMap reads the app scope without touching last_seen_at', () => {
      seed();
      const app = upsertApp({ origin: ORIGIN, title: 'My App' });
      const whole = wholeAppMap(app);
      expect(whole.outcomes).toHaveLength(2);
      expect(whole.builds).toHaveLength(2);
      expect(listApps().find((a) => a.id === app.id)!.last_seen_at).toBe(app.last_seen_at);
    });

    test("scope 'all' on an unknown origin is empty", () => {
      expect(recall({ origin: ORIGIN, scope: 'all' })).toEqual({ scope: 'all', apps: [] });
    });
  });
});

describe('knowledge loop shortcuts: findFlow, bumpFlowUse, currentAppBuild, winnerApp', () => {
  test('findFlow by name, bumpFlowUse counts a replay', () => {
    const { app, flow } = saveFlow({
      origin: 'https://f.test',
      title: 'F',
      name: 'search',
      steps: [{ press: { key: 'Enter' } }],
    });
    expect(findFlow(app.id, 'nope')).toBeNull();
    expect(findFlow(app.id, 'search')?.steps).toEqual([{ press: { key: 'Enter' } }]);
    bumpFlowUse(flow.id);
    expect(findFlow(app.id, 'search')?.use_count).toBe(1);
  });

  test('currentAppBuild is the most recently seen fingerprint; winnerApp never creates', () => {
    const db = getDb();
    expect(winnerApp(db, 'https://b.test')).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM apps').get()).toEqual({ n: 0 });
    recordAppBuild('https://b.test', 'old');
    recordAppBuild('https://b.test', 'new');
    const app = winnerApp(db, 'https://b.test')!;
    db.prepare(`UPDATE app_builds SET last_seen_at = '2000-01-01' WHERE fingerprint = 'old'`).run();
    expect(currentAppBuild(db, app.id)).toBe('new');
    expect(currentAppBuild(db, 9999)).toBeNull();
  });
});
