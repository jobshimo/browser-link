import { describe, expect, test } from 'vitest';
import {
  agentNameFor,
  buildActivityRow,
  buildRow,
  classifyFlag,
  extractFlowId,
  extractPayload,
  extractSelector,
  extractTabId,
  SENSITIVE_PAYLOAD_MARKER,
  UNIDENTIFIED_FIELD_MARKER,
  serializedBytes,
  transportFor,
} from './extract.js';
import { handleBrowserTool, type BrowserToolDeps } from '../tools/browser-dispatch.js';
import type { ActivityInput } from './types.js';
import { SensitiveFieldError } from './sensitive-field-error.js';

const caller = { agent_id: 'a-1', pid: 4242, binary: 'node', label: 'claude-code' };

describe('extractSelector', () => {
  test.each([
    ['browser.click', { selector: '#submit' }, '#submit'],
    ['browser.type', { selector: '#search' }, '#search'],
    ['browser.press', { selector: '#form' }, '#form'],
    ['browser.wait_for', { selector: '.done' }, '.done'],
    // snapshot's selector argument has a different NAME — the table exists
    // precisely so this does not have to be remembered at 30 call sites.
    ['browser.snapshot', { within_selector: 'main' }, 'main'],
  ])('%s → %s', (tool, args, expected) => {
    expect(extractSelector(tool, args)).toBe(expected);
  });

  test('tools with no selector argument record none', () => {
    expect(extractSelector('browser.list_tabs', {})).toBeNull();
    expect(extractSelector('browser.evaluate', { expression: '1' })).toBeNull();
  });

  test('an empty string is not a selector', () => {
    expect(extractSelector('browser.click', { selector: '' })).toBeNull();
  });
});

describe('extractPayload', () => {
  test.each([
    ['browser.navigate', { url: 'https://x.com' }, 'https://x.com'],
    ['browser.type', { text: 'hunter2' }, 'hunter2'],
    ['browser.find', { text: 'Save' }, 'Save'],
    ['browser.evaluate', { expression: 'document.title' }, 'document.title'],
    ['browser.press', { key: 'Enter' }, 'Enter'],
  ])('%s carries its substance', (tool, args, expected) => {
    expect(extractPayload(tool, args)).toBe(expected);
  });

  test('a history navigate carries its action, never a url', () => {
    expect(extractPayload('browser.navigate', { history: 'back' })).toBe('history back');
    expect(extractPayload('browser.navigate', { history: 'reload', wait_for_load: false })).toBe(
      'history reload',
    );
  });

  test('knobs are not payloads — a snapshot cap would only add noise', () => {
    expect(extractPayload('browser.snapshot', { max_interactive: 50 })).toBeNull();
  });

  test('a flow is summarised by its step kinds, not inlined whole', () => {
    const steps = [{ find: {} }, { click: {} }, { type: {} }];
    expect(extractPayload('browser.flow', { steps })).toBe('3 steps: find → click → type');
  });

  test('a flow with unreadable steps still reports its length', () => {
    expect(extractPayload('browser.flow', { steps: [1, 2] })).toBe('2 steps');
  });

  test('a flow with no steps array records nothing rather than lying', () => {
    expect(extractPayload('browser.flow', {})).toBeNull();
  });
});

describe('browser.read trail', () => {
  test('the structural mode records its rows selector; a read by name records none', () => {
    expect(extractSelector('browser.read', { tab_id: 't', rows: 'tbody tr' })).toBe('tbody tr');
    expect(extractSelector('browser.read', { tab_id: 't', name: 'client-balance' })).toBeNull();
  });

  test('the row stores the rows selector and the result size, never the rows read', () => {
    const result = {
      total: 1,
      returned: 1,
      offset: 0,
      page_content: { rows: [{ name: 'Distinctive Row Text 7781' }] },
    };
    const row = buildActivityRow(
      { tab_id: 'tab_1', rows: 'tbody tr', fields: { name: { selector: '.n' } } },
      { tool: 'browser.read', caller, durationMs: 3, recordPayloads: true, result },
    );
    expect(row).toMatchObject({
      tool: 'browser.read',
      selector: 'tbody tr',
      payload: null,
      resultBytes: serializedBytes(result),
    });
    expect(JSON.stringify(row)).not.toContain('Distinctive Row Text 7781');
  });
});

describe('screenshot trail', () => {
  test('records the element selector as the selector', () => {
    expect(extractSelector('browser.screenshot', { selector: '#card' })).toBe('#card');
  });
});

describe('transportFor', () => {
  test('cdp: ids are the cdp-direct transport', () => {
    expect(transportFor('cdp:TARGET-1')).toBe('cdp');
  });
  test('everything else reached the page through the extension', () => {
    expect(transportFor('tab_1')).toBe('extension');
  });
  test('a tabless tool records no transport rather than guessing', () => {
    expect(transportFor(null)).toBeNull();
  });
});

