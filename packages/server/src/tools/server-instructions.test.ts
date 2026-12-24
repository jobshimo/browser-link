import { describe, expect, test } from 'vitest';
import { BROWSER_TOOL_DEFINITIONS } from './browser-definitions.js';
import { MAP_TOOL_DEFINITIONS } from '../map/tools.js';
import {
  SERVER_INSTRUCTIONS,
  buildServerInstructions,
  buildStartInstructions,
} from './server-instructions.js';
import type { InstructionsInstaller } from '../agent-instructions/index.js';
import { VERSION } from '../version.js';
import { CORE_HEADING, renderCore } from '../manual/core.js';
import { renderManual } from '../manual/tool.js';
import { renderTopic } from '../manual/topics.js';

const ALL_TOOLS = [...BROWSER_TOOL_DEFINITIONS, ...MAP_TOOL_DEFINITIONS];
const manual = (args: unknown) => renderManual(args, { statuses: () => [] });

describe('buildServerInstructions', () => {
  test('SERVER_INSTRUCTIONS matches the live build (no stale cached string)', () => {
    expect(SERVER_INSTRUCTIONS).toBe(buildServerInstructions());
  });

  test('a notice becomes the first line', () => {
    const notice = 'Your browser-link instructions block is not-installed.';
    const out = buildServerInstructions({ notice });
    expect(out.split('\n')[0]).toBe(notice);
    expect(out).toBe(renderCore({ notice }));
  });

  test('the core starts at list_tabs and its knowledge, and ends at wrap_up and curation', () => {
    const core = renderCore({});
    expect(core).toContain('browser.list_tabs');
    expect(core).toContain('`knowledge`');
    expect(core).toContain('`browser.wrap_up`');
    expect(core).toContain('`pending_wrap_up: n`');
    expect(core).toContain('8. In doubt, drop.');
  });

  test('the core carries hit_element guidance: off target means the click missed', () => {
    const core = renderCore({});
    expect(core).toContain('`ok` is not proof');
    expect(core).toContain('`hit_element` that is not your target means the click missed');
    expect(renderTopic('results')).toContain('the click missed → do not proceed');
  });

  test('the multi-agent claim and cdp-direct gate lines moved to their topics', () => {
    const multi = renderTopic('multi-agent');
    expect(multi).toContain('browser.claim_tab');
    expect(multi).toContain('browser.release_tab');
    expect(multi).toContain('do not spin-retry');
    const cdp = renderTopic('cdp-direct');
    expect(cdp).toContain('browser-link config set cdp-direct.enabled true');
    expect(cdp).toContain('browser-link cdp allow');
    expect(renderTopic('results')).toContain('Tab not connected');
  });

  test('the multi-agent topic keeps the claim layer details', () => {
    const topic = renderTopic('multi-agent');
    expect(topic).toContain('auto-claim');
    expect(topic).toContain('IPC session id');
  });

  test('the map topic keeps the data dir story', () => {
    const topic = renderTopic('map');
    expect(topic).toContain('BROWSER_LINK_DATA_DIR');
    expect(topic).toContain('browser.map.rename_app');
  });

  test('the token-efficiency topic keeps the dedicated-tool patterns', () => {
    const topic = renderTopic('token-efficiency');
    expect(topic).toContain('### Token-efficient patterns');
    expect(topic).toContain('within_selector');
    expect(topic).toContain('only_interactive');
    expect(topic).toContain('pane.scrollTop');
    expect(topic).toContain('latest_id');
    expect(topic).toContain('isTrusted:false');
    expect(topic).toContain('isTrusted:true');
  });

  test('ref over a copied selector is a core rule; snapshot since and ref recovery live in results', () => {
    expect(renderCore({})).toContain('Act on the `ref` from your last `snapshot`/`find`');
    const topic = renderTopic('results');
    expect(topic).toContain(
      'One full `snapshot` per view, then `snapshot({ since: snapshot_id })`',
    );
    expect(topic).toContain('never retry the same ref');
  });

  test('settle: quiet, not effect, with the observer caveats in the topic', () => {
    expect(renderCore({})).toContain('quiet, not effect');
    const topic = renderTopic('token-efficiency');
    expect(topic).toContain('settle_ms');
    expect(topic).toContain('Settle proves QUIET, not EFFECT');
    expect(topic).toContain('settle.changes');
    expect(topic).toContain('changes: null');
    expect(topic).toContain('observer: "<reason>"');
    expect(topic).toMatch(/starts\s+after\s+the\s+quiet\s+window/);
    expect(topic).not.toMatch(/before\s+the\s+observer/);
  });

  test('semantic_key guidance lives in the map topic', () => {
    const topic = renderTopic('map');
    expect(topic).toContain('save that `semantic_key` in the payload next to it,');
    expect(topic).toContain('Never save a key for an `ambiguous` entry.');
  });
});

