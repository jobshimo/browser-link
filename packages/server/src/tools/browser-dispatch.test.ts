import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeActivityDb, getActivityDb } from '../activity/db.js';
import { record as recordActivityRow } from '../activity/queries.js';
import { EpisodeTracker } from '../activity/episodes.js';
import type { ActivityInput } from '../activity/types.js';
import { listFeedback } from '../activity/feedback.js';
import { closeDb as closeMapDb, getDb as getMapDb } from '../map/db.js';
import { listFlows, resolveLearnerApp, saveFlow } from '../map/queries.js';
import {
  clearTypedValues,
  getReader,
  rememberTypedValue,
  setReaderStatus,
  setReaderTemplate,
  upsertReader,
} from '../map/readers.js';
import { noteOrigin, notePendingWork, peekSession, resetSessions } from '../map/session.js';
import {
  type BrowserToolDeps,
  extensionSkewNote,
  handleBrowserTool,
  isBrowserTool,
  outdatedServerHint,
  validateFlowSteps,
} from './browser-dispatch.js';
import { VERSION } from '../version.js';
import { saveConfig } from '../config.js';
import { BridgeEventLog } from '../bridge/events.js';
import { TabClaimRegistry, followFlowFinishedEvents, type AgentCaller } from './tab-claims.js';
import { BROWSER_TOOL_DEFINITIONS } from './browser-definitions.js';
import { resetTabActionsForTest } from './tab-actions.js';
import { handleToolCall } from '../bridge/dispatch.js';

function makeDeps(overrides: Partial<BrowserToolDeps> = {}): BrowserToolDeps {
  return {
    listTabs: vi.fn(() => []),
    callBrowserTool: vi.fn(async () => undefined),
    // Downloads are shaped as on a system without Mark-of-the-Web, so the
    // results read the same on every OS; the win32 tests opt in.
    downloadMark: { platform: 'linux' },
    ...overrides,
  };
}

const TEST_CALLER: AgentCaller = {
  agent_id: 'test-caller',
  pid: 0,
  binary: 'node',
};

describe('isBrowserTool', () => {
  test('recognises every browser.* tool we ship', () => {
    for (const name of [
      'browser.list_tabs',
      'browser.ping',
      'browser.navigate',
      'browser.snapshot',
      'browser.find',
      'browser.state',
      'browser.canvas_screenshot',
      'browser.screenshot',
      'browser.click',
      'browser.type',
      'browser.press',
      'browser.drag',
      'browser.flow',
      'browser.flow_status',
      'browser.flow_cancel',
      'browser.evaluate',
      'browser.console',
      'browser.network',
      'browser.network_body',
      'browser.wait_for',
      'browser.wait_for_tab',
      'browser.dialog_respond',
      'browser.set_permission',
    ]) {
      expect(isBrowserTool(name)).toBe(true);
    }
  });

  test('rejects unrelated tool names', () => {
    expect(isBrowserTool('browser.map.recall')).toBe(false);
    expect(isBrowserTool('something.else')).toBe(false);
  });
});

describe('handleBrowserTool', () => {
  test('list_tabs delegates to deps.listTabs without touching the bridge', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'http://x', title: 't' }]),
    });
    const out = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
    expect(deps.listTabs).toHaveBeenCalledOnce();
    expect(out).toEqual([
      {
        tab_id: 'tab_1',
        url: 'http://x',
        title: 't',
        claimed_by: null,
        claimed_by_me: false,
      },
    ]);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('ping forwards the tab_id to the bridge', async () => {
    const deps = makeDeps({ callBrowserTool: vi.fn(async () => ({ ok: true })) });
    await handleBrowserTool('browser.ping', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'ping', {});
  });

  test('navigate defaults wait_for_load to true and uses the long timeout', async () => {
    const deps = makeDeps({ callBrowserTool: vi.fn(async () => undefined) });
    await handleBrowserTool(
      'browser.navigate',
      { tab_id: 'tab_1', url: 'http://example.com' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'navigate',
      { url: 'http://example.com', wait_for_load: true },
      30_000,
    );
  });

  test.each(['back', 'forward', 'reload'])(
    'navigate history %s forwards the action, not a url, with the long timeout',
    async (history) => {
      const deps = makeDeps({ callBrowserTool: vi.fn(async () => undefined) });
      await handleBrowserTool(
        'browser.navigate',
        { tab_id: 'tab_1', history, wait_for_load: false },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'navigate',
        { history, wait_for_load: false },
        30_000,
      );
    },
  );

  test.each([
    ['url and history', { url: 'http://example.com', history: 'back' }],
    ['neither', {}],
  ])('navigate with %s is refused before the bridge is called', async (_name, args) => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.navigate', { tab_id: 'tab_1', ...args }, deps, TEST_CALLER),
    ).rejects.toThrow('browser.navigate needs exactly one of url or history');
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('navigate history on an extension older than 1.4.65 is refused, asking for an update', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [
        { tab_id: 'tab_1', url: 'http://x', title: 't', extension_version: '1.4.64' },
      ]),
    });
    await expect(
      handleBrowserTool(
        'browser.navigate',
        { tab_id: 'tab_1', history: 'back' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(
      'browser.navigate history needs the browser-link extension 1.4.65 or newer, and this tab runs 1.4.64: ask the user to reload the extension in chrome://extensions (nothing was navigated)',
    );
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('on an older extension a url navigate still runs, and history runs on 1.4.65', async () => {
    const tabs = [
      { tab_id: 'tab_1', url: 'http://x', title: 't', extension_version: '1.4.64' },
      { tab_id: 'tab_2', url: 'http://y', title: 'u', extension_version: '1.4.65' },
    ];
    const deps = makeDeps({ listTabs: vi.fn(() => tabs) });
    await handleBrowserTool(
      'browser.navigate',
      { tab_id: 'tab_1', url: 'http://example.com' },
      deps,
      TEST_CALLER,
    );
    await handleBrowserTool(
      'browser.navigate',
      { tab_id: 'tab_2', history: 'reload' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledTimes(2);
  });

  test('navigate with a history that is not back, forward or reload is refused', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.navigate',
        { tab_id: 'tab_1', history: 'home' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow('browser.navigate: history must be "back", "forward" or "reload"');
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('type passes selector, text and clear defaulting to false', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.type',
      { tab_id: 'tab_1', selector: '#x', text: 'hi' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'type',
      {
        selector: '#x',
        text: 'hi',
        clear: false,
        settle_ms: undefined,
        settle_timeout_ms: undefined,
      },
      expect.any(Number),
    );
  });

  test('type forwards settle_ms / settle_timeout_ms and computes the bridge timeout from them', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.type',
      { tab_id: 'tab_1', selector: '#x', text: 'hi', settle_ms: 300, settle_timeout_ms: 4000 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'type',
      expect.objectContaining({ settle_ms: 300, settle_timeout_ms: 4000 }),
      // With today's constants this equals the 15s floor for every legal
      // settle_timeout_ms (max 10s + 5s overhead == floor) — the formula is
      // asserted so the budget stays correct if either constant moves.
      Math.max(15_000, 4000 + 5_000),
    );
  });

  test('drag forwards selector endpoints and tunables to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.drag',
      {
        tab_id: 'tab_1',
        from_selector: '#a',
        to_selector: '#b',
        duration_ms: 2000,
        hold_before_release_ms: 50,
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'drag',
      {
        from_selector: '#a',
        from_x: undefined,
        from_y: undefined,
        to_selector: '#b',
        to_x: undefined,
        to_y: undefined,
        duration_ms: 2000,
        hold_before_move_ms: undefined,
        hold_before_release_ms: 50,
      },
      Math.max(15_000, 2000 + 50 + 10_000),
    );
  });

  test('drag accepts coordinate endpoints when no selector is available', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.drag',
      { tab_id: 'tab_1', from_x: 10, from_y: 20, to_x: 100, to_y: 200 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'drag',
      expect.objectContaining({ from_x: 10, from_y: 20, to_x: 100, to_y: 200 }),
      expect.any(Number),
    );
  });

  test('wait_for forwards selector mode parameters to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.wait_for',
      {
        tab_id: 'tab_1',
        selector: '[data-testid=ready]',
        condition: 'visible',
        timeout_ms: 3000,
        poll_interval_ms: 200,
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'wait_for',
      expect.objectContaining({
        selector: '[data-testid=ready]',
        condition: 'visible',
        timeout_ms: 3000,
        poll_interval_ms: 200,
      }),
      // Floor 15s OR timeout + 5s, whichever is greater.
      Math.max(15_000, 3000 + 5_000),
    );
  });

  test('wait_for accepts expression mode', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.wait_for',
      { tab_id: 'tab_1', expression: 'window.__ready === true' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'wait_for',
      expect.objectContaining({ expression: 'window.__ready === true' }),
      expect.any(Number),
    );
  });

  test('wait_for accepts network_url mode', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.wait_for',
      { tab_id: 'tab_1', network_url: '/api/items' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'wait_for',
      expect.objectContaining({ network_url: '/api/items' }),
      expect.any(Number),
    );
  });

  test('wait_for rejects when zero or multiple target modes are provided', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.wait_for', { tab_id: 'tab_1' }, deps, TEST_CALLER),
    ).rejects.toThrow(/exactly one of selector, expression, network_url/);
    await expect(
      handleBrowserTool(
        'browser.wait_for',
        { tab_id: 'tab_1', selector: '#x', expression: 'y' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/exactly one of/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('wait_for rejects an unknown condition value', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.wait_for',
        { tab_id: 'tab_1', selector: '#x', condition: 'bogus' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/condition must be one of visible \| hidden \| attached \| detached/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('wait_for bypasses claim enforcement (read tool)', async () => {
    const deps = makeDepsWithClaims();
    // Another agent claims tab_1
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    // B can still wait_for on it because reads bypass claims
    await handleBrowserTool('browser.wait_for', { tab_id: 'tab_1', selector: '#x' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'wait_for',
      expect.objectContaining({ selector: '#x' }),
      expect.any(Number),
    );
  });

  test('wait_for_tab rejects when opened_from is missing', async () => {
    const deps = makeDeps();
    await expect(handleBrowserTool('browser.wait_for_tab', {}, deps, TEST_CALLER)).rejects.toThrow(
      /opened_from required/,
    );
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('wait_for_tab returns events-unavailable when no subscribe hook is wired', async () => {
    const deps = makeDeps();
    const out = await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1' },
      deps,
      TEST_CALLER,
    );
    expect(out).toEqual({
      matched: false,
      elapsed_ms: 0,
      reason: 'events-unavailable',
    });
  });

  test('wait_for_tab resolves when a matching tab-created event arrives and auto-claims it', async () => {
    const log = new BridgeEventLog();
    const claims = new TabClaimRegistry({ nowMs: () => 2_000_000 });
    const deps: BrowserToolDeps = {
      listTabs: vi.fn(() => []),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      subscribeEvents: (fn, options) => log.subscribe(fn, options),
      tabClaims: claims,
    };
    // Fire the tab-created event after the listener is registered.
    setTimeout(() => {
      log.add('tab-created', {
        tab_id: 'tab_99',
        opened_from: 'tab_1',
        url: 'https://example.com/x',
      });
    }, 50);
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1', timeout_ms: 2000 },
      deps,
      A,
    )) as { matched: boolean; tab_id?: string; claimed?: boolean };
    expect(out.matched).toBe(true);
    expect(out.tab_id).toBe('tab_99');
    expect(out.claimed).toBe(true);
    expect(claims.getClaim('tab_99')?.agent_id).toBe(A.agent_id);
  });

  test('wait_for_tab replays a tab-created event that landed milliseconds before the call', async () => {
    const log = new BridgeEventLog();
    // Event lands BEFORE wait_for_tab subscribes — the race that look-back / replay solves.
    log.add('tab-created', {
      tab_id: 'tab_99',
      opened_from: 'tab_1',
      url: 'https://example.com/x',
    });
    const claims = new TabClaimRegistry({ nowMs: () => 2_000_000 });
    const deps: BrowserToolDeps = {
      listTabs: vi.fn(() => []),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      subscribeEvents: (fn, options) => log.subscribe(fn, options),
      tabClaims: claims,
    };
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1', timeout_ms: 2000 },
      deps,
      A,
    )) as { matched: boolean; tab_id?: string };
    expect(out.matched).toBe(true);
    expect(out.tab_id).toBe('tab_99');
  });

  test('wait_for_tab times out when no matching event arrives', async () => {
    const log = new BridgeEventLog();
    // Pre-existing unrelated event — should NOT cause a false match.
    log.add('tab-created', {
      tab_id: 'tab_other',
      opened_from: 'tab_OTHER',
      url: 'https://x.com',
    });
    const deps: BrowserToolDeps = {
      listTabs: vi.fn(() => []),
      callBrowserTool: vi.fn(async () => undefined),
      subscribeEvents: (fn, options) => log.subscribe(fn, options),
      tabClaims: new TabClaimRegistry({ nowMs: () => 1_000_000 }),
    };
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1', timeout_ms: 200 },
      deps,
      TEST_CALLER,
    )) as { matched: boolean; reason?: string };
    expect(out.matched).toBe(false);
    expect(out.reason).toBe('timeout');
  });

  test('dialog_respond forwards accept/prompt_text to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.dialog_respond',
      { tab_id: 'tab_1', accept: true, prompt_text: 'hello' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'dialog_respond', {
      accept: true,
      prompt_text: 'hello',
    });
  });

  test('dialog_respond rejects when accept is not a boolean', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.dialog_respond',
        { tab_id: 'tab_1', accept: 'yes' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/accept must be a boolean/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('dialog_respond bypasses claim enforcement (frozen tab unblocking)', async () => {
    const deps = makeDepsWithClaims();
    // A holds the claim
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    // B can still respond to a dialog so the tab unfreezes
    await handleBrowserTool('browser.dialog_respond', { tab_id: 'tab_1', accept: false }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'dialog_respond', {
      accept: false,
      prompt_text: undefined,
    });
  });

  test('set_permission forwards origin/name/state to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.set_permission',
      {
        tab_id: 'tab_1',
        origin: 'https://example.com',
        name: 'geolocation',
        state: 'granted',
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'set_permission', {
      origin: 'https://example.com',
      name: 'geolocation',
      state: 'granted',
    });
  });

  test('set_permission rejects unknown state', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.set_permission',
        {
          tab_id: 'tab_1',
          origin: 'https://x.com',
          name: 'geolocation',
          state: 'maybe',
        },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/state must be one of granted \| denied \| prompt/);
  });

  test('set_permission rejects when origin or name is missing', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.set_permission',
        { tab_id: 'tab_1', name: 'geolocation', state: 'granted' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/origin required/);
    await expect(
      handleBrowserTool(
        'browser.set_permission',
        { tab_id: 'tab_1', origin: 'https://x.com', state: 'granted' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/name required/);
  });

  test('drag rejects when neither selector nor coords are provided for an endpoint', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.drag', { tab_id: 'tab_1', to_selector: '#b' }, deps, TEST_CALLER),
    ).rejects.toThrow(/from_selector or both from_x and from_y/);
    await expect(
      handleBrowserTool(
        'browser.drag',
        { tab_id: 'tab_1', from_selector: '#a' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/to_selector or both to_x and to_y/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('rejects when tab_id is missing on a tool that requires it', async () => {
    const deps = makeDeps();
    await expect(handleBrowserTool('browser.ping', {}, deps, TEST_CALLER)).rejects.toThrow(
      /tab_id required/,
    );
  });

  test('throws on unknown tool names', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.does_not_exist', {}, deps, TEST_CALLER),
    ).rejects.toThrow(/Unknown browser tool/);
  });
});

describe('isBrowserTool recognises the claim/release/my_tabs surface', () => {
  test('every claim-related tool is registered', () => {
    expect(isBrowserTool('browser.claim_tab')).toBe(true);
    expect(isBrowserTool('browser.release_tab')).toBe(true);
    expect(isBrowserTool('browser.my_tabs')).toBe(true);
  });
});

const A: AgentCaller = { agent_id: 'sess-A', pid: 1001, binary: 'node', label: 'claude-code' };
const B: AgentCaller = { agent_id: 'sess-B', pid: 1002, binary: 'node', label: 'opencode' };

function makeDepsWithClaims(): BrowserToolDeps {
  return {
    listTabs: vi.fn(() => [
      { tab_id: 'tab_1', url: 'http://a', title: 'A' },
      { tab_id: 'tab_2', url: 'http://b', title: 'B' },
    ]),
    callBrowserTool: vi.fn(async () => ({ ok: true })),
    tabClaims: new TabClaimRegistry({ nowMs: () => 1_000_000 }),
  };
}

describe('list_tabs enrichment', () => {
  test('returns claimed_by:null and claimed_by_me:false when no claim exists', async () => {
    const deps = makeDepsWithClaims();
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, A)) as Array<{
      tab_id: string;
      claimed_by: unknown;
      claimed_by_me: boolean;
    }>;
    expect(tabs).toHaveLength(2);
    for (const t of tabs) {
      expect(t.claimed_by).toBeNull();
      expect(t.claimed_by_me).toBe(false);
    }
  });

  test('returns claimed_by populated and claimed_by_me=true for the owner', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, A)) as Array<{
      tab_id: string;
      claimed_by: { agent_id: string; label?: string } | null;
      claimed_by_me: boolean;
    }>;
    const tab1 = tabs.find((t) => t.tab_id === 'tab_1')!;
    expect(tab1.claimed_by).not.toBeNull();
    expect(tab1.claimed_by!.agent_id).toBe('sess-A');
    expect(tab1.claimed_by!.label).toBe('claude-code');
    expect(tab1.claimed_by_me).toBe(true);
  });

  test('claimed_by_me is false when the claim belongs to another agent', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, B)) as Array<{
      tab_id: string;
      claimed_by_me: boolean;
    }>;
    expect(tabs.find((t) => t.tab_id === 'tab_1')!.claimed_by_me).toBe(false);
  });
});

describe('list_tabs — map hint enrichment (v0.20.0)', () => {
  test('omits the map field entirely when getMapHints is not wired up', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'http://a', title: 'A' }]),
    });
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
    expect(tabs[0]).not.toHaveProperty('map');
  });

  test('omits the map field when getMapHints returns nothing for the tab origin', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'http://a', title: 'A' }]),
      getMapHints: vi.fn(() => new Map()),
    });
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
    expect(tabs[0]).not.toHaveProperty('map');
  });

  test('attaches the map field when getMapHints has data for the tab origin', async () => {
    const getMapHints = vi.fn(
      () => new Map([['http://a', { app_key: 'my-app', entries: 3, flows: 1 }]]),
    );
    const deps = makeDeps({
      listTabs: vi.fn(() => [
        { tab_id: 'tab_1', url: 'http://a/page', title: 'A' },
        { tab_id: 'tab_2', url: 'http://b/page', title: 'B' },
      ]),
      getMapHints,
    });
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
    expect(tabs.find((t) => t.tab_id === 'tab_1')).toMatchObject({
      map: { app_key: 'my-app', entries: 3, flows: 1 },
    });
    expect(tabs.find((t) => t.tab_id === 'tab_2')).not.toHaveProperty('map');
    // Called ONCE with every DISTINCT ORIGIN (scheme://host:port, not the
    // full URL with path) — the batching this field exists to prove.
    expect(getMapHints).toHaveBeenCalledTimes(1);
    expect(getMapHints).toHaveBeenCalledWith(['http://a', 'http://b']);
  });

  test('resolves hints for every distinct origin in one call, regardless of tab count', async () => {
    const getMapHints = vi.fn(
      () => new Map([['http://a', { app_key: 'my-app', entries: 1, flows: 0 }]]),
    );
    const deps = makeDeps({
      listTabs: vi.fn(() => [
        { tab_id: 'tab_1', url: 'http://a/one', title: 'A1' },
        { tab_id: 'tab_2', url: 'http://a/two', title: 'A2' },
        { tab_id: 'tab_3', url: 'http://a/three', title: 'A3' },
      ]),
      getMapHints,
    });
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
    expect(getMapHints).toHaveBeenCalledTimes(1);
    expect(getMapHints).toHaveBeenCalledWith(['http://a']);
    for (const tab of tabs) {
      expect(tab).toMatchObject({ map: { app_key: 'my-app', entries: 1, flows: 0 } });
    }
  });

  test('never throws and just omits map for a tab whose url does not parse', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: '', title: 'blank' }]),
      getMapHints: vi.fn(() => new Map([['http://a', { app_key: 'x', entries: 1, flows: 0 }]])),
    });
    const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
    expect(tabs[0]).not.toHaveProperty('map');
  });
});

describe('claim_tab / release_tab / my_tabs', () => {
  test('claim_tab returns the new claim with created=true', async () => {
    const deps = makeDepsWithClaims();
    const out = (await handleBrowserTool(
      'browser.claim_tab',
      { tab_id: 'tab_1', label: 'override' },
      deps,
      A,
    )) as { ok: true; created: boolean; claim: { agent_id: string; label?: string } };
    expect(out.ok).toBe(true);
    expect(out.created).toBe(true);
    expect(out.claim.agent_id).toBe('sess-A');
    expect(out.claim.label).toBe('override');
  });

  test('claim_tab on a held tab reports conflict and exposes the existing claim', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    const out = (await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, B)) as {
      ok: false;
      reason: string;
      existing: { agent_id: string };
    };
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('conflict');
    expect(out.existing.agent_id).toBe('sess-A');
  });

  test('release_tab succeeds for the owner and refuses non-owners', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    const refused = (await handleBrowserTool(
      'browser.release_tab',
      { tab_id: 'tab_1' },
      deps,
      B,
    )) as { ok: false; reason: string };
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe('not-owner');

    const released = (await handleBrowserTool(
      'browser.release_tab',
      { tab_id: 'tab_1' },
      deps,
      A,
    )) as { ok: true };
    expect(released.ok).toBe(true);
  });

  test('my_tabs lists only the caller’s claims', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_2' }, deps, B);
    const mine = (await handleBrowserTool('browser.my_tabs', {}, deps, A)) as {
      claims: Array<{ tab_id: string }>;
    };
    expect(mine.claims.map((c) => c.tab_id)).toEqual(['tab_1']);
  });

  test('when no registry is wired, claim returns unsupported and release/my_tabs degrade gracefully', async () => {
    const deps: BrowserToolDeps = {
      listTabs: vi.fn(() => []),
      callBrowserTool: vi.fn(async () => undefined),
    };
    const claim = (await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A)) as {
      ok: false;
      reason: string;
    };
    expect(claim.ok).toBe(false);
    expect(claim.reason).toBe('unsupported');
    const release = (await handleBrowserTool(
      'browser.release_tab',
      { tab_id: 'tab_1' },
      deps,
      A,
    )) as { ok: true };
    expect(release.ok).toBe(true);
    const mine = (await handleBrowserTool('browser.my_tabs', {}, deps, A)) as {
      claims: unknown[];
    };
    expect(mine.claims).toEqual([]);
  });
});