describe('agentNameFor', () => {
  test('prefers the self-declared label', () => {
    expect(agentNameFor(caller)).toBe('claude-code');
  });
  test('falls back to the binary when unlabelled', () => {
    expect(agentNameFor({ agent_id: 'a', pid: 1, binary: 'opencode' })).toBe('opencode');
  });
  test('an empty label does not shadow the binary', () => {
    expect(agentNameFor({ agent_id: 'a', pid: 1, binary: 'node', label: '' })).toBe('node');
  });
  test('no caller, no agent', () => {
    expect(agentNameFor(undefined)).toBeNull();
  });
});

describe('extractTabId / extractFlowId', () => {
  test('read their arguments when present', () => {
    expect(extractTabId({ tab_id: 'tab_3' })).toBe('tab_3');
    expect(extractFlowId({ flow_id: 'flow_9' })).toBe('flow_9');
  });
  test('tolerate junk arguments without throwing', () => {
    expect(extractTabId(null)).toBeNull();
    expect(extractTabId('nonsense')).toBeNull();
    expect(extractFlowId(42)).toBeNull();
  });
});

describe('buildRow', () => {
  test('assembles a success row', () => {
    const row = buildRow({
      tool: 'browser.click',
      args: { tab_id: 'tab_1', selector: '#go' },
      caller,
      durationMs: 40,
      recordPayloads: true,
    });
    expect(row).toMatchObject({
      tool: 'browser.click',
      tabId: 'tab_1',
      transport: 'extension',
      selector: '#go',
      agent: 'claude-code',
      agentPid: 4242,
      outcome: 'ok',
      error: null,
      durationMs: 40,
    });
  });

  test('an error row keeps the message, not a stack', () => {
    const row = buildRow({
      tool: 'browser.click',
      args: { tab_id: 'tab_1' },
      caller,
      durationMs: 3,
      error: new Error('Element covered by .modal'),
      recordPayloads: true,
    });
    expect(row.outcome).toBe('error');
    expect(row.error).toBe('Element covered by .modal');
  });

  test('a non-Error throw is still describable', () => {
    const row = buildRow({
      tool: 'browser.click',
      args: {},
      caller,
      durationMs: 1,
      error: 'plain string',
      recordPayloads: true,
    });
    expect(row.error).toBe('plain string');
  });

  test('recordPayloads:false keeps the shape and drops only the text', () => {
    const row = buildRow({
      tool: 'browser.type',
      args: { tab_id: 'tab_1', selector: '#pw', text: 'hunter2' },
      caller,
      durationMs: 5,
      result: { typed: 7, sensitive_field: false },
      recordPayloads: false,
    });
    expect(row.payload).toBeNull();
    // Everything that makes the row auditable survives.
    expect(row.selector).toBe('#pw');
    expect(row.tool).toBe('browser.type');
    expect(row.agent).toBe('claude-code');
  });
});

describe('buildRow — fields the page declares sensitive', () => {
  const base = { caller, durationMs: 5 };
  const typeArgs = { tab_id: 'tab_1', selector: '#pw', text: 'hunter2' };
  const pressArgs = { tab_id: 'tab_1', selector: '#pw', key: 'x' };

  test.each([
    ['browser.type', typeArgs, { typed: 7, selector: '#pw', sensitive_field: true }],
    ['browser.press', pressArgs, { key: 'x', modifiers: [], sensitive_field: true }],
  ] as const)(
    '%s on a sensitive field stores the marker, payloads on or off',
    (tool, args, result) => {
      for (const recordPayloads of [true, false]) {
        const expected = SENSITIVE_PAYLOAD_MARKER;
        const raw = buildRow({ ...base, tool, args, result, recordPayloads });
        expect(raw.payload).toBe(expected);
        // The same result inside an MCP envelope reads the same.
        const wrapped = buildRow({ ...base, tool, args, result: mcp(result), recordPayloads });
        expect(wrapped.payload).toBe(expected);
        expect(raw.selector).toBe('#pw');
      }
    },
  );

  test('sensitive_field: false is stored as today', () => {
    const result = { typed: 7, selector: '#pw', sensitive_field: false };
    expect(
      buildRow({ ...base, tool: 'browser.type', args: typeArgs, result, recordPayloads: true })
        .payload,
    ).toBe('hunter2');
    expect(
      buildRow({ ...base, tool: 'browser.type', args: typeArgs, result, recordPayloads: false })
        .payload,
    ).toBeNull();
  });

  test('an executor that reports no field type: hidden as not identified, without error', () => {
    for (const result of [{ typed: 7, selector: '#pw' }, undefined, mcp('not an object'), 42]) {
      for (const recordPayloads of [true, false]) {
        const row = buildRow({
          ...base,
          tool: 'browser.type',
          args: typeArgs,
          result,
          recordPayloads,
        });
        expect(row.payload).toBe(recordPayloads ? UNIDENTIFIED_FIELD_MARKER : null);
        expect(row.outcome).toBe('ok');
      }
    }
  });

  test('an executor that reports no field type, stored unhidden: as before the hide setting', () => {
    for (const result of [{ typed: 7, selector: '#pw' }, undefined, mcp('not an object'), 42]) {
      const on = buildRow({
        ...base,
        tool: 'browser.type',
        args: typeArgs,
        result,
        recordPayloads: true,
        hideSensitive: false,
      });
      expect(on.payload).toBe('hunter2');
      expect(on.outcome).toBe('ok');
      const off = buildRow({
        ...base,
        tool: 'browser.type',
        args: typeArgs,
        result,
        recordPayloads: false,
        hideSensitive: false,
      });
      expect(off.payload).toBeNull();
    }
  });

  test('only type and press read the flag: another tool keeps its payload', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.navigate',
      args: { tab_id: 'tab_1', url: 'https://x.com/' },
      result: { sensitive_field: true },
      recordPayloads: true,
    });
    expect(row.payload).toBe('https://x.com/');
  });

  test('a flow stores step kinds only: the text of a type step never reaches the row', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.flow',
      args: {
        tab_id: 'tab_1',
        steps: [{ type: { selector: '#pw', text: 'hunter2' } }, { press: { key: 'Enter' } }],
      },
      recordPayloads: true,
    });
    expect(row.payload).toBe('2 steps: type → press');
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });
});