describe('on-demand tool documentation', () => {
  test('the manual index names every tool and documented tools have a full page', () => {
    const index = manual({});
    for (const def of ALL_TOOLS) {
      expect(index).toContain(`- ${def.name} — `);
      if (def.doc) {
        const page = manual({ tool: def.name });
        expect(page).toContain(`### ${def.name}\n`);
        expect(page).toContain(def.doc.purpose);
        expect(page).toContain('**When to use:**');
        for (const trigger of def.doc.when_to_use) expect(page).toContain(`- ${trigger}`);
        if (def.doc.gotchas?.length) {
          expect(page).toContain('**Gotchas:**');
          for (const gotcha of def.doc.gotchas) expect(page).toContain(`- ${gotcha}`);
        } else {
          expect(page).not.toContain('**Gotchas:**');
        }
        if (def.doc.example) {
          expect(page).toContain(['**Example:**', '```', def.doc.example, '```'].join('\n'));
        }
      }
    }
  });

  test('every tool with a doc block has a non-empty purpose and at least one when_to_use trigger', () => {
    for (const def of ALL_TOOLS) {
      if (!def.doc) continue;
      expect(def.doc.purpose.length).toBeGreaterThan(0);
      expect(def.doc.when_to_use.length).toBeGreaterThan(0);
      for (const trigger of def.doc.when_to_use) {
        expect(trigger.length).toBeGreaterThan(0);
      }
    }
  });

  test('the full pages retain map safety and result guidance', () => {
    expect(manual({ tool: 'browser.snapshot' })).toContain('source of truth');
    const save = manual({ tool: 'browser.map.save' });
    expect(save).toContain('UI structure only');
    expect(save).toMatch(/never save selectors/i);
    expect(save).toContain('domain data');
    expect(manual({ topic: 'map' })).toContain('Never save a `ref`');
  });
});

describe('start-time instructions (outdated-block notice)', () => {
  const installer = (kind: string, version?: string) =>
    ({
      id: 'claude',
      displayName: 'Claude Code',
      detect: () => ({ filePath: 'x', state: { kind, version } }),
    }) as unknown as InstructionsInstaller;

  test('with autoRefresh off, an installed-outdated block puts the notice first', () => {
    const { text, statuses } = buildStartInstructions([installer('installed-outdated', '0.1.0')], {
      autoRefresh: false,
    });
    expect(statuses).toHaveLength(1);
    expect(text.split('\n')[0]).toMatch(
      /^Your browser-link instructions block is installed-outdated \(installed v0\.1\.0, server v[^)]+\): run `browser-link instructions install` and restart the client\.$/,
    );
    expect(text.split('\n')[2]).toBe(CORE_HEADING);
  });

  test('by default an installed-outdated block is refreshed and the update notice comes first', () => {
    let state: { kind: string; version?: string } = {
      kind: 'installed-outdated',
      version: '0.1.0',
    };
    let installs = 0;
    const refreshable = {
      id: 'claude',
      displayName: 'Claude Code',
      detect: () => ({ filePath: 'x', state }),
      install: () => {
        installs += 1;
        state = { kind: 'installed', version: VERSION };
        return 'Claude Code: refreshed.';
      },
    } as unknown as InstructionsInstaller;
    const { text, statuses, refreshed, failed } = buildStartInstructions([refreshable]);
    expect(installs).toBe(1);
    expect(statuses[0]!.state.kind).toBe('installed');
    expect(refreshed).toHaveLength(1);
    expect(failed).toEqual([]);
    expect(text.split('\n')[0]).toBe(
      `Your browser-link instructions block was updated to v${VERSION} for Claude Code: restart the client to load it.`,
    );
    expect(text.split('\n')[2]).toBe(CORE_HEADING);
  });

  test('uses the inline tool reference when browser.manual is disabled, without losing the notice', () => {
    const { text } = buildStartInstructions([installer('installed-outdated', '0.1.0')], {
      autoRefresh: false,
      disabledTools: ['browser.manual'],
    });
    expect(text.split('\n')[0]).toContain('instructions block is installed-outdated');
    expect(text.split('\n')[2]).toBe(CORE_HEADING);
    expect(text).toContain('A diff covers at most the first 500 interactive entries');
    expect(text).toContain('### browser.map.save');
    expect(text).not.toContain('Depth: `browser.manual()');
    expect(text).not.toContain('### browser.manual');
  });

  test.each([{ disabledTools: [] }, { disabledTools: ['browser.evaluate'] }])(
    'an up-to-date block leaves the text compact when browser.manual is enabled (%j)',
    ({ disabledTools }) => {
      const { text } = buildStartInstructions([installer('installed', VERSION)], { disabledTools });
      expect(text).toBe(SERVER_INSTRUCTIONS);
    },
  );
});