describe('action-tool claim enforcement', () => {
  test('click auto-claims a free tab for the caller', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#go' }, deps, A);
    expect(deps.tabClaims!.getClaim('tab_1')?.agent_id).toBe('sess-A');
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'click',
      {
        selector: '#go',
        force: false,
        settle_ms: undefined,
        settle_timeout_ms: undefined,
      },
      expect.any(Number),
    );
  });

  test('click forwards force:true when the caller opts out of the occlusion guard', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#go', force: true },
      deps,
      A,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'click',
      expect.objectContaining({ selector: '#go', force: true }),
      expect.any(Number),
    );
  });

  test('click forwards settle_ms / settle_timeout_ms and computes the bridge timeout from them', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#go', settle_ms: 500, settle_timeout_ms: 8000 },
      deps,
      A,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'click',
      expect.objectContaining({ settle_ms: 500, settle_timeout_ms: 8000 }),
      // Equals the 15s floor with today's constants — see the invariant
      // note on actionTimeoutWithSettle.
      Math.max(15_000, 8000 + 5_000),
    );
  });

  test('click timeout floors at 15s even when settle_timeout_ms is small or absent', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#go' }, deps, A);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'click', expect.any(Object), 15_000);
  });

  test('click clamps settle_timeout_ms above the 10s ceiling before computing the bridge timeout', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#go', settle_timeout_ms: 999_999 },
      deps,
      A,
    );
    // Clamped to 10_000 before the +5_000 overhead is added — NOT
    // Math.max(15_000, 999_999 + 5_000).
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'click', expect.any(Object), 15_000);
  });

  describe('expect', () => {
    const EXPECT = { url_changed: true, selector_appears: '#done', timeout_ms: 4000 };

    test('click forwards expect to the extension and leaves the 15s floor for a short window', async () => {
      const deps = makeDepsWithClaims();
      await handleBrowserTool(
        'browser.click',
        { tab_id: 'tab_1', selector: '#go', expect: EXPECT },
        deps,
        A,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'click',
        expect.objectContaining({ expect: EXPECT }),
        // default settle 2s + 4s expect + 5s overhead = 11s -> floor
        15_000,
      );
    });

    test('the bridge timeout covers the worst-case settle PLUS the expect window', async () => {
      const deps = makeDepsWithClaims();
      await handleBrowserTool(
        'browser.click',
        {
          tab_id: 'tab_1',
          selector: '#go',
          settle_timeout_ms: 10_000,
          expect: { url_changed: true, timeout_ms: 10_000 },
        },
        deps,
        A,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'click',
        expect.any(Object),
        10_000 + 10_000 + 5_000,
      );
    });

    test('type and press forward expect too', async () => {
      const deps = makeDeps();
      await handleBrowserTool(
        'browser.type',
        { tab_id: 'tab_1', selector: '#x', text: 'hi', expect: { text_appears: 'hi' } },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'type',
        expect.objectContaining({ expect: { text_appears: 'hi' } }),
        expect.any(Number),
      );
      await handleBrowserTool(
        'browser.press',
        { tab_id: 'tab_1', key: 'Enter', expect: { selector_disappears: '.modal' } },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'press',
        expect.objectContaining({ expect: { selector_disappears: '.modal' } }),
        expect.any(Number),
      );
    });

    test.each([
      ['a non-object', 'nope', /expect must be an object/],
      ['an array', [], /expect must be an object/],
      ['an empty object', {}, /at least one of url_changed \| selector_appears/],
      ['only url_changed:false', { url_changed: false }, /at least one of/],
      [
        'a non-boolean url_changed',
        { url_changed: 'yes' },
        /expect\.url_changed must be a boolean/,
      ],
      [
        'an empty selector',
        { selector_appears: '' },
        /expect\.selector_appears must be a non-empty string/,
      ],
      [
        'a numeric selector_disappears',
        { selector_disappears: 3 },
        /expect\.selector_disappears must be a non-empty string/,
      ],
      [
        'a non-string text_appears',
        { text_appears: false },
        /expect\.text_appears must be a non-empty string/,
      ],
      [
        'a zero timeout',
        { url_changed: true, timeout_ms: 0 },
        /expect\.timeout_ms must be a number between 1 and 10000/,
      ],
      [
        'an oversized timeout',
        { url_changed: true, timeout_ms: 10_001 },
        /expect\.timeout_ms must be a number between 1 and 10000/,
      ],
      ['an unknown key', { url_changed: true, bogus: 1 }, /expect\.bogus is not a known key/],
    ])('click rejects %s without calling the bridge', async (_label, bad, message) => {
      const deps = makeDepsWithClaims();
      await expect(
        handleBrowserTool(
          'browser.click',
          { tab_id: 'tab_1', selector: '#go', expect: bad },
          deps,
          A,
        ),
      ).rejects.toThrow(message);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('press and type reject a malformed expect with their own prefix', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.press',
          { tab_id: 'tab_1', key: 'Enter', expect: {} },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/^browser\.press: expect/);
      await expect(
        handleBrowserTool(
          'browser.type',
          { tab_id: 'tab_1', selector: '#x', text: 'a', expect: 5 },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/^browser\.type: expect/);
    });
  });

  test('click is rejected when another agent already owns the tab, and the bridge is never called', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#go' }, deps, B),
    ).rejects.toThrow(/in use by another agent/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('snapshot (read) bypasses claim enforcement', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'snapshot', {});
  });

  test('drag auto-claims a free tab and is rejected when another agent owns it', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool(
      'browser.drag',
      { tab_id: 'tab_1', from_selector: '#a', to_selector: '#b' },
      deps,
      A,
    );
    expect(deps.tabClaims!.getClaim('tab_1')?.agent_id).toBe('sess-A');

    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      handleBrowserTool(
        'browser.drag',
        { tab_id: 'tab_1', from_selector: '#a', to_selector: '#b' },
        deps,
        B,
      ),
    ).rejects.toThrow(/in use by another agent/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('snapshot forwards filter args verbatim to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.snapshot',
      {
        tab_id: 'tab_1',
        within_selector: 'main',
        only_interactive: true,
        exclude: ['nav', 'footer'],
        max_interactive: 50,
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'snapshot', {
      within_selector: 'main',
      only_interactive: true,
      exclude: ['nav', 'footer'],
      max_interactive: 50,
    });
  });

  test('snapshot drops non-string entries from exclude defensively', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.snapshot',
      { tab_id: 'tab_1', exclude: ['nav', 42, null, 'footer'] },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'snapshot',
      expect.objectContaining({ exclude: ['nav', 'footer'] }),
    );
  });

  test('snapshot forwards a string since to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.snapshot',
      { tab_id: 'tab_1', since: 's3', max_interactive: 20 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'snapshot',
      expect.objectContaining({ since: 's3', max_interactive: 20 }),
    );
  });

  test('snapshot drops a non-string or over-long since defensively, like exclude entries', async () => {
    for (const since of [42, null, { id: 's1' }, 's'.repeat(65)]) {
      const deps = makeDeps();
      await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1', since }, deps, TEST_CALLER);
      const forwarded = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock
        .calls[0][2] as Record<string, unknown>;
      expect(forwarded.since).toBeUndefined();
    }
    const deps = makeDeps();
    const atLimit = 's'.repeat(64);
    await handleBrowserTool(
      'browser.snapshot',
      { tab_id: 'tab_1', since: atLimit },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'snapshot',
      expect.objectContaining({ since: atLimit }),
    );
  });
  test('snapshot with no args forwards undefined filters (legacy call site)', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'snapshot', {
      within_selector: undefined,
      only_interactive: undefined,
      exclude: undefined,
      max_interactive: undefined,
    });
  });

  test('snapshot forwards offset (truncated.next_offset) and omits it when absent', async () => {
    const deps = makeDeps();
    const offset = { interactive: 120, headings: 30, text: 4000 };
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1', offset }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'snapshot',
      expect.objectContaining({ offset }),
    );
    const plain = makeDeps();
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1' }, plain, TEST_CALLER);
    const forwarded = (plain.callBrowserTool as ReturnType<typeof vi.fn>).mock
      .calls[0][2] as Record<string, unknown>;
    expect('offset' in forwarded).toBe(false);
  });

  test('snapshot rejects an invalid offset instead of answering the first window again', async () => {
    const cases: [unknown, string][] = [
      [5, 'browser.snapshot: offset must be an object like truncated.next_offset'],
      [[1], 'browser.snapshot: offset must be an object like truncated.next_offset'],
      [{ rows: 1 }, 'browser.snapshot: offset.rows is not one of interactive, headings, text'],
      [{ interactive: -1 }, 'browser.snapshot: offset.interactive must be a non-negative integer'],
      [{ text: 1.5 }, 'browser.snapshot: offset.text must be a non-negative integer'],
      [{ headings: '2' }, 'browser.snapshot: offset.headings must be a non-negative integer'],
    ];
    for (const [offset, message] of cases) {
      const deps = makeDeps();
      await expect(
        handleBrowserTool('browser.snapshot', { tab_id: 'tab_1', offset }, deps, TEST_CALLER),
      ).rejects.toThrow(message);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    }
  });

  test('find forwards offset in text mode and rejects it elsewhere or when invalid', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Save', offset: { candidates: 5 } },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'find', {
      text: 'Save',
      role: undefined,
      exact: false,
      offset: { candidates: 5 },
    });
    const rejected: [Record<string, unknown>, string][] = [
      [
        { ref: 'k3x9ab:e6', offset: { candidates: 5 } },
        'browser.find: offset applies to text mode only',
      ],
      [
        { key: { role: 'button', name: 'Save' }, offset: { candidates: 5 } },
        'browser.find: offset applies to text mode only',
      ],
      [
        { text: 'Save', offset: { interactive: 5 } },
        'browser.find: offset.interactive is not one of candidates',
      ],
      [
        { text: 'Save', offset: { candidates: -5 } },
        'browser.find: offset.candidates must be a non-negative integer',
      ],
    ];
    for (const [args, message] of rejected) {
      const other = makeDeps();
      await expect(
        handleBrowserTool('browser.find', { tab_id: 'tab_1', ...args }, other, TEST_CALLER),
      ).rejects.toThrow(message);
      expect(other.callBrowserTool).not.toHaveBeenCalled();
    }
  });

  test('find forwards text + role + exact to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Save changes', role: 'button', exact: true },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'find', {
      text: 'Save changes',
      role: 'button',
      exact: true,
    });
  });

  test('find defaults exact to false and omits role when absent', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.find', { tab_id: 'tab_1', text: 'Cancel' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'find', {
      text: 'Cancel',
      role: undefined,
      exact: false,
    });
  });

  test('find rejects empty or missing text without hitting the bridge', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.find', { tab_id: 'tab_1' }, deps, TEST_CALLER),
    ).rejects.toThrow(/text required/);
    await expect(
      handleBrowserTool('browser.find', { tab_id: 'tab_1', text: '' }, deps, TEST_CALLER),
    ).rejects.toThrow(/text required/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('find forwards role pointer to the bridge', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.find',
      { tab_id: 'tab_1', text: 'Submit', role: 'pointer' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'find', {
      text: 'Submit',
      role: 'pointer',
      exact: false,
    });
  });

  test('find rejects an unknown role value', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.find',
        { tab_id: 'tab_1', text: 'Save', role: 'banana' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/role must be one of/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('state forwards to the bridge with no params beyond tab_id', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.state', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'state', {});
  });

  test('state bypasses claim enforcement (read tool — multiple agents can read state)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await handleBrowserTool('browser.state', { tab_id: 'tab_1' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'state', {});
  });

  test('canvas_screenshot forwards selector + region + format when provided', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.canvas_screenshot',
      {
        tab_id: 'tab_1',
        selector: '#qtcanvas',
        region: { x: 0, y: 0, w: 320, h: 240 },
        format: 'jpeg',
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'canvas_screenshot', {
      selector: '#qtcanvas',
      region: { x: 0, y: 0, w: 320, h: 240 },
      format: 'jpeg',
    });
  });

  test('canvas_screenshot omits optional fields when absent', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.canvas_screenshot', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'canvas_screenshot', {
      selector: undefined,
      region: undefined,
      format: undefined,
    });
  });

  test('canvas_screenshot rejects non-string selector', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.canvas_screenshot',
        { tab_id: 'tab_1', selector: 42 },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/selector must be a string/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('canvas_screenshot rejects an unknown format value', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.canvas_screenshot',
        { tab_id: 'tab_1', format: 'webp' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/format must be "png" or "jpeg"/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('canvas_screenshot rejects region with missing fields', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.canvas_screenshot',
        { tab_id: 'tab_1', region: { x: 0, y: 0, w: 10 } },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/region\.h must be a finite number/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('canvas_screenshot rejects region with non-positive width or height', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.canvas_screenshot',
        { tab_id: 'tab_1', region: { x: 0, y: 0, w: 0, h: 100 } },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/region\.w and region\.h must be > 0/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('canvas_screenshot bypasses claim enforcement (read tool — multiple agents can capture the same tab)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    // B can still capture even though A holds the claim.
    await handleBrowserTool('browser.canvas_screenshot', { tab_id: 'tab_1' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'canvas_screenshot',
      expect.any(Object),
    );
  });

  test('screenshot defaults to viewport / png and forwards only set fields', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.screenshot', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'screenshot',
      {
        mode: 'viewport',
        selector: undefined,
        format: 'png',
        quality: undefined,
        max_dimension: undefined,
      },
      expect.any(Number),
    );
  });

  test('screenshot forwards element mode arguments', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.screenshot',
      {
        tab_id: 'tab_1',
        mode: 'element',
        selector: '#card',
        format: 'jpeg',
        quality: 60,
        max_dimension: 2000,
      },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'screenshot',
      { mode: 'element', selector: '#card', format: 'jpeg', quality: 60, max_dimension: 2000 },
      expect.any(Number),
    );
  });

  test.each([
    [{ mode: 'fullpage' }, /mode must be/],
    [{ mode: 'element' }, /selector is required/],
    [{ mode: 'viewport', selector: '#x' }, /selector is only valid with mode "element"/],
    [{ selector: 5, mode: 'element' }, /selector must be a string/],
    [{ format: 'webp' }, /format must be "png" or "jpeg"/],
    [{ format: 'jpeg', quality: 101 }, /quality must be an integer between 0 and 100/],
    [{ quality: 1.5 }, /quality must be an integer between 0 and 100/],
    [{ max_dimension: 10 }, /max_dimension must be an integer between 100 and 16000/],
    [{ max_dimension: 'big' }, /max_dimension must be an integer between 100 and 16000/],
  ])('screenshot rejects invalid args %j', async (extra, message) => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.screenshot', { tab_id: 'tab_1', ...extra }, deps, TEST_CALLER),
    ).rejects.toThrow(message);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('screenshot bypasses claim enforcement (read tool)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await handleBrowserTool('browser.screenshot', { tab_id: 'tab_1' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'screenshot',
      expect.any(Object),
      expect.any(Number),
    );
  });

  test('find bypasses claim enforcement (read tool — multiple agents can search the same tab)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    // B can still call find on the tab A holds.
    await handleBrowserTool('browser.find', { tab_id: 'tab_1', text: 'Save' }, deps, B);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'find',
      expect.objectContaining({ text: 'Save' }),
    );
  });
});

describe('browser.press dispatch', () => {
  test('forwards key with modifiers defaulting to an empty array', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.press', { tab_id: 'tab_1', key: 'Enter' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'press',
      {
        key: 'Enter',
        modifiers: [],
        selector: undefined,
        settle_ms: undefined,
        settle_timeout_ms: undefined,
      },
      expect.any(Number),
    );
  });

  test('forwards modifiers and selector when provided', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.press',
      { tab_id: 'tab_1', key: 'a', modifiers: ['Control'], selector: '#editor' },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'press',
      expect.objectContaining({
        key: 'a',
        modifiers: ['Control'],
        selector: '#editor',
      }),
      expect.any(Number),
    );
  });

  test('auto-claims a free tab for the caller (action tool)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.press', { tab_id: 'tab_1', key: 'Enter' }, deps, A);
    expect(deps.tabClaims!.getClaim('tab_1')?.agent_id).toBe('sess-A');
  });

  test('is rejected when another agent already owns the tab, and the bridge is never called', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      handleBrowserTool('browser.press', { tab_id: 'tab_1', key: 'Enter' }, deps, B),
    ).rejects.toThrow(/in use by another agent/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('rejects a missing or empty key without hitting the bridge', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.press', { tab_id: 'tab_1' }, deps, TEST_CALLER),
    ).rejects.toThrow(/key required/);
    await expect(
      handleBrowserTool('browser.press', { tab_id: 'tab_1', key: '' }, deps, TEST_CALLER),
    ).rejects.toThrow(/key required/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('rejects an invalid modifiers entry', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.press',
        { tab_id: 'tab_1', key: 'a', modifiers: ['Banana'] },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/modifiers must be an array of Alt \| Control \| Meta \| Shift/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('rejects modifiers that is not an array', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.press',
        { tab_id: 'tab_1', key: 'a', modifiers: 'Control' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/modifiers must be an array/);
  });

  test('rejects a non-string selector', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.press',
        { tab_id: 'tab_1', key: 'a', selector: 42 },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/selector must be a string/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('forwards settle_ms / settle_timeout_ms and computes the bridge timeout from them', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.press',
      { tab_id: 'tab_1', key: 'Enter', settle_ms: 200, settle_timeout_ms: 6000 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'press',
      expect.objectContaining({ settle_ms: 200, settle_timeout_ms: 6000 }),
      // Equals the 15s floor with today's constants — see the invariant
      // note on actionTimeoutWithSettle.
      Math.max(15_000, 6000 + 5_000),
    );
  });

  test('timeout floors at 15s when settle_timeout_ms is absent', async () => {
    const deps = makeDeps();
    await handleBrowserTool('browser.press', { tab_id: 'tab_1', key: 'Enter' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'press', expect.any(Object), 15_000);
  });
});

describe('measurement carrier', () => {
  const CARRIER = {
    v: 1,
    steps: [
      {
        seq: 0,
        step: 0,
        iteration: null,
        inner: null,
        kind: 'press',
        outcome: 'ok',
        stopped_by: null,
        error_class: null,
        duration_ms: 9,
      },
    ],
  };
  const answer = () => ({
    ok: true,
    steps_completed: 1,
    results: [{ ok: true }],
    __bl_measure: CARRIER,
  });
  const STEPS = [{ press: { key: 'Enter' } }];

  test('routeToolCall strips the carrier with and without a sink', async () => {
    // No sink: the server does not ask, and a key that comes anyway is removed.
    const bare = makeDeps({ callBrowserTool: vi.fn(async () => answer()) });
    const plain = await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: STEPS },
      bare,
      TEST_CALLER,
    );
    expect(JSON.stringify(plain)).not.toContain('__bl_measure');
    expect(plain).toMatchObject({ ok: true, steps_completed: 1, flow_id: expect.any(String) });
    expect((bare.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty(
      'measure',
    );

    // With the sink: asked for, handed to the trail, and still removed.
    const recordActivity = vi.fn();
    const recordFlowSteps = vi.fn();
    const recordOutcome = vi.fn();
    const sunk = makeDeps({
      callBrowserTool: vi.fn(async () => answer()),
      recordActivity,
      recordFlowSteps,
      recordOutcome,
    });
    const result = await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: STEPS },
      sunk,
      TEST_CALLER,
    );
    expect(JSON.stringify(result)).not.toContain('__bl_measure');
    expect((sunk.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({
      measure: true,
    });
    const flowId = (result as { flow_id: string }).flow_id;
    expect(recordFlowSteps).toHaveBeenCalledExactlyOnceWith(flowId, CARRIER);
    expect(recordActivity.mock.calls[0]![0]).toMatchObject({ tool: 'browser.flow', flowId });
    expect(JSON.stringify(recordActivity.mock.calls)).not.toContain('__bl_measure');
    expect(JSON.stringify(recordOutcome.mock.calls)).not.toContain('__bl_measure');

    // Every tool's transport result, not only a flow's.
    const click = makeDeps({
      callBrowserTool: vi.fn(async () => ({ clicked: '#a', tag: 'button', __bl_measure: CARRIER })),
      recordActivity: vi.fn(),
      recordFlowSteps,
    });
    const clicked = await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#a' },
      click,
      TEST_CALLER,
    );
    expect(JSON.stringify(clicked)).not.toContain('__bl_measure');
    expect(recordFlowSteps).toHaveBeenCalledTimes(1);
  });

  test('a dry run does not ask for a carrier; a detached launch asks for its event', async () => {
    const deps = makeDeps({
      callBrowserTool: vi.fn(async () => ({ ok: true, steps_completed: 0, results: [] })),
      recordActivity: vi.fn(),
      recordFlowSteps: vi.fn(),
    });
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: STEPS, dry_run: true },
      deps,
      TEST_CALLER,
    );
    expect((deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty(
      'measure',
    );
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: STEPS, detach: true },
      deps,
      TEST_CALLER,
    );
    // A detached run's carrier comes with its flow-finished event.
    expect((deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[1]![2]).toMatchObject({
      detach: true,
      measure: true,
    });
  });
});

describe('browser.flow dispatch', () => {
  test('forwards a valid steps array unchanged, along with the tab_id', async () => {
    const deps = makeDeps();
    const steps = [
      { find: { text: 'Filters', role: 'button' } },
      { click: {} },
      { wait_for: { selector: '[data-testid=picker]', condition: 'visible' } },
      { type: { text: 'lamp' } },
      { press: { key: 'Enter' } },
    ];
    await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'flow',
      { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
      expect.any(Number),
    );
  });

  test('forwards on_failure when it is one of its values, and sends no key without it', async () => {
    const deps = makeDeps();
    const steps = [{ press: { key: 'Enter' } }];
    for (const value of ['snapshot', 'none']) {
      await handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps, on_failure: value },
        deps,
        TEST_CALLER,
      );
    }
    await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
    const sent = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[2]);
    expect(sent[0]).toMatchObject({ on_failure: 'snapshot' });
    expect(sent[1]).toMatchObject({ on_failure: 'none' });
    expect(sent[2]).not.toHaveProperty('on_failure');
  });

  test('refuses an on_failure that is not one of its values, before anything runs', async () => {
    const deps = makeDeps();
    for (const value of [true, 'always', '']) {
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], on_failure: value },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow('browser.flow: on_failure must be one of "snapshot" | "none"');
    }
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('auto-claims a free tab for the caller (action tool)', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
      deps,
      A,
    );
    expect(deps.tabClaims!.getClaim('tab_1')?.agent_id).toBe('sess-A');
  });

  test('is rejected when another agent already owns the tab, and the bridge is never called', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
        deps,
        B,
      ),
    ).rejects.toThrow(/in use by another agent/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  describe('validation', () => {
    test('rejects a missing steps array without hitting the bridge', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1' }, deps, TEST_CALLER),
      ).rejects.toThrow(/steps must be a non-empty array/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects an empty steps array', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps: [] }, deps, TEST_CALLER),
      ).rejects.toThrow(/steps must be a non-empty array/);
    });

    test('rejects more than 20 steps', async () => {
      const deps = makeDeps();
      const steps = Array.from({ length: 21 }, () => ({ press: { key: 'Enter' } }));
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(/at most 20 steps allowed, got 21/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('accepts exactly 20 steps', async () => {
      const deps = makeDeps();
      const steps = Array.from({ length: 20 }, () => ({ press: { key: 'Enter' } }));
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
        expect.any(Number),
      );
    });

    test('rejects a step with an unknown kind', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ navigate: { url: 'https://example.com' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(
        /must have exactly one of find \| click \| type \| press \| wait_for \| drag/,
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects a step naming more than one kind', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ find: { text: 'Filters' }, click: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(
        /must have exactly one of find \| click \| type \| press \| wait_for \| drag/,
      );
    });

    test('rejects a find step with no text', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ find: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/find.text is required/);
    });

    test('rejects a press step with no key', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ press: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/press.key is required/);
    });

    test('rejects a type step with no text', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ type: { selector: '#x' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/type.text is required/);
    });

    test('rejects a click step with no selector and no preceding find', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ click: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/no preceding find to supply an implicit target/);
    });

    test('accepts a click step with no selector when a find precedes it', async () => {
      const deps = makeDeps();
      const steps = [{ find: { text: 'Filters' } }, { click: {} }];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
        expect.any(Number),
      );
    });

    test('accepts a click step with its own explicit selector and no find at all', async () => {
      const deps = makeDeps();
      const steps = [{ click: { selector: '#go' } }];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
        expect.any(Number),
      );
    });

    test('accepts type/press steps with no selector and no preceding find', async () => {
      const deps = makeDeps();
      const steps = [{ type: { text: 'lamp' } }, { press: { key: 'Enter' } }];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
        expect.any(Number),
      );
    });

    test('rejects a step carrying extra unrecognized keys next to a valid kind', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ find: { text: 'Filters' }, mystery: 1 }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(
        /must have exactly one of find \| click \| type \| press \| wait_for \| drag/,
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects a find step with an invalid role', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ find: { text: 'Filters', role: 'banana' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(
        /find.role must be one of button \| link \| textbox \| checkbox \| tab \| menuitem/,
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects an empty wait_for step (no mode at all)', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ wait_for: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/wait_for requires exactly one of selector \| expression \| network_url/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects a wait_for step naming more than one mode', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ wait_for: { selector: '#x', expression: '1' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/wait_for requires exactly one of selector \| expression \| network_url/);
    });

    test('rejects a wait_for step with an invalid condition', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ wait_for: { selector: '#x', condition: 'banana' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(
        /wait_for.condition must be one of visible \| hidden \| attached \| detached/,
      );
    });

    test('rejects a wait_for step with a non-numeric timeout_ms', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ wait_for: { selector: '#x', timeout_ms: 'fast' } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/wait_for.timeout_ms must be a finite number/);
    });

    test('accepts each single wait_for mode: selector, expression, network_url', async () => {
      for (const body of [
        { selector: '#x', condition: 'visible' },
        { expression: 'window.ready === true' },
        { network_url: '/api/search' },
      ]) {
        const deps = makeDeps();
        const steps = [{ wait_for: body }];
        await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
        expect(deps.callBrowserTool).toHaveBeenCalledWith(
          'tab_1',
          'flow',
          { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
          expect.any(Number),
        );
      }
    });

    test('accepts drag steps with selector endpoints, coordinate endpoints, or a mix', async () => {
      for (const body of [
        { from_selector: '#card', to_selector: '#slot' },
        { from_x: 10, from_y: 20, to_x: 300, to_y: 40 },
        { from_selector: '#card', to_x: 300, to_y: 40, duration_ms: 500 },
      ]) {
        const deps = makeDeps();
        const steps = [{ drag: body }];
        await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
        expect(deps.callBrowserTool).toHaveBeenCalledWith(
          'tab_1',
          'flow',
          { steps, flow_id: expect.any(String), deadline_ms: expect.any(Number) },
          expect.any(Number),
        );
      }
    });

    test('rejects a drag step missing its source endpoint (no implicit-target fallback)', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          // A preceding find must NOT rescue the drag — drag stays out of
          // the implicit-target chain, unlike a selector-less click.
          {
            tab_id: 'tab_1',
            steps: [{ find: { text: 'Card' } }, { drag: { to_selector: '#slot' } }],
          },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/drag requires from_selector or both from_x and from_y/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('rejects a drag step missing its destination endpoint', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ drag: { from_selector: '#card', to_x: 300 } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/drag requires to_selector or both to_x and to_y/);
    });

    test('rejects a drag step with a non-numeric coordinate', async () => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          {
            tab_id: 'tab_1',
            steps: [{ drag: { from_x: 'left', from_y: 20, to_selector: '#slot' } }],
          },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/drag.from_x must be a finite number/);
    });
  });

  describe('timeout budget', () => {
    // Budget model constants (see browser-dispatch.ts):
    //   base overhead 2_000, per-step slack 500,
    //   settle-enabled action step 2_000 + 500 = 2_500,
    //   settle-disabled action step (settle_ms: 0) 500,
    //   find step 500,
    //   wait_for step min(timeout_ms, 30_000) + 500 (default timeout 5_000).

    test('floors at 15s for a single short step', async () => {
      const deps = makeDeps();
      // 2_000 + 2_500 = 4_500 — below the shared action floor.
      await handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('a find + 3 action steps still sits under the floor', async () => {
      const deps = makeDeps();
      // 2_000 + 500 + 3 * 2_500 = 10_000 → floored to 15_000.
      await handleBrowserTool(
        'browser.flow',
        {
          tab_id: 'tab_1',
          steps: [
            { find: { text: 'Filters' } },
            { click: {} },
            { type: { text: 'lamp' } },
            { press: { key: 'Enter' } },
          ],
        },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('an action step with expect adds its expect window to the budget', async () => {
      const deps = makeDeps();
      // 2_000 + 4 * (2_000 + 500 + 10_000) = 52_000 — the expect window is
      // charged in full, like a wait_for, because an unmet expectation
      // spends all of it.
      const steps = Array.from({ length: 4 }, () => ({
        click: { selector: '#next', expect: { url_changed: true, timeout_ms: 10_000 } },
      }));
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        52_000,
      );
    });

    test('REJECTS up front a flow whose expect windows push the budget past the ceiling', async () => {
      const deps = makeDeps();
      const steps = Array.from({ length: 5 }, () => ({
        click: { selector: '#next', expect: { url_changed: true, timeout_ms: 10_000 } },
      }));
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(/worst-case budget 65s exceeds the 60s ceiling/);
    });

    test('default expect window (3s) is charged when timeout_ms is omitted', async () => {
      const deps = makeDeps();
      // 2_000 + (2_000 + 500 + 3_000) = 7_500 -> floored
      await handleBrowserTool(
        'browser.flow',
        {
          tab_id: 'tab_1',
          steps: Array.from({ length: 8 }, () => ({
            press: { key: 'a', expect: { text_appears: 'x' } },
          })),
        },
        deps,
        TEST_CALLER,
      );
      // 2_000 + 8 * 5_500 = 46_000
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        46_000,
      );
    });

    test.each([
      ['click', { selector: '#a', expect: {} }],
      ['type', { text: 'a', expect: { url_changed: 'x' } }],
      ['press', { key: 'a', expect: { timeout_ms: 5, url_changed: true, extra: 1 } }],
    ])('a malformed expect on a %s step is rejected with the step index', async (kind, body) => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ press: { key: 'Tab' } }, { [kind]: body }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(new RegExp(`step 1: ${kind}\\.expect`));
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('wait_for steps contribute their own timeout_ms + slack to the sum', async () => {
      const deps = makeDeps();
      // 2_000 + 5 * (10_000 + 500) = 54_500 — the enforced timeout IS the
      // truthful worst case, not a capped substitute for it.
      const steps = Array.from({ length: 5 }, () => ({
        wait_for: { selector: '#x', timeout_ms: 10_000 },
      }));
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        54_500,
      );
    });

    test('a full 20-step flow of action steps with DEFAULT settle fits under the ceiling', async () => {
      const deps = makeDeps();
      // 2_000 + 20 * 2_500 = 52_000 ≤ 60_000 — the documented "up to 20
      // steps" promise holds with default settle; the rejection only bites
      // genuinely long wait_for-heavy flows.
      const steps = Array.from({ length: 20 }, () => ({ press: { key: 'Enter' } }));
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        52_000,
      );
    });

    test('settle_ms:0 action steps cost only the per-step slack', async () => {
      const deps = makeDeps();
      // 2_000 + 20 * 500 = 12_000 → floored to 15_000.
      const steps = Array.from({ length: 20 }, () => ({
        press: { key: 'Enter', settle_ms: 0 },
      }));
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('REJECTS a flow whose truthful worst case exceeds the 60s ceiling (two 30s waits)', async () => {
      const deps = makeDeps();
      // 2_000 + 2 * (30_000 + 500) = 63_000 > 60_000. Silently enforcing a
      // 60s bridge timeout here would drop the response of a flow the
      // extension is still executing — an agent retry could then duplicate
      // the actions. Reject up front instead.
      const steps = Array.from({ length: 2 }, () => ({
        wait_for: { selector: '#x', timeout_ms: 30_000 },
      }));
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(/worst-case budget 63s exceeds the 60s ceiling/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('REJECTS a full 20-step flow of long waits with the computed budget in the error', async () => {
      const deps = makeDeps();
      // 2_000 + 20 * 30_500 = 612_000 — far over the ceiling.
      const steps = Array.from({ length: 20 }, () => ({
        wait_for: { selector: '#x', timeout_ms: 30_000 },
      }));
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(
        /worst-case budget 612s exceeds the 60s ceiling — run it with detach: true \(its own budget, up to 30 minutes\), reduce wait_for timeout_ms or sleep\.ms values, or split the flow/,
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('a sleep step contributes its FULL ms to the budget, plus slack', async () => {
      const deps = makeDeps();
      // 2_000 + (10_000 + 500) = 12_500 → floored to the 15s action floor.
      // Unlike a wait_for timeout (a ceiling it usually returns under), a
      // sleep is always spent in full, so the budget charges all of it.
      const steps = [{ sleep: { ms: 10_000 } }];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('sleep steps push a flow over the ceiling and get it rejected up front', async () => {
      const deps = makeDeps();
      // 2_000 + 2 * (30_000 + 500) = 63_000 > 60_000 — same arithmetic the
      // two-30s-waits case proves, reached through sleeps instead.
      const steps = [{ sleep: { ms: 30_000 } }, { sleep: { ms: 30_000 } }];
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(/worst-case budget 63s exceeds the 60s ceiling/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('accepts sleep.ms at the inclusive 30000 boundary', async () => {
      const deps = makeDeps();
      // Boundary proof lives here rather than in runFlow's suite: this path
      // validates without actually sleeping for 30 seconds.
      await handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: [{ sleep: { ms: 30_000 } }] },
        deps,
        TEST_CALLER,
      );
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        32_500,
      );
    });

    test.each([
      ['zero', 0],
      ['negative', -1],
      ['non-integer', 12.5],
      ['over the ceiling', 30_001],
    ])('REJECTS sleep.ms %s before dispatching anything', async (_label, ms) => {
      const deps = makeDeps();
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ sleep: { ms } }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/step 0: sleep\.ms must be an integer between 1 and 30000/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('a sleep step does not satisfy a later selector-less click', async () => {
      const deps = makeDeps();
      // sleep names no element, so it can never supply an implicit target.
      await expect(
        handleBrowserTool(
          'browser.flow',
          { tab_id: 'tab_1', steps: [{ sleep: { ms: 10 } }, { click: {} }] },
          deps,
          TEST_CALLER,
        ),
      ).rejects.toThrow(/step 1: click has no selector and no preceding find/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('a drag step contributes its duration_ms plus holds to the sum', async () => {
      const deps = makeDeps();
      // 2_000 + (20_000 + 5_000 + 5_000 + 500) = 32_500 — the drag's own
      // movement/hold budget is modeled truthfully, not settle-based.
      const steps = [
        {
          drag: {
            from_selector: '#card',
            to_selector: '#slot',
            duration_ms: 20_000,
            hold_before_move_ms: 5_000,
            hold_before_release_ms: 5_000,
          },
        },
      ];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        32_500,
      );
    });

    test('a default drag step costs 1_500 + slack and sits under the floor', async () => {
      const deps = makeDeps();
      // 2_000 + (1_500 + 500) = 4_000 → floored to 15_000.
      const steps = [{ drag: { from_selector: '#card', to_selector: '#slot' } }];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('a drag hold above the 10s extension cap is clamped before summing', async () => {
      const deps = makeDeps();
      // 2_000 + (1_500 + min(999_999, 10_000) + 500) = 14_000 → floored to
      // 15_000 — NOT rejected, and NOT 999_999-based.
      const steps = [
        { drag: { from_selector: '#a', to_selector: '#b', hold_before_release_ms: 999_999 } },
      ];
      await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        15_000,
      );
    });

    test('REJECTS a flow of long drags whose truthful worst case exceeds the ceiling', async () => {
      const deps = makeDeps();
      // 2_000 + 2 * (40_000 + 500) = 83_000 > 60_000.
      const steps = Array.from({ length: 2 }, () => ({
        drag: { from_selector: '#a', to_selector: '#b', duration_ms: 40_000 },
      }));
      await expect(
        handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
      ).rejects.toThrow(/worst-case budget 83s exceeds the 60s ceiling/);
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    });

    test('a wait_for timeout_ms above 30s is clamped before summing', async () => {
      const deps = makeDeps();
      await handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: [{ wait_for: { selector: '#x', timeout_ms: 999_999 } }] },
        deps,
        TEST_CALLER,
      );
      // Clamped to 30_000 (the extension enforces the same cap) + 500 slack
      // + 2_000 base = 32_500 — NOT rejected, and NOT 999_999-based.
      expect(deps.callBrowserTool).toHaveBeenCalledWith(
        'tab_1',
        'flow',
        expect.any(Object),
        32_500,
      );
    });
  });
});

describe('browser.flow schema shape', () => {
  const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.flow');

  test('requires tab_id; steps or a saved flow name', () => {
    expect(def).toBeDefined();
    const schema = def!.inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(['tab_id']);
    expect(schema.properties.name).toBeDefined();
    expect(schema.properties.values).toBeDefined();
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.tab_id).toBeDefined();
    expect(schema.properties.steps).toBeDefined();
  });

  test('steps is an array capped at 20 items, each a oneOf of the 9 step kinds', () => {
    const stepsSchema = (
      def!.inputSchema as {
        properties: { steps: { type: string; minItems: number; maxItems: number; items: unknown } };
      }
    ).properties.steps;
    expect(stepsSchema.type).toBe('array');
    expect(stepsSchema.minItems).toBe(1);
    expect(stepsSchema.maxItems).toBe(20);
    const oneOf = (stepsSchema.items as { oneOf: { required: string[] }[] }).oneOf;
    expect(oneOf).toHaveLength(9);
    expect(oneOf.map((v) => v.required[0]).sort()).toEqual([
      'click',
      'drag',
      'find',
      'press',
      'read_list',
      'repeat',
      'sleep',
      'type',
      'wait_for',
    ]);
  });

  test('the sleep variant declares the 1..30000 integer bound in the schema itself', () => {
    // The bound is enforced three times over — MCP schema, validateFlowSteps,
    // and runFlow — because the IPC/proxy path in multi-agent mode reaches
    // the dispatcher without schema validation. This asserts the first one.
    const oneOf = (
      def!.inputSchema as {
        properties: { steps: { items: { oneOf: Record<string, unknown>[] } } };
      }
    ).properties.steps.items.oneOf;
    const sleepVariant = oneOf.find((v) => (v.required as string[])[0] === 'sleep');
    expect(sleepVariant).toBeDefined();
    const ms = (
      sleepVariant!.properties as {
        sleep: { properties: { ms: { type: string; minimum: number; maximum: number } } };
      }
    ).sleep.properties.ms;
    expect(ms.type).toBe('integer');
    expect(ms.minimum).toBe(1);
    expect(ms.maximum).toBe(30000);
  });

  test('every step variant declares additionalProperties:false at both levels', () => {
    const oneOf = (
      def!.inputSchema as {
        properties: { steps: { items: { oneOf: Record<string, unknown>[] } } };
      }
    ).properties.steps.items.oneOf;
    for (const variant of oneOf) {
      expect(variant.additionalProperties).toBe(false);
      const key = (variant.required as unknown as string[])[0];
      const body = (variant.properties as Record<string, { additionalProperties: boolean }>)[key];
      expect(body.additionalProperties).toBe(false);
    }
  });

  test('has a doc block teaching the find-then-implicit-target pattern', () => {
    expect(def!.doc).toBeDefined();
    expect(def!.doc!.example).toContain('find');
    expect(def!.doc!.example).toContain('press');
    expect(def!.description).toMatch(/implicit target/i);
  });

  test('the wait_for variant enforces exactly one mode via oneOf required combos', () => {
    const oneOf = (
      def!.inputSchema as {
        properties: { steps: { items: { oneOf: Record<string, unknown>[] } } };
      }
    ).properties.steps.items.oneOf;
    const waitVariant = oneOf.find((v) => (v.required as string[])[0] === 'wait_for')!;
    const body = (waitVariant.properties as Record<string, { oneOf?: { required: string[] }[] }>)
      .wait_for;
    expect(body.oneOf).toBeDefined();
    expect(body.oneOf!.map((c) => c.required[0]).sort()).toEqual([
      'expression',
      'network_url',
      'ref',
      'selector',
    ]);
  });
});

describe('browser.evaluate dispatch', () => {
  test('forwards the expression with NO timeout arg when timeout_ms is omitted — bridge default unchanged', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: '1+1' },
      deps,
      TEST_CALLER,
    );
    // Exactly three args — the bridge's own default (15s) applies, the
    // byte-identical pre-timeout_ms call shape.
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'evaluate', { expression: '1+1' });
  });

  test('timeout_ms above the floor is forwarded as the bridge budget', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: 'walkPages()', timeout_ms: 30_000 },
      deps,
      TEST_CALLER,
    );
    // The timeout is a bridge-side budget only — the wire params stay
    // { expression }, nothing new travels to the extension.
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'evaluate',
      { expression: 'walkPages()' },
      30_000,
    );
  });

  test('timeout_ms clamps to the 60s parking ceiling', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: 'x', timeout_ms: 999_999 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'evaluate',
      { expression: 'x' },
      60_000,
    );
  });

  test('timeout_ms below the 15s action floor behaves like the default (widen-only)', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: 'x', timeout_ms: 500 },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'evaluate',
      { expression: 'x' },
      15_000,
    );
  });

  test('a non-finite timeout_ms falls back to the omitted-arg call shape', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: 'x', timeout_ms: Number.NaN },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'evaluate', { expression: 'x' });
  });

  test('timeout_ms reaches callCdpTool for a cdp: tab', async () => {
    const callCdpTool = vi.fn(async () => 42);
    const deps = makeDeps({ cdpGate: () => ({ ok: true as const }), callCdpTool });
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'cdp:ABC', expression: '6*7', timeout_ms: 45_000 },
      deps,
      TEST_CALLER,
    );
    expect(callCdpTool).toHaveBeenCalledWith('cdp:ABC', 'evaluate', { expression: '6*7' }, 45_000);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });
});