describe('buildRow — a failed call on a sensitive field', () => {
  const base = { caller, durationMs: 5 };
  const typeArgs = { tab_id: 'tab_1', selector: '#pw', text: 'hunter2' };
  const pressArgs = { tab_id: 'tab_1', selector: '#pw', key: 'x' };

  test.each([
    ['browser.type', typeArgs],
    ['browser.press', pressArgs],
  ] as const)(
    '%s failing after the field was reported sensitive stores the marker, payloads on or off',
    (tool, args) => {
      const error = new SensitiveFieldError('expectation not met: url_changed after 150ms');
      for (const recordPayloads of [true, false]) {
        const row = buildRow({ ...base, tool, args, error, recordPayloads });
        expect(row.payload).toBe(SENSITIVE_PAYLOAD_MARKER);
        expect(row.outcome).toBe('error');
        expect(row.error).toBe('expectation not met: url_changed after 150ms');
      }
    },
  );

  test('a plain error (plain field, field not reached, or an older extension): hidden as not identified', () => {
    const error = new Error('expectation not met: url_changed after 150ms');
    for (const recordPayloads of [true, false]) {
      const row = buildRow({
        ...base,
        tool: 'browser.type',
        args: typeArgs,
        error,
        recordPayloads,
      });
      expect(row.payload).toBe(recordPayloads ? UNIDENTIFIED_FIELD_MARKER : null);
      expect(row.error).toBe('expectation not met: url_changed after 150ms');
    }
  });

  test('a plain error, stored unhidden: as before the hide setting', () => {
    const error = new Error('expectation not met: url_changed after 150ms');
    const on = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      error,
      recordPayloads: true,
      hideSensitive: false,
    });
    expect(on.payload).toBe('hunter2');
    expect(on.error).toBe('expectation not met: url_changed after 150ms');
    const off = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      error,
      recordPayloads: false,
      hideSensitive: false,
    });
    expect(off.payload).toBeNull();
  });
});