describe('browser.evaluate schema shape', () => {
  const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.evaluate');

  test('timeout_ms is an optional number — tab_id and expression stay the only required properties', () => {
    expect(def).toBeDefined();
    const schema = def!.inputSchema as {
      required: string[];
      additionalProperties: boolean;
      properties: Record<string, { type?: string }>;
    };
    expect(schema.required).toEqual(['tab_id', 'expression']);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.timeout_ms?.type).toBe('number');
  });

  test('documents the default and the cap where an agent reading the schema sees them', () => {
    expect(def!.description).toContain('15000');
    expect(def!.description).toContain('60000');
  });
});

describe('cdp-direct routing', () => {
  const OK_GATE = { ok: true as const };
  const FAIL_GATE = {
    ok: false as const,
    error:
      'cdp-direct is disabled. The user can enable it with: browser-link config set cdp-direct.enabled true',
  };

  test('an extension tab_id never touches callCdpTool/cdpGate — byte-equivalent path', async () => {
    const cdpGate = vi.fn(() => OK_GATE);
    const callCdpTool = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({ cdpGate, callCdpTool });
    await handleBrowserTool('browser.ping', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'ping', {});
    expect(callCdpTool).not.toHaveBeenCalled();
    expect(cdpGate).not.toHaveBeenCalled();
  });

  test('a supported tool on a cdp: tab routes to callCdpTool, not callBrowserTool', async () => {
    const callCdpTool = vi.fn(async () => ({ title: 't', url: 'https://x' }));
    const deps = makeDeps({ cdpGate: () => OK_GATE, callCdpTool });
    const out = await handleBrowserTool('browser.ping', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER);
    expect(callCdpTool).toHaveBeenCalledWith('cdp:ABC', 'ping', {});
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
    expect(out).toEqual({ title: 't', url: 'https://x' });
  });

  test('click on a cdp: tab routes through the claim registry AND callCdpTool', async () => {
    const callCdpTool = vi.fn(async () => ({ clicked: '#a', tag: 'button' }));
    const tabClaims = new TabClaimRegistry({ onEvent: () => {} });
    const deps = makeDeps({ cdpGate: () => OK_GATE, callCdpTool, tabClaims });
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'cdp:ABC', selector: '#a' },
      deps,
      TEST_CALLER,
    );
    expect(callCdpTool).toHaveBeenCalledWith(
      'cdp:ABC',
      'click',
      expect.objectContaining({ selector: '#a' }),
      expect.any(Number),
    );
    expect(tabClaims.getClaim('cdp:ABC')?.agent_id).toBe(TEST_CALLER.agent_id);
  });

  test('a cdp: tab surfaces the exact gate error and never reaches callCdpTool', async () => {
    const callCdpTool = vi.fn(async () => ({}));
    const deps = makeDeps({ cdpGate: () => FAIL_GATE, callCdpTool });
    await expect(
      handleBrowserTool('browser.ping', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER),
    ).rejects.toThrow(FAIL_GATE.error);
    expect(callCdpTool).not.toHaveBeenCalled();
  });

  test('no cdpGate wired at all treats every cdp: tab as unreachable', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool('browser.ping', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER),
    ).rejects.toThrow(/cdp-direct is not available/i);
  });

  test('browser.set_permission on a cdp: tab reaches callCdpTool with origin/name/state', async () => {
    const callCdpTool = vi.fn(async () => ({}));
    const callBrowserTool = vi.fn(async () => ({}));
    const deps = makeDeps({ cdpGate: () => OK_GATE, callCdpTool, callBrowserTool });
    await handleBrowserTool(
      'browser.set_permission',
      {
        tab_id: 'cdp:ABC',
        origin: 'https://example.com',
        name: 'geolocation',
        state: 'granted',
      },
      deps,
      TEST_CALLER,
    );
    expect(callCdpTool).toHaveBeenCalledTimes(1);
    expect(callCdpTool.mock.calls[0]?.slice(0, 3)).toEqual([
      'cdp:ABC',
      'set_permission',
      { origin: 'https://example.com', name: 'geolocation', state: 'granted' },
    ]);
    expect(callBrowserTool).not.toHaveBeenCalled();
  });

  test('browser.drag, browser.canvas_screenshot and browser.dialog_respond on a cdp: tab reach callCdpTool', async () => {
    const callCdpTool = vi.fn(async () => ({ ok: true }));
    const deps = makeDeps({ cdpGate: () => OK_GATE, callCdpTool });
    await handleBrowserTool(
      'browser.drag',
      { tab_id: 'cdp:ABC', to_x: 1, to_y: 1, from_x: 0, from_y: 0 },
      deps,
      TEST_CALLER,
    );
    await handleBrowserTool('browser.canvas_screenshot', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER);
    await handleBrowserTool(
      'browser.dialog_respond',
      { tab_id: 'cdp:ABC', accept: true },
      deps,
      TEST_CALLER,
    );
    expect(callCdpTool.mock.calls.map((c) => c[1])).toEqual([
      'drag',
      'canvas_screenshot',
      'dialog_respond',
    ]);
  });

  test('browser.console, browser.network and browser.network_body on a cdp: tab reach callCdpTool', async () => {
    const callCdpTool = vi.fn(async () => []);
    const deps = makeDeps({ cdpGate: () => OK_GATE, callCdpTool });
    await handleBrowserTool('browser.console', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER);
    await handleBrowserTool('browser.network', { tab_id: 'cdp:ABC' }, deps, TEST_CALLER);
    await handleBrowserTool(
      'browser.network_body',
      { tab_id: 'cdp:ABC', request_id: 'r1' },
      deps,
      TEST_CALLER,
    );
    expect(callCdpTool.mock.calls.map((c) => c[1])).toEqual(['console', 'network', 'network_body']);
  });

  test('list_tabs merges deps.listCdpTabs() results after extension tabs', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'https://ext.example', title: 'ext' }]),
      listCdpTabs: vi.fn(async () => [
        { tab_id: 'cdp:XYZ', url: 'https://cdp.example', title: 'cdp', transport: 'cdp' as const },
      ]),
    });
    const out = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
    expect(out).toEqual([
      {
        tab_id: 'tab_1',
        url: 'https://ext.example',
        title: 'ext',
        claimed_by: null,
        claimed_by_me: false,
      },
      {
        tab_id: 'cdp:XYZ',
        url: 'https://cdp.example',
        title: 'cdp',
        transport: 'cdp',
        claimed_by: null,
        claimed_by_me: false,
      },
    ]);
  });

  test('list_tabs without listCdpTabs wired behaves exactly as before (no transport key anywhere)', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'https://ext.example', title: 'ext' }]),
    });
    const out = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
    expect(out).toEqual([
      {
        tab_id: 'tab_1',
        url: 'https://ext.example',
        title: 'ext',
        claimed_by: null,
        claimed_by_me: false,
      },
    ]);
  });

  test('wait_for_tab gates on a cdp: opened_from before touching subscribeEvents', async () => {
    const subscribeEvents = vi.fn();
    const deps = makeDeps({ cdpGate: () => FAIL_GATE, subscribeEvents });
    await expect(
      handleBrowserTool('browser.wait_for_tab', { opened_from: 'cdp:ABC' }, deps, TEST_CALLER),
    ).rejects.toThrow(FAIL_GATE.error);
    expect(subscribeEvents).not.toHaveBeenCalled();
  });

  /** A cdp: wait wired to a real event log, with a fake opened-tab watch
   * whose start and stop the test controls and counts. */
  function cdpWaitDeps(watch: BrowserToolDeps['watchCdpOpenedTabs']) {
    const log = new BridgeEventLog();
    const claims = new TabClaimRegistry({ nowMs: () => 3_000_000 });
    const deps = makeDeps({
      cdpGate: () => OK_GATE,
      subscribeEvents: (fn, options) => log.subscribe(fn, options),
      tabClaims: claims,
      watchCdpOpenedTabs: watch,
    });
    return { log, claims, deps };
  }

  test('wait_for_tab on a granted cdp: opener answers the opened cdp: tab and auto-claims it', async () => {
    const stop = vi.fn();
    let emit: () => void = () => {};
    const watch = vi.fn(async () => stop);
    const { log, claims, deps } = cdpWaitDeps(watch);
    emit = () =>
      log.add('tab-created', { tab_id: 'cdp:NEW', opened_from: 'cdp:ABC', url: 'http://x/c' });
    setTimeout(() => emit(), 30);
    const out = await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'cdp:ABC', timeout_ms: 2000 },
      deps,
      TEST_CALLER,
    );
    expect(out).toEqual({
      matched: true,
      tab_id: 'cdp:NEW',
      url: 'http://x/c',
      elapsed_ms: expect.any(Number),
      claimed: true,
    });
    expect(watch).toHaveBeenCalledWith(
      'cdp:ABC',
      expect.objectContaining({ onLost: expect.any(Function) }),
    );
    expect(claims.getClaim('cdp:NEW')?.agent_id).toBe(TEST_CALLER.agent_id);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('a cdp: wait that times out stops its watch', async () => {
    const stop = vi.fn();
    const { deps } = cdpWaitDeps(vi.fn(async () => stop));
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'cdp:ABC', timeout_ms: 30 },
      deps,
      TEST_CALLER,
    )) as { matched: boolean; reason?: string };
    expect(out.matched).toBe(false);
    expect(out.reason).toBe('timeout');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('a cdp: wait whose watch fails to start rejects with that error and leaves no listener', async () => {
    const { log, deps } = cdpWaitDeps(
      vi.fn(async () => {
        throw new Error('cdp-direct: no browser-level DevTools endpoint');
      }),
    );
    await expect(
      handleBrowserTool(
        'browser.wait_for_tab',
        { opened_from: 'cdp:ABC', timeout_ms: 2000 },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow('cdp-direct: no browser-level DevTools endpoint');
    // A later event reaches no listener of the failed wait (nothing throws, nothing claims).
    log.add('tab-created', { tab_id: 'cdp:NEW', opened_from: 'cdp:ABC', url: 'http://x/c' });
  });

  test('a watch that starts after the wait already settled is stopped at once', async () => {
    const stop = vi.fn();
    let release: (s: () => void) => void = () => {};
    const watch = vi.fn(
      () =>
        new Promise<() => void>((resolve) => {
          release = resolve;
        }),
    );
    const { log, deps } = cdpWaitDeps(watch);
    // The event is already in the log (replay window): the wait settles on subscribe.
    log.add('tab-created', { tab_id: 'cdp:NEW', opened_from: 'cdp:ABC', url: 'http://x/c' });
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'cdp:ABC', timeout_ms: 2000 },
      deps,
      TEST_CALLER,
    )) as { matched: boolean };
    expect(out.matched).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    release(stop);
    await new Promise((r) => setTimeout(r, 0));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('a cdp: wait marks the tab it returned, and only that one', async () => {
    const noteCdpTabReturned = vi.fn();
    const { log, deps } = cdpWaitDeps(vi.fn(async () => () => {}));
    deps.noteCdpTabReturned = noteCdpTabReturned;
    setTimeout(() => {
      // Announced but not matched (url_substring), then the one that matches.
      log.add('tab-created', { tab_id: 'cdp:OTHER', opened_from: 'cdp:ABC', url: 'http://x/a' });
      log.add('tab-created', { tab_id: 'cdp:NEW', opened_from: 'cdp:ABC', url: 'http://x/want' });
    }, 20);
    const out = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'cdp:ABC', url_substring: 'want', timeout_ms: 2000 },
      deps,
      TEST_CALLER,
    )) as { tab_id?: string };
    expect(out.tab_id).toBe('cdp:NEW');
    expect(noteCdpTabReturned.mock.calls).toEqual([['cdp:NEW']]);
  });

  test('a cdp: wait that times out marks nothing', async () => {
    const noteCdpTabReturned = vi.fn();
    const { deps } = cdpWaitDeps(vi.fn(async () => () => {}));
    deps.noteCdpTabReturned = noteCdpTabReturned;
    await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'cdp:ABC', timeout_ms: 20 },
      deps,
      TEST_CALLER,
    );
    expect(noteCdpTabReturned).not.toHaveBeenCalled();
  });

  test('an extension wait never marks a cdp tab returned', async () => {
    const noteCdpTabReturned = vi.fn();
    const log = new BridgeEventLog();
    const deps = makeDeps({
      subscribeEvents: (fn, options) => log.subscribe(fn, options),
      noteCdpTabReturned,
    });
    log.add('tab-created', { tab_id: 'tab_9', opened_from: 'tab_1', url: 'http://x/' });
    await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1', timeout_ms: 2000 },
      deps,
      TEST_CALLER,
    );
    expect(noteCdpTabReturned).not.toHaveBeenCalled();
  });

  test('a cdp: wait whose browser socket is lost rejects with that error at once', async () => {
    const stop = vi.fn();
    const { deps } = cdpWaitDeps(
      vi.fn(async (_opener: string, { onLost }: { onLost: (err: Error) => void }) => {
        setTimeout(() => onLost(new Error('the socket is gone')), 20);
        return stop;
      }),
    );
    const started = Date.now();
    await expect(
      handleBrowserTool(
        'browser.wait_for_tab',
        { opened_from: 'cdp:ABC', timeout_ms: 10_000 },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow('the socket is gone');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('the watch learns whether the opener acted in the last 1.5 s, and the url_substring', async () => {
    resetTabActionsForTest();
    const seen: { acted: boolean; accepts: [boolean, boolean] }[] = [];
    const watch = vi.fn(
      async (
        _opener: string,
        options: { openerActedRecently: () => boolean; accepts: (url: string) => boolean },
      ) => {
        seen.push({
          acted: options.openerActedRecently(),
          accepts: [options.accepts('http://x/OAUTH/cb'), options.accepts('http://x/other')],
        });
        return () => {};
      },
    );
    const { deps } = cdpWaitDeps(watch);
    deps.callCdpTool = vi.fn(async () => ({ clicked: '#b' }));
    const wait = () =>
      handleBrowserTool(
        'browser.wait_for_tab',
        { opened_from: 'cdp:ABC', url_substring: 'oauth', timeout_ms: 10 },
        deps,
        TEST_CALLER,
      );
    // No action on the opener yet.
    await wait();
    // An action (a click through runAction) on the opener, then a wait.
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'cdp:ABC', selector: '#b' },
      deps,
      TEST_CALLER,
    );
    await wait();
    // An action on another tab does not count for this opener.
    resetTabActionsForTest();
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'cdp:OTHER', selector: '#b' },
      deps,
      TEST_CALLER,
    );
    await wait();
    expect(seen).toEqual([
      { acted: false, accepts: [true, false] },
      { acted: true, accepts: [true, false] },
      { acted: false, accepts: [true, false] },
    ]);
  });

  test('a cdp: opener in a build without the watch wired is refused plainly', async () => {
    const deps = makeDeps({ cdpGate: () => OK_GATE, subscribeEvents: vi.fn(() => () => {}) });
    await expect(
      handleBrowserTool('browser.wait_for_tab', { opened_from: 'cdp:ABC' }, deps, TEST_CALLER),
    ).rejects.toThrow('cdp-direct is not available in this build of browser-link.');
  });

  test('wait_for_tab on an extension opened_from is unaffected by cdp-direct', async () => {
    const deps = makeDeps({
      cdpGate: () => FAIL_GATE,
      subscribeEvents: vi.fn(() => () => {}),
    });
    // Should not throw the cdp gate error — it should proceed to the normal
    // subscribe/timeout path (resolved via the timeout since no event fires).
    const result = (await handleBrowserTool(
      'browser.wait_for_tab',
      { opened_from: 'tab_1', timeout_ms: 10 },
      deps,
      TEST_CALLER,
    )) as { matched: boolean; reason?: string };
    expect(result.matched).toBe(false);
    expect(result.reason).toBe('timeout');
  });
});

describe('browser.flow repeat validation + budget', () => {
  test('budget is max_iterations x (inner steps + delay), base overhead charged once', async () => {
    const deps = makeDeps();
    // inner click = settle 2_000 + slack 500 = 2_500.
    // per iteration = 2_500 + delay 250 = 2_750.
    // total = base 2_000 + 10 * 2_750 = 29_500.
    const steps = [
      {
        repeat: {
          steps: [{ click: { selector: '#row button' } }],
          max_iterations: 10,
          delay_ms: 250,
        },
      },
    ];
    await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'flow', expect.any(Object), 29_500);
  });

  test('a while_found condition adds its own probe round trip per iteration', async () => {
    const deps = makeDeps();
    // Same as above plus 500ms of probe slack per iteration:
    // per iteration = 2_500 + 250 + 500 = 3_250 → 2_000 + 10 * 3_250 = 34_500.
    const steps = [
      {
        repeat: {
          steps: [{ click: { selector: '#row button' } }],
          max_iterations: 10,
          delay_ms: 250,
          while_found: '.row',
        },
      },
    ];
    await handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'flow', expect.any(Object), 34_500);
  });

  test('REJECTS a repeat whose projected worst case blows the 60s ceiling', async () => {
    const deps = makeDeps();
    // The whole safety argument for shipping repeat before cancellation:
    // max_iterations is mandatory, so the worst case stays computable and
    // the existing up-front rejection still bounds every flow.
    const steps = [{ repeat: { steps: [{ click: { selector: '#row' } }], max_iterations: 100 } }];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/worst-case budget \d+s exceeds the 60s ceiling/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('REJECTS a nested repeat', async () => {
    const deps = makeDeps();
    const steps = [
      {
        repeat: {
          steps: [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 2 } }],
          max_iterations: 2,
        },
      },
    ];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/nesting is not supported/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('inner steps count toward the same 20-step ceiling as outer ones', async () => {
    const deps = makeDeps();
    const steps = [
      { press: { key: 'a', settle_ms: 0 } },
      {
        repeat: {
          steps: Array.from({ length: 20 }, () => ({ press: { key: 'b', settle_ms: 0 } })),
          max_iterations: 1,
        },
      },
    ];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/at most 20 steps allowed \(a repeat's inner steps count too\), got 22/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', undefined],
    ['zero', 0],
    ['non-integer', 2.5],
    ['over the 500 cap', 501],
  ])('REJECTS repeat.max_iterations %s', async (_label, max) => {
    const deps = makeDeps();
    const steps = [{ repeat: { steps: [{ press: { key: 'a' } }], max_iterations: max } }];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/repeat\.max_iterations is required/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('REJECTS an out-of-range repeat.delay_ms', async () => {
    const deps = makeDeps();
    const steps = [
      { repeat: { steps: [{ press: { key: 'a' } }], max_iterations: 2, delay_ms: 30_001 } },
    ];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/repeat\.delay_ms must be an integer between 0 and 30000/);
  });

  test('inner steps get the identical per-kind rules (a bad inner sleep is caught)', async () => {
    const deps = makeDeps();
    const steps = [{ repeat: { steps: [{ sleep: { ms: 0 } }], max_iterations: 2 } }];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/repeat\.steps → step 0: sleep\.ms must be an integer/);
  });

  test('a repeat does not supply an implicit target to a later outer click', async () => {
    const deps = makeDeps();
    const steps = [
      { repeat: { steps: [{ find: { text: 'Row' } }], max_iterations: 2 } },
      { click: {} },
    ];
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, deps, TEST_CALLER),
    ).rejects.toThrow(/step 1: click has no selector and no preceding find/);
  });
});

describe('browser.flow dry_run', () => {
  test('forwards dry_run:true and uses the plain action floor, not the work budget', async () => {
    const deps = makeDeps();
    const steps = [
      { repeat: { steps: [{ click: { selector: '#row' } }], max_iterations: 10, delay_ms: 250 } },
    ];
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps, dry_run: true },
      deps,
      TEST_CALLER,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'flow',
      expect.objectContaining({ dry_run: true }),
      15_000,
    );
  });

  test.each([
    ['omitted', undefined],
    ['the string "true"', 'true'],
    ['1', 1],
    ['false', false],
  ])('does NOT enter dry-run mode when dry_run is %s', async (_label, value) => {
    const deps = makeDeps();
    const steps = [{ press: { key: 'a', settle_ms: 0 } }];
    const args: Record<string, unknown> = { tab_id: 'tab_1', steps };
    if (value !== undefined) args.dry_run = value;
    await handleBrowserTool('browser.flow', args, deps, TEST_CALLER);
    const sent = deps.callBrowserTool.mock.calls[0][2] as Record<string, unknown>;
    // A dry run that silently became a real run would be the worst
    // possible failure of this flag — only the exact boolean opts in.
    expect(sent.dry_run).toBeUndefined();
  });
});

describe('browser.flow repeat — the iteration ceilings the docs promise', () => {
  // These lock the exact numbers published in the README table
  // and the agent-instructions BULK WORK section. v0.25.0 shipped a
  // claim of "~200 iterations per call" that was wrong by 4x; documented
  // arithmetic must be executable so it cannot drift again.
  const body = (settleZero: boolean) => ({
    click: { selector: '#row', ...(settleZero ? { settle_ms: 0 } : {}) },
  });
  const repeatStep = (max: number, settleZero: boolean, throttled: boolean) => [
    {
      repeat: {
        steps: [body(settleZero)],
        max_iterations: max,
        ...(throttled ? { while_found: '.row', delay_ms: 250 } : {}),
      },
    },
  ];

  test.each([
    ['1 click, default settle', 23, 24, false, false],
    ['1 click, settle_ms:0', 116, 117, true, false],
    ['1 click, settle_ms:0 + while_found + delay 250', 46, 47, true, true],
  ])('%s → %i fits, %i is rejected', async (_label, fits, rejected, settleZero, throttled) => {
    const okDeps = makeDeps();
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: repeatStep(fits, settleZero, throttled) },
      okDeps,
      TEST_CALLER,
    );
    expect(okDeps.callBrowserTool).toHaveBeenCalled();

    const badDeps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: repeatStep(rejected, settleZero, throttled) },
        badDeps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/exceeds the 60s ceiling/);
    expect(badDeps.callBrowserTool).not.toHaveBeenCalled();
  });
});

describe('browser.flow identity (flow_id)', () => {
  /** Deps whose flow call answers with a given result, so the dispatcher's
   * own decoration of that result is observable. */
  function makeFlowDeps(result: unknown): BrowserToolDeps {
    const deps = makeDeps();
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockResolvedValue(result);
    return deps;
  }

  test('mints an opaque id and forwards it to the transport with the steps', async () => {
    const deps = makeDeps();
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
      deps,
      TEST_CALLER,
    );
    const params = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2];
    expect(typeof params.flow_id).toBe('string');
    expect(params.flow_id.length).toBeGreaterThan(0);
  });

  test('returns the same id on the flow result', async () => {
    const deps = makeFlowDeps({ ok: true, steps_completed: 1, results: [{ ok: true }] });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; ok: boolean };
    const sent = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2];

    expect(result.flow_id).toBe(sent.flow_id);
    // Everything else about the success shape is untouched.
    expect(result).toMatchObject({ ok: true, steps_completed: 1 });
  });

  test('includes the id in the fail-fast error payload too', async () => {
    // The failure payload is exactly when an agent needs to know WHICH run
    // it is looking at.
    const deps = makeFlowDeps({
      ok: false,
      failed_step: 1,
      step_kind: 'click',
      error: 'Element not found: #go',
      steps_completed: 1,
      recovery_snapshot: null,
    });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }, { click: { selector: '#go' } }] },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; ok: boolean; failed_step: number };

    expect(result.ok).toBe(false);
    expect(result.failed_step).toBe(1);
    expect(typeof result.flow_id).toBe('string');
  });

  test('includes the id on a cancelled flow', async () => {
    const deps = makeFlowDeps({
      ok: true,
      stopped_by: 'cancelled',
      steps_completed: 1,
      results: [{ ok: true }],
    });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'a' } }, { press: { key: 'b' } }] },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; stopped_by: string };

    expect(result.stopped_by).toBe('cancelled');
    expect(typeof result.flow_id).toBe('string');
  });

  test('every call gets its own id', async () => {
    const deps = makeDeps();
    const args = { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] };
    await handleBrowserTool('browser.flow', args, deps, TEST_CALLER);
    await handleBrowserTool('browser.flow', args, deps, TEST_CALLER);
    const calls = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls;

    expect(calls[0][2].flow_id).not.toBe(calls[1][2].flow_id);
  });

  test('a dry run is identified too — the id is per CALL, not per dispatch', async () => {
    const deps = makeFlowDeps({ ok: true, steps_completed: 0, results: [], dry_run: true });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], dry_run: true },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; dry_run: boolean };

    expect(result.dry_run).toBe(true);
    expect(typeof result.flow_id).toBe('string');
  });

  test('a non-object transport result passes through untouched rather than being wrapped', async () => {
    const deps = makeFlowDeps('unexpected');
    const result = await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }] },
      deps,
      TEST_CALLER,
    );
    expect(result).toBe('unexpected');
  });
});