describe('buildRow — a sensitive row hides the value in every column', () => {
  const SECRET = 'hunter2 SECRET';
  const base = { caller, durationMs: 5, recordPayloads: true };
  const typeArgs = { tab_id: 'tab_1', selector: '#pw', text: SECRET };
  const sensitive = { typed: 14, selector: '#pw', sensitive_field: true };
  /** The page the call ended on: a login form sent by GET echoes the
   * password in the query string, and the title quotes it. */
  const page = {
    url: 'https://bank.example.com/login?user=ana&pw=hunter2+SECRET#hunter2%20SECRET',
    title: 'Welcome back, hunter2 secret',
  };

  test('hide (the default): payload, url, title, selector and error never hold the value', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, selector: 'input[data-last="hunter2 SECRET"]' },
      error: new SensitiveFieldError('expectation not met: text_appears "hunter2 SECRET"'),
      page,
    });
    expect(row).toMatchObject({
      tool: 'browser.type',
      payload: SENSITIVE_PAYLOAD_MARKER,
      url: 'https://bank.example.com/login',
      title: `Welcome back, ${SENSITIVE_PAYLOAD_MARKER}`,
      selector: `input[data-last="${SENSITIVE_PAYLOAD_MARKER}"]`,
      error: `expectation not met: text_appears "${SENSITIVE_PAYLOAD_MARKER}"`,
      outcome: 'error',
    });
    expect(JSON.stringify(row).toLowerCase()).not.toContain('hunter2');
  });

  test('hide: the value is found also URL-encoded, form-encoded and JSON-escaped', () => {
    const quoted = 'p"w d/1';
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: quoted },
      result: { ...sensitive, typed: quoted.length },
      page: {
        url: `https://x.example.com/${encodeURIComponent(quoted)}/done`,
        title: `t ${JSON.stringify(quoted)} ${'p%22w+d%2F1'}`,
      },
    });
    expect(row.url).toBe(`https://x.example.com/${SENSITIVE_PAYLOAD_MARKER}/done`);
    expect(row.title).toBe(`t "${SENSITIVE_PAYLOAD_MARKER}" ${SENSITIVE_PAYLOAD_MARKER}`);
  });

  test('hide: a successful sensitive row keeps url origin and path, and an unchanged title', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      result: sensitive,
      page: { url: 'https://bank.example.com/login?next=%2Fhome', title: 'Login' },
    });
    expect(row).toMatchObject({
      payload: SENSITIVE_PAYLOAD_MARKER,
      url: 'https://bank.example.com/login',
      title: 'Login',
      selector: '#pw',
      error: null,
    });
  });

  test('hide: a press on a sensitive field hides its key in payload and the query of url; a key is not searched for elsewhere', () => {
    for (const key of ['q', 'Enter']) {
      const row = buildRow({
        ...base,
        tool: 'browser.press',
        args: { tab_id: 'tab_1', selector: '#pw', key },
        result: { key, modifiers: [], sensitive_field: true },
        // Enter sent the form by GET: the password typed before is in the URL.
        page: { url: 'https://x.example.com/a?pw=hunter2#q', title: 'Checkout: enter your code' },
        error: undefined,
      });
      expect(row).toMatchObject({
        payload: SENSITIVE_PAYLOAD_MARKER,
        url: 'https://x.example.com/a',
        title: 'Checkout: enter your code',
        selector: '#pw',
      });
    }
  });

  test.each([
    ['failed before the field was found', new Error('Element not found: #pw'), undefined],
    ['timed out at the bridge', new Error('Tool call timed out after 15000ms'), undefined],
    ['answered by an executor that reports no field type', undefined, { typed: 14 }],
  ])(
    'hide: a type that %s is not identified, so its value is hidden as well',
    (_case, error, result) => {
      for (const recordPayloads of [true, false]) {
        const row = buildRow({
          ...base,
          recordPayloads,
          tool: 'browser.type',
          args: typeArgs,
          ...(error ? { error } : { result }),
          page,
        });
        expect(row.payload).toBe(recordPayloads ? UNIDENTIFIED_FIELD_MARKER : null);
        expect(row.url).toBe('https://bank.example.com/login');
        expect(row.title).toBe(`Welcome back, ${UNIDENTIFIED_FIELD_MARKER}`);
        expect(JSON.stringify(row).toLowerCase()).not.toContain('hunter2');
      }
    },
  );

  test('hide: a plain field (sensitive_field: false) is stored exactly as before', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      result: { ...sensitive, sensitive_field: false },
      page,
    });
    expect(row).toMatchObject({ payload: SECRET, url: page.url, title: page.title });
  });

  test('hide: tools other than type and press are stored exactly as before', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.navigate',
      args: { tab_id: 'tab_1', url: page.url },
      result: { url: page.url },
      page,
    });
    expect(row).toMatchObject({ payload: page.url, url: page.url, title: page.title });
  });

  test('store unhidden: a sensitive row is stored like any other row, in every column', () => {
    const error = new SensitiveFieldError('expectation not met: text_appears "hunter2 SECRET"');
    const on = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      error,
      page,
      hideSensitive: false,
    });
    expect(on).toMatchObject({
      payload: SECRET,
      url: page.url,
      title: page.title,
      selector: '#pw',
      error: 'expectation not met: text_appears "hunter2 SECRET"',
    });
    const off = buildRow({
      ...base,
      recordPayloads: false,
      tool: 'browser.type',
      args: typeArgs,
      result: sensitive,
      page,
      hideSensitive: false,
    });
    expect(off).toMatchObject({ payload: null, url: page.url, title: page.title });
    const unknown = buildRow({
      ...base,
      tool: 'browser.type',
      args: typeArgs,
      error: new Error('Element not found: #pw'),
      hideSensitive: false,
    });
    expect(unknown.payload).toBe(SECRET);
  });

  test('hide: a value typed into a URL path as a browser encodes a path (encodeURI form) is found', () => {
    const typed = 'p@ss w0rd!';
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: typed },
      result: sensitive,
      page: { url: 'https://x.test/p@ss%20w0rd!/a', title: 'Login' },
    });
    expect(row.url).toBe(`https://x.test/${SENSITIVE_PAYLOAD_MARKER}/a`);
    expect(JSON.stringify(row)).not.toContain('w0rd');
  });

  test('hide: a title in the other Unicode normalization form is found', () => {
    const nfc = 'contraseña-ñandú';
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    for (const [typed, title] of [
      [nfc, `Hola ${nfd}`],
      [nfd, `Hola ${nfc}`],
    ]) {
      const row = buildRow({
        ...base,
        tool: 'browser.type',
        args: { ...typeArgs, text: typed },
        result: sensitive,
        page: { url: 'https://x.test/', title },
      });
      expect(row.title).toBe(`Hola ${SENSITIVE_PAYLOAD_MARKER}`);
    }
  });

  test('hide: a value of fewer than 4 characters is not searched for; title and error become the marker whole', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: 'a', selector: 'input[name=a]' },
      error: new SensitiveFieldError('expectation not met: text_appears "a"'),
      page: { url: 'https://example.com/a/path?q=a#a', title: 'A page about apples' },
    });
    expect(row).toMatchObject({
      payload: SENSITIVE_PAYLOAD_MARKER,
      url: 'https://example.com/a/path',
      title: SENSITIVE_PAYLOAD_MARKER,
      selector: 'input[name=a]',
      error: SENSITIVE_PAYLOAD_MARKER,
    });
  });

  test('hide: a 2-character value in a title, not identified: the title is the marker, null columns stay null', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: 'xy' },
      error: new Error('Element not found: #pw'),
      page: { url: 'https://xylophone.example/', title: 'Xylophones' },
    });
    expect(row.title).toBe(UNIDENTIFIED_FIELD_MARKER);
    expect(row.url).toBe('https://xylophone.example/');
    expect(row.error).toBe(UNIDENTIFIED_FIELD_MARKER);
    const noTitle = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: 'xy' },
      result: sensitive,
    });
    expect(noTitle).toMatchObject({ title: null, error: null, url: null });
  });

  test('hide: a value of exactly 4 characters still gets the substring replacement', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.type',
      args: { ...typeArgs, text: 'abcd' },
      result: sensitive,
      page: { url: 'https://x.test/', title: 'Typed abcd here' },
    });
    expect(row.title).toBe(`Typed ${SENSITIVE_PAYLOAD_MARKER} here`);
  });

  test('payloads off: a sensitive row keeps its marker, a not-identified row stores null; the other columns are scrubbed in both', () => {
    for (const [result, error, marker] of [
      [sensitive, undefined, SENSITIVE_PAYLOAD_MARKER],
      [undefined, new Error('Element not found: #pw'), UNIDENTIFIED_FIELD_MARKER],
    ] as const) {
      const row = buildRow({
        ...base,
        recordPayloads: false,
        tool: 'browser.type',
        args: typeArgs,
        ...(error ? { error } : { result }),
        page,
      });
      expect(row.payload).toBe(marker === SENSITIVE_PAYLOAD_MARKER ? marker : null);
      expect(row.url).toBe('https://bank.example.com/login');
      expect(row.title).toBe(`Welcome back, ${marker}`);
    }
  });

  test('without page, url and title stay null (cdp-direct tabs, tabless tools)', () => {
    const row = buildRow({ ...base, tool: 'browser.type', args: typeArgs, result: sensitive });
    expect(row).toMatchObject({ url: null, title: null, payload: SENSITIVE_PAYLOAD_MARKER });
  });
});