describe('detached execution + the flow lifecycle tools', () => {
  /** A dispatcher whose transport echoes whatever the extension would
   * answer for the ONE call this test makes. */
  function makeFlowDeps(
    result: unknown,
    overrides: Partial<BrowserToolDeps> = {},
  ): BrowserToolDeps {
    const deps = makeDeps(overrides);
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mockResolvedValue(result);
    return deps;
  }

  const DETACH_ACK = { detached: true, started_at: 1_000, steps: 2, expires_at: 1_801_000 };

  test('detach returns the ack immediately, stamped with the flow_id', async () => {
    const deps = makeFlowDeps(DETACH_ACK);
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], detach: true },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; detached: boolean };

    expect(result.detached).toBe(true);
    expect(result.flow_id).toMatch(/^flow_/);
    // The whole point: nothing waits for the run, so the call is budgeted
    // at the plain action floor rather than at the flow's worst case.
    const [, , params, timeoutMs] = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, string, Record<string, unknown>, number];
    expect(params.detach).toBe(true);
    expect(params.flow_id).toBe(result.flow_id);
    expect(timeoutMs).toBe(15_000);
  });

  test('detach is opt-in by the exact boolean — anything else runs in the foreground', async () => {
    for (const detach of ['true', 1, {}, null]) {
      const deps = makeFlowDeps({ ok: true, steps_completed: 1, results: [] });
      await handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], detach },
        deps,
        TEST_CALLER,
      );
      const params = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<
        string,
        unknown
      >;
      expect(params.detach).toBeUndefined();
    }
  });

  test('a flow over the 60s ceiling is accepted with detach and still rejected without it', async () => {
    // 2_000 + 20 * 30_500 = 612_000ms — ten minutes, comfortably inside the
    // detached ceiling and ten times over the synchronous one.
    const steps = Array.from({ length: 20 }, () => ({
      wait_for: { selector: '#x', timeout_ms: 30_000 },
    }));

    const rejecting = makeDeps();
    await expect(
      handleBrowserTool('browser.flow', { tab_id: 'tab_1', steps }, rejecting, TEST_CALLER),
    ).rejects.toThrow(/exceeds the 60s ceiling/);
    expect(rejecting.callBrowserTool).not.toHaveBeenCalled();

    const detaching = makeFlowDeps(DETACH_ACK);
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps, detach: true },
      detaching,
      TEST_CALLER,
    );
    expect(detaching.callBrowserTool).toHaveBeenCalledTimes(1);
  });

  test('the detached ceiling is a real ceiling, not an absence of one', async () => {
    // A repeat whose worst case runs past 30 minutes is rejected up front
    // exactly as an over-60s foreground flow is: `max_iterations` stays
    // mandatory precisely so this stays computable.
    const steps = [
      {
        repeat: {
          steps: [{ wait_for: { selector: '#x', timeout_ms: 30_000 } }],
          max_iterations: 100,
        },
      },
    ];
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', steps, detach: true },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/exceeds the 1800s ceiling — reduce max_iterations/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('dry_run projects a flow that could only run detached, and says so', async () => {
    // The v0.25.0 behaviour rejected this before projecting anything, which
    // made the one question dry_run exists to answer unanswerable for
    // exactly the runs where it matters most.
    const steps = Array.from({ length: 20 }, () => ({
      wait_for: { selector: '#x', timeout_ms: 30_000 },
    }));
    const deps = makeFlowDeps({ ok: true, steps_completed: 0, results: [], dry_run: true });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps, dry_run: true },
      deps,
      TEST_CALLER,
    )) as { dry_run: boolean; budget_ms: number; requires_detach: boolean };

    expect(result.dry_run).toBe(true);
    expect(result.budget_ms).toBe(612_000);
    expect(result.requires_detach).toBe(true);
    // Still a dry run: the transport is told to project, never to detach.
    const params = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(params.dry_run).toBe(true);
    expect(params.detach).toBeUndefined();
  });

  test('a flow that fits the 60s cap reports requires_detach:false', async () => {
    const deps = makeFlowDeps({ ok: true, steps_completed: 0, results: [], dry_run: true });
    const result = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], dry_run: true },
      deps,
      TEST_CALLER,
    )) as { requires_detach: boolean };
    expect(result.requires_detach).toBe(false);
  });

  test('dry_run wins over detach — projecting is never a background run', async () => {
    const deps = makeFlowDeps({ ok: true, steps_completed: 0, results: [], dry_run: true });
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'Enter' } }], dry_run: true, detach: true },
      deps,
      TEST_CALLER,
    );
    const params = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<
      string,
      unknown
    >;
    expect(params.dry_run).toBe(true);
    expect(params.detach).toBeUndefined();
  });

  test('flow_status forwards the id and comes back stamped with flow_id + tab_id', async () => {
    const deps = makeFlowDeps({
      flow_id: 'flow_abc',
      state: 'completed',
      detached: true,
      steps_completed: 3,
      manifest: [{ ok: true }, { ok: true }, { ok: true }],
    });
    const result = (await handleBrowserTool(
      'browser.flow_status',
      { tab_id: 'tab_1', flow_id: 'flow_abc' },
      deps,
      TEST_CALLER,
    )) as { flow_id: string; tab_id: string; state: string; manifest: unknown[] };

    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'flow_status', {
      flow_id: 'flow_abc',
    });
    expect(result.tab_id).toBe('tab_1');
    expect(result.flow_id).toBe('flow_abc');
    expect(result.state).toBe('completed');
    expect(result.manifest).toHaveLength(3);
  });

  test('flow_status is a READ — it never touches the claim registry', async () => {
    const claims = new TabClaimRegistry();
    claims.claim('tab_1', { agent_id: 'someone-else', pid: 1, binary: 'node' });
    const deps = makeFlowDeps(
      { flow_id: 'flow_abc', state: 'running', detached: true },
      { tabClaims: claims },
    );
    await expect(
      handleBrowserTool(
        'browser.flow_status',
        { tab_id: 'tab_1', flow_id: 'flow_abc' },
        deps,
        TEST_CALLER,
      ),
    ).resolves.toBeDefined();
  });

  test('flow_cancel sends the out-of-band cancel frame, then reads the state back', async () => {
    const cancelFlow = vi.fn();
    const deps = makeFlowDeps(
      { flow_id: 'flow_abc', state: 'running', detached: true, cancelling: true },
      { cancelFlow },
    );
    const result = (await handleBrowserTool(
      'browser.flow_cancel',
      { tab_id: 'tab_1', flow_id: 'flow_abc' },
      deps,
      TEST_CALLER,
    )) as { cancel_requested: boolean; state: string; cancelling: boolean; tab_id: string };

    expect(cancelFlow).toHaveBeenCalledWith('tab_1', 'flow_abc');
    // The frame is NOT a tool.request — the only call on that channel is
    // the status read that follows it.
    expect(deps.callBrowserTool).toHaveBeenCalledTimes(1);
    expect(deps.callBrowserTool).toHaveBeenCalledWith('tab_1', 'flow_status', {
      flow_id: 'flow_abc',
    });
    expect(result.cancel_requested).toBe(true);
    expect(result.cancelling).toBe(true);
    expect(result.tab_id).toBe('tab_1');
  });

  test('flow_cancel is NOT claim-guarded — a kill switch cannot need ownership', async () => {
    const claims = new TabClaimRegistry();
    claims.claim('tab_1', { agent_id: 'someone-else', pid: 1, binary: 'node' });
    const cancelFlow = vi.fn();
    const deps = makeFlowDeps(
      { flow_id: 'flow_abc', state: 'cancelled', detached: true },
      { tabClaims: claims, cancelFlow },
    );
    await expect(
      handleBrowserTool(
        'browser.flow_cancel',
        { tab_id: 'tab_1', flow_id: 'flow_abc' },
        deps,
        TEST_CALLER,
      ),
    ).resolves.toMatchObject({ state: 'cancelled', cancel_requested: true });
    expect(cancelFlow).toHaveBeenCalled();
  });

  test('cancelling an unknown id is a clean no-op reported as unknown, never an error', async () => {
    const cancelFlow = vi.fn();
    const deps = makeFlowDeps(
      { flow_id: 'flow_nope', state: 'unknown', detached: false },
      { cancelFlow },
    );
    await expect(
      handleBrowserTool(
        'browser.flow_cancel',
        { tab_id: 'tab_1', flow_id: 'flow_nope' },
        deps,
        TEST_CALLER,
      ),
    ).resolves.toMatchObject({ state: 'unknown', cancel_requested: true });
  });

  test('flow_cancel says so plainly when no cancel channel is wired', async () => {
    const deps = makeFlowDeps({ state: 'running' });
    await expect(
      handleBrowserTool(
        'browser.flow_cancel',
        { tab_id: 'tab_1', flow_id: 'flow_abc' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/extension bridge is not wired/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('both tools require a flow_id, named per tool', async () => {
    const deps = makeDeps({ cancelFlow: vi.fn() });
    await expect(
      handleBrowserTool('browser.flow_status', { tab_id: 'tab_1' }, deps, TEST_CALLER),
    ).rejects.toThrow('browser.flow_status: flow_id required');
    await expect(
      handleBrowserTool('browser.flow_cancel', { tab_id: 'tab_1', flow_id: '' }, deps, TEST_CALLER),
    ).rejects.toThrow('browser.flow_cancel: flow_id required');
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('on a cdp: tab, flow_cancel goes over the in-process route with no cancel frame', async () => {
    const cancelFlow = vi.fn();
    const callCdpTool = vi.fn().mockResolvedValue({ flow_id: 'flow_abc', state: 'cancelled' });
    const deps = makeDeps({
      cancelFlow,
      callCdpTool,
      cdpGate: () => ({ ok: true }),
    });
    const result = (await handleBrowserTool(
      'browser.flow_cancel',
      { tab_id: 'cdp:TARGET-1', flow_id: 'flow_abc' },
      deps,
      TEST_CALLER,
    )) as { state: string; cancel_requested: boolean; tab_id: string };

    expect(callCdpTool).toHaveBeenCalledWith('cdp:TARGET-1', 'flow_cancel', {
      flow_id: 'flow_abc',
    });
    expect(cancelFlow).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: 'cancelled',
      cancel_requested: true,
      tab_id: 'cdp:TARGET-1',
    });
  });

  test('both tools are in v1 cdp-direct scope', async () => {
    const callCdpTool = vi.fn().mockResolvedValue({ state: 'running' });
    const deps = makeDeps({ callCdpTool, cdpGate: () => ({ ok: true }) });
    await expect(
      handleBrowserTool(
        'browser.flow_status',
        { tab_id: 'cdp:TARGET-1', flow_id: 'flow_abc' },
        deps,
        TEST_CALLER,
      ),
    ).resolves.toBeDefined();
    expect(callCdpTool).toHaveBeenCalledWith('cdp:TARGET-1', 'flow_status', {
      flow_id: 'flow_abc',
    });
  });

  test('the cdp-direct gate still guards both — a revoked grant is not a lifecycle bypass', async () => {
    const deps = makeDeps({
      callCdpTool: vi.fn(),
      cdpGate: () => ({ ok: false, error: 'cdp-direct is disabled' }),
      cancelFlow: vi.fn(),
    });
    for (const tool of ['browser.flow_status', 'browser.flow_cancel']) {
      await expect(
        handleBrowserTool(tool, { tab_id: 'cdp:T', flow_id: 'flow_abc' }, deps, TEST_CALLER),
      ).rejects.toThrow('cdp-direct is disabled');
    }
    expect(deps.callCdpTool).not.toHaveBeenCalled();
  });
});

describe('flow lifecycle schema shapes', () => {
  test('flow_status and flow_cancel both require tab_id + flow_id and take nothing else', () => {
    for (const name of ['browser.flow_status', 'browser.flow_cancel']) {
      const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === name);
      expect(def, `${name} must be declared`).toBeDefined();
      const schema = def!.inputSchema as {
        required: string[];
        additionalProperties: boolean;
        properties: Record<string, unknown>;
      };
      expect(schema.required).toEqual(['tab_id', 'flow_id']);
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties).sort()).toEqual(['flow_id', 'tab_id']);
    }
  });

  test('browser.flow declares detach as a boolean alongside dry_run', () => {
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.flow');
    const schema = def!.inputSchema as {
      properties: Record<string, { type?: string; description?: string }>;
    };
    expect(schema.properties.detach?.type).toBe('boolean');
    // The one-per-tab rule and the polling handoff are the two things an
    // agent must know before it reaches for this flag; both belong where
    // it reads the schema, not only in the prose.
    expect(schema.properties.detach?.description).toMatch(/ONE detached flow per tab/);
    expect(schema.properties.detach?.description).toMatch(/browser\.flow_status/);
  });
});