/**
 * The decorator contract. These exercise `handleBrowserTool` itself rather
 * than the extractor, because the guarantee under test is that WRAPPING did
 * not change dispatch: same result, same throw, plus a row.
 */
describe('handleBrowserTool records without changing behaviour', () => {
  function depsWithSink(rows: ActivityInput[]): BrowserToolDeps {
    return {
      listTabs: () => [{ tab_id: 'tab_1', url: 'https://example.com/a', title: 'A' }],
      callBrowserTool: async () => ({ ok: true }),
      recordActivity: (row) => rows.push(row),
    } as unknown as BrowserToolDeps;
  }

  test('a successful call returns its result AND leaves one row', async () => {
    const rows: ActivityInput[] = [];
    const result = await handleBrowserTool('browser.list_tabs', {}, depsWithSink(rows), caller);
    expect(result).toBeDefined();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'browser.list_tabs', outcome: 'ok' });
  });

  test('a THROWN call still rethrows AND leaves an error row', async () => {
    const rows: ActivityInput[] = [];
    await expect(
      handleBrowserTool('browser.definitely_not_a_tool', {}, depsWithSink(rows), caller),
    ).rejects.toThrow();
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome).toBe('error');
  });

  test('the row is stamped with the tab URL, which only the dispatcher can see', async () => {
    const rows: ActivityInput[] = [];
    await handleBrowserTool('browser.list_tabs', { tab_id: 'tab_1' }, depsWithSink(rows), caller);
    expect(rows[0].url).toBe('https://example.com/a');
    expect(rows[0].title).toBe('A');
  });

  test('a throwing sink cannot break the call it is observing', async () => {
    const deps = {
      listTabs: () => [],
      recordActivity: () => {
        throw new Error('disk on fire');
      },
    } as unknown as BrowserToolDeps;
    await expect(handleBrowserTool('browser.list_tabs', {}, deps, caller)).resolves.toBeDefined();
  });

  test('with no sink wired, dispatch is untouched', async () => {
    const deps = { listTabs: () => [] } as unknown as BrowserToolDeps;
    await expect(handleBrowserTool('browser.list_tabs', {}, deps, caller)).resolves.toBeDefined();
  });
});

/** A resolved MCP tool response, exactly as `dispatchBrowserTool` returns it. */
function mcp(data: unknown): unknown {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

describe('classifyFlag — thrown errors', () => {
  test.each([
    [
      'Click would land on div.scroller, not on #go: scroll or expand its container, or target the element that receives clicks; force: true clicks there anyway',
      'retargeted',
    ],
    ['retargeted: click would land on an ancestor', 'retargeted'],
    [
      'ref-stale: e12 not found in document d3: the element is gone, take a new snapshot',
      'ref-stale',
    ],
    ['expectation not met: url_changed after 3000ms', 'expect-failed'],
    ["Tool 'browser.click' timed out after 30000ms", 'timeout'],
    ['Element not found: #missing', 'not-found'],
  ])('%s → %s', (message, flag) => {
    expect(classifyFlag('browser.click', {}, undefined, new Error(message))).toBe(flag);
  });

  test('an error that matches no rule carries no flag', () => {
    expect(classifyFlag('browser.click', {}, undefined, new Error('tab_id required'))).toBeNull();
  });

  test('an isError response is classified by its text like a throw', () => {
    const response = {
      content: [{ type: 'text', text: 'Error: expectation not met: text_appears after 2000ms' }],
      isError: true,
    };
    expect(classifyFlag('browser.click', {}, response, undefined)).toBe('expect-failed');
  });
});

describe('classifyFlag — resolved results', () => {
  test('wait_for matched:false → unmatched', () => {
    expect(classifyFlag('browser.wait_for', {}, mcp({ matched: false }), undefined)).toBe(
      'unmatched',
    );
  });

  test('find not-found → not-found', () => {
    expect(
      classifyFlag('browser.find', {}, mcp({ matched: false, reason: 'not-found' }), undefined),
    ).toBe('not-found');
  });

  test('find multiple-matches → multiple-matches', () => {
    expect(
      classifyFlag(
        'browser.find',
        {},
        mcp({ matched: false, reason: 'multiple-matches', candidates: [] }),
        undefined,
      ),
    ).toBe('multiple-matches');
  });

  test('flow stopped_by timeout → flow-timeout', () => {
    expect(
      classifyFlag(
        'browser.flow',
        {},
        mcp({ ok: true, stopped_by: 'timeout', steps_completed: 3 }),
        undefined,
      ),
    ).toBe('flow-timeout');
  });

  test.each(['timeout', 'interrupted'])('download state %s → download-timeout', (state) => {
    expect(classifyFlag('browser.download', {}, mcp({ state }), undefined)).toBe(
      'download-timeout',
    );
  });

  test('settle.settled false → unsettled', () => {
    expect(
      classifyFlag(
        'browser.click',
        {},
        mcp({ ok: true, settle: { settled: false, mutation_count: 40 } }),
        undefined,
      ),
    ).toBe('unsettled');
  });

  test('hit_element on a resolved click → hit-mismatch (only reported outside the target)', () => {
    expect(
      classifyFlag('browser.click', {}, mcp({ ok: true, hit_element: 'div.overlay' }), undefined),
    ).toBe('hit-mismatch');
  });

  test('a raw (unwrapped) result object is classified too', () => {
    expect(classifyFlag('browser.wait_for', {}, { matched: false }, undefined)).toBe('unmatched');
  });

  test('a clean result carries no flag', () => {
    expect(
      classifyFlag(
        'browser.click',
        {},
        mcp({ ok: true, settle: { settled: true, mutation_count: 2 } }),
        undefined,
      ),
    ).toBeNull();
    expect(classifyFlag('browser.find', {}, mcp({ matched: true }), undefined)).toBeNull();
  });

  test('unparseable or irrelevant results carry no flag and never throw', () => {
    expect(
      classifyFlag('browser.click', {}, { content: [{ type: 'text', text: '{nope' }] }, undefined),
    ).toBeNull();
    expect(classifyFlag('browser.list_tabs', {}, mcp([]), undefined)).toBeNull();
    expect(classifyFlag('browser.click', {}, null, undefined)).toBeNull();
  });
});

describe('buildActivityRow', () => {
  test('stores the flag from the result and the agent id', () => {
    const row = buildActivityRow(
      { tab_id: 'tab_1', selector: '.done' },
      {
        tool: 'browser.wait_for',
        caller,
        durationMs: 9,
        recordPayloads: true,
        result: mcp({ matched: false }),
        agentId: 'ipc-uuid-1',
      },
    );
    expect(row).toMatchObject({
      tool: 'browser.wait_for',
      selector: '.done',
      outcome: 'ok',
      flag: 'unmatched',
      agentId: 'ipc-uuid-1',
    });
  });

  test('stores the flag from a thrown error', () => {
    const row = buildActivityRow(
      { tab_id: 'tab_1', selector: '#go' },
      {
        tool: 'browser.click',
        caller,
        durationMs: 9,
        recordPayloads: true,
        error: new Error(
          'ref-stale: e1 not found in document d1: the element is gone, take a new snapshot',
        ),
      },
    );
    expect(row.outcome).toBe('error');
    expect(row.flag).toBe('ref-stale');
  });

  test("the agent id defaults to 'primary'", () => {
    const row = buildActivityRow(
      {},
      { tool: 'browser.list_tabs', caller, durationMs: 1, recordPayloads: true, agentId: null },
    );
    expect(row.agentId).toBe('primary');
  });

  test('the previous meta shape builds the same row as before, plus the defaults', () => {
    const args = { tab_id: 'tab_1', selector: '#pw', text: 'hunter2' };
    const meta = { tool: 'browser.type', caller, durationMs: 5, recordPayloads: true };
    const legacy = buildRow({ ...meta, args });
    const row = buildActivityRow(args, meta);
    expect(row).toEqual({ ...legacy, flag: null, agentId: 'primary' });
    expect(row).toMatchObject({
      tool: 'browser.type',
      tabId: 'tab_1',
      transport: 'extension',
      selector: '#pw',
      // No result says which field it was: hidden by default.
      payload: UNIDENTIFIED_FIELD_MARKER,
      agent: 'claude-code',
      agentPid: 4242,
      outcome: 'ok',
      error: null,
      durationMs: 5,
      flowId: null,
    });
  });
});

describe('buildActivityRow — flow_id from the result', () => {
  const meta = { tool: 'browser.flow', caller, durationMs: 1, recordPayloads: true };

  test('a browser.flow row takes the id the dispatcher minted, from a raw or enveloped result', () => {
    const args = { tab_id: 'tab_1', name: 'search' };
    const raw = buildActivityRow(args, { ...meta, result: { ok: true, flow_id: 'flow_7' } });
    const wrapped = buildActivityRow(args, {
      ...meta,
      result: mcp({ ok: true, flow_id: 'flow_8' }),
    });
    expect(raw.flowId).toBe('flow_7');
    expect(wrapped.flowId).toBe('flow_8');
  });

  test('flow_status and flow_cancel keep the id from their args', () => {
    for (const tool of ['browser.flow_status', 'browser.flow_cancel']) {
      const row = buildActivityRow(
        { tab_id: 'tab_1', flow_id: 'flow_9' },
        { ...meta, tool, result: { flow_id: 'flow_other' } },
      );
      expect(row.flowId).toBe('flow_9');
    }
  });

  test('a call that is not a flow never reads an id from its result', () => {
    const row = buildActivityRow(
      { tab_id: 'tab_1' },
      { ...meta, tool: 'browser.click', result: { ok: true, flow_id: 'flow_7' } },
    );
    expect(row.flowId).toBeNull();
  });

  test('a flow with no result or no id in it has a null id', () => {
    expect(buildActivityRow({}, meta).flowId).toBeNull();
    expect(buildActivityRow({}, { ...meta, result: { ok: true } }).flowId).toBeNull();
    expect(buildActivityRow({}, { ...meta, error: new Error('boom') }).flowId).toBeNull();
  });
});

describe('resultBytes (0.45.0)', () => {
  const meta = { tool: 'browser.evaluate', caller, durationMs: 1, recordPayloads: true };

  test('is the UTF-8 size of the JSON-serialised result', () => {
    const result = { title: 'Café', rows: [1, 2, 3] };
    const row = buildActivityRow({ tab_id: 'tab_1' }, { ...meta, result });
    expect(row.resultBytes).toBe(Buffer.byteLength(JSON.stringify(result), 'utf8'));
    // A multi-byte character counts its bytes, not one.
    expect(serializedBytes('é')).toBe(4);
  });

  test('a call that returned nothing weighs 0', () => {
    expect(buildActivityRow({}, meta).resultBytes).toBe(0);
  });

  test('a thrown call has no result size', () => {
    expect(buildActivityRow({}, { ...meta, error: new Error('boom') }).resultBytes).toBeNull();
  });

  test('an unserialisable result is null, never a throw', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(buildActivityRow({}, { ...meta, result: cyclic }).resultBytes).toBeNull();
    expect(serializedBytes(10n)).toBeNull();
  });
});