describe('browser.download', () => {
  const okFetch = {
    state: 'complete',
    status: 200,
    mime: 'text/csv',
    content_disposition: null,
    final_url: 'https://x.test/files/report.csv',
    bytes: 3,
    data_b64: Buffer.from('a,b').toString('base64'),
  };

  function downloadDeps(overrides: Partial<BrowserToolDeps> = {}) {
    const saveDownload = vi.fn(
      (filename: string, data: Buffer) => `/dl/${filename}:${data.length}`,
    );
    const emitEvent = vi.fn();
    const deps = makeDeps({
      callBrowserTool: vi.fn(async (_tab: string, tool: string) =>
        tool === 'evaluate' ? okFetch : undefined,
      ),
      saveDownload,
      emitEvent,
      ...overrides,
    });
    return { deps, saveDownload, emitEvent };
  }

  test('is a known browser tool with a definition', () => {
    expect(isBrowserTool('browser.download')).toBe(true);
    expect(BROWSER_TOOL_DEFINITIONS.some((d) => d.name === 'browser.download')).toBe(true);
  });

  test('url mode fetches in the page and writes the file through saveDownload', async () => {
    const { deps, saveDownload } = downloadDeps();
    const out = await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', url: 'https://x.test/files/report.csv' },
      deps,
      TEST_CALLER,
    );
    const calls = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('tab_1');
    expect(calls[0][1]).toBe('evaluate');
    expect((calls[0][2] as { expression: string }).expression).toContain(
      JSON.stringify('https://x.test/files/report.csv'),
    );
    expect(saveDownload).toHaveBeenCalledWith('report.csv', Buffer.from('a,b'));
    expect(out).toEqual({
      ok: true,
      state: 'complete',
      path: '/dl/report.csv:3',
      filename: 'report.csv',
      bytes: 3,
      mime: 'text/csv',
      url: 'https://x.test/files/report.csv',
    });
  });

  test('a requested filename wins', async () => {
    const { deps, saveDownload } = downloadDeps();
    await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', url: 'https://x.test/files/report.csv', filename: 'q3.csv' },
      deps,
      TEST_CALLER,
    );
    expect(saveDownload).toHaveBeenCalledWith('q3.csv', expect.any(Buffer));
  });

  test('selector mode captures the download the click starts, then fetches its URL', async () => {
    const callBrowserTool = vi.fn(async (_tab: string, tool: string) => {
      if (tool === 'download') {
        return {
          state: 'captured',
          url: 'https://x.test/export?id=7',
          filename: 'Export 7.xlsx',
          mime: 'application/vnd.ms-excel',
        };
      }
      return { ...okFetch, final_url: 'https://x.test/export?id=7' };
    });
    const { deps, saveDownload } = downloadDeps({ callBrowserTool });
    const out = (await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', selector: '#export', timeout_ms: 5000 },
      deps,
      TEST_CALLER,
    )) as { filename: string; state: string };
    expect(callBrowserTool.mock.calls[0][1]).toBe('download');
    expect(callBrowserTool.mock.calls[0][2]).toEqual({ selector: '#export', timeout_ms: 5000 });
    expect(callBrowserTool.mock.calls[1][1]).toBe('evaluate');
    expect((callBrowserTool.mock.calls[1][2] as { expression: string }).expression).toContain(
      JSON.stringify('https://x.test/export?id=7'),
    );
    expect(saveDownload).toHaveBeenCalledWith('Export 7.xlsx', expect.any(Buffer));
    expect(out.state).toBe('complete');
  });

  describe('selector mode: a held download is settled only after the write', () => {
    const held = {
      state: 'captured',
      download_id: 41,
      url: 'https://x.test/export?id=7',
      filename: 'Export 7.xlsx',
      // What Chrome reported; it matches the default re-fetch (`okFetch`).
      mime: 'text/csv',
      total_bytes: 3,
    };
    const order: string[] = [];

    function heldDeps(opts: {
      capture?: Record<string, unknown>;
      fetch?: () => unknown;
      settle?: () => unknown;
      save?: (filename: string, data: Buffer) => string;
    }) {
      order.length = 0;
      const callBrowserTool = vi.fn(async (_tab: string, tool: string, params?: unknown) => {
        order.push(tool);
        if (tool === 'download') return opts.capture ?? held;
        if (tool === 'download_settle') {
          if (opts.settle) return opts.settle();
          const { saved } = params as { saved: boolean };
          return { chrome_download: saved ? 'removed' : 'left_in_chrome' };
        }
        return opts.fetch ? opts.fetch() : { ...okFetch, final_url: held.url };
      });
      const saveDownload = vi.fn((filename: string, data: Buffer) => {
        order.push('save');
        return opts.save ? opts.save(filename, data) : `/dl/${filename}`;
      });
      const { deps } = downloadDeps({ callBrowserTool, saveDownload });
      return { deps, callBrowserTool, saveDownload };
    }

    const run = (deps: BrowserToolDeps) =>
      handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', selector: '#export', timeout_ms: 5000 },
        deps,
        TEST_CALLER,
      );

    test('saved: the file is written first, then the extension is told saved: true', async () => {
      const { deps, callBrowserTool } = heldDeps({});
      const out = await run(deps);
      expect(order).toEqual(['download', 'evaluate', 'save', 'download_settle']);
      expect(callBrowserTool.mock.calls[2]).toEqual([
        'tab_1',
        'download_settle',
        { download_id: 41, saved: true },
        10_000,
      ]);
      expect(out).toEqual({
        ok: true,
        state: 'complete',
        path: '/dl/Export 7.xlsx',
        filename: 'Export 7.xlsx',
        bytes: 3,
        mime: 'text/csv',
        url: held.url,
        chrome_download: 'removed',
      });
    });

    test('the fetch fails: saved: false, and the result says the original was left in Chrome', async () => {
      const { deps, callBrowserTool, saveDownload } = heldDeps({
        fetch: () => ({ state: 'interrupted', bytes: 0, error: 'HTTP 405' }),
      });
      const out = await run(deps);
      expect(saveDownload).not.toHaveBeenCalled();
      expect(order).toEqual(['download', 'evaluate', 'download_settle']);
      expect(callBrowserTool.mock.calls[2]?.[2]).toEqual({ download_id: 41, saved: false });
      expect(out).toMatchObject({
        ok: false,
        state: 'interrupted',
        path: null,
        chrome_download: 'left_in_chrome',
        error: expect.stringMatching(
          /^the capture failed: fetching the file again failed \(HTTP 405\), .*; Chrome's own download was left untouched/,
        ),
      });
    });

    test('the write fails: saved: false, the original is left in Chrome', async () => {
      const { deps, callBrowserTool } = heldDeps({
        save: () => {
          throw new Error('ENOSPC: no space left on device');
        },
      });
      const out = await run(deps);
      expect(order).toEqual(['download', 'evaluate', 'save', 'download_settle']);
      expect(callBrowserTool.mock.calls[2]?.[2]).toEqual({ download_id: 41, saved: false });
      expect(out).toMatchObject({
        ok: false,
        path: null,
        chrome_download: 'left_in_chrome',
        error: expect.stringMatching(/could not write the file: ENOSPC.*left untouched/),
      });
    });

    test('the fetch hop throws: the held download is still settled with saved: false', async () => {
      const { deps, callBrowserTool } = heldDeps({
        fetch: () => {
          throw new Error('tab closed');
        },
      });
      // The failure text says what the settle reported: the original was left.
      await expect(run(deps)).rejects.toThrow(
        /^tab closed; Chrome's own download was left untouched/,
      );
      expect(order).toEqual(['download', 'evaluate', 'download_settle']);
      expect(callBrowserTool.mock.calls[2]?.[2]).toEqual({ download_id: 41, saved: false });
    });

    test('the fetch hop throws and the settle is lost: the text does not claim it was left untouched', async () => {
      const { deps } = heldDeps({
        fetch: () => {
          throw new Error('tab closed');
        },
        settle: () => {
          throw new Error('Unknown tool: download_settle');
        },
      });
      const error = await run(deps).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/^tab closed; /);
      expect(error.message).not.toMatch(/left untouched and continues/);
      expect(error.message).toMatch(/could not be told the outcome/);
    });

    test('the settle cannot reach the extension: chrome_download unknown, and the result says there may be a second copy', async () => {
      const { deps } = heldDeps({
        settle: () => {
          throw new Error('Unknown tool: download_settle');
        },
      });
      const out = await run(deps);
      expect(out).toMatchObject({
        ok: true,
        state: 'complete',
        chrome_download: 'unknown',
        chrome_download_note:
          "The file was saved, but whether Chrome's own copy was removed is not known, so there may be a second copy in Chrome's downloads.",
      });
    });

    test('the extension no longer holds the download (not_held): unknown, with the same note', async () => {
      const { deps } = heldDeps({ settle: () => ({ chrome_download: 'not_held' }) });
      const out = await run(deps);
      expect(out).toMatchObject({
        ok: true,
        chrome_download: 'unknown',
        chrome_download_note: expect.stringMatching(/second copy in Chrome's downloads/),
      });
    });

    describe('the re-fetch is compared with what Chrome reported before anything is erased', () => {
      // What Chrome reported for the held download: size, mime and final URL.
      const reported = { ...held, mime: 'application/pdf', total_bytes: 5 };
      const pdfFetch = {
        state: 'complete',
        status: 200,
        mime: 'application/pdf',
        content_disposition: null,
        final_url: held.url,
        bytes: 5,
        data_b64: Buffer.from('%PDF-').toString('base64'),
      };

      async function expectKeptInChrome(
        capture: Record<string, unknown>,
        fetch: () => unknown,
        why: RegExp,
      ) {
        const { deps, callBrowserTool, saveDownload } = heldDeps({ capture, fetch });
        const out = (await run(deps)) as { error: string };
        expect(saveDownload).not.toHaveBeenCalled();
        const settle = callBrowserTool.mock.calls.find((c) => c[1] === 'download_settle');
        expect(settle?.[2]).toEqual({ download_id: 41, saved: false });
        expect(out).toMatchObject({
          ok: false,
          state: 'interrupted',
          path: null,
          chrome_download: 'left_in_chrome',
        });
        expect(out.error).toMatch(why);
        expect(out.error).toMatch(/Chrome's own download was left untouched/);
        return { out, callBrowserTool };
      }

      test("a matching re-fetch (size, mime, final URL) is saved and Chrome's copy removed", async () => {
        const { deps, saveDownload } = heldDeps({ capture: reported, fetch: () => pdfFetch });
        const out = await run(deps);
        expect(saveDownload).toHaveBeenCalledOnce();
        expect(out).toMatchObject({ ok: true, state: 'complete', chrome_download: 'removed' });
      });

      test('a mime type with parameters and other casing still matches', async () => {
        const { deps, saveDownload } = heldDeps({
          capture: { ...reported, mime: 'text/csv', total_bytes: 3 },
          fetch: () => ({ ...okFetch, mime: 'Text/CSV; charset=utf-8', final_url: held.url }),
        });
        expect(await run(deps)).toMatchObject({ ok: true, chrome_download: 'removed' });
        expect(saveDownload).toHaveBeenCalledOnce();
      });

      test('size mismatch: Chrome reported 5 bytes, the re-fetch got 3: kept in Chrome, nothing saved', async () => {
        await expectKeptInChrome(
          reported,
          () => ({ ...pdfFetch, bytes: 3, data_b64: Buffer.from('%PD').toString('base64') }),
          /^the capture failed: .*Chrome reported 5 bytes, the re-fetch got 3/,
        );
      });

      test('mime mismatch: a 200 text/html answer for a binary download is not saved', async () => {
        await expectKeptInChrome(
          reported,
          () => ({
            ...pdfFetch,
            mime: 'text/html; charset=utf-8',
            data_b64: Buffer.from('<html').toString('base64'),
          }),
          /Chrome reported the type application\/pdf, the re-fetch got text\/html/,
        );
      });

      test('final URL mismatch: the re-fetch ended somewhere else (a login page) and is not saved', async () => {
        await expectKeptInChrome(
          reported,
          () => ({ ...pdfFetch, final_url: 'https://x.test/login' }),
          /the re-fetch ended at https:\/\/x\.test\/login/,
        );
      });

      test('a non-GET origin (POST) is never re-fetched: kept in Chrome, nothing fetched or saved', async () => {
        const { callBrowserTool } = await expectKeptInChrome(
          { ...reported, method: 'POST' },
          () => pdfFetch,
          /POST request.*cannot be fetched again safely/,
        );
        expect(callBrowserTool.mock.calls.map((c) => c[1])).toEqual([
          'download',
          'download_settle',
        ]);
      });

      test('Chrome reported neither a size nor a type: kept in Chrome', async () => {
        await expectKeptInChrome(
          { ...held, mime: '', total_bytes: null },
          () => pdfFetch,
          /Chrome did not report the size, so the re-fetch cannot be proven identical/,
        );
      });

      test('Chrome did not report the size: even a matching type and URL is a doubt, kept in Chrome', async () => {
        await expectKeptInChrome(
          { ...reported, total_bytes: null },
          () => pdfFetch,
          /^the capture failed: .*Chrome did not report the size, so the re-fetch cannot be proven identical/,
        );
      });

      test('an older extension that sends no size: kept in Chrome', async () => {
        const { total_bytes: _omitted, ...noSize } = reported;
        await expectKeptInChrome(noSize, () => pdfFetch, /Chrome did not report the size/);
      });
    });

    test('a removed copy carries no note', async () => {
      const { deps } = heldDeps({});
      expect(await run(deps)).not.toHaveProperty('chrome_download_note');
    });

    test('a capture that could not be attributed: no fetch, no write, no settle, the capture failed', async () => {
      const callBrowserTool = vi.fn(async () => ({ state: 'unattributed' }));
      const { deps, saveDownload } = downloadDeps({ callBrowserTool });
      const out = await run(deps);
      expect(callBrowserTool).toHaveBeenCalledOnce();
      expect(saveDownload).not.toHaveBeenCalled();
      expect(out).toEqual({
        ok: false,
        state: 'interrupted',
        path: null,
        filename: null,
        bytes: 0,
        mime: null,
        url: null,
        error: expect.stringMatching(
          /^the capture failed: a download appeared in Chrome within 5000ms after clicking #export, but it could not be tied to this tab with certainty, so it was left alone in Chrome/,
        ),
        chrome_download: 'left_in_chrome',
      });
    });

    test('an older extension (no download_id) is not sent a settle and gets no chrome_download field', async () => {
      const callBrowserTool = vi.fn(async (_tab: string, tool: string) =>
        tool === 'download' ? { ...held, download_id: undefined } : okFetch,
      );
      const { deps } = downloadDeps({ callBrowserTool });
      const out = await run(deps);
      expect(callBrowserTool.mock.calls.map((c) => c[1])).toEqual(['download', 'evaluate']);
      expect(out).not.toHaveProperty('chrome_download');
    });
  });

  test('selector mode with no download within the timeout returns a timeout result, never nothing', async () => {
    const callBrowserTool = vi.fn(async () => ({ state: 'timeout' }));
    const { deps, saveDownload } = downloadDeps({ callBrowserTool });
    const out = await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', selector: '#export', timeout_ms: 1000 },
      deps,
      TEST_CALLER,
    );
    expect(callBrowserTool).toHaveBeenCalledOnce();
    expect(saveDownload).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      ok: false,
      state: 'timeout',
      path: null,
      bytes: 0,
      error: expect.stringMatching(/1000ms/),
    });
  });

  test('a timed-out fetch reports partial bytes', async () => {
    const { deps } = downloadDeps({
      callBrowserTool: vi.fn(async () => ({
        state: 'timeout',
        bytes: 4096,
        mime: 'application/zip',
        final_url: 'https://x.test/big.zip',
        error: 'timed out after 30000ms',
      })),
    });
    const out = await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', url: 'https://x.test/big.zip' },
      deps,
      TEST_CALLER,
    );
    expect(out).toMatchObject({ ok: false, state: 'timeout', bytes: 4096, filename: 'big.zip' });
  });

  test('emits download-started and download-finished bridge events', async () => {
    const { deps, emitEvent } = downloadDeps();
    await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', url: 'https://x.test/files/report.csv' },
      deps,
      TEST_CALLER,
    );
    expect(emitEvent).toHaveBeenNthCalledWith(1, 'download-started', {
      tab_id: 'tab_1',
      mode: 'url',
    });
    expect(emitEvent).toHaveBeenNthCalledWith(2, 'download-finished', {
      tab_id: 'tab_1',
      state: 'complete',
      filename: 'report.csv',
      bytes: 3,
      path: '/dl/report.csv:3',
    });
  });

  test('a throwing transport still closes the event pair with an interrupted download-finished', async () => {
    const { deps, emitEvent } = downloadDeps({
      callBrowserTool: vi.fn(async () => {
        throw new Error('another browser.download is already waiting');
      }),
    });
    await expect(
      handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', selector: '#export' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/already waiting/);
    expect(emitEvent).toHaveBeenCalledTimes(2);
    expect(emitEvent).toHaveBeenNthCalledWith(2, 'download-finished', {
      tab_id: 'tab_1',
      state: 'interrupted',
      filename: null,
      bytes: 0,
      error: 'another browser.download is already waiting',
    });
  });

  test('a claim conflict also gets exactly one download-finished', async () => {
    const tabClaims = new TabClaimRegistry();
    tabClaims.claim('tab_1', { agent_id: 'other', pid: 1, binary: 'x' });
    const { deps, emitEvent } = downloadDeps({ tabClaims });
    await expect(
      handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', url: 'https://x.test/a' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/other/);
    const kinds = emitEvent.mock.calls.map((c) => c[0] as string);
    expect(kinds).toEqual(['download-started', 'download-finished']);
  });

  describe('one shared timeout budget across capture and fetch', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    test('the fetch only gets what the capture left over', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const callBrowserTool = vi.fn(async (_tab: string, tool: string) => {
        if (tool === 'download') {
          vi.setSystemTime(1_004_000); // the click-to-download wait took 4s
          return { state: 'captured', url: 'https://x.test/f.csv', filename: 'f.csv' };
        }
        return okFetch;
      });
      const { deps } = downloadDeps({ callBrowserTool });
      await handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', selector: '#export', timeout_ms: 10_000 },
        deps,
        TEST_CALLER,
      );
      const [captureCall, fetchCall] = callBrowserTool.mock.calls as unknown as [
        unknown[],
        unknown[],
      ];
      expect(captureCall[3]).toBe(10_000 + 10_000);
      expect((fetchCall[2] as { expression: string }).expression).toContain(
        'const timeoutMs = 6000;',
      );
      expect(fetchCall[3]).toBe(6_000 + 10_000);
    });

    test('a capture that used the whole budget returns timeout with the URL, without fetching', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const callBrowserTool = vi.fn(async () => {
        vi.setSystemTime(1_010_000);
        return { state: 'captured', url: 'https://x.test/f.csv', filename: 'f.csv' };
      });
      const { deps, saveDownload } = downloadDeps({ callBrowserTool });
      const out = await handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', selector: '#export', timeout_ms: 10_000 },
        deps,
        TEST_CALLER,
      );
      expect(callBrowserTool).toHaveBeenCalledOnce();
      expect(saveDownload).not.toHaveBeenCalled();
      expect(out).toMatchObject({
        ok: false,
        state: 'timeout',
        url: 'https://x.test/f.csv',
        filename: 'f.csv',
      });
    });
  });

  test('the description promises only what the capture does: held, erased after the write, others left alone', () => {
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.download');
    expect(def?.description).toMatch(/cancelled and erased only after the file is written/);
    expect(def?.description).toMatch(/does not match Chrome.s download .*Chrome.s copy is kept/);
    expect(def?.description).toMatch(/chrome_download/);
    expect(def?.description).toMatch(/Executable types .* refused unless/);
    expect(def?.description).toMatch(/downloads\.allow-executables on/);
    expect(def?.description).toMatch(/on Windows a saved file carries `mark_of_the_web`/);
    expect(def?.description).not.toMatch(/cancelled before it can prompt/);
    const gotchas = (def as { doc?: { gotchas?: string[] } } | undefined)?.doc?.gotchas ?? [];
    expect(gotchas.join('\n')).toMatch(/Page\.downloadWillBegin/);
    expect(gotchas.join('\n')).not.toMatch(/no referrer\) can still be taken/);
  });

  test('the schema states the shared budget and the real worst case', () => {
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.download');
    const schema = def?.inputSchema as {
      properties: Record<string, { description?: string }>;
    };
    expect(schema.properties.timeout_ms?.description).toMatch(/shared/i);
    expect(schema.properties.timeout_ms?.description).toMatch(/worst case/i);
  });

  test.each([
    [{ tab_id: 'tab_1' }, /exactly one of selector, url/],
    [{ tab_id: 'tab_1', selector: '#a', url: 'https://x.test/a' }, /exactly one of selector, url/],
    [{ tab_id: 'tab_1', url: 'javascript:alert(1)' }, /http\(s\), blob: or data:/],
    [{ tab_id: 'tab_1', url: 'file:///etc/passwd' }, /http\(s\), blob: or data:/],
    [{ tab_id: 'tab_1', url: 'https://x.test/a', filename: '../a.txt' }, /filename/],
  ])('rejects invalid args %j', async (args, message) => {
    const { deps } = downloadDeps();
    await expect(handleBrowserTool('browser.download', args, deps, TEST_CALLER)).rejects.toThrow(
      message,
    );
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('fails plainly when no download directory is wired', async () => {
    const deps = makeDeps();
    await expect(
      handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', url: 'https://x.test/a' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/not available/);
  });

  test('respects another agent holding the tab claim', async () => {
    const tabClaims = new TabClaimRegistry();
    tabClaims.claim('tab_1', { agent_id: 'other', pid: 1, binary: 'x' });
    const { deps } = downloadDeps({ tabClaims });
    await expect(
      handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', url: 'https://x.test/a' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/other/);
  });

  test('url mode works on a cdp: tab (in-page fetch rides the supported evaluate path)', async () => {
    const callCdpTool = vi.fn(async () => okFetch);
    const { deps } = downloadDeps({ cdpGate: () => ({ ok: true as const }), callCdpTool });
    const out = (await handleBrowserTool(
      'browser.download',
      { tab_id: 'cdp:ABC', url: 'https://x.test/files/report.csv' },
      deps,
      TEST_CALLER,
    )) as { ok: boolean };
    expect(callCdpTool.mock.calls[0][1]).toBe('evaluate');
    expect(out.ok).toBe(true);
  });

  test('selector mode on a cdp: tab fails with the unsupported-over-cdp-direct error', async () => {
    const callCdpTool = vi.fn(async () => okFetch);
    const { deps } = downloadDeps({ cdpGate: () => ({ ok: true as const }), callCdpTool });
    await expect(
      handleBrowserTool(
        'browser.download',
        { tab_id: 'cdp:ABC', selector: '#export' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/not supported over cdp-direct/);
    expect(callCdpTool).not.toHaveBeenCalled();
  });
});

describe('ref as a target — dispatch validation', () => {
  const tab = { tab_id: 'tab_1' };
  const call = (name: string, args: Record<string, unknown>, deps = makeDeps()) =>
    handleBrowserTool(name, { ...tab, ...args }, deps, TEST_CALLER);
  const forwarded = (deps: BrowserToolDeps): Record<string, unknown> =>
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;

  test('click forwards ref and needs exactly one of selector or ref', async () => {
    const deps = makeDeps();
    await call('browser.click', { ref: 'k3x9ab:e12' }, deps);
    expect(forwarded(deps)).toMatchObject({ ref: 'k3x9ab:e12' });
    expect(forwarded(deps).selector).toBeUndefined();
    await expect(call('browser.click', {})).rejects.toThrow(
      'browser.click needs exactly one of selector or ref',
    );
    await expect(call('browser.click', { selector: '#a', ref: 'k3x9ab:e1' })).rejects.toThrow(
      'browser.click needs exactly one of selector or ref',
    );
  });

  test('click by selector still forwards no ref key', async () => {
    const deps = makeDeps();
    await call('browser.click', { selector: '#go' }, deps);
    expect(forwarded(deps)).toMatchObject({ selector: '#go', force: false });
    expect(forwarded(deps)).not.toHaveProperty('ref');
  });

  test('type forwards ref and needs exactly one of selector or ref', async () => {
    const deps = makeDeps();
    await call('browser.type', { ref: 'k3x9ab:e3', text: 'hi' }, deps);
    expect(forwarded(deps)).toMatchObject({ ref: 'k3x9ab:e3', text: 'hi' });
    await expect(call('browser.type', { text: 'hi' })).rejects.toThrow(
      'browser.type needs exactly one of selector or ref',
    );
    await expect(
      call('browser.type', { selector: '#a', ref: 'k3x9ab:e1', text: 'hi' }),
    ).rejects.toThrow('browser.type needs exactly one of selector or ref');
    const bySelector = makeDeps();
    await call('browser.type', { selector: '#q', text: 'hi' }, bySelector);
    expect(forwarded(bySelector)).not.toHaveProperty('ref');
  });

  test('press forwards ref; ref and selector are exclusive', async () => {
    const deps = makeDeps();
    await call('browser.press', { key: 'Enter', ref: 'k3x9ab:e4' }, deps);
    expect(forwarded(deps)).toMatchObject({ key: 'Enter', ref: 'k3x9ab:e4' });
    await expect(
      call('browser.press', { key: 'Enter', ref: 'k3x9ab:e4', selector: '#a' }),
    ).rejects.toThrow('browser.press accepts at most one of selector or ref');
  });

  test('wait_for accepts ref as a mode, with condition', async () => {
    const deps = makeDeps();
    await call('browser.wait_for', { ref: 'k3x9ab:e5', condition: 'detached' }, deps);
    expect(forwarded(deps)).toMatchObject({ ref: 'k3x9ab:e5', condition: 'detached' });
    await expect(call('browser.wait_for', { ref: 'k3x9ab:e5', selector: '#a' })).rejects.toThrow(
      /exactly one of selector, expression, network_url, ref/,
    );
    await expect(call('browser.wait_for', { ref: 'k3x9ab:e5', condition: 'gone' })).rejects.toThrow(
      /condition must be one of visible \| hidden \| attached \| detached/,
    );
  });

  test('find needs text unless ref is given, and forwards ref', async () => {
    const deps = makeDeps();
    await call('browser.find', { ref: 'k3x9ab:e6' }, deps);
    expect(forwarded(deps)).toEqual({ ref: 'k3x9ab:e6' });
    await expect(call('browser.find', {})).rejects.toThrow('browser.find: text required');
    const byText = makeDeps();
    await call('browser.find', { text: 'Save' }, byText);
    expect(forwarded(byText)).toEqual({ text: 'Save', role: undefined, exact: false });
  });

  test.each([
    ['browser.click', {}],
    ['browser.type', { text: 'x' }],
    ['browser.press', { key: 'Enter' }],
    ['browser.wait_for', {}],
    ['browser.find', {}],
  ])('%s rejects a ref that is not <doc_tag>:e<digits> or too long', async (name, extra) => {
    for (const ref of [
      '12',
      'e',
      'e12',
      'e1x',
      'E1',
      '',
      7,
      ':e1',
      'k3x9ab:e',
      'k3x9ab:E1',
      'K3X9AB:e1',
      'k3x9ab-e1',
      'k3x9ab:e1x',
      'a'.repeat(17) + ':e1',
      'k3x9ab:e' + '1'.repeat(64),
    ]) {
      await expect(call(name, { ...extra, ref })).rejects.toThrow(
        `${name}: ref must be an element ref like "k3x9ab:e12"`,
      );
    }
  });

  test('find rejects a ref combined with text, role or exact', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ text: 'Save' }, 'browser.find needs exactly one of text, ref or key'],
      [{ role: 'button' }, 'browser.find: role and exact apply to text mode only'],
      [{ exact: true }, 'browser.find: role and exact apply to text mode only'],
    ];
    for (const [extra, error] of cases) {
      const deps = makeDeps();
      await expect(call('browser.find', { ref: 'k3x9ab:e6', ...extra }, deps)).rejects.toThrow(
        error,
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    }
  });

  test('find forwards text with role and exact', async () => {
    const deps = makeDeps();
    await call('browser.find', { text: 'Save', role: 'button', exact: true }, deps);
    expect(forwarded(deps)).toEqual({ text: 'Save', role: 'button', exact: true });
  });

  describe('validateFlowSteps', () => {
    test('click, type, press and wait_for steps accept ref', () => {
      expect(
        validateFlowSteps([
          { click: { ref: 'k3x9ab:e1' } },
          { type: { ref: 'k3x9ab:e2', text: 'x' } },
          { press: { ref: 'k3x9ab:e2', key: 'Enter' } },
          { wait_for: { ref: 'k3x9ab:e1', condition: 'detached' } },
        ]).ok,
      ).toBe(true);
    });

    test('a step with both selector and ref is rejected', () => {
      for (const step of [
        { click: { selector: '#a', ref: 'k3x9ab:e1' } },
        { type: { selector: '#a', ref: 'k3x9ab:e1', text: 'x' } },
        { press: { selector: '#a', ref: 'k3x9ab:e1', key: 'Enter' } },
      ]) {
        const kind = Object.keys(step)[0];
        expect(validateFlowSteps([step])).toEqual({
          ok: false,
          error: `step 0: ${kind} accepts at most one of selector or ref`,
        });
      }
      expect(validateFlowSteps([{ wait_for: { selector: '#a', ref: 'k3x9ab:e1' } }])).toEqual({
        ok: false,
        error: 'step 0: wait_for requires exactly one of selector | expression | network_url | ref',
      });
    });

    test('a malformed step ref is rejected', () => {
      expect(validateFlowSteps([{ click: { ref: 'button' } }])).toEqual({
        ok: false,
        error:
          'step 0: click.ref must be an element ref like "k3x9ab:e12" (a document tag of 1-16 lowercase letters or digits, ":e" and digits, at most 64 characters)',
      });
    });

    test('a find step carrying ref or key is rejected', () => {
      for (const extra of [{ ref: 'k3x9ab:e1' }, { key: { role: 'button', name: 'Go' } }]) {
        expect(validateFlowSteps([{ find: { text: 'Go', ...extra } }, { click: {} }])).toEqual({
          ok: false,
          error: 'step 0: find steps take text (and role, exact) only',
        });
      }
    });

    test('selector-only steps validate exactly as before', () => {
      expect(validateFlowSteps([{ find: { text: 'Go' } }, { click: {} }]).ok).toBe(true);
      expect(validateFlowSteps([{ click: { selector: '#a' } }]).ok).toBe(true);
      expect(validateFlowSteps([{ click: {} }])).toEqual({
        ok: false,
        error: 'step 0: click has no selector and no preceding find to supply an implicit target',
      });
    });
  });
});

describe('find by semantic key — dispatch validation', () => {
  const tab = { tab_id: 'tab_1' };
  const call = (name: string, args: Record<string, unknown>, deps = makeDeps()) =>
    handleBrowserTool(name, { ...tab, ...args }, deps, TEST_CALLER);
  const forwarded = (deps: BrowserToolDeps): Record<string, unknown> =>
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;
  const KEY = {
    role: 'button',
    name: 'Save',
    path: [
      { tag: 'body', index: 1 },
      { tag: 'button', index: 2 },
    ],
  };

  test('a valid key is forwarded alone, with or without path', async () => {
    const deps = makeDeps();
    await call('browser.find', { key: KEY }, deps);
    expect(forwarded(deps)).toEqual({ key: KEY });
    const bare = makeDeps();
    await call('browser.find', { key: { role: 'button', name: 'Save' } }, bare);
    expect(forwarded(bare)).toEqual({ key: { role: 'button', name: 'Save' } });
  });

  test('key rejects role and exact', async () => {
    for (const extra of [{ role: 'button' }, { exact: true }]) {
      const deps = makeDeps();
      await expect(call('browser.find', { key: KEY, ...extra }, deps)).rejects.toThrow(
        'browser.find: role and exact apply to text mode only',
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    }
  });

  test('key is exclusive with text and ref', async () => {
    for (const extra of [{ text: 'Save' }, { ref: 'k3x9ab:e3' }]) {
      const deps = makeDeps();
      await expect(call('browser.find', { key: KEY, ...extra }, deps)).rejects.toThrow(
        'browser.find needs exactly one of text, ref or key',
      );
      expect(deps.callBrowserTool).not.toHaveBeenCalled();
    }
  });

  test.each([
    ['not an object', 'button'],
    ['missing role', { name: 'Save' }],
    ['empty role', { role: '', name: 'Save' }],
    ['missing name', { role: 'button' }],
    ['a name over 200 chars', { role: 'button', name: 'x'.repeat(201) }],
    ['an empty path', { role: 'button', name: 'Save', path: [] }],
    [
      'a path of 9 steps',
      {
        role: 'button',
        name: 'Save',
        path: Array.from({ length: 9 }, () => ({ tag: 'div', index: 1 })),
      },
    ],
    ['a step without tag', { role: 'button', name: 'Save', path: [{ index: 1 }] }],
    ['a fractional index', { role: 'button', name: 'Save', path: [{ tag: 'div', index: 1.5 }] }],
    ['an unknown field', { role: 'button', name: 'Save', extra: 1 }],
  ])('a malformed key (%s) is rejected before the bridge', async (_label, key) => {
    const deps = makeDeps();
    await expect(call('browser.find', { key }, deps)).rejects.toThrow(/^browser\.find: key /);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('text mode and ref mode forward exactly what they did before', async () => {
    const byText = makeDeps();
    await call('browser.find', { text: 'Save', role: 'button' }, byText);
    expect(forwarded(byText)).toEqual({ text: 'Save', role: 'button', exact: false });
    const byRef = makeDeps();
    await call('browser.find', { ref: 'k3x9ab:e6' }, byRef);
    expect(forwarded(byRef)).toEqual({ ref: 'k3x9ab:e6' });
    await expect(call('browser.find', {})).rejects.toThrow('browser.find: text required');
  });

  test('the find schema declares key with role and name required', () => {
    const find = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.find')!;
    const props = (find.inputSchema as { properties: Record<string, Record<string, unknown>> })
      .properties;
    expect(props.key).toMatchObject({ type: 'object', required: ['role', 'name'] });
    expect(find.description).toContain('`key`');
  });
});

describe('browser.manual (server-only, never touches a tab)', () => {
  const STATUSES = [
    { id: 'claude', displayName: 'Claude Code', state: { kind: 'installed', version: '0.30.0' } },
    {
      id: 'opencode',
      displayName: 'OpenCode',
      state: { kind: 'installed-outdated', version: '0.29.0' },
    },
    { id: 'copilot', displayName: 'GitHub Copilot CLI', state: { kind: 'no-file' } },
  ] as const;

  function manualDeps(): BrowserToolDeps {
    return makeDeps({
      listTabs: vi.fn(() => {
        throw new Error('browser.manual must not list tabs');
      }),
      callBrowserTool: vi.fn(() => Promise.reject(new Error('browser.manual must not route'))),
      instructionsStatus: () => STATUSES.map((s) => ({ ...s, state: { ...s.state } })),
    });
  }

  async function manual(args: unknown, deps = manualDeps()): Promise<string> {
    const out = await handleBrowserTool('browser.manual', args, deps, TEST_CALLER);
    expect(typeof out).toBe('string');
    return out as string;
  }

  test('is a recognised browser tool with a definition and a doc', () => {
    expect(isBrowserTool('browser.manual')).toBe(true);
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.manual');
    expect(def?.doc?.purpose.length).toBeGreaterThan(0);
    expect(def?.inputSchema).toMatchObject({ additionalProperties: false });
  });

  test('the index carries the version, the block status per client, every tool and every topic', async () => {
    const { VERSION } = await import('../version.js');
    const { MAP_TOOL_DEFINITIONS } = await import('../map/tools.js');
    const { TOPIC_NAMES } = await import('../manual/topics.js');
    const deps = manualDeps();
    const index = await manual(undefined, deps);
    expect(index.split('\n')[0]).toBe(`browser-link ${VERSION}`);
    expect(index).toContain('Claude Code: installed v0.30.0');
    expect(index).toContain(
      `OpenCode: installed-outdated v0.29.0 → v${VERSION}: run browser-link instructions install`,
    );
    expect(index).toContain('GitHub Copilot CLI: no-file');
    for (const def of [...BROWSER_TOOL_DEFINITIONS, ...MAP_TOOL_DEFINITIONS]) {
      expect(index).toContain(`- ${def.name} — `);
    }
    for (const topic of TOPIC_NAMES) expect(index).toContain(`- ${topic} — `);
    expect(deps.listTabs).not.toHaveBeenCalled();
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
    // `{}` is the same as no arguments.
    expect(await manual({}, deps)).toBe(index);
  });

  test('{ tool } renders the doc plus one line per inputSchema property', async () => {
    const click = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.click')!;
    const out = await manual({ tool: 'browser.click' });
    expect(out).toContain('### browser.click');
    expect(out).toContain(click.doc!.purpose);
    expect(out).toContain('**Gotchas:**');
    expect(out).toContain('**Parameters:**');
    expect(out).toContain('- tab_id (string, required)');
    expect(out).toContain('- selector (string, optional): CSS selector.');
  });

  test('the index says a tool page holds its details and parameters', async () => {
    const index = await manual(undefined);
    expect(index).toContain(
      'Tools (`browser.manual({ tool })` for one, with its details and parameters):',
    );
  });

  test('{ tool } carries the full hand-written description under Details, after the doc', async () => {
    const click = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.click')!;
    const out = await manual({ tool: 'browser.click' });
    expect(out).toContain(`**Details:**\n${click.description}`);
    const details = out.indexOf('**Details:**');
    expect(out.indexOf(click.doc!.purpose)).toBeLessThan(details);
    expect(out.indexOf('**When to use:**')).toBeLessThan(details);
    expect(details).toBeLessThan(out.indexOf('**Parameters:**'));
  });

  test('{ tool } carries each parameter description in full', async () => {
    const click = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.click')!;
    const out = await manual({ tool: 'browser.click' });
    const props = click.inputSchema.properties as Record<string, { description?: string }>;
    for (const [name, p] of Object.entries(props)) {
      if (p.description) expect(out).toContain(`- ${name} (`);
      if (p.description) expect(out).toContain(`: ${p.description}`);
    }
    expect(out).toContain(
      '- selector (string, optional): CSS selector. Exactly one of selector or ref.',
    );
  });

  test('a tool page for a definition without doc carries its description and full parameters', async () => {
    const { renderToolPage } = await import('../manual/tool.js');
    const out = renderToolPage({
      name: 'browser.plain',
      description: 'A plain tool. It has no doc block.',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string', description: 'First sentence. Second sentence.' } },
        required: ['q'],
      },
    });
    expect(out).toContain('### browser.plain\n\nA plain tool. It has no doc block.');
    expect(out).toContain('- q (string, required): First sentence. Second sentence.');
  });

  test('{ tool } works for map tools too', async () => {
    const out = await manual({ tool: 'browser.map.recall' });
    expect(out).toContain('### browser.map.recall');
  });

  test('{ topic } returns that topic', async () => {
    const { renderTopic } = await import('../manual/topics.js');
    expect(await manual({ topic: 'downloads' })).toBe(renderTopic('downloads'));
  });

  test('an unknown tool fails listing the valid names', async () => {
    await expect(manual({ tool: 'browser.nope' })).rejects.toThrow(
      /Unknown tool "browser\.nope"[\s\S]*browser\.click[\s\S]*browser\.map\.recall/,
    );
  });

  test('an unknown topic fails listing the valid topics', async () => {
    await expect(manual({ topic: 'nope' })).rejects.toThrow(
      /Unknown topic "nope"[\s\S]*downloads, canvas/,
    );
  });

  test('tool and topic together fail naming both', async () => {
    await expect(manual({ tool: 'browser.click', topic: 'downloads' })).rejects.toThrow(
      /either `tool` or `topic`, not both/,
    );
  });

  test('works with no connected tab and no claim registry', async () => {
    const deps = makeDeps({ instructionsStatus: () => [] });
    const out = (await handleBrowserTool('browser.manual', {}, deps, TEST_CALLER)) as string;
    expect(out).toContain('browser.list_tabs');
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });
});

describe('list_tabs — extension version', () => {
  async function listWith(tabs: Array<Record<string, unknown>>, cdp: unknown[] = []) {
    const deps = makeDeps({
      listTabs: vi.fn(() => tabs as never),
      listCdpTabs: vi.fn(async () => cdp as never),
    });
    return (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as Array<
      Record<string, unknown>
    >;
  }

  test('passes extension_version through and flags extension_outdated only when it is lower', async () => {
    const { VERSION } = await import('../version.js');
    const [major, minor, patch] = VERSION.split('.').map(Number) as [number, number, number];
    const newer = `${major}.${minor}.${patch + 1}`;
    const tabs = await listWith([
      { tab_id: 'tab_1', url: 'http://a', title: 'A', extension_version: '0.0.1' },
      { tab_id: 'tab_2', url: 'http://b', title: 'B', extension_version: VERSION },
      { tab_id: 'tab_3', url: 'http://c', title: 'C', extension_version: newer },
      { tab_id: 'tab_4', url: 'http://d', title: 'D' },
      { tab_id: 'tab_5', url: 'http://e', title: 'E', extension_version: 'not-a-version' },
    ]);
    const byId = new Map(tabs.map((t) => [t.tab_id, t]));
    expect(byId.get('tab_1')!.extension_version).toBe('0.0.1');
    expect(byId.get('tab_1')!.extension_outdated).toBe(true);
    expect(byId.get('tab_2')!.extension_version).toBe(VERSION);
    expect(byId.get('tab_2')).not.toHaveProperty('extension_outdated');
    expect(byId.get('tab_3')).not.toHaveProperty('extension_outdated');
    expect(byId.get('tab_4')).not.toHaveProperty('extension_version');
    expect(byId.get('tab_4')).not.toHaveProperty('extension_outdated');
    expect(byId.get('tab_5')).not.toHaveProperty('extension_outdated');
  });

  test('a cdp tab carries neither field', async () => {
    const tabs = await listWith(
      [],
      [{ tab_id: 'cdp:ABC', url: 'http://x', title: 'X', transport: 'cdp' }],
    );
    expect(tabs[0]).not.toHaveProperty('extension_version');
    expect(tabs[0]).not.toHaveProperty('extension_outdated');
    expect(tabs[0]).not.toHaveProperty('extension_newer');
    expect(tabs[0]).not.toHaveProperty('version_note');
  });

  test('an extension NEWER than the server is flagged too, with a note naming what does not work', async () => {
    const { VERSION } = await import('../version.js');
    const [major, minor, patch] = VERSION.split('.').map(Number) as [number, number, number];
    const newer = `${major}.${minor}.${patch + 1}`;
    const tabs = await listWith([
      { tab_id: 'tab_1', url: 'http://a', title: 'A', extension_version: newer },
      { tab_id: 'tab_2', url: 'http://b', title: 'B', extension_version: VERSION },
    ]);
    const byId = new Map(tabs.map((t) => [t.tab_id, t]));
    expect(byId.get('tab_1')!.extension_newer).toBe(true);
    expect(byId.get('tab_1')).not.toHaveProperty('extension_outdated');
    expect(byId.get('tab_1')!.version_note).toBe(extensionSkewNote('newer', newer, VERSION));
    expect(byId.get('tab_2')).not.toHaveProperty('extension_newer');
    expect(byId.get('tab_2')).not.toHaveProperty('version_note');
  });

  test('an extension OLDER than the server keeps extension_outdated and gains the note', async () => {
    const { VERSION } = await import('../version.js');
    const tabs = await listWith([
      { tab_id: 'tab_1', url: 'http://a', title: 'A', extension_version: '0.0.1' },
    ]);
    expect(tabs[0]!.extension_outdated).toBe(true);
    expect(tabs[0]).not.toHaveProperty('extension_newer');
    expect(tabs[0]!.version_note).toBe(extensionSkewNote('older', '0.0.1', VERSION));
  });
});

describe('extensionSkewNote', () => {
  test('older extension: says to reload it and, across 1.1.0, what does not work', () => {
    expect(extensionSkewNote('older', '1.0.2', '1.1.0')).toBe(
      'extension 1.0.2 is older than server 1.1.0: ask the user to reload the extension in chrome://extensions. ' +
        'Until then what changed after 1.0.2 may be missing: the Admin window applies no change, ' +
        'snapshot and find answers are withheld while hide-password-values is on, ' +
        "and a selector-mode download can erase Chrome's copy before the server saved the file",
    );
    expect(extensionSkewNote('older', '1.1.0', '1.1.1')).toBe(
      'extension 1.1.0 is older than server 1.1.1: ask the user to reload the extension in chrome://extensions. ' +
        'Until then what changed after 1.1.0 may be missing',
    );
  });

  test('newer extension: says to restart the server and, across 1.1.0, what does not work', () => {
    expect(extensionSkewNote('newer', '1.1.0', '1.0.2')).toBe(
      'extension 1.1.0 is newer than server 1.0.2: ask the user to run browser-link stop and restart the agent, ' +
        'so the installed server starts (update it first if it is older than 1.1.0). ' +
        'Until then what changed after 1.0.2 may be missing: the Admin window shows the preview instead of applying a change, ' +
        'and a download the extension holds for the server expires and Chrome saves it as well (a second copy)',
    );
    expect(extensionSkewNote('newer', '1.1.2', '1.1.1')).toBe(
      'extension 1.1.2 is newer than server 1.1.1: ask the user to run browser-link stop and restart the agent, ' +
        'so the installed server starts (update it first if it is older than 1.1.2). ' +
        'Until then what changed after 1.1.1 may be missing',
    );
  });
});

describe('outdatedServerHint (S3b)', () => {
  test('installed newer than running: tells the agent what to ask the user', () => {
    expect(outdatedServerHint('0.40.0', '0.41.0')).toBe(
      'server running 0.40.0, installed 0.41.0: this server is outdated; ask the user to run browser-link stop and restart the agent, or to click "Repair connection" in the extension popup',
    );
  });

  test('no hint when running = installed, installed is older, or unknown', () => {
    expect(outdatedServerHint('0.41.0', '0.41.0')).toBeNull();
    expect(outdatedServerHint('0.41.0', '0.40.0')).toBeNull();
    expect(outdatedServerHint('0.41.0', null)).toBeNull();
  });

  test('list_tabs result is unchanged when running = installed', async () => {
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'http://x', title: 't' }]),
    });
    expect(outdatedServerHint(VERSION, VERSION)).toBeNull();
    expect(await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)).toEqual([
      { tab_id: 'tab_1', url: 'http://x', title: 't', claimed_by: null, claimed_by_me: false },
    ]);
  });
});