describe('browser.select in the trail', () => {
  const base = { caller, durationMs: 5 };
  const args = { tab_id: 'tab_1', selector: '#country', value: 'es' };

  test('its selector, and what was asked for as the payload: value, label or index', () => {
    expect(extractSelector('browser.select', args)).toBe('#country');
    expect(extractPayload('browser.select', args)).toBe('es');
    expect(extractPayload('browser.select', { selector: '#c', label: 'Spain' })).toBe('Spain');
    expect(extractPayload('browser.select', { selector: '#c', index: 3 })).toBe('index 3');
    expect(extractPayload('browser.select', { selector: '#c' })).toBeNull();
  });

  test('a plain select is stored as is', () => {
    const result = {
      ok: true,
      value: 'es',
      label: 'Spain',
      index: 3,
      changed: true,
      sensitive_field: false,
    };
    const row = buildRow({
      ...base,
      tool: 'browser.select',
      args,
      result: mcp(result),
      recordPayloads: true,
    });
    expect(row).toMatchObject({ selector: '#country', payload: 'es', flag: null });
  });

  test('a sensitive select stores the marker, payloads on or off, and hides the value elsewhere', () => {
    const sensitive = { ...args, value: '4111 1111' };
    const result = {
      ok: true,
      value: '4111 1111',
      label: 'Card',
      index: 1,
      changed: true,
      sensitive_field: true,
    };
    for (const recordPayloads of [true, false]) {
      const row = buildRow({
        ...base,
        tool: 'browser.select',
        args: sensitive,
        result,
        recordPayloads,
        page: { url: 'https://shop.example/pay?card=4111+1111', title: 'Pay with 4111 1111' },
      });
      expect(row.payload).toBe(SENSITIVE_PAYLOAD_MARKER);
      expect(row.url).toBe('https://shop.example/pay');
      expect(row.title).toBe(`Pay with ${SENSITIVE_PAYLOAD_MARKER}`);
    }
  });

  test('a failure before the select said what it was: hidden as not identified, like type', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.select',
      args,
      error: new Error('Element not found: #country'),
      recordPayloads: true,
    });
    expect(row.payload).toBe(UNIDENTIFIED_FIELD_MARKER);
  });

  test('a failing sensitive select whose error quotes the asked value: the marker, never the value', () => {
    const asked = { tab_id: 'tab_1', selector: '#exp', value: '4111-exp-07' };
    const row = buildRow({
      ...base,
      tool: 'browser.select',
      args: asked,
      error: new SensitiveFieldError(
        'expectation not met: text_appears "4111-exp-07" was not seen after 2000ms',
      ),
      recordPayloads: true,
    });
    expect(row.payload).toBe(SENSITIVE_PAYLOAD_MARKER);
    expect(row.error).toBe(
      `expectation not met: text_appears "${SENSITIVE_PAYLOAD_MARKER}" was not seen after 2000ms`,
    );
    expect(JSON.stringify(row)).not.toContain('4111-exp-07');
  });

  test('an unsettled select is flagged like the other actions', () => {
    const result = {
      ok: true,
      value: 'es',
      label: 'Spain',
      index: 3,
      changed: true,
      sensitive_field: false,
      settle: { settled: false },
    };
    expect(classifyFlag('browser.select', args, mcp(result), undefined)).toBe('unsettled');
  });
});