describe('handleBrowserTool — outcome learner and trail evidence (map-learning)', () => {
  const TAB = { tab_id: 'tab_1', url: 'https://app.example.com/settings?id=1', title: 'App' };

  test('recordOutcome and recordActivity both receive the resolved result', async () => {
    const recordActivity = vi.fn();
    const recordOutcome = vi.fn();
    const deps = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => ({ matched: false, reason: 'timeout' })),
      recordActivity,
      recordOutcome,
    });
    const args = { tab_id: 'tab_1', selector: '.toast', timeout_ms: 10 };
    const result = await handleBrowserTool('browser.wait_for', args, deps, TEST_CALLER);
    expect(result).toEqual({ matched: false, reason: 'timeout' });
    expect(recordOutcome).toHaveBeenCalledWith({
      tool: 'browser.wait_for',
      args,
      result: { matched: false, reason: 'timeout' },
      error: undefined,
      url: TAB.url,
      title: TAB.title,
    });
    // The trail row is built with the result and the caller's session id
    // (buildActivityRow classifies `matched: false` as `unmatched`).
    expect(recordActivity).toHaveBeenCalledTimes(1);
    expect(recordActivity.mock.calls[0]![0]).toMatchObject({
      tool: 'browser.wait_for',
      outcome: 'ok',
      flag: 'unmatched',
      agentId: TEST_CALLER.agent_id,
    });
  });

  test('a thrown call reaches the learner with its error', async () => {
    const recordOutcome = vi.fn();
    const error = new Error('Element not found: #save');
    const deps = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => {
        throw error;
      }),
      recordOutcome,
    });
    await expect(
      handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#save' }, deps, TEST_CALLER),
    ).rejects.toThrow('Element not found');
    expect(recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'browser.click', error, result: undefined }),
    );
  });

  test('an evaluate refused for a bad `as` never reaches the learner, but stays on the trail', async () => {
    const recordActivity = vi.fn();
    const recordOutcome = vi.fn();
    const call = vi.fn(async () => 1);
    const deps = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: call,
      recordActivity,
      recordOutcome,
    });
    await expect(
      handleBrowserTool(
        'browser.evaluate',
        { tab_id: 'tab_1', expression: '1', as: 'getTotal' },
        deps,
        TEST_CALLER,
      ),
    ).rejects.toThrow(/rule 4/);
    expect(call).not.toHaveBeenCalled();
    expect(recordOutcome).not.toHaveBeenCalled();
    expect(recordActivity).toHaveBeenCalledTimes(1);
  });

  test('the learner runs even when activity recording is off (no recordActivity)', async () => {
    const recordOutcome = vi.fn();
    const deps = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      recordOutcome,
    });
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#a' },
      deps,
      TEST_CALLER,
    );
    expect(recordOutcome).toHaveBeenCalledTimes(1);
  });

  test('a throwing learner never fails the tool, on success or on error', async () => {
    const recordOutcome = vi.fn(() => {
      throw new Error('map DB locked');
    });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      recordOutcome,
    });
    await expect(
      handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#a' }, ok, TEST_CALLER),
    ).resolves.toEqual({ ok: true });
    const failing = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => {
        throw new Error('Element not found: #a');
      }),
      recordOutcome,
    });
    await expect(
      handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#a' }, failing, TEST_CALLER),
    ).rejects.toThrow('Element not found: #a');
    warn.mockRestore();
  });
});

describe('browser.activity — records mode and summary mode', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-activity-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
  });

  afterEach(() => {
    closeActivityDb();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('records mode is unchanged: { records, latest_id, total, agents }', async () => {
    const result = (await handleBrowserTool(
      'browser.activity',
      {},
      makeDeps(),
      TEST_CALLER,
    )) as Record<string, unknown>;
    expect(Object.keys(result)).toEqual(['records', 'latest_id', 'total', 'agents']);
    expect(result.records).toEqual([]);
  });

  test('summary: true returns the friction report instead of records', async () => {
    const result = (await handleBrowserTool(
      'browser.activity',
      { summary: true },
      makeDeps(),
      TEST_CALLER,
    )) as Record<string, unknown>;
    expect(Object.keys(result)).toEqual(['summary']);
    expect(result.summary).toMatchObject({ records: 0, errors: 0 });
  });
});

describe('browser.activity — explicit filters are honoured or refused', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-activity-filters-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
  });

  afterEach(() => {
    closeActivityDb();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Two rows: an old one of session s1, a recent one of session s2. */
  function seed(): { old: number; recent: number } {
    const base = {
      tool: 'browser.click',
      tabId: 'tab_1',
      transport: 'extension' as const,
      url: 'https://example.com/',
      title: 'Example',
      agent: 'claude-code',
      agentPid: 1,
      selector: '#a',
      payload: null,
      outcome: 'ok' as const,
      error: null,
      durationMs: 1,
      flowId: null,
    };
    const old = recordActivityRow({ ...base, agentId: 's1' })!;
    const recent = recordActivityRow({ ...base, agentId: 's2' })!;
    getActivityDb()
      .prepare('UPDATE activity SET at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', old.id);
    return { old: old.id, recent: recent.id };
  }

  async function activity(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return (await handleBrowserTool('browser.activity', args, makeDeps(), TEST_CALLER)) as Record<
      string,
      unknown
    >;
  }

  const ids = (result: Record<string, unknown>): number[] =>
    (result.records as { id: number }[]).map((r) => r.id);

  test('records mode honours since', async () => {
    const { recent } = seed();
    expect(ids(await activity({ since: '2025-01-01T00:00:00Z' }))).toEqual([recent]);
  });

  test('records mode honours agent_id', async () => {
    const { old } = seed();
    expect(ids(await activity({ agent_id: 's1' }))).toEqual([old]);
  });

  test('records mode without since/agent_id is unchanged', async () => {
    const { old, recent } = seed();
    const result = await activity({});
    expect(Object.keys(result)).toEqual(['records', 'latest_id', 'total', 'agents']);
    expect(ids(result)).toEqual([recent, old]);
    expect(result.total).toBe(2);
  });

  test('summary: true refuses records-only filters, naming them', async () => {
    await expect(activity({ summary: true, agent: 'claude-code', limit: 5 })).rejects.toThrow(
      'summary: true does not accept: agent, limit',
    );
    await expect(
      activity({
        summary: true,
        tool: 'browser.click',
        tab_id: 'tab_1',
        outcome: 'error',
        include_payloads: false,
      }),
    ).rejects.toThrow('summary: true does not accept: tab_id, tool, outcome, include_payloads');
  });

  test('summary: true with only window filters still runs', async () => {
    seed();
    const result = await activity({ summary: true, since: '2025-01-01T00:00:00Z', agent_id: 's2' });
    expect(result.summary).toMatchObject({ records: 1 });
  });
});

describe('browser.network — headers option', () => {
  const entries = [
    {
      request_id: 'r1',
      url: 'https://x.test/api',
      method: 'GET',
      status: 200,
      mime_type: 'application/json',
      request_headers: { accept: '*/*' },
      response_headers: { 'content-type': 'application/json' },
      started_at: 1,
      finished_at: 2,
    },
    { request_id: 'r2', url: 'https://x.test/pending', method: 'POST', started_at: 3 },
  ];

  function networkDeps() {
    return makeDeps({ callBrowserTool: vi.fn(async () => structuredClone(entries)) });
  }

  test('default output is unchanged: headers included, extension params untouched', async () => {
    const deps = networkDeps();
    const out = await handleBrowserTool(
      'browser.network',
      { tab_id: 'tab_1', url_filter: 'x.test' },
      deps,
      TEST_CALLER,
    );
    expect(out).toEqual(entries);
    const calls = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][1]).toBe('network');
    expect(calls[0][2]).toEqual({ url_filter: 'x.test' });
  });

  test('headers: true is the same as the default', async () => {
    const out = await handleBrowserTool(
      'browser.network',
      { tab_id: 'tab_1', headers: true },
      networkDeps(),
      TEST_CALLER,
    );
    expect(out).toEqual(entries);
  });

  test('headers: false omits request and response headers from every entry', async () => {
    const out = (await handleBrowserTool(
      'browser.network',
      { tab_id: 'tab_1', headers: false },
      networkDeps(),
      TEST_CALLER,
    )) as Record<string, unknown>[];
    expect(out).toHaveLength(2);
    for (const entry of out) {
      expect(entry).not.toHaveProperty('request_headers');
      expect(entry).not.toHaveProperty('response_headers');
    }
    expect(out[0]).toEqual({
      request_id: 'r1',
      url: 'https://x.test/api',
      method: 'GET',
      status: 200,
      mime_type: 'application/json',
      started_at: 1,
      finished_at: 2,
    });
    expect(out[1]).toEqual(entries[1]);
  });

  test('a non-boolean headers value is refused before reaching the tab', async () => {
    const deps = networkDeps();
    await expect(
      handleBrowserTool('browser.network', { tab_id: 'tab_1', headers: 'no' }, deps, TEST_CALLER),
    ).rejects.toThrow('browser.network: headers must be a boolean');
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('the schema and doc document the option', () => {
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.network');
    const schema = def?.inputSchema as {
      properties: Record<string, { type?: string; description?: string }>;
    };
    expect(schema.properties.headers?.type).toBe('boolean');
    expect(schema.properties.headers?.description).toMatch(/default true/i);
  });
});

describe('browser.download — configurable size cap', () => {
  let dataDir: string;
  const okFetch = {
    state: 'complete',
    status: 200,
    mime: 'text/csv',
    content_disposition: null,
    final_url: 'https://x.test/r.csv',
    bytes: 3,
    data_b64: Buffer.from('a,b').toString('base64'),
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-download-cap-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
  });

  afterEach(() => {
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function fetchExpression(): Promise<string> {
    const callBrowserTool = vi.fn(async () => okFetch);
    await handleBrowserTool(
      'browser.download',
      { tab_id: 'tab_1', url: 'https://x.test/r.csv' },
      makeDeps({ callBrowserTool, saveDownload: () => '/dl/r.csv' }),
      TEST_CALLER,
    );
    return (callBrowserTool.mock.calls[0] as unknown as [string, string, { expression: string }])[2]
      .expression;
  }

  test('without a configured value the cap is the 25 MiB default', async () => {
    expect(await fetchExpression()).toContain(`const maxBytes = ${25 * 1024 * 1024};`);
  });

  test('downloads.max-mb from config.json is read on every call', async () => {
    saveConfig({ downloadsMaxMb: 50 });
    expect(await fetchExpression()).toContain(`const maxBytes = ${50 * 1024 * 1024};`);
    saveConfig({ downloadsMaxMb: 2 });
    expect(await fetchExpression()).toContain(`const maxBytes = ${2 * 1024 * 1024};`);
  });

  test('an out-of-range or malformed value in config.json falls back to the default', async () => {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ downloadsMaxMb: 100000 }));
    expect(await fetchExpression()).toContain(`const maxBytes = ${25 * 1024 * 1024};`);
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ downloadsMaxMb: '50' }));
    expect(await fetchExpression()).toContain(`const maxBytes = ${25 * 1024 * 1024};`);
  });

  test('the over-cap error names the active cap in MiB', async () => {
    saveConfig({ downloadsMaxMb: 7 });
    expect(await fetchExpression()).toContain('download exceeds the 7 MiB cap (7340032 bytes)');
  });

  describe('executable types and the Mark-of-the-Web', () => {
    const exeFetch = {
      ...okFetch,
      mime: 'application/octet-stream',
      final_url: 'https://x.test/setup.exe',
      page_url: 'https://x.test/downloads',
    };

    async function download(downloadMark?: BrowserToolDeps['downloadMark']) {
      const saveDownload = vi.fn((filename: string) => `/dl/${filename}`);
      const out = await handleBrowserTool(
        'browser.download',
        { tab_id: 'tab_1', url: 'https://x.test/setup.exe' },
        makeDeps({
          callBrowserTool: vi.fn(async () => exeFetch),
          saveDownload,
          ...(downloadMark ? { downloadMark } : {}),
        }),
        TEST_CALLER,
      );
      return { out, saveDownload };
    }

    test('without the setting an executable is refused and nothing is written', async () => {
      const { out, saveDownload } = await download();
      expect(saveDownload).not.toHaveBeenCalled();
      expect(out).toMatchObject({ ok: false, state: 'interrupted', path: null });
      expect((out as { error: string }).error).toMatch(
        /executable file type.*browser-link config set downloads\.allow-executables on/,
      );
    });

    test('downloads.allow-executables on in config.json lets it through, read per call', async () => {
      saveConfig({ allowExecutableDownloads: true });
      expect((await download()).out).toMatchObject({ ok: true, path: '/dl/setup.exe' });
      writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({ allowExecutableDownloads: 'yes' }),
      );
      expect((await download()).out).toMatchObject({ ok: false });
    });

    test('on win32 the saved file gets the Zone.Identifier stream with the page and download URLs', async () => {
      saveConfig({ allowExecutableDownloads: true });
      const write = vi.fn();
      const { out } = await download({ platform: 'win32', write });
      expect(write).toHaveBeenCalledWith(
        '/dl/setup.exe',
        '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://x.test/downloads\r\nHostUrl=https://x.test/setup.exe\r\n',
      );
      expect(out).toMatchObject({ ok: true, mark_of_the_web: 'written' });
    });
  });
});

describe('knowledge loop: start pack, action hints and page identity', () => {
  const TAB = {
    tab_id: 'tab_1',
    url: 'https://app.example.com/invoices/48213?x=1',
    title: 'Invoice',
  };
  const KNOWLEDGE = {
    app_key: 'my-app',
    path: '/invoices/:id',
    pitfalls: [
      { key: 'k', description: 'd', confidence: 'unverified', evidence: { saved_at: 't' } },
    ],
  } as const;
  const HINT = { confidence: 'fresh', ok_n: 3, fail_n: 0, last_reason: null } as const;

  describe('list_tabs', () => {
    test('without getKnowledge the tab reads exactly as before', async () => {
      const deps = makeDeps({ listTabs: vi.fn(() => [TAB]) });
      const tabs = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
      expect(tabs).toEqual([{ ...TAB, claimed_by: null, claimed_by_me: false }]);
    });

    test('a null start pack adds no field', async () => {
      const getKnowledge = vi.fn(() => null);
      const deps = makeDeps({ listTabs: vi.fn(() => [TAB]), getKnowledge });
      const tabs = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
      expect(tabs).toEqual([{ ...TAB, claimed_by: null, claimed_by_me: false }]);
      expect(getKnowledge).toHaveBeenCalledWith({
        origin: 'https://app.example.com',
        pathname: '/invoices/48213',
        build: null,
      });
    });

    test('attaches knowledge per tab, looked up with the tab build, on every call', async () => {
      const getKnowledge = vi.fn(() => KNOWLEDGE);
      const deps = makeDeps({
        listTabs: vi.fn(() => [{ ...TAB, build: '3f9a2b1c', view_sig: '00aa11bb' }]),
        getKnowledge: getKnowledge as unknown as BrowserToolDeps['getKnowledge'],
      });
      for (let i = 0; i < 2; i++) {
        const tabs = (await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER)) as {
          knowledge?: unknown;
          build?: string;
          view_sig?: string;
        }[];
        expect(tabs[0]).toMatchObject({
          build: '3f9a2b1c',
          view_sig: '00aa11bb',
          knowledge: KNOWLEDGE,
        });
      }
      expect(getKnowledge).toHaveBeenCalledTimes(2);
      expect(getKnowledge).toHaveBeenCalledWith(expect.objectContaining({ build: '3f9a2b1c' }));
    });

    test('a tab without a usable origin is never looked up', async () => {
      const getKnowledge = vi.fn(() => KNOWLEDGE);
      const deps = makeDeps({
        listTabs: vi.fn(() => [{ ...TAB, url: 'about:blank' }]),
        getKnowledge: getKnowledge as unknown as BrowserToolDeps['getKnowledge'],
      });
      const tabs = await handleBrowserTool('browser.list_tabs', {}, deps, TEST_CALLER);
      expect(tabs).toEqual([
        { ...TAB, url: 'about:blank', claimed_by: null, claimed_by_me: false },
      ]);
      expect(getKnowledge).not.toHaveBeenCalled();
    });
  });

  describe('navigate', () => {
    const NAV_RESULT = { url: 'https://app.example.com/invoices/7', title: 'Invoice 7' };

    test('without knowledge the result is byte-identical', async () => {
      const deps = makeDeps({
        listTabs: vi.fn(() => [TAB]),
        callBrowserTool: vi.fn(async () => NAV_RESULT),
        getKnowledge: vi.fn(() => null),
      });
      const out = await handleBrowserTool(
        'browser.navigate',
        { tab_id: 'tab_1', url: NAV_RESULT.url },
        deps,
        TEST_CALLER,
      );
      expect(JSON.stringify(out)).toBe(JSON.stringify(NAV_RESULT));
    });

    test('adds the start pack of where it landed', async () => {
      const getKnowledge = vi.fn(() => KNOWLEDGE);
      const deps = makeDeps({
        listTabs: vi.fn(() => [{ ...TAB, build: '3f9a2b1c' }]),
        callBrowserTool: vi.fn(async () => NAV_RESULT),
        getKnowledge: getKnowledge as unknown as BrowserToolDeps['getKnowledge'],
      });
      const out = await handleBrowserTool(
        'browser.navigate',
        { tab_id: 'tab_1', url: NAV_RESULT.url },
        deps,
        TEST_CALLER,
      );
      expect(out).toEqual({ ...NAV_RESULT, knowledge: KNOWLEDGE });
      expect(getKnowledge).toHaveBeenCalledWith({
        origin: 'https://app.example.com',
        pathname: '/invoices/7',
        build: '3f9a2b1c',
      });
    });
  });

  describe('action hints', () => {
    const RESULT = { ok: true, settle: { settled: true, mutation_count: 1 } };

    function depsWith(getActionHint: BrowserToolDeps['getActionHint']): BrowserToolDeps {
      return makeDeps({
        listTabs: vi.fn(() => [{ ...TAB, build: '3f9a2b1c' }]),
        callBrowserTool: vi.fn(async () => RESULT),
        getActionHint,
      });
    }

    test.each([
      ['browser.click', { selector: '#pay' }, 'click', 'selector', '#pay'],
      ['browser.type', { selector: '#q', text: 'secret' }, 'type', 'selector', '#q'],
      ['browser.press', { key: 'Enter', selector: '#q' }, 'press', 'selector', '#q'],
      [
        'browser.find',
        { key: { role: 'button', name: 'Pay', path: [{ tag: 'button', index: 1 }] } },
        'find',
        'key',
        JSON.stringify({ role: 'button', name: 'Pay', path: [{ tag: 'button', index: 1 }] }),
      ],
    ])('%s carries known for a target with evidence', async (tool, args, action, kind, target) => {
      const getActionHint = vi.fn(() => HINT);
      const out = await handleBrowserTool(
        tool,
        { tab_id: 'tab_1', ...args },
        depsWith(getActionHint as unknown as BrowserToolDeps['getActionHint']),
        TEST_CALLER,
      );
      expect(out).toEqual({ ...RESULT, known: HINT });
      expect(getActionHint).toHaveBeenCalledWith({
        origin: 'https://app.example.com',
        pathname: '/invoices/48213',
        build: '3f9a2b1c',
        target,
        target_kind: kind,
        action,
      });
      expect(JSON.stringify(getActionHint.mock.calls)).not.toContain('secret');
    });

    test('no hint, no field: the click result is byte-identical', async () => {
      const out = await handleBrowserTool(
        'browser.click',
        { tab_id: 'tab_1', selector: '#pay' },
        depsWith(vi.fn(() => null)),
        TEST_CALLER,
      );
      expect(JSON.stringify(out)).toBe(JSON.stringify(RESULT));
    });

    test.each([
      ['browser.click', { ref: 'abcdef:e1' }],
      ['browser.press', { key: 'Enter' }],
      ['browser.find', { text: 'Pay' }],
    ])('%s without a durable target never looks one up', async (tool, args) => {
      const getActionHint = vi.fn(() => HINT);
      const out = await handleBrowserTool(
        tool,
        { tab_id: 'tab_1', ...args },
        depsWith(getActionHint as unknown as BrowserToolDeps['getActionHint']),
        TEST_CALLER,
      );
      expect(out).toEqual(RESULT);
      expect(getActionHint).not.toHaveBeenCalled();
    });

    test('evaluate never carries known (readers are offered by the start pack)', async () => {
      const getActionHint = vi.fn(() => HINT);
      const deps = makeDeps({
        listTabs: vi.fn(() => [TAB]),
        callBrowserTool: vi.fn(async () => 'raw value'),
        getActionHint: getActionHint as unknown as BrowserToolDeps['getActionHint'],
      });
      const out = await handleBrowserTool(
        'browser.evaluate',
        { tab_id: 'tab_1', expression: 'document.title' },
        deps,
        TEST_CALLER,
      );
      expect(out).toBe('raw value');
      expect(getActionHint).not.toHaveBeenCalled();
    });
  });

  test('the learner receives the tab build and view signature', async () => {
    const recordOutcome = vi.fn();
    const deps = makeDeps({
      listTabs: vi.fn(() => [{ ...TAB, build: '3f9a2b1c', view_sig: '00aa11bb' }]),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      recordOutcome,
    });
    await handleBrowserTool(
      'browser.click',
      { tab_id: 'tab_1', selector: '#pay' },
      deps,
      TEST_CALLER,
    );
    expect(recordOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ build: '3f9a2b1c', viewSig: '00aa11bb' }),
    );
  });
});

describe('knowledge loop: wrap_up, read, feedback and the flow/evaluate shortcuts', () => {
  let dataDir: string;
  const ORIGIN = 'https://app.test';
  const TAB = { tab_id: 'tab_1', url: `${ORIGIN}/clients/42`, title: 'Clients' };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-knowledge-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
    resetSessions();
    clearTypedValues();
  });

  afterEach(() => {
    closeMapDb();
    closeActivityDb();
    resetSessions();
    clearTypedValues();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function deps(callBrowserTool: BrowserToolDeps['callBrowserTool']): BrowserToolDeps {
    return makeDeps({ listTabs: vi.fn(() => [TAB]), callBrowserTool });
  }

  function keptReader(expression: string, name: string, template: string | null = null): number {
    const db = getMapDb();
    const app = resolveLearnerApp(db, ORIGIN);
    const row = upsertReader(db, { appId: app.id, expression, ok: true })!;
    setReaderStatus(db, row.id, 'kept', name);
    setReaderTemplate(db, row.id, template);
    return row.id;
  }

  test('catalogue names: wrap_up, read and feedback are browser tools with definitions', () => {
    for (const name of ['browser.wrap_up', 'browser.read', 'browser.feedback']) {
      expect(isBrowserTool(name)).toBe(true);
      expect(BROWSER_TOOL_DEFINITIONS.some((d) => d.name === name)).toBe(true);
    }
    const feedback = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.feedback')!;
    const schema = feedback.inputSchema as { required: string[]; properties: object };
    expect(schema.required).toEqual(['tool', 'observed', 'expected']);
    expect(Object.keys(schema.properties).sort()).toEqual(['expected', 'observed', 'tool']);
  });

  test('wrap_up step 1 reports the tab app; step 2 keeps a reader and resets pending work', async () => {
    const db = getMapDb();
    const app = resolveLearnerApp(db, ORIGIN);
    const row = upsertReader(db, { appId: app.id, expression: 'document.title', ok: true })!;
    notePendingWork(TEST_CALLER.agent_id);
    const step1 = (await handleBrowserTool('browser.wrap_up', {}, deps(vi.fn()), TEST_CALLER)) as {
      step: number;
      apps: { origin: string; readers: { id: number }[] }[];
    };
    expect(step1.step).toBe(1);
    expect(step1.apps.map((a) => a.origin)).toEqual([ORIGIN]);
    expect(step1.apps[0].readers.map((r) => r.id)).toEqual([row.id]);

    const step2 = (await handleBrowserTool(
      'browser.wrap_up',
      { readers: { keep: [{ id: row.id, name: 'page-title' }] } },
      deps(vi.fn()),
      TEST_CALLER,
    )) as { step: number; applied: unknown[]; rejected: unknown[] };
    expect(step2).toEqual({
      step: 2,
      applied: [{ item: `reader #${row.id}`, action: 'kept', name: 'page-title' }],
      rejected: [],
    });
    expect(peekSession(TEST_CALLER.agent_id)?.pendingWrapUp).toBe(0);
  });

  test('wrap_up step 2 rejects by rule and stores feedback in the activity DB', async () => {
    const result = (await handleBrowserTool(
      'browser.wrap_up',
      {
        readers: { keep: [{ id: 999, name: 'get-total' }] },
        feedback: [{ tool: 'browser.find', observed: 'two shapes', expected: 'one shape' }],
      },
      deps(vi.fn()),
      TEST_CALLER,
    )) as { applied: { item: string }[]; rejected: { rule: number }[] };
    expect(result.rejected).toEqual([expect.objectContaining({ item: 'reader #999', rule: 1 })]);
    expect(result.applied).toEqual([{ item: 'feedback[0]', action: 'saved' }]);
    expect(listFeedback(getActivityDb())).toEqual([
      expect.objectContaining({ tool: 'browser.find', agentId: TEST_CALLER.agent_id }),
    ]);
  });

  test('wrap_up refuses a malformed body before writing anything', async () => {
    await expect(
      handleBrowserTool(
        'browser.wrap_up',
        { readers: { keep: 'all' } },
        deps(vi.fn()),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/readers\.keep must be an array/);
  });

  test('read by name runs the kept expression and counts the outcome', async () => {
    const id = keptReader('document.title', 'page-title');
    const call = vi.fn(async () => 'Clients');
    const value = await handleBrowserTool(
      'browser.read',
      { tab_id: 'tab_1', name: 'page-title' },
      deps(call),
      TEST_CALLER,
    );
    expect(value).toBe('Clients');
    expect(call).toHaveBeenCalledWith('tab_1', 'evaluate', { expression: 'document.title' });
    expect(getReader(getMapDb(), id)?.ok_n).toBe(2);
  });

  test('read by id fills the template placeholders, escaped for a string literal', async () => {
    const id = keptReader(
      `document.querySelector('[title="Alex Doe"]').textContent`,
      'client-cell',
      `document.querySelector('[title="<CLIENT>"]').textContent`,
    );
    const call = vi.fn(async () => '12');
    await handleBrowserTool(
      'browser.read',
      { tab_id: 'tab_1', id, values: { CLIENT: 'O"Brien' } },
      deps(call),
      TEST_CALLER,
    );
    expect(call).toHaveBeenCalledWith('tab_1', 'evaluate', {
      expression: `document.querySelector('[title="O\\"Brien"]').textContent`,
    });
  });

  test('read refuses a missing placeholder, an unknown name and a pending reader', async () => {
    keptReader(`q("Alex Doe")`, 'client-row', `q("<CLIENT>")`);
    const call = vi.fn();
    await expect(
      handleBrowserTool(
        'browser.read',
        { tab_id: 'tab_1', name: 'client-row' },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/missing value for <CLIENT>/);
    await expect(
      handleBrowserTool('browser.read', { tab_id: 'tab_1', name: 'nope' }, deps(call), TEST_CALLER),
    ).rejects.toThrow(/no kept reader "nope".*kept: client-row/);
    const db = getMapDb();
    const pending = upsertReader(db, {
      appId: resolveLearnerApp(db, ORIGIN).id,
      expression: 'location.href',
      ok: true,
    })!;
    await expect(
      handleBrowserTool(
        'browser.read',
        { tab_id: 'tab_1', id: pending.id },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/no kept reader #/);
    await expect(
      handleBrowserTool('browser.read', { tab_id: 'tab_1' }, deps(call), TEST_CALLER),
    ).rejects.toThrow(/exactly one of name, id or rows/);
    expect(call).not.toHaveBeenCalled();
  });

  test('read with rows runs the structural read on read_list: no evaluate, no reader, no claim', async () => {
    const answer = {
      total: 1,
      returned: 1,
      offset: 0,
      page_content: { rows: [{ name: 'Alpha' }] },
    };
    const call = vi.fn(async () => answer);
    const claims = new TabClaimRegistry();
    claims.ensureActionAllowed('tab_1', { ...TEST_CALLER, agent_id: 'someone-else' });
    const value = await handleBrowserTool(
      'browser.read',
      {
        tab_id: 'tab_1',
        rows: 'tbody tr',
        fields: { name: { selector: '.n' }, link: { selector: 'a', attr: 'href' } },
        max_rows: 5,
      },
      { ...deps(call), tabClaims: claims },
      TEST_CALLER,
    );
    expect(value).toEqual(answer);
    expect(call).toHaveBeenCalledWith(
      'tab_1',
      'read_list',
      {
        rows: 'tbody tr',
        fields: { name: { selector: '.n' }, link: { selector: 'a', attr: 'href' } },
        max_rows: 5,
      },
      15_000,
    );
    const readers = getMapDb().prepare('SELECT COUNT(*) AS n FROM js_readers').get() as {
      n: number;
    };
    expect(readers.n).toBe(0);
  });

  test('read with rows works on a tab with no web app, and a min_rows wait widens the call budget', async () => {
    const call = vi.fn(async () => ({
      total: 0,
      returned: 0,
      offset: 0,
      page_content: { rows: [] },
    }));
    await handleBrowserTool(
      'browser.read',
      { tab_id: 'tab_1', rows: 'li', min_rows: 1, timeout_ms: 20_000 },
      makeDeps({
        listTabs: vi.fn(() => [{ tab_id: 'tab_1', url: 'about:blank', title: '' }]),
        callBrowserTool: call,
      }),
      TEST_CALLER,
    );
    expect(call).toHaveBeenCalledWith(
      'tab_1',
      'read_list',
      { rows: 'li', min_rows: 1, timeout_ms: 20_000 },
      25_000,
    );
  });

  test.each([
    [{ rows: 'li', name: 'x' }, 'browser.read: pass exactly one of name, id or rows'],
    [{ rows: '' }, 'browser.read: rows must be a non-empty string of at most 500 characters'],
    [{ rows: 'li', values: { A: '1' } }, 'browser.read: values does not apply to rows'],
    [
      { rows: 'li', within_selector: '#a', within_ref: 'k3:e1' },
      'browser.read: pass at most one of within_selector or within_ref',
    ],
    [{ rows: 'li', within_ref: 'nope' }, 'browser.read: ref must be an element ref'],
    [
      {
        rows: 'li',
        fields: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`f${String(i)}`, {}])),
      },
      'browser.read: pass at most 12 fields',
    ],
    [{ rows: 'li', fields: { Bad: {} } }, 'browser.read: field name "Bad" must be'],
    [
      { rows: 'li', fields: { a: { attr: 'href', prop: 'text' } } },
      'browser.read: field "a": attr and prop are exclusive',
    ],
    [
      { rows: 'li', fields: { a: { prop: 'count' } } },
      'browser.read: field "a": count needs a selector',
    ],
    [
      { rows: 'li', fields: { a: { prop: 'html' } } },
      'browser.read: field "a": prop must be one of',
    ],
    [
      { rows: 'li', fields: { a: { xpath: '//a' } } },
      'browser.read: field "a": unknown key "xpath"',
    ],
    [{ rows: 'li', max_rows: 501 }, 'browser.read: max_rows must be an integer from 0 to 500'],
    [{ rows: 'li', max_chars: 0 }, 'browser.read: max_chars must be an integer from 1 to 2000'],
    [
      { rows: 'li', max_bytes: 100 },
      'browser.read: max_bytes must be an integer from 256 to 65536',
    ],
    [{ rows: 'li', offset: -1 }, 'browser.read: offset must be a non-negative integer'],
    [{ rows: 'li', min_rows: 1.5 }, 'browser.read: min_rows must be a non-negative integer'],
    [
      { rows: 'li', timeout_ms: 30_001 },
      'browser.read: timeout_ms must be an integer from 0 to 30000',
    ],
    [{ rows: 'li', visible_only: 'yes' }, 'browser.read: visible_only must be a boolean'],
  ])('read with rows refuses %j before anything runs', async (args, message) => {
    const call = vi.fn();
    const error: unknown = await handleBrowserTool(
      'browser.read',
      { tab_id: 'tab_1', ...args },
      deps(call),
      TEST_CALLER,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.startsWith(message)).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  test('a failing read counts a failure on the reader', async () => {
    const id = keptReader('document.title', 'page-title');
    const call = vi.fn(async () => {
      throw new Error('ReferenceError');
    });
    await expect(
      handleBrowserTool(
        'browser.read',
        { tab_id: 'tab_1', name: 'page-title' },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/ReferenceError/);
    expect(getReader(getMapDb(), id)?.fail_n).toBe(1);
  });

  test('flow by name runs the saved steps with values filled and counts the use', async () => {
    saveFlow({
      origin: ORIGIN,
      app_key: resolveLearnerApp(getMapDb(), ORIGIN).app_key,
      name: 'search',
      steps: [{ type: { selector: '#q', text: '<QUERY>' } }, { press: { key: 'Enter' } }],
    });
    const call = vi.fn(async () => ({ ok: true, steps_completed: 2, results: [] }));
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', name: 'search', values: { QUERY: 'lamp' } },
      deps(call),
      TEST_CALLER,
    );
    const sent = (call.mock.calls[0] as unknown[])[2] as { steps: unknown[] };
    expect(sent.steps[0]).toEqual({ type: { selector: '#q', text: 'lamp' } });
    const flows = listFlows(resolveLearnerApp(getMapDb(), ORIGIN).id);
    expect(flows[0].use_count).toBe(1);
    const session = peekSession(TEST_CALLER.agent_id)!;
    expect(session.flows[0]).toMatchObject({
      saved_name: 'search',
      ok: true,
      steps: [{ type: { selector: '#q', text: '<QUERY>' } }, { press: { key: 'Enter' } }],
    });
  });

  test('flow by name refuses a missing value or an unknown flow before anything runs', async () => {
    saveFlow({
      origin: ORIGIN,
      app_key: resolveLearnerApp(getMapDb(), ORIGIN).app_key,
      name: 'search',
      steps: [{ type: { selector: '#q', text: '<QUERY>' } }],
    });
    const call = vi.fn();
    await expect(
      handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', name: 'search' },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/missing value for <QUERY>/);
    await expect(
      handleBrowserTool(
        'browser.flow',
        { tab_id: 'tab_1', name: 'other' },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/no saved flow "other".*saved: search/);
    expect(call).not.toHaveBeenCalled();
  });

  test('an inline flow with name and values is recorded as a named template candidate', async () => {
    const call = vi.fn(async () => ({ ok: true, steps_completed: 1, results: [] }));
    await handleBrowserTool(
      'browser.flow',
      {
        tab_id: 'tab_1',
        name: 'search-box',
        steps: [{ type: { selector: '#q', text: '<QUERY>' } }],
        values: { QUERY: 'lamp' },
      },
      deps(call),
      TEST_CALLER,
    );
    const sent = (call.mock.calls[0] as unknown[])[2] as { steps: unknown[] };
    expect(sent.steps).toEqual([{ type: { selector: '#q', text: 'lamp' } }]);
    expect(peekSession(TEST_CALLER.agent_id)?.flows[0]).toMatchObject({
      name: 'search-box',
      origin: ORIGIN,
      steps: [{ type: { selector: '#q', text: '<QUERY>' } }],
    });
    // Nothing is saved before wrap_up.
    expect(listFlows(resolveLearnerApp(getMapDb(), ORIGIN).id)).toEqual([]);
  });

  test('an inline flow without values runs its steps untouched', async () => {
    const call = vi.fn(async () => ({ ok: true, steps_completed: 1, results: [] }));
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ type: { selector: '#q', text: '<keep me>' } }] },
      deps(call),
      TEST_CALLER,
    );
    const sent = (call.mock.calls[0] as unknown[])[2] as { steps: unknown[] };
    expect(sent.steps).toEqual([{ type: { selector: '#q', text: '<keep me>' } }]);
  });

  test('evaluate as: a bad name is refused before running; a good one is not forwarded', async () => {
    const call = vi.fn(async () => 1);
    await expect(
      handleBrowserTool(
        'browser.evaluate',
        { tab_id: 'tab_1', expression: '1', as: 'getTotal' },
        deps(call),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/rule 4/);
    expect(call).not.toHaveBeenCalled();
    await handleBrowserTool(
      'browser.evaluate',
      { tab_id: 'tab_1', expression: '1', as: 'invoice-total' },
      deps(call),
      TEST_CALLER,
    );
    expect(call).toHaveBeenCalledWith('tab_1', 'evaluate', { expression: '1' });
  });

  test('feedback is stored locally with the session app; typed values are refused', async () => {
    const result = await handleBrowserTool(
      'browser.feedback',
      { tool: 'browser.find', observed: 'matched twice', expected: 'one match' },
      deps(vi.fn()),
      TEST_CALLER,
    );
    expect(result).toEqual({ id: expect.any(Number), stored: 'local' });
    expect(listFeedback(getActivityDb())[0]).toMatchObject({
      tool: 'browser.find',
      observed: 'matched twice',
      agentId: TEST_CALLER.agent_id,
    });
    rememberTypedValue('acme corp');
    await expect(
      handleBrowserTool(
        'browser.feedback',
        { tool: 'browser.find', observed: 'acme corp twice', expected: 'one' },
        deps(vi.fn()),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/rule 7/);
    await expect(
      handleBrowserTool(
        'browser.feedback',
        { tool: 'browser.find', observed: '', expected: 'one' },
        deps(vi.fn()),
        TEST_CALLER,
      ),
    ).rejects.toThrow(/observed must be a non-empty string/);
  });

  // Step 0 of the map learning loop design: one structural trail row per
  // wrap_up call, carrying the step number and, for step 2, the count of
  // applied items and the rejected items counted by curation rule id.
  // Never names, selectors, expressions, values, app names or URLs.
  describe('wrap_up trail row (learning loop, step 0)', () => {
    function trailDeps(): BrowserToolDeps {
      return makeDeps({
        listTabs: vi.fn(() => [TAB]),
        callBrowserTool: vi.fn(),
        recordActivity: (row) => {
          recordActivityRow(row);
        },
      });
    }

    function wrapUpRows(): Record<string, unknown>[] {
      return getActivityDb()
        .prepare(`SELECT * FROM activity WHERE tool = 'browser.wrap_up' ORDER BY id`)
        .all() as Record<string, unknown>[];
    }

    test('a step 1 call stores step 1 and no decision counts', async () => {
      const db = getMapDb();
      const app = resolveLearnerApp(db, ORIGIN);
      upsertReader(db, { appId: app.id, expression: 'document.title', ok: true });
      await handleBrowserTool('browser.wrap_up', {}, trailDeps(), TEST_CALLER);
      const rows = wrapUpRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: 'ok',
        wrap_up_step: 1,
        wrap_up_applied: null,
        wrap_up_rejected: null,
      });
    });

    test('a step 2 call stores the applied count and the rejected count per rule id', async () => {
      const db = getMapDb();
      const app = resolveLearnerApp(db, ORIGIN);
      const good = upsertReader(db, { appId: app.id, expression: 'document.title', ok: true })!;
      const badName = upsertReader(db, {
        appId: app.id,
        expression: 'document.links.length',
        ok: true,
      })!;
      await handleBrowserTool(
        'browser.wrap_up',
        {
          readers: {
            keep: [
              { id: good.id, name: 'page-title' }, // applied
              { id: 999, name: 'missing-one' }, // rule 1
              { id: 998, name: 'missing-two' }, // rule 1
              { id: badName.id, name: 'Link Count' }, // rule 4
            ],
          },
          feedback: [{ tool: 'browser.find', observed: 'two shapes', expected: 'one shape' }],
        },
        trailDeps(),
        TEST_CALLER,
      );
      const rows = wrapUpRows();
      expect(rows).toHaveLength(1);
      // Applied: the kept reader and the saved feedback entry.
      expect(rows[0]).toMatchObject({ outcome: 'ok', wrap_up_step: 2, wrap_up_applied: 2 });
      // Rejected by rule id, as a closed map of integer rule ids to counts.
      expect(JSON.parse(String(rows[0].wrap_up_rejected))).toEqual({ '1': 2, '4': 1 });
    });

    test('a step 2 call with nothing rejected stores an empty rejection map, not null', async () => {
      const db = getMapDb();
      const app = resolveLearnerApp(db, ORIGIN);
      const good = upsertReader(db, { appId: app.id, expression: 'document.title', ok: true })!;
      await handleBrowserTool(
        'browser.wrap_up',
        { readers: { keep: [{ id: good.id, name: 'page-title' }] } },
        trailDeps(),
        TEST_CALLER,
      );
      const [row] = wrapUpRows();
      expect(row).toMatchObject({ wrap_up_step: 2, wrap_up_applied: 1 });
      expect(JSON.parse(String(row.wrap_up_rejected))).toEqual({});
    });

    test('no free text from the call reaches the stored row', async () => {
      const db = getMapDb();
      const app = resolveLearnerApp(db, ORIGIN);
      const reader = upsertReader(db, {
        appId: app.id,
        expression: 'document.querySelector("#acct-9931 .balance").textContent',
        ok: true,
      })!;
      await handleBrowserTool(
        'browser.wrap_up',
        {
          readers: {
            keep: [
              { id: reader.id, name: 'customer-balance-total' },
              { id: 4242, name: 'Zorblax Ledger Name' },
            ],
          },
          pitfalls: { confirm: ['o987654'] },
          feedback: [
            {
              tool: 'browser.find',
              observed: 'QUUXOBSERVED text from the agent',
              expected: 'QUUXEXPECTED text from the agent',
            },
          ],
        },
        trailDeps(),
        TEST_CALLER,
      );
      const [row] = wrapUpRows();
      // The structural fields are there...
      expect(row).toMatchObject({ wrap_up_step: 2, url: null, title: null, selector: null });
      expect(row.payload).toBeNull();
      // ...and nothing the agent wrote is, in any column.
      const stored = JSON.stringify(row);
      for (const text of [
        'customer-balance-total',
        'Zorblax',
        '#acct-9931',
        'balance',
        'textContent',
        'o987654',
        'QUUXOBSERVED',
        'QUUXEXPECTED',
        'app.test',
        'reader #',
      ]) {
        expect(stored).not.toContain(text);
      }
      // Rejections are keyed by rule id only, with integer counts.
      const rejected = JSON.parse(String(row.wrap_up_rejected)) as Record<string, unknown>;
      expect(Object.keys(rejected).length).toBeGreaterThan(0);
      for (const [rule, n] of Object.entries(rejected)) {
        expect(rule).toMatch(/^[1-8]$/);
        expect(Number.isInteger(n)).toBe(true);
      }
    });

    test('a refused call stores no structural fields', async () => {
      await expect(
        handleBrowserTool(
          'browser.wrap_up',
          { readers: { keep: 'all' } },
          trailDeps(),
          TEST_CALLER,
        ),
      ).rejects.toThrow(/readers\.keep must be an array/);
      const rows = wrapUpRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: 'error',
        wrap_up_step: null,
        wrap_up_applied: null,
        wrap_up_rejected: null,
      });
    });
  });
});