describe('browser.scroll in the trail', () => {
  const base = { caller, durationMs: 5 };

  test('its selector: within when given, else a to that names an element (not an edge or a ref)', () => {
    expect(extractSelector('browser.scroll', { to: '#far' })).toBe('#far');
    expect(extractSelector('browser.scroll', { to: 'bottom', within: '#pane' })).toBe('#pane');
    expect(extractSelector('browser.scroll', { to: '#row', within: '#pane' })).toBe('#pane');
    expect(extractSelector('browser.scroll', { to: 'top' })).toBeNull();
    expect(extractSelector('browser.scroll', { to: 'bottom' })).toBeNull();
    expect(extractSelector('browser.scroll', { to: 'k3x9ab:e7' })).toBeNull();
    expect(extractSelector('browser.scroll', { by: { y: 300 }, within: 'k3x9ab:e2' })).toBeNull();
  });

  test('its payload: the edge, or the pixels of by', () => {
    expect(extractPayload('browser.scroll', { to: 'bottom' })).toBe('bottom');
    expect(extractPayload('browser.scroll', { to: 'top', within: '#pane' })).toBe('top');
    expect(extractPayload('browser.scroll', { by: { y: 300 } })).toBe('by x 0, y 300');
    expect(extractPayload('browser.scroll', { by: { x: -40, y: 0 } })).toBe('by x -40, y 0');
    expect(extractPayload('browser.scroll', { to: '#far' })).toBeNull();
  });

  test('an unsettled scroll is flagged like any action', () => {
    const row = buildRow({
      ...base,
      tool: 'browser.scroll',
      args: { tab_id: 'tab_1', to: 'bottom' },
      result: mcp({
        ok: true,
        x: 0,
        y: 900,
        max_x: 0,
        max_y: 900,
        moved: true,
        settle: { settled: false },
      }),
      recordPayloads: true,
    });
    expect(row).toMatchObject({ selector: null, payload: 'bottom', flag: 'unsettled' });
  });
});