describe('password values: the hide-password-values setting', () => {
  const NOTE = { values_hidden: 'note from the page' };
  const KEY = { role: 'button', name: 'Save' };

  /** The tool calls whose answer can carry a password value, with the wire
   * tool and the params each sends with the setting off. */
  const CALLS = [
    ['browser.snapshot', { tab_id: 'tab_1' }, 'snapshot'],
    ['browser.find', { tab_id: 'tab_1', text: 'Password' }, 'find'],
    ['browser.find', { tab_id: 'tab_1', ref: 'k3x9ab:e7' }, 'find'],
    ['browser.find', { tab_id: 'tab_1', key: KEY }, 'find'],
    ['browser.flow', { tab_id: 'tab_1', steps: [{ find: { text: 'Password' } }] }, 'flow'],
    [
      'browser.read',
      { tab_id: 'tab_1', rows: 'form', fields: { pw: { selector: '#pw', attr: 'value' } } },
      'read_list',
    ],
  ] as const;

  function sentParams(deps: BrowserToolDeps): Record<string, unknown> {
    const call = (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    return call[2] as Record<string, unknown>;
  }

  test.each(CALLS)(
    '%s with the setting off: nothing is asked of the page, the answer is returned untouched',
    async (tool, args, wire) => {
      for (const hidePasswordValues of [undefined, () => false]) {
        const answer = { interactive: [{ value: 'hunter2' }] };
        const deps = makeDeps({
          callBrowserTool: vi.fn(async () => answer),
          ...(hidePasswordValues ? { hidePasswordValues } : {}),
        });
        const result = await handleBrowserTool(tool, args, deps, TEST_CALLER);
        expect((deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toBe(wire);
        expect('hide_password_values' in sentParams(deps)).toBe(false);
        expect(JSON.stringify(result)).toContain('hunter2');
      }
    },
  );

  test.each(CALLS)(
    '%s with the setting on: the page is asked to hide, and its answer is returned',
    async (tool, args) => {
      const deps = makeDeps({
        callBrowserTool: vi.fn(async () => ({ matched: false, reason: 'not-found', ...NOTE })),
        hidePasswordValues: () => true,
      });
      const result = await handleBrowserTool(tool, args, deps, TEST_CALLER);
      expect(sentParams(deps).hide_password_values).toBe(true);
      expect(result).toMatchObject(NOTE);
    },
  );

  test.each(CALLS)(
    '%s with the setting on: an answer that did not hide (an older extension) is withheld',
    async (tool, args) => {
      const deps = makeDeps({
        callBrowserTool: vi.fn(async () => ({ interactive: [{ value: 'hunter2' }] })),
        hidePasswordValues: () => true,
      });
      const error: unknown = await handleBrowserTool(tool, args, deps, TEST_CALLER).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(`${tool}: the user's setting hide-password-values is on`);
      expect(message).toContain('the answer was withheld');
      expect(message).not.toContain('hunter2');
      expect(message.includes('(the flow itself ran)')).toBe(tool === 'browser.flow');
    },
  );

  test('the setting is read on every call, so a change applies to the next one without a restart', async () => {
    let on = false;
    const deps = makeDeps({
      callBrowserTool: vi.fn(async () => ({ interactive: [], ...NOTE })),
      hidePasswordValues: () => on,
    });
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect('hide_password_values' in sentParams(deps)).toBe(false);
    on = true;
    await handleBrowserTool('browser.snapshot', { tab_id: 'tab_1' }, deps, TEST_CALLER);
    expect(sentParams(deps).hide_password_values).toBe(true);
  });
});

/* Follow-up: one cdp discovery per call phase. A lookup before the tool
 * runs (read, flow by name) and the lookups after it (known hint, navigate
 * fallback, trail, learner, session origin) share one memo; it is dropped
 * once the tool ran on a `cdp:` tab, unless the tool cannot change the page,
 * so the trail never records a stale url. Counted through `handleToolCall`,
 * the full path of a real call. */
describe('cdp: tab discovery is shared by every consumer of one call', () => {
  let dataDir: string;
  const ORIGIN = 'https://app.test';
  const START = `${ORIGIN}/clients/42`;
  const HINT = { confidence: 'fresh', ok_n: 3, fail_n: 0, last_reason: null } as const;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-cdp-memo-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
    resetSessions();
    clearTypedValues();
    const db = getMapDb();
    const app = resolveLearnerApp(db, ORIGIN);
    const row = upsertReader(db, { appId: app.id, expression: 'document.title', ok: true })!;
    setReaderStatus(db, row.id, 'kept', 'page-title');
    saveFlow({
      origin: ORIGIN,
      app_key: app.app_key,
      name: 'search',
      steps: [{ click: { selector: '#go' } }],
    });
  });

  afterEach(() => {
    closeMapDb();
    closeActivityDb();
    resetSessions();
    clearTypedValues();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Every tab-details consumer wired; `discover` counts cdp discoveries. The
   * tab's url is live: `moveTo` changes it, as a navigating call would. */
  function world(tabId: string, answer: unknown) {
    const isCdp = tabId.startsWith('cdp:');
    let url = START;
    const tab = (): TabSnapshotLike => ({
      tab_id: tabId,
      url,
      title: 'Clients',
      ...(isCdp ? { transport: 'cdp' as const } : {}),
    });
    const discover = vi.fn(async () => (isCdp ? [tab()] : []));
    const call = vi.fn(async (...args: unknown[]) => {
      const params = args[2] as { url?: string } | undefined;
      if (args[1] === 'navigate' && params?.url) url = params.url;
      if (args[1] === 'flow') url = `${ORIGIN}/results`;
      return answer;
    });
    const recordActivity = vi.fn();
    const deps = makeDeps({
      listTabs: vi.fn(() => (isCdp ? [] : [tab()])),
      listCdpTabs: discover,
      cdpGate: () => ({ ok: true as const }),
      callBrowserTool: call as BrowserToolDeps['callBrowserTool'],
      callCdpTool: call as BrowserToolDeps['callCdpTool'],
      getActionHint: vi.fn(() => HINT) as unknown as BrowserToolDeps['getActionHint'],
      getKnowledge: vi.fn(() => null),
      recordActivity,
      recordOutcome: vi.fn(),
    });
    return { deps, discover, recordActivity };
  }
  type TabSnapshotLike = { tab_id: string; url: string; title: string; transport?: 'cdp' };

  async function run(deps: BrowserToolDeps, name: string, args: Record<string, unknown>) {
    return handleToolCall(
      { name, arguments: args, caller: TEST_CALLER },
      { browserTools: deps, disabledTools: () => [] },
    );
  }

  const CALLS = [
    ['browser.click', { selector: '#pay' }, { ok: true }, 1],
    ['browser.read', { name: 'page-title' }, 'Clients', 1],
    ['browser.navigate', { url: `${ORIGIN}/clients/7` }, { ok: true }, 1],
    ['browser.flow', { name: 'search' }, { ok: true, steps_completed: 1, results: [] }, 2],
  ] as const;

  test.each(CALLS)(
    '%s on a cdp: tab runs discovery once per phase',
    async (name, args, answer, expected) => {
      const { deps, discover } = world('cdp:T1', answer);
      const res = await run(deps, name, { tab_id: 'cdp:T1', ...args });
      expect(res.isError).toBeFalsy();
      expect(discover).toHaveBeenCalledTimes(expected);
    },
  );

  test.each(CALLS)(
    '%s on an extension tab never runs cdp discovery',
    async (name, args, answer) => {
      const { deps, discover } = world('tab_1', answer);
      const res = await run(deps, name, { tab_id: 'tab_1', ...args });
      expect(res.isError).toBeFalsy();
      expect(discover).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['foreground', {}],
    ['detached', { detach: true }],
  ])('the trail row of a %s browser.flow carries the flow id it returned', async (_, extra) => {
    const { deps, recordActivity } = world('tab_1', { ok: true, steps_completed: 1, results: [] });
    const res = await run(deps, 'browser.flow', { tab_id: 'tab_1', name: 'search', ...extra });
    expect(res.isError).toBeFalsy();
    const returned = JSON.parse((res.content[0] as { text: string }).text) as { flow_id: string };
    expect(returned.flow_id).toMatch(/^flow_/);
    expect(recordActivity.mock.calls[0]![0]).toMatchObject({ flowId: returned.flow_id });
  });

  test('a non-flow call keeps a null flow id on its trail row', async () => {
    const { deps, recordActivity } = world('tab_1', { ok: true });
    await run(deps, 'browser.click', { tab_id: 'tab_1', selector: '#pay' });
    expect(recordActivity.mock.calls[0]![0]).toMatchObject({ flowId: null });
  });

  test.each([
    ['extension', 'tab_1'],
    ['cdp', 'cdp:T1'],
  ])('the trail of a %s tab records where a navigating call left it', async (_, tabId) => {
    const flow = world(tabId, { ok: true, steps_completed: 1, results: [] });
    await run(flow.deps, 'browser.flow', { tab_id: tabId, name: 'search' });
    expect(flow.recordActivity.mock.calls[0]![0]).toMatchObject({ url: `${ORIGIN}/results` });
    const nav = world(tabId, { ok: true });
    await run(nav.deps, 'browser.navigate', { tab_id: tabId, url: `${ORIGIN}/clients/7` });
    expect(nav.recordActivity.mock.calls[0]![0]).toMatchObject({ url: `${ORIGIN}/clients/7` });
  });

  test.each([
    ['fails', () => Promise.reject(new Error('ECONNREFUSED'))],
    ['times out (discovery answers [])', () => Promise.resolve([])],
  ])(
    'when discovery %s after the call, the call succeeds once and the row has no page',
    async (_, failing) => {
      const { deps, recordActivity } = world('cdp:T1', { ok: true });
      const discover = vi.fn(failing);
      const res = await run({ ...deps, listCdpTabs: discover }, 'browser.click', {
        tab_id: 'cdp:T1',
        selector: '#pay',
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({ ok: true });
      expect(discover).toHaveBeenCalledTimes(1);
      expect(recordActivity.mock.calls[0]![0]).toMatchObject({ url: null, title: null });
    },
  );
});

/* A tab reached through cdp-direct behaves like an
 * extension tab for read by name, saved flows by name, map hints and the
 * trail fields. Every test runs on both transports and asserts the same
 * observable result. */
describe('cdp: tabs behave like extension tabs', () => {
  let dataDir: string;
  const ORIGIN = 'https://app.test';
  const URL_ = `${ORIGIN}/clients/42`;
  const EXT_TAB = { tab_id: 'tab_1', url: URL_, title: 'Clients' };
  const CDP_TAB = { tab_id: 'cdp:T1', url: URL_, title: 'Clients', transport: 'cdp' as const };
  const TABS = [
    ['extension', EXT_TAB],
    ['cdp', CDP_TAB],
  ] as const;
  const HINT = { confidence: 'fresh', ok_n: 3, fail_n: 0, last_reason: null } as const;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-cdp-tabs-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
    resetSessions();
    clearTypedValues();
  });

  afterEach(() => {
    closeMapDb();
    closeActivityDb();
    resetSessions();
    clearTypedValues();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Deps where `tab` is the only tab, on its own transport, and one fake
   * call answers for both transports. */
  function depsFor(
    tab: typeof EXT_TAB | typeof CDP_TAB,
    call: (...args: unknown[]) => Promise<unknown>,
    overrides: Partial<BrowserToolDeps> = {},
  ): BrowserToolDeps {
    const isCdp = tab.tab_id.startsWith('cdp:');
    return makeDeps({
      listTabs: vi.fn(() => (isCdp ? [] : [tab])),
      listCdpTabs: vi.fn(async () => (isCdp ? [tab] : [])),
      cdpGate: () => ({ ok: true as const }),
      callBrowserTool: call as BrowserToolDeps['callBrowserTool'],
      callCdpTool: call as BrowserToolDeps['callCdpTool'],
      ...overrides,
    });
  }

  function keptReader(expression: string, name: string): number {
    const db = getMapDb();
    const app = resolveLearnerApp(db, ORIGIN);
    const row = upsertReader(db, { appId: app.id, expression, ok: true })!;
    setReaderStatus(db, row.id, 'kept', name);
    return row.id;
  }

  test.each(TABS)('read by name runs the kept reader on the %s tab', async (_, tab) => {
    const id = keptReader('document.title', 'page-title');
    const call = vi.fn(async () => 'Clients');
    const value = await handleBrowserTool(
      'browser.read',
      { tab_id: tab.tab_id, name: 'page-title' },
      depsFor(tab, call),
      TEST_CALLER,
    );
    expect(value).toBe('Clients');
    expect(call).toHaveBeenCalledWith(tab.tab_id, 'evaluate', { expression: 'document.title' });
    expect(getReader(getMapDb(), id)?.ok_n).toBe(2);
  });

  test.each(TABS)('a saved flow by name runs on the %s tab', async (_, tab) => {
    saveFlow({
      origin: ORIGIN,
      app_key: resolveLearnerApp(getMapDb(), ORIGIN).app_key,
      name: 'search',
      steps: [{ type: { selector: '#q', text: '<QUERY>' } }],
    });
    const call = vi.fn(async () => ({ ok: true, steps_completed: 1, results: [] }));
    await handleBrowserTool(
      'browser.flow',
      { tab_id: tab.tab_id, name: 'search', values: { QUERY: 'lamp' } },
      depsFor(tab, call),
      TEST_CALLER,
    );
    const sent = (call.mock.calls[0] as unknown[])[2] as { steps: unknown[] };
    expect(sent.steps).toEqual([{ type: { selector: '#q', text: 'lamp' } }]);
    expect(listFlows(resolveLearnerApp(getMapDb(), ORIGIN).id)[0].use_count).toBe(1);
    expect(peekSession(TEST_CALLER.agent_id)?.flows[0]).toMatchObject({
      saved_name: 'search',
      origin: ORIGIN,
    });
  });

  test.each(TABS)('a click with evidence carries known on the %s tab', async (_, tab) => {
    const RESULT = { ok: true, settle: { settled: true, mutation_count: 1 } };
    const getActionHint = vi.fn(() => HINT);
    const out = await handleBrowserTool(
      'browser.click',
      { tab_id: tab.tab_id, selector: '#pay' },
      depsFor(
        tab,
        vi.fn(async () => RESULT),
        {
          getActionHint: getActionHint as unknown as BrowserToolDeps['getActionHint'],
        },
      ),
      TEST_CALLER,
    );
    expect(out).toEqual({ ...RESULT, known: HINT });
    expect(getActionHint).toHaveBeenCalledWith({
      origin: ORIGIN,
      pathname: '/clients/42',
      build: null,
      target: '#pay',
      target_kind: 'selector',
      action: 'click',
    });
  });

  test.each(TABS)(
    'navigate falls back to the tab url for the start pack on the %s tab',
    async (_, tab) => {
      const KNOWLEDGE = { app_key: 'my-app', path: '/clients/:id', pitfalls: [] };
      const getKnowledge = vi.fn(() => KNOWLEDGE);
      const out = await handleBrowserTool(
        'browser.navigate',
        { tab_id: tab.tab_id, url: URL_ },
        depsFor(
          tab,
          vi.fn(async () => ({ ok: true })),
          {
            getKnowledge: getKnowledge as unknown as BrowserToolDeps['getKnowledge'],
          },
        ),
        TEST_CALLER,
      );
      expect(out).toEqual({ ok: true, knowledge: KNOWLEDGE });
      expect(getKnowledge).toHaveBeenCalledWith({
        origin: ORIGIN,
        pathname: '/clients/42',
        build: null,
      });
    },
  );

  test.each(TABS)('list_tabs attaches the map hint to the %s tab', async (_, tab) => {
    const MAP = { app_key: 'my-app', selectors: 2, gotchas: 0, flows: 1 };
    const getMapHints = vi.fn(() => new Map([[ORIGIN, MAP]]));
    const tabs = (await handleBrowserTool(
      'browser.list_tabs',
      {},
      depsFor(
        tab,
        vi.fn(async () => undefined),
        {
          getMapHints: getMapHints as unknown as BrowserToolDeps['getMapHints'],
        },
      ),
      TEST_CALLER,
    )) as { tab_id: string; map?: unknown }[];
    expect(tabs).toEqual([expect.objectContaining({ tab_id: tab.tab_id, map: MAP })]);
  });

  test.each(TABS)(
    'the trail row and the learner get the url and title of the %s tab',
    async (_, tab) => {
      const recordActivity = vi.fn();
      const recordOutcome = vi.fn();
      await handleBrowserTool(
        'browser.click',
        { tab_id: tab.tab_id, selector: '#pay' },
        depsFor(
          tab,
          vi.fn(async () => ({ ok: true })),
          { recordActivity, recordOutcome },
        ),
        TEST_CALLER,
      );
      expect(recordActivity).toHaveBeenCalledTimes(1);
      expect(recordActivity.mock.calls[0]![0]).toMatchObject({
        tool: 'browser.click',
        tabId: tab.tab_id,
        url: URL_,
        title: 'Clients',
      });
      expect(recordOutcome).toHaveBeenCalledWith(
        expect.objectContaining({ tool: 'browser.click', url: URL_, title: 'Clients' }),
      );
    },
  );

  test.each(TABS)('wrap_up step 1 reports the app of the %s tab', async (_, tab) => {
    const db = getMapDb();
    const app = resolveLearnerApp(db, ORIGIN);
    upsertReader(db, { appId: app.id, expression: 'document.title', ok: true });
    notePendingWork(TEST_CALLER.agent_id);
    // The session used this tab: its origin is recorded, as a tool call does.
    noteOrigin(TEST_CALLER.agent_id, ORIGIN);
    const step1 = (await handleBrowserTool(
      'browser.wrap_up',
      {},
      depsFor(tab, vi.fn()),
      TEST_CALLER,
    )) as { step: number; apps: { origin: string }[] };
    expect(step1.apps.map((a) => a.origin)).toEqual([ORIGIN]);
  });

  test('wrap_up of a session that used only extension tabs runs no cdp discovery', async () => {
    const db = getMapDb();
    upsertReader(db, { appId: resolveLearnerApp(db, ORIGIN).id, expression: '1', ok: true });
    notePendingWork(TEST_CALLER.agent_id);
    noteOrigin(TEST_CALLER.agent_id, ORIGIN);
    const d = depsFor(EXT_TAB, vi.fn());
    const step1 = (await handleBrowserTool('browser.wrap_up', {}, d, TEST_CALLER)) as {
      apps: { origin: string }[];
    };
    expect(step1.apps.map((a) => a.origin)).toEqual([ORIGIN]);
    expect(d.listCdpTabs).not.toHaveBeenCalled();
  });

  test('wrap_up proceeds with what it has when cdp discovery rejects', async () => {
    const db = getMapDb();
    upsertReader(db, { appId: resolveLearnerApp(db, ORIGIN).id, expression: '1', ok: true });
    notePendingWork(TEST_CALLER.agent_id);
    noteOrigin(TEST_CALLER.agent_id, ORIGIN);
    const d = depsFor(CDP_TAB, vi.fn(), {
      listCdpTabs: vi.fn(async () => Promise.reject(new Error('down'))),
    });
    const step1 = (await handleBrowserTool('browser.wrap_up', {}, d, TEST_CALLER)) as {
      apps: { origin: string }[];
    };
    expect(d.listCdpTabs).toHaveBeenCalledTimes(1);
    expect(step1.apps.map((a) => a.origin)).toEqual([ORIGIN]);
  });

  /* Existing behaviors that share the lookup, on both transports. */

  test.each([
    ['extension', 'tab_9'],
    ['cdp', 'cdp:NOPE'],
  ])(
    'an unknown %s tab: read fails before running and the trail row has no page',
    async (_, tabId) => {
      keptReader('document.title', 'page-title');
      const call = vi.fn();
      const recordActivity = vi.fn();
      const deps = makeDeps({
        listTabs: vi.fn(() => [EXT_TAB]),
        listCdpTabs: vi.fn(async () => [CDP_TAB]),
        cdpGate: () => ({ ok: true as const }),
        callBrowserTool: call,
        callCdpTool: call,
        recordActivity,
      });
      await expect(
        handleBrowserTool('browser.read', { tab_id: tabId, name: 'page-title' }, deps, TEST_CALLER),
      ).rejects.toThrow(`browser.read: tab ${tabId} is not connected or has no web app`);
      expect(call).not.toHaveBeenCalled();
      expect(recordActivity.mock.calls[0]![0]).toMatchObject({ url: null, title: null });
    },
  );

  test.each(TABS)(
    'a %s tab that disconnects during the call leaves a trail row without a page',
    async (_, tab) => {
      let connected = true;
      const recordActivity = vi.fn();
      const isCdp = tab.tab_id.startsWith('cdp:');
      const deps = makeDeps({
        listTabs: vi.fn(() => (!isCdp && connected ? [tab] : [])),
        listCdpTabs: vi.fn(async () => (isCdp && connected ? [tab] : [])),
        cdpGate: () => ({ ok: true as const }),
        callBrowserTool: vi.fn(async () => {
          connected = false;
          return { ok: true };
        }),
        callCdpTool: vi.fn(async () => {
          connected = false;
          return { ok: true };
        }),
        recordActivity,
      });
      await handleBrowserTool(
        'browser.click',
        { tab_id: tab.tab_id, selector: '#pay' },
        deps,
        TEST_CALLER,
      );
      expect(recordActivity.mock.calls[0]![0]).toMatchObject({
        tabId: tab.tab_id,
        url: null,
        title: null,
      });
    },
  );

  test.each(TABS)(
    'a %s tab claimed by another agent still refuses the click, and the trail keeps its page',
    async (_, tab) => {
      const tabClaims = new TabClaimRegistry();
      tabClaims.claim(tab.tab_id, { agent_id: 'other', pid: 1, binary: 'x' });
      const call = vi.fn(async () => ({ ok: true }));
      const recordActivity = vi.fn();
      await expect(
        handleBrowserTool(
          'browser.click',
          { tab_id: tab.tab_id, selector: '#pay' },
          depsFor(tab, call, { tabClaims, recordActivity }),
          TEST_CALLER,
        ),
      ).rejects.toThrow(/is in use by another agent/);
      expect(call).not.toHaveBeenCalled();
      expect(recordActivity.mock.calls[0]![0]).toMatchObject({ url: URL_, title: 'Clients' });
    },
  );
});

/*
 * While a flow runs, the tab claim between agents may not
 * expire; every step counts as activity and the claim's clock runs again
 * from the flow's last step once it ends. The flow's steps run inside the
 * transport, never through `runAction`, so the transport has to
 * report each step for the claim to be refreshed while they run.
 */
describe('a running flow holds the tab claim', () => {
  const MIN = 60_000;
  const T0 = 1_000_000;

  function setup(flow: (params: Record<string, unknown>) => Promise<unknown>): {
    deps: BrowserToolDeps;
    claims: TabClaimRegistry;
    events: BridgeEventLog;
    clock: { now: number };
  } {
    const clock = { now: T0 };
    const claims = new TabClaimRegistry({ nowMs: () => clock.now });
    const events = new BridgeEventLog();
    followFlowFinishedEvents(claims, (fn) => events.subscribe(fn));
    const deps = makeDeps({
      tabClaims: claims,
      callBrowserTool: vi.fn(async (_tabId: string, tool: string, params: unknown) =>
        tool === 'flow' ? flow(params as Record<string, unknown>) : { ok: true },
      ),
    });
    return { deps, claims, events, clock };
  }

  const detachedAck = async (): Promise<unknown> => ({
    detached: true,
    started_at: T0,
    steps: 1,
    expires_at: T0 + 30 * MIN,
  });

  const clickAsB = (deps: BrowserToolDeps): Promise<unknown> =>
    handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#x' }, deps, B);

  async function launchDetached(deps: BrowserToolDeps): Promise<string> {
    const ack = (await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', detach: true, steps: [{ press: { key: 'a' } }] },
      deps,
      A,
    )) as { flow_id: string };
    return ack.flow_id;
  }

  test('the claim is still held after its TTL while a detached flow runs, and another agent is refused', async () => {
    const { deps, claims, clock } = setup(detachedAck);
    await launchDetached(deps);
    clock.now = T0 + 11 * MIN;
    expect(claims.getClaim('tab_1')?.agent_id).toBe(A.agent_id);
    await expect(clickAsB(deps)).rejects.toThrow(/is in use by another agent/);
  });

  test('a detached flow that ends restarts the clock from its last step', async () => {
    const { deps, claims, events, clock } = setup(detachedAck);
    const flowId = await launchDetached(deps);
    clock.now = T0 + 25 * MIN;
    // The summary reaches the server five minutes after the last step (the
    // socket was down when the flow ended): the clock counts from the step.
    events.add('flow-finished', {
      flow_id: flowId,
      state: 'completed',
      detached: true,
      duration_ms: 20 * MIN,
    });
    clock.now = T0 + 29 * MIN;
    await expect(clickAsB(deps)).rejects.toThrow(/is in use by another agent/);
    clock.now = T0 + 30 * MIN;
    expect(claims.getClaim('tab_1')).toBeNull();
    await expect(clickAsB(deps)).resolves.toBeDefined();
    expect(claims.getClaim('tab_1')?.agent_id).toBe(B.agent_id);
  });

  test.each(['cancelled', 'failed', 'expired'])(
    'a detached flow that ends %s releases the hold the same way',
    async (state) => {
      const { deps, claims, events, clock } = setup(detachedAck);
      const flowId = await launchDetached(deps);
      clock.now = T0 + 3 * MIN;
      events.add('flow-finished', { flow_id: flowId, state, detached: true, duration_ms: 3 * MIN });
      clock.now = T0 + 12 * MIN;
      await expect(clickAsB(deps)).rejects.toThrow(/is in use by another agent/);
      clock.now = T0 + 13 * MIN;
      expect(claims.getClaim('tab_1')).toBeNull();
    },
  );

  test('a detached flow that never reports an end holds the claim no longer than its 30-minute ceiling', async () => {
    const { deps, claims, clock } = setup(detachedAck);
    await launchDetached(deps);
    clock.now = T0 + 39 * MIN;
    expect(claims.getClaim('tab_1')?.agent_id).toBe(A.agent_id);
    clock.now = T0 + 40 * MIN;
    expect(claims.getClaim('tab_1')).toBeNull();
    await expect(clickAsB(deps)).resolves.toBeDefined();
  });

  /** A foreground flow lasts at most its call timeout (15 s for one press),
   * so the claim it outlives is a six-second one. */
  const SHORT_TTL_MS = 6_000;

  async function startForeground(
    flow: () => Promise<unknown>,
  ): Promise<ReturnType<typeof setup> & { running: Promise<unknown>; boundMs: number }> {
    const s = setup(flow);
    await handleBrowserTool(
      'browser.claim_tab',
      { tab_id: 'tab_1', ttl_minutes: SHORT_TTL_MS / MIN },
      s.deps,
      A,
    );
    const running = handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', steps: [{ press: { key: 'a' } }] },
      s.deps,
      A,
    );
    const call = vi.mocked(s.deps.callBrowserTool);
    await vi.waitFor(() => expect(call.mock.calls.some((c) => c[1] === 'flow')).toBe(true));
    const boundMs = call.mock.calls.find((c) => c[1] === 'flow')![3] as number;
    return { ...s, running, boundMs };
  }

  test.each([
    ['completes', { ok: true, steps_completed: 1, results: [{ ok: true }] }],
    ['fails', { ok: false, steps_completed: 0, failed_step: 0, error: 'boom' }],
    ['is cancelled', { ok: true, stopped_by: 'cancelled', steps_completed: 0, results: [] }],
  ])(
    'a foreground flow holds the claim while it runs and, when it %s, the clock restarts from its end',
    async (_, outcome) => {
      let finish: (v: unknown) => void = () => {};
      const { deps, claims, clock, running } = await startForeground(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      clock.now = T0 + 10_000;
      await expect(clickAsB(deps)).rejects.toThrow(/is in use by another agent/);
      finish(outcome);
      await running;
      clock.now = T0 + 10_000 + SHORT_TTL_MS - 1;
      expect(claims.getClaim('tab_1')?.agent_id).toBe(A.agent_id);
      clock.now = T0 + 10_000 + SHORT_TTL_MS;
      expect(claims.getClaim('tab_1')).toBeNull();
      await expect(clickAsB(deps)).resolves.toBeDefined();
    },
  );

  test('a foreground flow whose transport throws releases the hold', async () => {
    let fail: (e: Error) => void = () => {};
    const { claims, clock, running } = await startForeground(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    clock.now = T0 + 10_000;
    expect(claims.getClaim('tab_1')?.agent_id).toBe(A.agent_id);
    fail(new Error('tab closed'));
    await expect(running).rejects.toThrow('tab closed');
    clock.now = T0 + 10_000 + SHORT_TTL_MS;
    expect(claims.getClaim('tab_1')).toBeNull();
  });

  test('a foreground flow that never answers holds the claim no longer than its call timeout', async () => {
    const { claims, clock, boundMs } = await startForeground(() => new Promise(() => {}));
    clock.now = T0 + boundMs + SHORT_TTL_MS - 1;
    expect(claims.getClaim('tab_1')?.agent_id).toBe(A.agent_id);
    clock.now = T0 + boundMs + SHORT_TTL_MS;
    expect(claims.getClaim('tab_1')).toBeNull();
  });

  test('a detached launch the transport refuses holds nothing', async () => {
    const { deps, claims, clock } = setup(async () => {
      throw new Error('flow: a detached flow is already running on this tab (flow_x).');
    });
    await expect(launchDetached(deps)).rejects.toThrow(/already running/);
    clock.now = T0 + 10 * MIN;
    expect(claims.getClaim('tab_1')).toBeNull();
  });

  test('a dry run holds nothing', async () => {
    const { deps, claims, clock } = setup(async () => ({ ok: true, dry_run: true }));
    await handleBrowserTool(
      'browser.flow',
      { tab_id: 'tab_1', dry_run: true, steps: [{ press: { key: 'a' } }] },
      deps,
      A,
    );
    clock.now = T0 + 10 * MIN;
    expect(claims.getClaim('tab_1')).toBeNull();
  });

  test('with no flow the claim expires after its TTL exactly as before', async () => {
    const { deps, claims, clock } = setup(detachedAck);
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#x' }, deps, A);
    clock.now = T0 + 10 * MIN - 1;
    await expect(clickAsB(deps)).rejects.toThrow(/is in use by another agent/);
    clock.now = T0 + 10 * MIN;
    await expect(clickAsB(deps)).resolves.toBeDefined();
    expect(claims.getClaim('tab_1')?.agent_id).toBe(B.agent_id);
  });
});

// Episodes through the dispatcher: the trail
// writer hands the tracker the call's real start, whether a wrap_up carried
// decisions, and a claim's `task`.
describe('episodes through the dispatcher', () => {
  let dataDir: string;
  const ORIGIN = 'https://app.test';
  const TAB = { tab_id: 'tab_1', url: `${ORIGIN}/clients/42`, title: 'Clients' };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'browser-link-dispatch-episodes-'));
    process.env.BROWSER_LINK_DATA_DIR = dataDir;
    resetSessions();
  });

  afterEach(() => {
    vi.useRealTimers();
    closeMapDb();
    closeActivityDb();
    resetSessions();
    delete process.env.BROWSER_LINK_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  function trailDeps(tracker: EpisodeTracker, over: Partial<BrowserToolDeps> = {}) {
    return makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => ({ ok: true })),
      tabClaims: new TabClaimRegistry({ defaultTtlMinutes: 10 }),
      recordActivity: (row) => {
        recordActivityRow(row, undefined, tracker);
      },
      ...over,
    });
  }

  function episodeRows(): { episode_id: string; end_reason: string | null; task: string | null }[] {
    return getActivityDb().prepare('SELECT * FROM episodes ORDER BY rowid').all() as {
      episode_id: string;
      end_reason: string | null;
      task: string | null;
    }[];
  }

  test('feedback-only wrap_up does not end the episode', async () => {
    const d = trailDeps(new EpisodeTracker());
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#a' }, d, TEST_CALLER);
    await handleBrowserTool(
      'browser.wrap_up',
      { feedback: [{ tool: 'browser.find', observed: 'two shapes', expected: 'one shape' }] },
      d,
      TEST_CALLER,
    );
    // Step 1 (no body) ends nothing either.
    await handleBrowserTool('browser.wrap_up', {}, d, TEST_CALLER);
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#b' }, d, TEST_CALLER);
    expect(episodeRows()).toEqual([expect.objectContaining({ end_reason: null })]);
  });

  test('decision-carrying wrap_up ends it', async () => {
    const d = trailDeps(new EpisodeTracker());
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#a' }, d, TEST_CALLER);
    // A refused body ends nothing.
    await expect(
      handleBrowserTool('browser.wrap_up', { readers: { keep: 'all' } }, d, TEST_CALLER),
    ).rejects.toThrow();
    expect(episodeRows()).toEqual([expect.objectContaining({ end_reason: null })]);
    await handleBrowserTool('browser.wrap_up', { pitfalls: { confirm: [] } }, d, TEST_CALLER);
    expect(episodeRows()).toEqual([expect.objectContaining({ end_reason: 'wrap-up' })]);
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#b' }, d, TEST_CALLER);
    expect(episodeRows().map((e) => e.end_reason)).toEqual(['wrap-up', null]);
  });

  test("the trail hands the tracker the call's start, not its end", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ['Date'] });
    const rows: ActivityInput[] = [];
    const d = makeDeps({
      listTabs: vi.fn(() => [TAB]),
      callBrowserTool: vi.fn(async () => {
        vi.setSystemTime(1_700_000_000_000 + 40_000);
        return { ok: true };
      }),
      recordActivity: (row) => {
        rows.push(row);
      },
    });
    await handleBrowserTool('browser.click', { tab_id: 'tab_1', selector: '#a' }, d, TEST_CALLER);
    expect(rows[0]!.episode).toEqual({
      agentId: TEST_CALLER.agent_id,
      pid: TEST_CALLER.pid,
      binary: TEST_CALLER.binary,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_040_000,
    });
  });

  test('privacy test 2: task is bounded, fixed-charset, and stored only from its argument', async () => {
    const d = trailDeps(new EpisodeTracker());
    for (const bad of ['x'.repeat(65), 'a/b', 'https://app.test/?q=1', 'naïve', '', 'a\nb']) {
      await expect(
        handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1', task: bad }, d, TEST_CALLER),
      ).rejects.toThrow(/task/);
    }
    expect(d.tabClaims!.getClaim('tab_1')).toBeNull();
    // A label, a page title and a URL never become the task.
    await handleBrowserTool(
      'browser.claim_tab',
      { tab_id: 'tab_1', label: 'Clients' },
      d,
      TEST_CALLER,
    );
    await handleBrowserTool(
      'browser.navigate',
      { tab_id: 'tab_1', url: TAB.url },
      d,
      TEST_CALLER,
    ).catch(() => undefined);
    expect(episodeRows().map((e) => e.task)).toEqual([null]);
    const task = 'x'.repeat(60) + ' ._-';
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1', task }, d, TEST_CALLER);
    expect(episodeRows().map((e) => e.task)).toEqual([task]);
    // The only code path that stores a task reads the `task` argument.
    const schema = BROWSER_TOOL_DEFINITIONS.find((t) => t.name === 'browser.claim_tab')!
      .inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual([
      'label',
      'tab_id',
      'task',
      'ttl_minutes',
    ]);
  });

  test('a different task on claim_tab ends the episode as retask', async () => {
    const d = trailDeps(new EpisodeTracker());
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1', task: 'one' }, d, TEST_CALLER);
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, d, TEST_CALLER);
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1', task: 'two' }, d, TEST_CALLER);
    expect(episodeRows().map((e) => [e.task, e.end_reason])).toEqual([
      ['one', 'retask'],
      ['two', null],
    ]);
  });
});

describe('browser.select — dispatch validation', () => {
  const tab = { tab_id: 'tab_1' };
  const call = (args: Record<string, unknown>, deps = makeDeps()) =>
    handleBrowserTool('browser.select', { ...tab, ...args }, deps, TEST_CALLER);
  const forwarded = (deps: BrowserToolDeps): unknown[] =>
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];

  test('forwards the wire tool select with the target and the one choice', async () => {
    const deps = makeDeps();
    await call({ selector: '#country', label: 'Spain', settle_ms: 0 }, deps);
    const [, tool, params] = forwarded(deps);
    expect(tool).toBe('select');
    expect(params).toMatchObject({ selector: '#country', label: 'Spain', settle_ms: 0 });
    expect(params).not.toHaveProperty('ref');
    const byRef = makeDeps();
    await call({ ref: 'k3x9ab:e4', index: 0 }, byRef);
    expect(forwarded(byRef)[2]).toMatchObject({ ref: 'k3x9ab:e4', index: 0 });
  });

  test('refuses before reaching the tab: target, choice, types', async () => {
    const deps = makeDeps();
    await expect(call({ value: 'es' }, deps)).rejects.toThrow(
      'browser.select needs exactly one of selector or ref',
    );
    await expect(call({ selector: '#c', ref: 'k3x9ab:e1', value: 'es' }, deps)).rejects.toThrow(
      'browser.select needs exactly one of selector or ref',
    );
    await expect(call({ selector: '#c' }, deps)).rejects.toThrow(
      'browser.select needs exactly one of value, label or index',
    );
    await expect(call({ selector: '#c', value: 'es', index: 1 }, deps)).rejects.toThrow(
      'browser.select needs exactly one of value, label or index',
    );
    await expect(call({ selector: '#c', index: 1.5 }, deps)).rejects.toThrow(
      'browser.select: index must be a non-negative integer',
    );
    await expect(call({ selector: '#c', index: -1 }, deps)).rejects.toThrow(
      'browser.select: index must be a non-negative integer',
    );
    await expect(call({ selector: '#c', value: 3 }, deps)).rejects.toThrow(
      'browser.select: value must be a string',
    );
    await expect(call({ selector: '#c', label: false }, deps)).rejects.toThrow(
      'browser.select: label must be a string',
    );
    await expect(call({ ref: 'nope', value: 'es' }, deps)).rejects.toThrow(/^browser\.select: /);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });
});

describe('browser.select — claims', () => {
  test('a tab another agent claimed refuses the select; nothing reaches the tab', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await expect(
      handleBrowserTool(
        'browser.select',
        { tab_id: 'tab_1', selector: '#country', value: 'es' },
        deps,
        B,
      ),
    ).rejects.toThrow(/^Tab tab_1 is in use by another agent/);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('the agent holding the claim selects', async () => {
    const deps = makeDepsWithClaims();
    await handleBrowserTool('browser.claim_tab', { tab_id: 'tab_1' }, deps, A);
    await handleBrowserTool(
      'browser.select',
      { tab_id: 'tab_1', selector: '#country', value: 'es' },
      deps,
      A,
    );
    expect(deps.callBrowserTool).toHaveBeenCalledTimes(1);
  });
});

describe('browser.scroll — dispatch validation', () => {
  const tab = { tab_id: 'tab_1' };
  const call = (args: Record<string, unknown>, deps = makeDeps()) =>
    handleBrowserTool('browser.scroll', { ...tab, ...args }, deps, TEST_CALLER);
  const forwarded = (deps: BrowserToolDeps): unknown[] =>
    (deps.callBrowserTool as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];

  test('forwards the wire tool scroll with to, by and within as given', async () => {
    const deps = makeDeps();
    await call({ to: 'bottom', within: '#pane', settle_ms: 0 }, deps);
    const [, tool, params] = forwarded(deps);
    expect(tool).toBe('scroll');
    expect(params).toMatchObject({ to: 'bottom', within: '#pane', settle_ms: 0 });
    expect((params as { by?: unknown }).by).toBeUndefined();
    const byDeps = makeDeps();
    await call({ by: { y: 400 } }, byDeps);
    expect(forwarded(byDeps)[2]).toMatchObject({ by: { y: 400 } });
  });

  test('refuses before reaching the tab: exactly one of to or by, and their shapes', async () => {
    const deps = makeDeps();
    await expect(call({}, deps)).rejects.toThrow('browser.scroll needs exactly one of to or by');
    await expect(call({ to: 'top', by: { y: 1 } }, deps)).rejects.toThrow(
      'browser.scroll needs exactly one of to or by',
    );
    for (const to of ['', 3]) {
      await expect(call({ to }, deps)).rejects.toThrow(
        'browser.scroll: to must be "top", "bottom", a CSS selector or an element ref',
      );
    }
    for (const by of [5, {}, { y: 'far' }, { x: Number.POSITIVE_INFINITY }, { z: 3 }]) {
      await expect(call({ by }, deps)).rejects.toThrow(
        'browser.scroll: by must be { x?, y? } with at least one finite number of pixels',
      );
    }
    for (const within of ['', false]) {
      await expect(call({ to: 'top', within }, deps)).rejects.toThrow(
        'browser.scroll: within must be a CSS selector or an element ref',
      );
    }
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });
});

describe('browser.flow read_list step', () => {
  const flowCall = (args: Record<string, unknown>, deps = makeDeps()) =>
    handleBrowserTool('browser.flow', { tab_id: 'tab_1', ...args }, deps, TEST_CALLER);
  const READ = {
    rows: '#orders tbody tr',
    fields: { name: { selector: '.name' }, link: { selector: 'a', attr: 'href' } },
    within_selector: '#orders',
    visible_only: false,
    max_rows: 10,
    max_chars: 100,
    max_bytes: 4096,
    offset: 2,
    min_rows: 1,
    timeout_ms: 500,
  };

  test('forwards a read_list step unchanged, at the top level and inside a repeat', async () => {
    const deps = makeDeps();
    const steps = [
      { click: { selector: '#load' } },
      { read_list: READ },
      { repeat: { max_iterations: 2, steps: [{ read_list: { rows: 'li' } }] } },
    ];
    await flowCall({ steps }, deps);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'flow',
      expect.objectContaining({ steps }),
      expect.any(Number),
    );
  });

  test('charges its timeout_ms plus the step slack to the budget', () => {
    const plain = validateFlowSteps([{ read_list: { rows: 'li' } }], { allowReadList: true });
    const waiting = validateFlowSteps([{ read_list: { rows: 'li', timeout_ms: 30_000 } }], {
      allowReadList: true,
    });
    expect(plain).toMatchObject({ ok: true, budgetMs: 2_000 + 500 });
    expect(waiting).toMatchObject({ ok: true, budgetMs: 2_000 + 30_000 + 500 });
  });

  test('outside browser.flow (map recipes, recorded flows, wrap_up) a read_list step is refused', () => {
    const refusal =
      'step 0: a read_list step runs only in browser.flow: a saved or recorded flow keeps no structural read';
    expect(validateFlowSteps([{ read_list: { rows: 'li' } }])).toEqual({
      ok: false,
      error: refusal,
    });
    expect(
      validateFlowSteps([
        { repeat: { max_iterations: 2, steps: [{ read_list: { rows: 'li' } }] } },
      ]),
    ).toEqual({ ok: false, error: `step 0: repeat.steps → ${refusal}` });
  });

  test.each([
    [{}, 'step 0: read_list: rows must be a non-empty string of at most 500 characters'],
    [{ rows: 'li', tab_id: 'tab_1' }, 'step 0: read_list: unknown key "tab_id"'],
    [{ rows: 'li', name: 'x' }, 'step 0: read_list: unknown key "name"'],
    [
      { rows: 'li', within_selector: '#a', within_ref: 'k3:e1' },
      'step 0: read_list: pass at most one of within_selector or within_ref',
    ],
    [{ rows: 'li', within_ref: 'nope' }, 'step 0: read_list: ref must be an element ref'],
    [
      { rows: 'li', fields: { a: { attr: 'href', prop: 'text' } } },
      'step 0: read_list: field "a": attr and prop are exclusive',
    ],
    [
      { rows: 'li', fields: { a: { prop: 'count' } } },
      'step 0: read_list: field "a": count needs a selector',
    ],
    [{ rows: 'li', max_rows: 501 }, 'step 0: read_list: max_rows must be an integer from 0 to 500'],
    [
      { rows: 'li', timeout_ms: 30_001 },
      'step 0: read_list: timeout_ms must be an integer from 0 to 30000',
    ],
    [{ rows: 'li', visible_only: 'yes' }, 'step 0: read_list: visible_only must be a boolean'],
  ])('refuses the read_list step %j before anything runs', async (body, message) => {
    const deps = makeDeps();
    const error: unknown = await flowCall({ steps: [{ read_list: body }] }, deps).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.startsWith(`browser.flow: ${message}`)).toBe(true);
    expect(deps.callBrowserTool).not.toHaveBeenCalled();
  });

  test('a detached flow with a read_list step is refused before anything runs, on both transports', async () => {
    const refusal =
      'browser.flow: a read_list step cannot run in a detached flow: its rows are page text, and a detached flow keeps its record after the call. Run the flow without detach, or read with browser.read once it finished.';
    for (const tabId of ['tab_1', 'cdp:ABCDEF']) {
      for (const steps of [
        [{ click: { selector: '#go' } }, { read_list: { rows: 'li' } }],
        [{ repeat: { max_iterations: 3, steps: [{ read_list: { rows: 'li' } }] } }],
      ]) {
        const deps = makeDeps({ callCdpTool: vi.fn(async () => undefined) });
        await expect(
          handleBrowserTool(
            'browser.flow',
            { tab_id: tabId, steps, detach: true },
            deps,
            TEST_CALLER,
          ),
        ).rejects.toThrow(refusal);
        expect(deps.callBrowserTool).not.toHaveBeenCalled();
        expect(deps.callCdpTool).not.toHaveBeenCalled();
      }
    }
  });

  test('a dry run with a read_list step is projected (detach does not apply to it)', async () => {
    const deps = makeDeps();
    await flowCall({ steps: [{ read_list: { rows: 'li' } }], dry_run: true, detach: true }, deps);
    expect(deps.callBrowserTool).toHaveBeenCalledWith(
      'tab_1',
      'flow',
      expect.objectContaining({ dry_run: true }),
      15_000,
    );
  });

  test('the schema variant takes browser.read structural params minus tab_id', () => {
    const def = BROWSER_TOOL_DEFINITIONS.find((d) => d.name === 'browser.flow')!;
    const oneOf = (
      def.inputSchema as {
        properties: { steps: { items: { oneOf: Record<string, unknown>[] } } };
      }
    ).properties.steps.items.oneOf;
    const variant = oneOf.find((v) => (v.required as string[])[0] === 'read_list')!;
    const body = (
      variant.properties as Record<
        string,
        { required: string[]; properties: Record<string, unknown> }
      >
    ).read_list;
    expect(body.required).toEqual(['rows']);
    expect(Object.keys(body.properties).sort()).toEqual(
      [
        'fields',
        'max_bytes',
        'max_chars',
        'max_rows',
        'min_rows',
        'offset',
        'rows',
        'timeout_ms',
        'visible_only',
        'within_ref',
        'within_selector',
      ].sort(),
    );
    expect(def.description).toContain('read_list');
    expect(def.description).not.toContain('or browser.evaluate after one');
  });
});
