// Real-Chrome end-to-end net (`pnpm test:e2e`): the BUILT extension in an
// isolated headless Chrome, the BUILT server over MCP stdio, a tab connected
// without a human, and tool calls whose effects are asserted, so the
// extension half of every call (background.ts perform* handlers) runs for real.
// Then flow recording by demonstration on a tab of its own (recordingChecks:
// click, navigation step, Stop, Discard, the setting turned off mid-recording).
// Then the Activity and Admin windows: opened, focused when asked again, and
// opened afresh once closed (windowChecks).
// Then the interface language: switch EN | ES in the popup, open Activity and
// Admin windows follow without reload, and the choice survives a reopen.
// Last, the second transport (cdpDirectChecks, cdp-direct.mjs): a second
// headless Chrome without the extension, enabled and granted with the built
// CLI in the run's isolated data dir, driven by the same server.
//
// Isolation: free ports passed through BROWSER_LINK_WS_PORT / _IPC_PORT, a
// patched temp copy of the extension, temp profile, data dir and HOME. The
// a browser-link already running on 17529/17530 is never touched (asserted at the end).
//
// The bridge enforces the exact extension Origin, so a full pass on a given
// Chrome proves its service worker announced chrome-extension://<pinned id>;
// a keyless copy of the same build (another id) is refused (bridge.refused).
//
// Env: CHROME_PATH (Chrome/Chromium >= 118), E2E_NO_SANDBOX=1 (Linux CI),
// E2E_EXPECT_FAIL=<tool> forces that tool's assertion to fail (RED probe),
// E2E_RESULT_FILE=<path> where the browser record goes (default
// packages/e2e/build/e2e-result.json; also appended to GITHUB_STEP_SUMMARY
// when set, titled with E2E_LEG), E2E_RECORD=<path> writes every tool call's
// request and result there (scripts/e2e-diff.mjs compares two of them),
// E2E_EXT_DIST / E2E_SERVER_CLI / E2E_SERVER_EXTENSION_ID run another build
// (lib.mjs buildPaths). E2E_ADAPTER_COVERAGE=0 skips the adapter coverage
// check, which is on by default;
// scripts/e2e-diff.mjs turns it off, since a base build may predate it.
// With it, the in-worker contract run (packages/extension/contract/) reaches
// the adapter methods the calls cannot.
// E2E_RECORD_ONLY=<entries> (comma-separated labels or label prefixes,
// expected-labels.mjs) is set only by scripts/e2e-diff.mjs, on the base run
// of a behavior-change PR whose description lists `Expected labels:`: a case
// with a listed label is recorded but not asserted (recordOnly below), every
// other case still asserts, and the tool-to-case check is off. Never set it
// by hand: the differential deletes it from the inherited env.
// Exit 0 only when every call passes; 1 names the failing tool.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  CAPTURE_FILE,
  CHROME_STDERR_MAX,
  Cdp,
  DEFAULT_PORTS,
  E2E_DIR,
  PAGE_FILE,
  SERVER_CLI,
  colorNear,
  decodePng,
  evaluateUntil,
  extensionCopy,
  freePort,
  isAlive,
  isolatedServerEnv,
  errorText,
  jsLiteral,
  killPid,
  launchChrome,
  now,
  originProbe,
  pinnedExtensionId,
  portOwners,
  refOf,
  removeDir,
  resolveChrome,
  sleep,
  stopChrome,
  stopChromes,
  waitChromeDevtools,
  waitHttp,
  waitExtensionIds,
  waitServiceWorker,
  resultRecord,
  writeResult,
} from './lib.mjs';
import { uncalledCases } from './tool-cases.mjs';
import { parseLabelList, recordOnlyRunner } from './expected-labels.mjs';
import { cdpTabOf, enableCdpDirect } from './cdp-direct.mjs';
import {
  adapterCoverageSummary,
  adapterSourceMismatches,
  uncalledAdapterFunctions,
} from './adapter-coverage.mjs';
import { buildContract, CONTRACT_SOURCE_URL } from '../../extension/contract/build.mjs';

const CALL_TIMEOUT_MS = 45_000;
/** core's HIT_CHECK_DIALOG_NOTE: the click's note when it opened a dialog. */
const CDP_DIALOG_NOTE =
  'a JavaScript dialog opened during the click and the page is paused until it is answered (browser.dialog_respond), so where the click landed was not verified';
/** cdp-direct's CDP_TEMPORARY_PERMISSION_NOTE: set_permission's note on a cdp: tab. */
const CDP_TEMPORARY_PERMISSION_NOTE =
  'Temporary: on a cdp: tab this permission is a DevTools override, not a saved site setting. It lasts while browser-link stays connected to the tab (the connection is dropped after 30 minutes without a tool call on the tab, 5 when nothing was captured) and another DevTools client disconnecting from the browser can clear it earlier.';
const TOTAL_TIMEOUT_MS = 300_000;
const REPORT_BYTES = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 7 + 3) % 256));
const ATTACHMENTS = {
  '/file.bin': { name: 'e2e-report.bin', bytes: REPORT_BYTES },
  '/other.bin': { name: 'e2e-other.bin', bytes: Buffer.from(REPORT_BYTES).reverse() },
  // Executable types browser.download refuses by default.
  '/setup.exe': { name: 'setup.exe', bytes: REPORT_BYTES },
  '/invoice.pdf.exe': { name: 'invoice.pdf.exe', bytes: REPORT_BYTES },
};
const EXPECT_FAIL = (process.env.E2E_EXPECT_FAIL ?? '').replace(/^browser\./, '');
const ADAPTER_COVERAGE = process.env.E2E_ADAPTER_COVERAGE !== '0';
/** E2E_RECORD_ONLY: the labels the base run records without asserting. */
const RECORD_ONLY = (() => {
  const { entries, error } = parseLabelList(process.env.E2E_RECORD_ONLY);
  if (error) throw new Error(`E2E_RECORD_ONLY: ${error}`);
  return entries;
})();
/** The in-worker contract run's own budget: its alarm round trip included. */
const CONTRACT_TIMEOUT_MS = 120_000;
const FRAME_FILE = join(E2E_DIR, 'pages/frame.html');
/** The exact body /data.json answers (non-ASCII included): network_body must
 * return it unchanged. */
const DATA_BODY = '{"e2e":"network-body","n":7,"s":"ñ✓"}';
/** What each download situation served, by path: `requests` counts every
 * request, `methods` lists them in order. */
const served = {};

/**
 * The download situations, each answering a re-fetch differently.
 * Returns false for any other path.
 * - /post.pdf: a PDF to POST (with Content-Length); a GET answers 405.
 * - /token.bin: binary once (a one-time token), then 200 text/html.
 * - /chunked.bin: the report bytes with no Content-Length (chunked).
 * - /gzip.bin: the report bytes gzip-encoded, Content-Length of the gzip.
 */
function serveDownloadSituation(q, r, path) {
  const situations = ['/post.pdf', '/token.bin', '/chunked.bin', '/gzip.bin'];
  if (!situations.includes(path)) return false;
  const seen = (served[path] ??= { requests: 0, methods: [] });
  seen.requests++;
  seen.methods.push(q.method);
  // Drain a form body before answering.
  q.resume();
  const attachment = (name, type, bytes, extra = {}) => {
    r.writeHead(200, {
      'content-type': type,
      'content-disposition': `attachment; filename="${name}"`,
      'content-length': bytes.length,
      ...extra,
    });
    r.end(bytes);
  };
  if (path === '/post.pdf') {
    if (q.method === 'POST') {
      q.on('end', () => attachment('e2e-post.pdf', 'application/pdf', REPORT_BYTES));
    } else {
      r.writeHead(405, { 'content-type': 'text/html', allow: 'POST' });
      r.end('<p>Method not allowed</p>');
    }
  } else if (path === '/token.bin') {
    if (seen.requests === 1) {
      attachment('e2e-token.bin', 'application/octet-stream', REPORT_BYTES);
    } else {
      r.writeHead(200, { 'content-type': 'text/html' });
      r.end('<p>This link has expired</p>');
    }
  } else if (path === '/chunked.bin') {
    r.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="e2e-chunked.bin"',
    });
    r.write(REPORT_BYTES.subarray(0, 1024));
    r.end(REPORT_BYTES.subarray(1024));
  } else {
    attachment('e2e-gzip.bin', 'application/octet-stream', gzipSync(REPORT_BYTES), {
      'content-encoding': 'gzip',
    });
  }
  return true;
}

class StepFailure extends Error {
  constructor(step, reason) {
    super(`${step}: ${reason}`);
    this.step = step;
  }
}

const temps = [];
/** Steps that failed without stopping the run (each already printed). */
const deferredFailures = [];
/** Listed cases (E2E_RECORD_ONLY) whose assertion failed on this run: printed,
 * never counted as a failure. */
const recordOnlyFailures = [];

/** Runs one case. When its label is listed in E2E_RECORD_ONLY, a failure of
 * the case (a StepFailure) is printed and swallowed: the call stays in the
 * record, the run goes on, and the exit is not touched. Any other label, or
 * any other error, passes through unchanged. Every `call` goes through it; a
 * case that asserts by hand (attempt, then its own StepFailure) wraps itself
 * in it to be listable, as expectCdpError does. */
const recordOnly = recordOnlyRunner({
  entries: RECORD_ONLY,
  isFailure: (e) => e instanceof StepFailure,
  onListedFailure: (label, e) => {
    console.log(`e2e: listed, record-only (not asserted): ${errorText(e)}`);
    recordOnlyFailures.push(label);
  },
});
const state = {
  http: undefined,
  chrome: undefined,
  cdp: undefined,
  client: undefined,
  // The second Chrome (no extension) the cdp-direct cases drive, and the
  // harness's own CDP connection to it (used only to close it).
  cdpChrome: undefined,
  cdpChromeCdp: undefined,
  /** The cdp: tab of cdpDirectChecks, kept for the run's final section. */
  cdpTab: undefined,
};
/** The browser this run used, recorded at the end whatever the outcome. */
const browserSeen = { jsonVersion: undefined, cdpVersion: undefined };
let serverPid;
let serverStderr = '';
/** E2E_RECORD: every tool call in order, with what the run needs to
 * normalise it (normalise.mjs); written at the end whatever the outcome. */
const RECORD_FILE = process.env.E2E_RECORD ? resolve(process.env.E2E_RECORD) : undefined;
/** Every call's tool and label, kept whether or not E2E_RECORD is set: the
 * tool-to-case table is checked against it when the run ends. */
const calledCases = [];
const record = { calls: [], context: { home: undefined, temps, ports: [] } };

/** The one place a tool is called: records request and result (or the
 * thrown error) when E2E_RECORD is set. A `poll` call repeats until ready,
 * so how many there are varies; normalise.mjs keeps the last of a run. */
async function callTool(tool, args, { label, poll = false } = {}) {
  calledCases.push({ tool, label });
  const entry = RECORD_FILE ? { tool, label, args, ...(poll ? { poll } : {}) } : undefined;
  if (entry) record.calls.push(entry);
  try {
    const res = await state.client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: CALL_TIMEOUT_MS,
    });
    if (entry) entry.result = res;
    return res;
  } catch (e) {
    if (entry) entry.thrown = errorText(e);
    throw e;
  }
}

const text = (res) =>
  (res?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

function json(res) {
  try {
    return JSON.parse(res?.content?.[0]?.text ?? '');
  } catch {
    return null;
  }
}

/** One MCP tool call: must succeed, then `check(body, text, res)` must return true
 * (or a string saying what is wrong). Prints `tool ok ms`, or `label ok ms`
 * when a second check of the same tool needs its own name. */
async function call(tool, args, check, { print = true, label = tool, poll = false } = {}) {
  return recordOnly(label, () => assertedCall(tool, args, check, { print, label, poll }));
}

async function assertedCall(tool, args, check, { print, label, poll }) {
  const short = label.replace(/^browser\./, '');
  const t = now();
  let res;
  try {
    res = await callTool(tool, args, { label, poll });
  } catch (e) {
    throw new StepFailure(short, errorText(e));
  }
  const ms = Math.round(now() - t);
  if (res.isError) throw new StepFailure(short, `tool error: ${text(res).slice(0, 300)}`);
  let verdict = check ? check(json(res), text(res), res) : true;
  if (print && EXPECT_FAIL === short) verdict = 'forced failure (E2E_EXPECT_FAIL)';
  if (verdict !== true) throw new StepFailure(short, `${String(verdict)} (${String(ms)} ms)`);
  if (print) console.log(`${label} ok ${String(ms)}`);
  return res;
}

/** One MCP tool call whose refusal is the expected outcome: never throws on
 * a tool error, returns `{ isError, body, text }` for the caller to judge. */
async function attempt(tool, args, label, { poll = false } = {}) {
  let res;
  try {
    res = await callTool(tool, args, { label, poll });
  } catch (e) {
    throw new StepFailure(label, errorText(e));
  }
  return { isError: res.isError === true, body: json(res), text: text(res) };
}

/** Walk wrap_up's step-1 report for the pending reader with this name. */
function findReaderId(node, name) {
  if (!node || typeof node !== 'object') return undefined;
  if (node.name === name && Number.isInteger(node.id)) return node.id;
  for (const v of Object.values(node)) {
    const r = findReaderId(v, name);
    if (r !== undefined) return r;
  }
  return undefined;
}

async function main() {
  const chromePath = resolveChrome();
  const [wsPort, ipcPort, cdpPort] = [await freePort(), await freePort(), await freePort()];

  // The test page over http (a real origin, like an app; not file://).
  const html = readFileSync(PAGE_FILE);
  // Two attachment files for the download steps (answered again on every GET:
  // selector mode re-fetches the URL Chrome reported); everything else is the page.
  const frameHtml = readFileSync(FRAME_FILE);
  const fixtures = {
    '/frame.html': frameHtml,
    '/capture.html': readFileSync(CAPTURE_FILE),
    '/interact.html': readFileSync(join(E2E_DIR, 'pages/interact.html')),
    '/opened.html': readFileSync(join(E2E_DIR, 'pages/opened.html')),
    '/opener.html': readFileSync(join(E2E_DIR, 'pages/opener.html')),
    '/dialog-flow.html': readFileSync(join(E2E_DIR, 'pages/dialog-flow.html')),
    '/select.html': readFileSync(join(E2E_DIR, 'pages/select.html')),
    '/history.html': readFileSync(join(E2E_DIR, 'pages/history.html')),
    '/scroll.html': readFileSync(join(E2E_DIR, 'pages/scroll.html')),
    '/read.html': readFileSync(join(E2E_DIR, 'pages/read.html')),
    '/flow-read.html': readFileSync(join(E2E_DIR, 'pages/flow-read.html')),
  };
  state.http = createServer((q, r) => {
    const path = (q.url ?? '/').split('?')[0];
    if (Object.hasOwn(fixtures, path)) {
      r.writeHead(200, { 'content-type': 'text/html' });
      r.end(fixtures[path]);
      return;
    }
    if (path === '/data.json') {
      r.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      r.end(DATA_BODY);
      return;
    }
    if (serveDownloadSituation(q, r, path)) return;
    const file = ATTACHMENTS[path];
    if (file) {
      r.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${file.name}"`,
        'content-length': file.bytes.length,
      });
      r.end(file.bytes);
      return;
    }
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end(html);
  });
  await new Promise((r) => state.http.listen(0, '127.0.0.1', r));
  const page = `http://127.0.0.1:${String(state.http.address().port)}/`;

  // Temp data dir with the instruction refresh off, and a temp HOME: on boot
  // the server rewrites outdated agent-instruction blocks under HOME.
  const dataDir = mkdtempSync(join(tmpdir(), 'bl-e2e-data-'));
  temps.push(dataDir);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ instructionsAutoRefresh: false }));
  const homeDir = mkdtempSync(join(tmpdir(), 'bl-e2e-home-'));
  temps.push(homeDir);
  record.context.home = homeDir;
  record.context.ports.push(wsPort, ipcPort, cdpPort, state.http.address().port);
  const extDir = extensionCopy(wsPort);
  temps.push(extDir);
  // The same build without the manifest `key`: another id, which the bridge
  // must refuse (exact Origin, since 1.0.0).
  const keylessDir = extensionCopy(wsPort, { withoutKey: true });
  temps.push(keylessDir);

  // 1. Chrome + the extension.
  const pinnedId = await pinnedExtensionId();
  const { version, extId, loadedKeylessId, loadMode } = await startChrome(
    chromePath,
    cdpPort,
    extDir,
    keylessDir,
    pinnedId,
  );
  const { cdp } = state;
  browserSeen.jsonVersion = version;
  try {
    browserSeen.cdpVersion = await cdp.send('Browser.getVersion');
  } catch {
    // recorded as null; the extension.id line below still names the browser
  }
  // The manifest `key` pins the id; the patched temp copy must keep it.
  if (extId !== pinnedId) {
    throw new StepFailure('extension.id', `Chrome assigned ${extId}, the server pins ${pinnedId}`);
  }
  console.log(`extension.id ok ${extId} (${version.Browser}, loaded with ${loadMode})`);
  const sw = await waitServiceWorker(cdp, extId, 15_000);

  // 2. The server, stdio MCP, isolated.
  const serverEnv = isolatedServerEnv({ wsPort, ipcPort, dataDir, homeDir });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_CLI],
    env: serverEnv,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d) => {
    serverStderr += String(d);
  });
  state.client = new Client({ name: 'browser-link-e2e', version: '0.0.0' });
  await state.client.connect(transport);
  serverPid = transport.pid ?? undefined;
  await waitHttp(`http://127.0.0.1:${String(wsPort)}/version`, 15_000);
  for (const port of DEFAULT_PORTS) {
    if (serverPid && portOwners(port).includes(serverPid)) {
      throw new StepFailure('isolation', `the e2e server holds default port ${String(port)}`);
    }
  }

  // 3. Open the page as a tab and read its chrome tab id from the worker.
  await cdp.send('Target.createTarget', { url: page });
  const { sessionId: swSession } = await cdp.send('Target.attachToTarget', {
    targetId: sw.targetId,
    flatten: true,
  });
  // Adapter coverage: count calls in the worker from before the tab connects
  // (the adapters are built on connect), checked after the tool calls.
  if (ADAPTER_COVERAGE) {
    await cdp.send('Profiler.enable', {}, swSession);
    await cdp.send(
      'Profiler.startPreciseCoverage',
      { callCount: true, detailed: false },
      swSession,
    );
  }
  const tabId = await evaluateUntil(
    cdp,
    `chrome.tabs.query({}).then(ts => (ts.find(t => t.url === ${jsLiteral(page)} && t.status === 'complete') || {}).id ?? null)`,
    swSession,
    15_000,
  );

  // 4. Connect it with the popup's own message, from an extension page
  //    (a worker's runtime.sendMessage never reaches its own onMessage).
  const { targetId: popupTarget } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/popup.html`,
  });
  const { sessionId: popupSession } = await cdp.send('Target.attachToTarget', {
    targetId: popupTarget,
    flatten: true,
  });
  const connected = await evaluateUntil(
    cdp,
    `chrome.runtime.sendMessage(${jsLiteral({ action: 'connect', tabId })})`,
    popupSession,
    15_000,
  );
  if (!connected.ok) throw new StepFailure('connect', JSON.stringify(connected));
  await cdp.send('Target.closeTarget', { targetId: popupTarget });

  // The worker reads the bridge's handshake verdict cross-origin (what the
  // popup falls back on when an upgrade is refused): accepted here.
  const verdict = await cdp.evaluate(
    `fetch('http://127.0.0.1:${String(wsPort)}/handshake-check', { cache: 'no-store' }).then((r) => r.text())`,
    swSession,
  );
  if (verdict !== '{"accepted":true}') throw new StepFailure('handshake-check', verdict);
  console.log(`handshake-check ok ${verdict}`);

  // Informational: the Origin the worker's WebSocket and fetch announce.
  const { port: probePort, seen, close: closeProbe } = await originProbe();
  try {
    await cdp.evaluate(
      `(async () => {
        await new Promise((res) => {
          const ws = new WebSocket('ws://127.0.0.1:${String(probePort)}');
          ws.onclose = () => res(true);
        });
        try { await fetch('http://127.0.0.1:${String(probePort)}/', { cache: 'no-store' }); } catch {}
        return true;
      })()`,
      swSession,
    );
  } finally {
    closeProbe();
  }
  console.log(
    `worker.origin websocket=${String(seen.websocket)} fetch=${String(seen.fetch)} sec-fetch-site=${String(seen.fetchSite)}`,
  );

  // 5. The calls.
  const tl = now();
  // Ready means listed WITH its page fingerprint (`build`, `view_sig`). The
  // observer pushes them as soon as it is installed on this already-loaded
  // page, before the tab's bridge socket is registered; the extension keeps
  // that report and delivers it on registration, so no navigation is needed.
  // All list_tabs polls stay consecutive, so only the last, ready one is kept
  // (normalise.mjs collapsePolls).
  const ready = (t) =>
    t.url === page && typeof t.build === 'string' && typeof t.view_sig === 'string';
  let tab;
  while (!tab) {
    const r = await call('browser.list_tabs', {}, undefined, { print: false, poll: true });
    const tabs = json(r);
    tab = Array.isArray(tabs) ? tabs.find(ready) : undefined;
    if (!tab && now() - tl > CALL_TIMEOUT_MS) {
      throw new StepFailure(
        'list_tabs',
        'the connected tab was never listed with its page fingerprint (build, view_sig)',
      );
    }
    if (!tab) await sleep(100);
  }
  if (EXPECT_FAIL === 'list_tabs') {
    throw new StepFailure('list_tabs', 'forced failure (E2E_EXPECT_FAIL)');
  }
  console.log(`browser.list_tabs ok ${String(Math.round(now() - tl))}`);
  const T = tab.tab_id;

  const met = (_b, t) => /"met":\s*true/.test(t) || 'expect not met';
  await call(
    'browser.snapshot',
    { tab_id: T },
    (_b, t) => t.includes('Add item') || 'snapshot lacks the Add item button',
  );
  const found = await call(
    'browser.find',
    { tab_id: T, text: 'Add item', role: 'button' },
    (_b, t) => refOf(t) !== undefined || 'no ref returned',
  );
  const ref = refOf(text(found));
  await call(
    'browser.type',
    { tab_id: T, selector: '#name', text: 'alpha' },
    (b) => b?.sensitive_field === false || `sensitive_field is ${String(b?.sensitive_field)}`,
  );
  // A password field is reported, and the trail stores the marker, not the text.
  await call(
    'browser.type',
    { tab_id: T, selector: '#pw', text: 'e2e-secret' },
    (b) => b?.sensitive_field === true || `sensitive_field is ${String(b?.sensitive_field)}`,
    { label: 'browser.type.sensitive' },
  );
  await call(
    'browser.activity',
    { tool: 'browser.type', limit: 1 },
    (b, t) =>
      (b?.records?.[0]?.payload === '[sensitive field]' && !t.includes('e2e-secret')) ||
      `stored payload is ${JSON.stringify(b?.records?.[0]?.payload)}`,
    { label: 'browser.activity.sensitive' },
  );
  await call('browser.click', { tab_id: T, ref, expect: { text_appears: 'Added: alpha' } }, met);
  await call(
    'browser.wait_for',
    { tab_id: T, selector: '#done', condition: 'visible', timeout_ms: 5000 },
    (b) => b?.matched === true || 'not matched',
  );
  await call(
    'browser.press',
    { tab_id: T, key: 'Enter', selector: '#name', expect: { text_appears: 'Items: 2' } },
    met,
  );
  // browser.read runs only a KEPT reader: evaluate names it, wrap_up keeps it.
  const setup = { print: false };
  const reader = 'item-count-text';
  await call(
    'browser.evaluate',
    { tab_id: T, expression: "document.querySelector('#count').textContent", as: reader },
    undefined,
    setup,
  );
  const report = await call('browser.wrap_up', {}, undefined, setup);
  const id = findReaderId(json(report), reader);
  if (id === undefined) throw new StepFailure('read', 'wrap_up did not offer the reader');
  await call('browser.wrap_up', { readers: { keep: [{ id, name: reader }] } }, undefined, setup);
  await call(
    'browser.read',
    { tab_id: T, name: reader },
    (_b, t) => t.includes('Items: 2') || `unexpected: ${t.slice(0, 100)}`,
  );
  // The press's submit hid #done and reveals it 300 ms later (index.html).
  // Left pending, that reveal lands either before the flow or inside its
  // first step's settle window, depending on how long the calls above took,
  // and the step that counts the mutation varies from run to run. One
  // wait_for call (not a polled evaluate: pending_wrap_up stays fixed) lets
  // it land before the flow starts.
  await call(
    'browser.wait_for',
    { tab_id: T, selector: '#done', condition: 'visible', timeout_ms: 5000 },
    (b) => b?.matched === true || 'not matched',
    setup,
  );
  await call(
    'browser.flow',
    {
      tab_id: T,
      steps: [
        { type: { selector: '#name', text: 'gamma', clear: true } },
        { find: { text: 'Add item', role: 'button' } },
        { click: { expect: { text_appears: 'Items: 3' } } },
        { wait_for: { selector: '#done', condition: 'visible' } },
      ],
    },
    (_b, t) => !/"ok":\s*false/.test(t) || 'a step failed',
  );

  await errorPaths(T);
  await ruleChecks(T);
  // Right after the rule checks left the page scrolled: where a miss was
  // seen. Recorded, not thrown, so the steps below still run; it fails the run.
  for (const step of [clickAfterScroll, clickFrameElement, clickOpensDialog]) {
    try {
      await step(T);
    } catch (e) {
      if (!(e instanceof StepFailure)) throw e;
      console.log(`e2e: FAIL ${errorText(e)}`);
      deferredFailures.push(e.step);
    }
  }
  // The download steps start scrolled to the bottom, away from #dl: the
  // selector capture must scroll its target into view and still land on it.
  await scrollToBottom(T);

  await downloadChecks({
    T,
    origin: new URL(page).origin,
    downloadsDir: join(dataDir, 'downloads'),
    cdp,
    swSession,
  });
  await recorded(() => downloadStressAfterScroll(T, join(dataDir, 'downloads')));

  await pageReadAndCapture(T, page);

  await dragPermissionTabsFlows(T, page, cdp);

  await recorded(() => recordingChecks(cdp, extId, swSession, page));

  await windowChecks(cdp, extId);

  if (ADAPTER_COVERAGE) {
    const contract = await inWorkerContract(cdp, swSession, extDir);
    await adapterCoverage(cdp, swSession, extDir, extId, contract);
  }

  // Since 1.0.0 the bridge accepts only an Origin exactly equal to
  // chrome-extension://<pinned id> (or a configured id; none here), so the
  // connected tab and the nine calls above prove that this browser's
  // service-worker socket announced the pinned Origin.
  console.log(
    `bridge.origin ok ${String(version.Browser)} announced chrome-extension://${extId} and the bridge accepted it (exact Origin enforced)`,
  );

  await languageChecks(cdp, extId);

  // A second extension (another id) tries to connect and must be refused.
  const keylessId =
    loadedKeylessId ?? (await cdp.send('Extensions.loadUnpacked', { path: keylessDir })).id;
  await refusedExtension(cdp, swSession, page, keylessId);

  await cdpDirectChecks({ chromePath, serverEnv, page });

  // A native select, on a page of its own.
  await recorded(() =>
    selectChecks(T, page, '', {
      type: 'browser.type.select',
      option: 'browser.click.option',
      label: 'browser.select.label',
      same: 'browser.select.same',
      multiple: 'browser.select.multiple',
      disabled: 'browser.select.disabled-option',
      notSelect: 'browser.select.not-select',
    }),
  );
  // Back, forward and reload through browser.navigate.
  await recorded(() =>
    historyChecks(T, page, '', {
      back: 'browser.navigate.history.back',
      forward: 'browser.navigate.history.forward',
      reload: 'browser.navigate.history.reload',
      noForward: 'browser.navigate.history.no-forward',
      both: 'browser.navigate.history.both',
    }),
  );
  // browser.scroll, on a page of its own.
  await recorded(() =>
    scrollChecks(T, page, '', {
      bottom: 'browser.scroll.bottom',
      toSelector: 'browser.scroll.to-selector',
      by: 'browser.scroll.by',
      within: 'browser.scroll.within',
      notScrollable: 'browser.scroll.not-scrollable',
      notFound: 'browser.scroll.not-found',
      both: 'browser.scroll.both',
    }),
  );
  // browser.read's structural mode, on a page of its own.
  await recorded(() =>
    readChecks(T, page, '', {
      table: 'browser.read.table',
      page: 'browser.read.page',
      shadow: 'browser.read.shadow',
      waitShort: 'browser.read.wait-short',
      invalid: 'browser.read.invalid',
      both: 'browser.read.both',
    }),
  );
  // A failed find step: the bounded failure, no snapshot.
  await recorded(() => flowFailureFind(T, page, ''));
  // Last on the extension's tab: a flow step that opens a dialog.
  await recorded(() =>
    recordOnly('browser.flow.opens-dialog', () => flowOpensDialog(T, page, '', state.cdp)),
  );
  // Final section, after every existing case of both transports: a flow that
  // clicks, then reads the rows it showed. Its ok flows
  // add to pending_wrap_up and its reads take doc and flow ids, which every
  // later result carries, so nothing may run after it.
  await recorded(() =>
    flowReadChecks(T, page, '', {
      read: 'browser.flow.read-list',
      repeat: 'browser.flow.read-list-repeat',
      detach: 'browser.flow.read-list-detach',
    }),
  );
  await recorded(() =>
    flowReadChecks(state.cdpTab, page, '.cdp', {
      read: 'browser.flow.read-list.cdp',
      repeat: 'browser.flow.read-list-repeat.cdp',
      detach: 'browser.flow.read-list-detach.cdp',
    }),
  );
}

/**
 * Flow recording by demonstration, on a tab of its own: the
 * popup's own messages (`startRecording`, `recordingStatus`, `stopRecording`,
 * `discardRecording`) over a tab connected for the purpose. A real click is
 * captured, a real navigation adds its `wait_for` step and re-installs the
 * recorder, Stop keeps both steps for review, Discard clears them, and
 * turning the setting off during a recording discards it at once. No tool
 * call is made, so the run's record is untouched; the worker's adapter for
 * tab events is reached here.
 */
async function recordingChecks(cdp, extId, swSession, page) {
  const t = now();
  const url = new URL(`interact.html?rec=${String(Date.now())}`, page).href;
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId: tabSession } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  await evaluateUntil(cdp, `document.readyState === 'complete'`, tabSession, 15_000);
  const tabId = await evaluateUntil(
    cdp,
    `chrome.tabs.query({}).then(ts => (ts.find(t => t.url === ${jsLiteral(url)} && t.status === 'complete') || {}).id ?? null)`,
    swSession,
    15_000,
  );
  const popup = await openPage(cdp, extId, 'popup.html');
  const ask = (message) =>
    cdp.evaluate(
      `chrome.runtime.sendMessage(${jsLiteral({ ...message, tabId })})`,
      popup.sessionId,
    );
  const statusIs = (what, want) =>
    evaluateUntil(
      cdp,
      `chrome.runtime.sendMessage(${jsLiteral({ action: 'recordingStatus', tabId })}).then((s) => (${want}) ? s : null)`,
      popup.sessionId,
      10_000,
    ).catch(() => {
      throw new StepFailure('recording', `the recording never reached: ${what}`);
    });
  const setting = (on) =>
    cdp.evaluate(
      `chrome.storage.local.set({ flowRecordingEnabled: ${String(on)} })`,
      popup.sessionId,
    );
  try {
    // The tab may already be connecting by itself (a tab Chrome opens is picked
    // up by the extension); either way it ends up connected.
    await ask({ action: 'connect' });
    await evaluateUntil(
      cdp,
      `chrome.runtime.sendMessage(${jsLiteral({ action: 'status', tabId })}).then((s) => s.connected)`,
      popup.sessionId,
      15_000,
    );

    // The setting is off by default: Record is refused until it is turned on.
    const refused = await ask({ action: 'startRecording' });
    if (refused?.ok !== false || refused.code !== 'recording-disabled') {
      throw new StepFailure('recording', `start with the setting off: ${JSON.stringify(refused)}`);
    }
    await setting(true);
    let started;
    for (let i = 0; i < 50 && !started?.ok; i++) {
      started = await ask({ action: 'startRecording' });
      if (!started.ok) await sleep(100);
    }
    if (!started?.ok) throw new StepFailure('recording', `start: ${JSON.stringify(started)}`);
    const again = await ask({ action: 'startRecording' });
    if (again?.code !== 'recording-in-progress') {
      throw new StepFailure('recording', `a second start: ${JSON.stringify(again)}`);
    }

    // A real (trusted) click on #tick is captured as one step.
    const at = await cdp.evaluate(
      `(() => { const r = document.querySelector('#tick').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
      tabSession,
    );
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send(
        'Input.dispatchMouseEvent',
        { type, x: at.x, y: at.y, button: 'left', clickCount: 1 },
        tabSession,
      );
    }
    await statusIs('one captured step', 's.active && s.stepCount === 1');

    // A navigation adds its wait_for step; the recorder is installed again.
    await cdp.send('Page.navigate', { url: new URL('opened.html', page).href }, tabSession);
    await statusIs('a navigation step', 's.active && s.stepCount === 2');

    const stopped = await ask({ action: 'stopRecording' });
    const want = [
      { click: { selector: '#tick' } },
      { wait_for: { expression: "document.readyState === 'complete'" } },
    ];
    if (JSON.stringify(stopped) !== JSON.stringify({ ok: true, steps: want, capped: false })) {
      throw new StepFailure('recording', `stop answered ${JSON.stringify(stopped)}`);
    }
    const review = await statusIs('review', 's.reviewing && !s.active');
    if (review.stepCount !== 2 || JSON.stringify(review.steps) !== JSON.stringify(want)) {
      throw new StepFailure('recording', `review shows ${JSON.stringify(review)}`);
    }
    const discarded = await ask({ action: 'discardRecording' });
    if (!discarded?.ok) throw new StepFailure('recording', `discard: ${JSON.stringify(discarded)}`);
    await statusIs('nothing left after Discard', '!s.active && !s.reviewing && s.stepCount === 0');

    // Turning the setting off WHILE recording discards the recording at once.
    const second = await ask({ action: 'startRecording' });
    if (!second?.ok) throw new StepFailure('recording', `second start: ${JSON.stringify(second)}`);
    await statusIs('an active second recording', 's.active');
    await setting(false);
    await statusIs('nothing left after the setting went off', '!s.active && !s.reviewing');
  } finally {
    await cdp
      .evaluate(`chrome.storage.local.remove('flowRecordingEnabled')`, popup.sessionId)
      .catch(() => undefined);
    await ask({ action: 'disconnect' }).catch(() => undefined);
    await cdp.send('Target.closeTarget', { targetId: popup.targetId }).catch(() => undefined);
    await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
  }
  stepDone('recording', t);
}

/**
 * The Activity and Admin windows, through the popup's own messages
 * (`openActivityWindow`, `openAdminWindow`): each opens its page in a popup
 * window, a second ask focuses that same window instead of opening another,
 * and once it is closed the next ask opens a fresh one. No tool call is made,
 * so the run's record is untouched; the worker's `Windows` adapter and
 * `Runtime.pageUrl` are reached here.
 */
async function windowChecks(cdp, extId) {
  const t = now();
  const popup = await openPage(cdp, extId, 'popup.html');
  const ask = (action) =>
    cdp.evaluate(`chrome.runtime.sendMessage(${jsLiteral({ action })})`, popup.sessionId);
  const close = (windowId) =>
    cdp.evaluate(`chrome.windows.remove(${String(windowId)})`, popup.sessionId);
  const opened = [];
  try {
    for (const [action, page] of [
      ['openActivityWindow', 'activity.html'],
      ['openAdminWindow', 'admin.html'],
    ]) {
      const first = await ask(action);
      if (first?.ok !== true || !(first.windowId > 0)) {
        throw new StepFailure('windows', `${action}: ${JSON.stringify(first)}`);
      }
      opened.push(first.windowId);
      const shows = await cdp.evaluate(
        `chrome.windows.get(${String(first.windowId)}, { populate: true }).then((w) => w.type + ' ' + (w.tabs?.[0]?.pendingUrl || w.tabs?.[0]?.url || ''))`,
        popup.sessionId,
      );
      if (shows !== `popup chrome-extension://${extId}/${page}`) {
        throw new StepFailure('windows', `${action} opened ${String(shows)}`);
      }
      const again = await ask(action);
      if (again?.windowId !== first.windowId) {
        throw new StepFailure('windows', `${action} again: ${JSON.stringify(again)}, not focus`);
      }
      await close(first.windowId);
      const fresh = await ask(action);
      if (!(fresh?.windowId > 0) || fresh.windowId === first.windowId) {
        throw new StepFailure('windows', `${action} after close: ${JSON.stringify(fresh)}`);
      }
      opened.push(fresh.windowId);
    }
  } finally {
    for (const windowId of opened) await close(windowId).catch(() => undefined);
    await cdp.send('Target.closeTarget', { targetId: popup.targetId }).catch(() => undefined);
  }
  stepDone('windows', t);
}

/**
 * cdp-direct, the second transport (cdp-direct.mjs): a second headless Chrome
 * without the extension, on its own free debugging port; the built CLI enables
 * cdp-direct on that port and records a grant in the run's isolated data dir
 * while the server runs (the gate reads both on every call); then the same
 * server drives the Chrome's tab directly. One case per tool the catalogue
 * lists, each asserting its effect, and the click-on-a-missing-selector error
 * with its exact text (the extension's error.action answers the same).
 */
async function cdpDirectChecks({ chromePath, serverEnv, page }) {
  const t0 = now();
  const port = await freePort();
  record.context.ports.push(port);
  state.cdpChrome = launchChrome({ chromePath, port });
  temps.push(state.cdpChrome.profile);
  const version = await waitChromeDevtools(state.cdpChrome, port, 'cdp-direct');
  state.cdpChromeCdp = await Cdp.open(version.webSocketDebuggerUrl);
  try {
    enableCdpDirect({ serverCli: SERVER_CLI, env: serverEnv, port });
  } catch (e) {
    throw new StepFailure('cdp.enable', errorText(e));
  }

  // The Chrome's one page (about:blank) is listed as a cdp: tab.
  const tl = now();
  let tab;
  while (!tab) {
    const r = await call('browser.list_tabs', {}, undefined, {
      print: false,
      poll: true,
      label: 'browser.list_tabs.cdp',
    });
    tab = cdpTabOf(json(r));
    if (!tab && now() - tl > CALL_TIMEOUT_MS) {
      throw new StepFailure('list_tabs.cdp', 'no cdp: tab listed after enable and grant');
    }
    if (!tab) await sleep(100);
  }
  const C = tab.tab_id;
  const target = `${page}?cdp`;

  await call(
    'browser.navigate',
    { tab_id: C, url: target },
    (b) => b?.url === target || `landed on ${JSON.stringify(b?.url)}`,
    { label: 'browser.navigate.cdp' },
  );
  await call(
    'browser.snapshot',
    { tab_id: C },
    (_b, t) => t.includes('Add item') || 'snapshot lacks the Add item button',
    { label: 'browser.snapshot.cdp' },
  );
  const found = await call(
    'browser.find',
    { tab_id: C, text: 'Add item', role: 'button' },
    (_b, t) => refOf(t) !== undefined || 'no ref returned',
    { label: 'browser.find.cdp' },
  );
  const ref = refOf(text(found));
  await call(
    'browser.type',
    { tab_id: C, selector: '#name', text: 'delta' },
    (b) => b?.sensitive_field === false || `sensitive_field is ${String(b?.sensitive_field)}`,
    { label: 'browser.type.cdp' },
  );
  // The typed text is in the field (the click below also submits it).
  // A string value comes back as the text itself.
  await call(
    'browser.evaluate',
    { tab_id: C, expression: "document.querySelector('#name').value" },
    (_b, t) => t === 'delta' || `#name holds ${JSON.stringify(t)}`,
    { label: 'browser.evaluate.value.cdp' },
  );
  await call(
    'browser.click',
    { tab_id: C, ref, expect: { text_appears: 'Added: delta' } },
    (_b, t) => /"met":\s*true/.test(t) || 'expect not met',
    { label: 'browser.click.cdp' },
  );
  await call(
    'browser.evaluate',
    { tab_id: C, expression: "document.querySelector('#count').textContent" },
    (_b, t) => t === 'Items: 1' || `#count is ${JSON.stringify(t)}`,
    { label: 'browser.evaluate.cdp' },
  );

  // An error case: the call must fail with exactly `want`.
  const expectCdpError = (label, tool, args, want) =>
    recordOnly(label, async () => {
      const t = now();
      const r = await attempt(tool, args, label);
      if (!r.isError || r.text !== want) {
        throw new StepFailure(
          label,
          `expected isError with exactly ${JSON.stringify(want)}; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
        );
      }
      stepDone(label, t);
    });

  // The error path: a click whose selector matches nothing.
  await expectCdpError(
    'error.action.cdp',
    'browser.click',
    { tab_id: C, selector: '#e2e-no-such-element' },
    'Error: Element not found: #e2e-no-such-element',
  );

  // A non-string selector is read as String(x), as on an extension tab:
  // the lookup is for "true", where cdp-direct used to look for "".
  await expectCdpError(
    'error.coerce.cdp',
    'browser.click',
    { tab_id: C, selector: true },
    'Error: Element not found: true',
  );
  // A non-string expression is evaluated as String(x) too.
  await call(
    'browser.evaluate',
    { tab_id: C, expression: 7 },
    (_b, t) => t === '7' || `7 evaluated to ${JSON.stringify(t)}`,
    { label: 'browser.evaluate.coerce.cdp' },
  );

  // The sensitive path on cdp-direct: the type into the password field reads
  // the focused field first, then its failing expectation is tagged
  // `sensitive`; the error is the executor's text, and the trail stores the
  // marker, never the typed text (the extension's error.sensitive, same text).
  await expectCdpError(
    'error.sensitive.cdp',
    'browser.type',
    {
      tab_id: C,
      selector: '#pw',
      text: 'e2e-secret-cdp',
      clear: true,
      settle_ms: 0,
      expect: { selector_appears: '#pw' },
    },
    'Error: expectation not met: selector_appears "#pw" was already present before the action',
  );
  await call(
    'browser.activity',
    { tool: 'browser.type', limit: 1 },
    (b, tx) =>
      (b?.records?.[0]?.payload === '[sensitive field]' && !tx.includes('e2e-secret-cdp')) ||
      `stored payload is ${JSON.stringify(b?.records?.[0]?.payload)}`,
    { label: 'browser.activity.error-sensitive.cdp' },
  );

  // canvas_screenshot on cdp-direct: the same backing store and crop the
  // extension's cases read (capture.html: a canvas, red left half, blue right).
  const describeCdp = (b) => JSON.stringify(b)?.slice(0, 300);
  const captureTarget = new URL(`capture.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: C, url: captureTarget },
    (b) => b?.url === captureTarget || `landed on ${describeCdp(b)}`,
    { print: false },
  );
  await call(
    'browser.canvas_screenshot',
    { tab_id: C },
    (b, _t, res) => {
      if (b?.ok !== true || b.format !== 'png') return `result ${describeCdp(b)}`;
      if (b.canvas_pixels?.w !== 64 || b.canvas_pixels?.h !== 32) {
        return `canvas_pixels ${describeCdp(b.canvas_pixels)}`;
      }
      if (b.canvas_size?.w !== 128 || b.canvas_size?.h !== 64) {
        return `canvas_size ${describeCdp(b.canvas_size)}`;
      }
      const { img, error } = pngOf(b, res);
      if (error) return error;
      if (img.width !== 64 || img.height !== 32) return `image is ${img.width}x${img.height}`;
      const [left, right] = [img.pixel(8, 16), img.pixel(56, 16)];
      return (
        (colorNear(left, RED) && colorNear(right, BLUE)) ||
        `left ${left.join(',')} / right ${right.join(',')}, expected red / blue`
      );
    },
    { label: 'browser.canvas_screenshot.cdp' },
  );
  await call(
    'browser.canvas_screenshot',
    { tab_id: C, region: { x: 32, y: 0, w: 32, h: 32 } },
    (b, _t, res) => {
      const r = b?.region;
      if (r?.x !== 32 || r?.y !== 0 || r?.w !== 32 || r?.h !== 32) {
        return `region ${describeCdp(r)}`;
      }
      const { img, error } = pngOf(b, res);
      if (error) return error;
      if (img.width !== 32 || img.height !== 32) return `crop is ${img.width}x${img.height}`;
      const corners = [img.pixel(0, 0), img.pixel(31, 31)];
      return corners.every((p) => colorNear(p, BLUE)) || `crop corners ${describeCdp(corners)}`;
    },
    { label: 'browser.canvas_screenshot.region.cdp' },
  );

  // console, network, network_body and a network_url wait on cdp-direct
  // The dial enabled Log and Network, so capture.html's three
  // console lines and its fetch are in the connection's buffers; the same
  // assertions as the extension's cases.
  await cdpCaptureChecks(C, captureTarget, describeCdp);

  // drag on cdp-direct: an HTML5 drag of #card onto #zone, then the same
  // drag as a flow step on a fresh load of the page; the page's drop handler
  // writes what the dragstart put in the dataTransfer (the extension's case).
  const droppedText = "JSON.stringify(document.querySelector('#dropped').textContent)";
  const expectDropped = (b, t) =>
    b?.value === 'dropped: e2e-card' ||
    t === '"dropped: e2e-card"' ||
    `#dropped is ${describeCdp(t)}`;
  const loadInteract = async () => {
    const url = new URL(`interact.html?n=${String(Date.now())}`, page).href;
    await call(
      'browser.navigate',
      { tab_id: C, url },
      (b) => b?.url === url || `landed on ${describeCdp(b)}`,
      { print: false },
    );
  };
  await loadInteract();
  await call(
    'browser.drag',
    { tab_id: C, from_selector: '#card', to_selector: '#zone', duration_ms: 300 },
    (b) =>
      (b?.drag_mode === 'html5' && b.from?.selector === '#card' && b.to?.selector === '#zone') ||
      `result ${describeCdp(b)}`,
    { label: 'browser.drag.cdp' },
  );
  await call('browser.evaluate', { tab_id: C, expression: droppedText }, expectDropped, {
    print: false,
    label: 'browser.drag.drop-check.cdp',
  });
  await loadInteract();
  await call(
    'browser.flow',
    {
      tab_id: C,
      steps: [{ drag: { from_selector: '#card', to_selector: '#zone', duration_ms: 300 } }],
    },
    (b) =>
      (b?.ok === true && b.steps_completed === 1 && b.results?.[0]?.drag_mode === 'html5') ||
      `flow ${describeCdp(b)}`,
    { label: 'browser.flow.drag-step.cdp' },
  );
  await call('browser.evaluate', { tab_id: C, expression: droppedText }, expectDropped, {
    print: false,
    label: 'browser.flow.drag-step.drop-check.cdp',
  });

  // set_permission on cdp-direct: a temporary Browser.setPermission
  // override on the tab's own connection; the page reads each state through
  // navigator.permissions (granted, denied, then back to prompt), and the
  // result carries the temporary note. An unsupported name fails with the
  // extension's text without the MV3 wording.
  const permissionOrigin = new URL(page).origin;
  const geolocationState =
    "navigator.permissions.query({ name: 'geolocation' }).then((s) => JSON.stringify(s.state))";
  for (const state_ of ['granted', 'denied', 'prompt']) {
    await call(
      'browser.set_permission',
      { tab_id: C, origin: permissionOrigin, name: 'geolocation', state: state_ },
      (b) =>
        (b?.origin === permissionOrigin &&
          b.name === 'geolocation' &&
          b.state === state_ &&
          b.applied_as === 'location' &&
          b.note === CDP_TEMPORARY_PERMISSION_NOTE) ||
        `result ${describeCdp(b)}`,
      { label: 'browser.set_permission.cdp' },
    );
    await call(
      'browser.evaluate',
      { tab_id: C, expression: geolocationState },
      (b, t) =>
        b?.value === JSON.stringify(state_) ||
        t === JSON.stringify(state_) ||
        `the page read ${describeCdp(t)}, expected ${state_}`,
      { print: false, label: 'browser.set_permission.read.cdp' },
    );
  }
  await expectCdpError(
    'error.set_permission-name.cdp',
    'browser.set_permission',
    { tab_id: C, origin: permissionOrigin, name: 'midi', state: 'granted' },
    "Error: set_permission: 'midi' is not supported. Supported names: geolocation, notifications, camera, microphone, clipboardReadWrite, clipboardSanitizedWrite, sensors.",
  );

  await waitForTabChecks(C, page, expectCdpError);

  // JavaScript dialogs on cdp-direct. Last on this tab: before
  // this the dialog strands it. A click on #alert-btn opens alert('e2e alert').
  const dialogPage = new URL(`?cdp-dialog&n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: C, url: dialogPage },
    (b) => b?.url === dialogPage || `landed on ${describeCdp(b)}`,
    { print: false },
  );
  // The click answers at once, saying a dialog opened (the extension's
  // answer, browser.click.opens-dialog); the field is asserted exactly.
  await call(
    'browser.click',
    { tab_id: C, selector: '#alert-btn', settle_ms: 0 },
    (b) =>
      (b?.hit_check === 'not_verifiable' && b.hit_check_note === CDP_DIALOG_NOTE) ||
      `click answered ${describeCdp(b)}`,
    { label: 'browser.click.opens-dialog.cdp' },
  );
  // dialog_respond closes it over the connection that saw it open.
  await call('browser.dialog_respond', { tab_id: C, accept: true }, undefined, {
    label: 'browser.dialog_respond.cdp',
  });
  // The page answers again.
  await call(
    'browser.evaluate',
    { tab_id: C, expression: "'resumed'" },
    (_b, t) => t === 'resumed' || `evaluate answered ${JSON.stringify(t)}`,
    { label: 'browser.evaluate.after-dialog.cdp' },
  );
  // A dialog open before the first call: the named error, not the bare
  // Page.enable timeout (it cannot be answered over cdp-direct).
  await dialogBeforeDial(
    state.cdpChromeCdp,
    page,
    expectCdpError,
    'Error: cdp-direct: the page did not answer Page.enable within 15 s; a JavaScript dialog opened while cdp-direct had no connection may be blocking it, or the page is unresponsive; close any dialog in the browser and retry.',
  );
  // A native select, on a page of its own.
  await recorded(() =>
    selectChecks(C, page, '.cdp', {
      type: 'browser.type.select.cdp',
      option: 'browser.click.option.cdp',
      label: 'browser.select.label.cdp',
      same: 'browser.select.same.cdp',
      multiple: 'browser.select.multiple.cdp',
      disabled: 'browser.select.disabled-option.cdp',
      notSelect: 'browser.select.not-select.cdp',
    }),
  );
  // Back, forward and reload through browser.navigate.
  await recorded(() =>
    historyChecks(C, page, '.cdp', {
      back: 'browser.navigate.history.back.cdp',
      forward: 'browser.navigate.history.forward.cdp',
      reload: 'browser.navigate.history.reload.cdp',
      noForward: 'browser.navigate.history.no-forward.cdp',
      both: 'browser.navigate.history.both.cdp',
    }),
  );
  // browser.scroll, on a page of its own.
  await recorded(() =>
    scrollChecks(C, page, '.cdp', {
      bottom: 'browser.scroll.bottom.cdp',
      toSelector: 'browser.scroll.to-selector.cdp',
      by: 'browser.scroll.by.cdp',
      within: 'browser.scroll.within.cdp',
      notScrollable: 'browser.scroll.not-scrollable.cdp',
      notFound: 'browser.scroll.not-found.cdp',
      both: 'browser.scroll.both.cdp',
    }),
  );
  // browser.read's structural mode, on a page of its own.
  await recorded(() =>
    readChecks(C, page, '.cdp', {
      table: 'browser.read.table.cdp',
      page: 'browser.read.page.cdp',
      shadow: 'browser.read.shadow.cdp',
      waitShort: 'browser.read.wait-short.cdp',
      invalid: 'browser.read.invalid.cdp',
      both: 'browser.read.both.cdp',
    }),
  );
  // A failed find step: the bounded failure, no snapshot.
  await recorded(() => flowFailureFind(C, page, '.cdp'));
  // Last on this tab: a flow step that opens a dialog.
  await recorded(() =>
    recordOnly('browser.flow.opens-dialog.cdp', () =>
      flowOpensDialog(C, page, '.cdp', state.cdpChromeCdp),
    ),
  );
  // Kept for the read_list flow cases, which run at the very end of the
  // whole run (main's final section).
  state.cdpTab = C;
  console.log(`cdp-direct ok${String(Math.round(now() - t0))} (all cases, Chrome start included)`);
}

/**
 * browser.wait_for_tab on a cdp: opener, on the static
 * opener.html fixture (every element opens /opened.html with its own query;
 * nothing is injected into the page).
 * - window.open from a click, and a target=_blank link: each wait, started
 *   together with its click as on the extension, answers the new cdp: tab,
 *   claimed; the new tab answers an evaluate.
 * - after-click: the click lands first and the wait starts after it, so the
 *   page is in discovery's first listing; the click was within 1.5 s, so it
 *   is returned.
 * - stale: a page opened 1.6 s before the wait (no action since) is not
 *   returned: the wait times out. This also shows that Chrome sends the
 *   first listing before its setDiscoverTargets answer: otherwise the page
 *   would be taken for a new one.
 * - ambiguous: two pages opened, then an action, then the wait: an error
 *   naming both, never a pick.
 * - unrelated: a page with no opener during the wait is ignored.
 * Each follow-up call runs on both builds (ids are read from the browser
 * when the base build refuses the wait), so the records stay aligned; every
 * page opened here is closed by url afterwards.
 */
async function waitForTabChecks(C, page, expectCdpError) {
  const browser = state.cdpChromeCdp;
  const describe = (b) => JSON.stringify(b)?.slice(0, 300);
  const at = (query) => new URL(`opened.html?${query}`, page).href;
  const opener = new URL('opener.html', page).href;
  const isNewTab = (b, url) =>
    (b?.matched === true &&
      typeof b.tab_id === 'string' &&
      b.tab_id.startsWith('cdp:') &&
      b.tab_id !== C &&
      b.url === url &&
      b.claimed === true) ||
    `result ${describe(b)}`;
  const timedOut = (b) =>
    (b?.matched === false && b.reason === 'timeout') || `result ${describe(b)}`;
  // The cdp: id of the page at `url`, read on the harness's own browser
  // session (the page may still be committing its url).
  const cdpTabAt = async (url) => {
    for (const t0 = now(); now() - t0 < 5_000; await sleep(50)) {
      const { targetInfos } = await browser.send('Target.getTargets');
      const info = targetInfos.find((i) => i.type === 'page' && i.url === url);
      if (info) return `cdp:${info.targetId}`;
    }
    throw new StepFailure('wait_for_tab.cdp', `no page at ${url}`);
  };
  const closeAt = async (url) => {
    const { targetInfos } = await browser.send('Target.getTargets');
    for (const info of targetInfos.filter((i) => i.type === 'page' && i.url === url)) {
      await Promise.race([
        browser.send('Target.closeTarget', { targetId: info.targetId }).catch(() => undefined),
        sleep(3000),
      ]);
    }
  };
  const click = (selector, label) =>
    call('browser.click', { tab_id: C, selector, settle_ms: 0 }, undefined, {
      print: false,
      label,
    });
  // The new tab answers an evaluate, under the id the wait gave (or, on the
  // base build, the one the browser has).
  const answers = async (waited, url, label) => {
    const id = json(waited)?.tab_id ?? (await cdpTabAt(url));
    await call(
      'browser.evaluate',
      { tab_id: id, expression: 'location.href' },
      (_b, t) => t === url || `the new tab is at ${JSON.stringify(t)}`,
      { label },
    );
  };

  await call(
    'browser.navigate',
    { tab_id: C, url: opener },
    (b) => b?.url === opener || `landed on ${describe(b)}`,
    { print: false },
  );

  // window.open from a click handler.
  const [byClick] = await Promise.all([
    call(
      'browser.wait_for_tab',
      { opened_from: C, url_substring: 'cdp-tab', timeout_ms: 15_000 },
      (b) => isNewTab(b, at('cdp-tab')),
      { label: 'browser.wait_for_tab.cdp' },
    ),
    click('#open-btn', 'browser.click.opens-tab.cdp'),
  ]);
  await answers(byClick, at('cdp-tab'), 'browser.evaluate.opened-tab.cdp');
  await closeAt(at('cdp-tab'));

  // A target=_blank link (Chrome gives it an implicit noopener; openerId is
  // still set).
  const [byLink] = await Promise.all([
    call(
      'browser.wait_for_tab',
      { opened_from: C, url_substring: 'cdp-link', timeout_ms: 15_000 },
      (b) => isNewTab(b, at('cdp-link')),
      { label: 'browser.wait_for_tab.blank-link.cdp' },
    ),
    click('#blank-link', 'browser.click.blank-link.cdp'),
  ]);
  await answers(byLink, at('cdp-link'), 'browser.evaluate.linked-tab.cdp');
  await closeAt(at('cdp-link'));

  // The click first, the wait after it: the page is in the first listing.
  await click('#after-link', 'browser.click.after-link.cdp');
  const afterClick = await call(
    'browser.wait_for_tab',
    { opened_from: C, url_substring: 'cdp-after', timeout_ms: 15_000 },
    (b) => isNewTab(b, at('cdp-after')),
    { label: 'browser.wait_for_tab.after-click.cdp' },
  );
  await answers(afterClick, at('cdp-after'), 'browser.evaluate.after-tab.cdp');
  await closeAt(at('cdp-after'));

  // A page opened 1.6 s before the wait, no action since: not returned.
  await click('#stale-link', 'browser.click.stale-link.cdp');
  await cdpTabAt(at('cdp-stale'));
  await sleep(1_600);
  await call(
    'browser.wait_for_tab',
    { opened_from: C, url_substring: 'cdp-stale', timeout_ms: 1_500 },
    timedOut,
    { label: 'browser.wait_for_tab.stale.cdp' },
  );
  await closeAt(at('cdp-stale'));

  // Two pages opened, both within 1.5 s: an error naming both. Each new tab
  // answers an evaluate first, so its id is named in the record before the
  // error text names it; then an action on the opener starts the window.
  await click('#two-a', 'browser.click.two-a.cdp');
  // The new page took the foreground: bring the opener back (the harness's
  // own session) so the second click's move check can answer.
  await cdpTabAt(at('cdp-two-a'));
  await browser.send('Target.activateTarget', { targetId: C.slice('cdp:'.length) });
  await click('#two-b', 'browser.click.two-b.cdp');
  const twoA = await cdpTabAt(at('cdp-two-a'));
  const twoB = await cdpTabAt(at('cdp-two-b'));
  for (const [id, url, label] of [
    [twoA, at('cdp-two-a'), 'browser.evaluate.two-a.cdp'],
    [twoB, at('cdp-two-b'), 'browser.evaluate.two-b.cdp'],
  ]) {
    await call(
      'browser.evaluate',
      { tab_id: id, expression: 'location.href' },
      (_b, t) => t === url || `the tab is at ${JSON.stringify(t)}`,
      { print: false, label },
    );
  }
  await call(
    'browser.evaluate',
    { tab_id: C, expression: "'acted'" },
    (_b, t) => t === 'acted' || `answered ${JSON.stringify(t)}`,
    { print: false, label: 'browser.evaluate.opener-acts.cdp' },
  );
  await expectCdpError(
    'error.wait-for-tab-ambiguous.cdp',
    'browser.wait_for_tab',
    { opened_from: C, url_substring: 'cdp-two', timeout_ms: 5_000 },
    `Error: cdp-direct: browser.wait_for_tab cannot tell which tab ${C} opened: 2 tabs it opened were already open when the wait started, within 1.5 s of its last action: ${twoA} (${at('cdp-two-a')}), ${twoB} (${at('cdp-two-b')}). Call browser.list_tabs and pick one.`,
  );
  await closeAt(at('cdp-two-a'));
  await closeAt(at('cdp-two-b'));

  // A page with no opener (the harness's own Target.createTarget) during the
  // wait: not reported, the wait times out. Narrowed by its url: the log's
  // 1.5 s replay would otherwise hand back an earlier tab-created, as it
  // would on the extension.
  await Promise.all([
    call(
      'browser.wait_for_tab',
      { opened_from: C, url_substring: 'cdp-lone', timeout_ms: 2_000 },
      timedOut,
      { label: 'browser.wait_for_tab.unrelated.cdp' },
    ),
    (async () => {
      await sleep(300);
      await browser.send('Target.createTarget', { url: at('cdp-lone') });
    })(),
  ]);
  await closeAt(at('cdp-lone'));
}

/**
 * A dialog already open when cdp-direct dials the tab: the
 * harness opens a fresh target, opens alert() in it from its own session
 * (a timer, so its Runtime.evaluate answers; that session never enables
 * Page), then the server's first call on the tab must fail with `want`. The
 * target is closed afterwards, whatever the answer.
 */
async function dialogBeforeDial(browser, page, expectCdpError, want) {
  const url = new URL(`?cdp-predialog&n=${String(Date.now())}`, page).href;
  const { targetId } = await browser.send('Target.createTarget', { url });
  try {
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    await evaluateUntil(
      browser,
      "document.readyState === 'complete' && !!document.querySelector('#alert-btn')",
      sessionId,
      15_000,
    );
    await browser.send(
      'Runtime.evaluate',
      { expression: "setTimeout(() => alert('e2e pre-dial'), 0)" },
      sessionId,
    );
    await sleep(700);
    await expectCdpError(
      'error.dialog-before-dial.cdp',
      'browser.evaluate',
      { tab_id: `cdp:${targetId}`, expression: "'unreachable'" },
      want,
    );
  } finally {
    await Promise.race([
      browser.send('Target.closeTarget', { targetId }).catch(() => undefined),
      sleep(3000),
    ]);
  }
}

/**
 * The in-worker contract run: the
 * adapters' contracts, bundled from the same sources with the same esbuild
 * options as background.js (checked on the embedded sources), evaluated in
 * the extension's service worker while coverage runs. First a teardown probe
 * (every case that creates a window, a tab, a page or a storage key fails on
 * purpose right after creating it), then the real run; after each, the
 * browser must hold exactly the tabs, windows and contract keys it held
 * before. Returns the evaluated text, which the coverage step maps like the
 * shipped bundle.
 */
async function inWorkerContract(cdp, swSession, extDir) {
  const t = now();
  const dir = mkdtempSync(join(tmpdir(), 'bl-e2e-contract-'));
  temps.push(dir);
  const { script, map } = await buildContract(dir);
  const mismatches = adapterSourceMismatches(
    JSON.parse(readFileSync(join(extDir, 'background.js.map'), 'utf8')),
    JSON.parse(readFileSync(map, 'utf8')),
  );
  if (mismatches.length > 0) throw new StepFailure('contract.sources', mismatches.join('; '));
  const bundle = `${readFileSync(script, 'utf8')}
//# sourceURL=${CONTRACT_SOURCE_URL}
`;
  const loaded = await cdp.send('Runtime.evaluate', { expression: bundle }, swSession);
  if (loaded.exceptionDetails) {
    throw new StepFailure('contract.load', loaded.exceptionDetails.text);
  }
  const run = (options) => {
    let timer;
    return Promise.race([
      cdp.evaluate(`globalThis.browserLinkContract(${jsLiteral(options)})`, swSession),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new StepFailure('contract.in-worker', `no answer in ${String(CONTRACT_TIMEOUT_MS)} ms`),
          );
        }, CONTRACT_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  // What the browser holds that a contract case may create: every tab, every
  // window, and the contract's storage keys.
  const held = `Promise.all([chrome.tabs.query({}), chrome.windows.getAll(), chrome.storage.local.get(null)]).then(([tabs, windows, stored]) => JSON.stringify({ tabs: tabs.map((x) => x.id).sort(), windows: windows.map((x) => x.id).sort(), keys: Object.keys(stored).filter((k) => k.startsWith('browser-link-contract:')) }))`;
  const leftNothing = async (step, before) => {
    try {
      await evaluateUntil(
        cdp,
        `${held}.then((now) => now === ${jsLiteral(before)})`,
        swSession,
        5_000,
      );
    } catch {
      const after = await cdp.evaluate(held, swSession);
      throw new StepFailure(step, `left behind: before ${before}, after ${after}`);
    }
  };

  // Teardown probe: each case that creates a window, a tab, a page or a key
  // fails on purpose right after creating it; the browser must hold exactly
  // what it held before.
  const beforeProbe = await cdp.evaluate(held, swSession);
  const probed = await run({ probe: true });
  const unforced = probed.filter((r) => r.ok || !String(r.error).includes('forced failure'));
  if (probed.length === 0 || unforced.length > 0) {
    throw new StepFailure(
      'contract.teardown',
      JSON.stringify(unforced.length > 0 ? unforced : probed),
    );
  }
  await leftNothing('contract.teardown', beforeProbe);
  console.log(
    `contract.teardown ok ${String(probed.length)} failing cases left no tab, window or key behind`,
  );

  const before = await cdp.evaluate(held, swSession);
  const results = await run({});
  const failed = results.filter((r) => !r.ok);
  if (results.length === 0 || failed.length > 0) {
    const list = failed.map((r) => `${r.name}: ${r.error}`).join('; ');
    throw new StepFailure('contract.in-worker', list || 'no contract case ran');
  }
  await leftNothing('contract.in-worker', before);
  const cases = results.map((r) => `${r.name} (${String(r.ms)} ms)`).join(', ');
  console.log(`contract.in-worker ok ${String(Math.round(now() - t))} ms: ${cases}`);
  return bundle;
}

/**
 * Adapter coverage: every function of every extension adapter was called by
 * the run so far, or by the in-worker contract run (V8 coverage of the
 * worker, adapter-coverage.mjs). A function with zero calls fails the run,
 * naming it.
 */
async function adapterCoverage(cdp, swSession, extDir, extId, contractBundle) {
  const { result } = await cdp.send('Profiler.takePreciseCoverage', {}, swSession);
  await cdp.send('Profiler.stopPreciseCoverage', {}, swSession);
  const url = `chrome-extension://${extId}/background.js`;
  const script = result.find((entry) => entry.url === url);
  if (!script) throw new StepFailure('adapter.coverage', `no coverage for ${url}`);
  const contractScript = result.find((entry) => entry.url === CONTRACT_SOURCE_URL);
  if (!contractScript) {
    throw new StepFailure('adapter.coverage', `no coverage for ${CONTRACT_SOURCE_URL}`);
  }
  const contract = { bundle: contractBundle, functions: contractScript.functions };
  const bundle = readFileSync(join(extDir, 'background.js'), 'utf8');
  const uncalled = uncalledAdapterFunctions(bundle, script.functions, contract);
  if (uncalled.length > 0) {
    const list = uncalled.map((u) => `${u.file}:${String(u.line)} ${u.name}`).join(', ');
    throw new StepFailure('adapter.coverage', `adapter functions never called: ${list}`);
  }
  const summary = adapterCoverageSummary(bundle, script.functions, contract);
  console.log(`adapter.coverage ok ${summary.join(', ')}`);
}

/**
 * A click whose target must first be scrolled into view must land on it.
 * Scrolled to the bottom, then #add (top of the page) is clicked five times
 * without `expect`: each ok:true result without `hit_element` claims the
 * click hit #add, so each must add one item.
 */
/**
 * A click on a frame element itself (here the cross-origin iframe): the
 * press is delivered into the child document, where the hit check cannot
 * see it, so the click must not fail and must say it was not verified.
 */
async function clickFrameElement(T) {
  const label = 'browser.click.frame-element';
  const t = now();
  const r = await attempt(
    'browser.click',
    { tab_id: T, selector: '#cross-frame', settle_ms: 0 },
    label,
  );
  if (r.isError || r.body?.hit_check !== 'not_verifiable' || !r.body?.hit_check_note) {
    throw new StepFailure('click.frame-element', `answer: ${r.text.slice(0, 400)}`);
  }
  stepDone(label, t);
}

/**
 * A click that opens a native alert: the page thread freezes until the
 * dialog is answered. The click must answer anyway, without failing, and
 * say a dialog opened; the dialog is closed afterwards in every case.
 */
async function clickOpensDialog(T) {
  const label = 'browser.click.opens-dialog';
  const t = now();
  const pending = attempt(
    'browser.click',
    { tab_id: T, selector: '#alert-btn', settle_ms: 0 },
    label,
  ).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  const early = await Promise.race([pending, sleep(8000).then(() => null)]);
  const closed = await attempt('browser.dialog_respond', { tab_id: T, accept: true }, label);
  const answer = early ?? (await Promise.race([pending, sleep(10_000).then(() => null)]));
  const dialog = `dialog_respond: ${closed.text.slice(0, 200)}`;
  if (early === null) {
    throw new StepFailure(
      'click.opens-dialog',
      `the click did not answer within 8 s while the alert was open; after closing it: ${answer ? (answer.error?.message ?? answer.value.text.slice(0, 300)) : 'still no answer'}; ${dialog}`,
    );
  }
  if (answer.error) throw answer.error;
  const r = answer.value;
  if (
    r.isError ||
    r.body?.hit_check !== 'not_verifiable' ||
    !/dialog/i.test(String(r.body?.hit_check_note)) ||
    closed.isError
  ) {
    throw new StepFailure('click.opens-dialog', `answer: ${r.text.slice(0, 400)}; ${dialog}`);
  }
  stepDone(label, t);
}

/**
 * A flow step that opens a dialog, on `tab` showing
 * dialog-flow.html: a click on #confirm-btn opens confirm(), and OK makes
 * the page itself open an alert. Foreground: the flow must answer at once,
 * a failure of the first step naming the dialog, with nothing run after it (#second
 * untouched) and the dialog left open for dialog_respond; the flow is not
 * `running` any more. Detached: its status ends `failed` naming the dialog.
 * Each time, answering the confirm and then the page's alert leaves no
 * dialog, and the page counted one confirm click and no second click (no
 * duplicate action, no step after the stop). Every call is labelled under
 * `browser.flow.opens-dialog`, the one prefix a build without the fix
 * differs on; the dialogs are answered before the case ends whatever the
 * answers were, and it runs last on its tab. `browser` is the harness's own
 * CDP connection to that tab's Chrome, used only to bring the tab to front.
 */
async function flowOpensDialog(tab, page, suffix, browser) {
  const label = `browser.flow.opens-dialog${suffix}`;
  const sub = (name) => `browser.flow.opens-dialog.${name}${suffix}`;
  const t = now();
  const steps = [
    { click: { selector: '#confirm-btn', settle_ms: 0 } },
    { click: { selector: '#second', settle_ms: 0 } },
  ];
  // The error names the dialog type; its message is only in `dialog`
  // (`error` carries no page text).
  const named = (text) =>
    /^dialog: a JavaScript confirm dialog/.test(text) && !text.includes('e2e flow confirm');
  const problems = [];

  const open = async () => {
    const url = new URL(`dialog-flow.html?n=${String(Date.now())}`, page).href;
    const r = await attempt('browser.navigate', { tab_id: tab, url }, sub('navigate'));
    if (r.isError || r.body?.url !== url) {
      throw new StepFailure(label, `navigate answered ${r.text.slice(0, 300)}`);
    }
    // In front, through the harness's own CDP connection (no tool call): by
    // now other windows cover the extension's tab, and a hidden tab's
    // timers are throttled past the click's move check.
    const { targetInfos } = await browser.send('Target.getTargets');
    const shown = targetInfos.find((i) => i.type === 'page' && i.url === url);
    if (shown) await browser.send('Target.activateTarget', { targetId: shown.targetId });
  };
  // The confirm, then the page's own alert after OK, then nothing: whatever
  // the build did, no dialog is left open (at most four more answers).
  const answer = async (when) => {
    const first = await attempt(
      'browser.dialog_respond',
      { tab_id: tab, accept: true },
      sub('respond'),
    );
    await sleep(300);
    const second = await attempt(
      'browser.dialog_respond',
      { tab_id: tab, accept: true },
      sub('respond-after-ok'),
    );
    await sleep(300);
    let extra = 0;
    for (;;) {
      const more = await attempt(
        'browser.dialog_respond',
        { tab_id: tab, accept: true },
        sub('respond-none'),
        { poll: true },
      );
      if (more.isError || extra >= 4) break;
      extra += 1;
      await sleep(300);
    }
    if (first.isError || second.isError || extra > 0) {
      problems.push(
        `${when}: dialogs answered: confirm ${first.isError ? `no (${first.text.slice(0, 120)})` : 'yes'}, alert ${second.isError ? `no (${second.text.slice(0, 120)})` : 'yes'}, ${String(extra)} more`,
      );
    }
  };
  const counts = async (when) => {
    const r = await attempt(
      'browser.evaluate',
      {
        tab_id: tab,
        expression:
          "[document.querySelector('#confirms').textContent, document.querySelector('#seconds').textContent].join()",
      },
      sub('counts'),
    );
    if (r.isError || r.text !== '1,0') {
      problems.push(
        `${when}: confirm clicks,second clicks = ${r.text.slice(0, 120)}, expected 1,0`,
      );
    }
  };

  // Foreground.
  await open();
  const pending = attempt('browser.flow', { tab_id: tab, steps }, label).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  const early = await Promise.race([pending, sleep(10_000).then(() => null)]);
  if (early === null) problems.push('foreground: the flow did not answer within 10 s');
  else if (early.error) problems.push(`foreground: ${errorText(early.error)}`);
  else {
    const b = early.value.body;
    if (
      early.value.isError ||
      b?.ok !== false ||
      b.failed_step !== 0 ||
      b.step_kind !== 'click' ||
      b.steps_completed !== 0 ||
      b.dialog?.type !== 'confirm' ||
      b.dialog?.message !== 'e2e flow confirm' ||
      b.failure?.class !== 'dialog' ||
      b.recovery_snapshot !== null ||
      !named(String(b.error))
    ) {
      problems.push(`foreground answered ${early.value.text.slice(0, 400)}`);
    }
    if (typeof b?.flow_id === 'string') {
      const s = await attempt(
        'browser.flow_status',
        { tab_id: tab, flow_id: b.flow_id },
        sub('status'),
      );
      if (s.isError || s.body?.state === 'running') {
        problems.push(`foreground status ${s.text.slice(0, 300)}`);
      }
    }
  }
  await answer('foreground');
  if (early === null) {
    const late = await Promise.race([pending, sleep(20_000).then(() => null)]);
    problems.push(
      `foreground answered after the dialogs: ${late === null ? 'still nothing' : late.error ? errorText(late.error) : late.value.text.slice(0, 300)}`,
    );
  }
  await sleep(500);
  await counts('foreground');

  // Detached.
  await open();
  const started = await attempt(
    'browser.flow',
    { tab_id: tab, steps, detach: true },
    sub('detached'),
  );
  const flowId = started.body?.flow_id;
  if (started.isError || started.body?.detached !== true || typeof flowId !== 'string') {
    problems.push(`detached launch ${started.text.slice(0, 300)}`);
  } else {
    let status;
    for (const t0 = now(); ; await sleep(100)) {
      status = await attempt(
        'browser.flow_status',
        { tab_id: tab, flow_id: flowId },
        sub('detached-status'),
        { poll: true },
      );
      if (status.isError || status.body?.state !== 'running' || now() - t0 > 10_000) break;
    }
    const s = status.body;
    if (
      status.isError ||
      s?.state !== 'failed' ||
      s.steps_completed !== 0 ||
      s.failed_step !== 0 ||
      s.step_kind !== 'click' ||
      s.error_class !== 'dialog' ||
      'failure' in s ||
      !named(String(s.error))
    ) {
      problems.push(`detached status ${status.text.slice(0, 400)}`);
    }
  }
  await answer('detached');
  await sleep(500);
  await counts('detached');

  if (problems.length) throw new StepFailure(label, problems.join(' | '));
  stepDone(label, t);
}

/**
 * browser.select on select.html, on the extension's tab
 * (suffix '') or a cdp-direct tab ('.cdp'). First the gap it closes: a
 * type into a native select answers ok and leaves the value unchanged, and
 * a click on an <option> is refused (now pointing at browser.select). Then
 * a pick by label (input then change seen by the page, `expect` met), the
 * same option again (changed false), one option of a multiple select (the
 * others deselected), and two refusals: a disabled option and a target that
 * is not a select. `L` names the cases, spelled out at each call site so
 * tool-cases.mjs finds them; the helper reads are labelled from `suffix`.
 */
async function selectChecks(tab, page, suffix, L) {
  const url = new URL(`select.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: tab, url },
    (b) => b?.url === url || `landed on ${JSON.stringify(b)?.slice(0, 200)}`,
    { print: false, label: `select.navigate${suffix}` },
  );
  // A page read whose answer must be `want`; labelled under the select
  // case it checks, so a record-only base run (no browser.select) skips it.
  const readIs = (expression, want, label) =>
    call(
      'browser.evaluate',
      { tab_id: tab, expression },
      (_b, t) => t === want || `the page holds ${JSON.stringify(t)}`,
      { print: false, label },
    );
  const failsWith = (label, tool, args, want) =>
    recordOnly(label, async () => {
      const t = now();
      const r = await attempt(tool, { tab_id: tab, ...args }, label);
      if (!r.isError || r.text !== want) {
        throw new StepFailure(
          label,
          `expected isError with exactly ${JSON.stringify(want)}; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
        );
      }
      stepDone(label, t);
    });

  // The gap: typing the label into the select answers ok, nothing changes.
  await call(
    'browser.type',
    { tab_id: tab, selector: '#size', text: 'Medium', settle_ms: 0 },
    (b) => b?.typed === 6 || `type answered ${JSON.stringify(b)?.slice(0, 200)}`,
    { label: L.type },
  );
  await call(
    'browser.evaluate',
    {
      tab_id: tab,
      expression:
        "document.querySelector('#size').value + ' ' + document.querySelector('#seen').textContent",
    },
    (_b, t) => t === 's none' || `after the type: ${JSON.stringify(t)}`,
    { label: `browser.type.select.value${suffix}` },
  );
  await failsWith(
    L.option,
    'browser.click',
    { selector: '#size option[value=m]' },
    'Error: Element #size option[value=m] is an <option> (or <optgroup>): clicking an option does nothing and it never selects it, so nothing was clicked; choose it with browser.select on its <select> (by value, label or index)',
  );

  await call(
    'browser.select',
    { tab_id: tab, selector: '#size', label: 'Medium', expect: { text_appears: 'change:m' } },
    (b) =>
      (b?.ok === true &&
        b.value === 'm' &&
        b.label === 'Medium' &&
        b.index === 1 &&
        b.changed === true &&
        b.selector === '#size' &&
        b.sensitive_field === false &&
        b.expect?.met === true) ||
      `select answered ${JSON.stringify(b)?.slice(0, 300)}`,
    { label: L.label },
  );
  await readIs(
    "document.querySelector('#seen').textContent",
    'input:m change:m',
    `browser.select.label.seen${suffix}`,
  );
  await call(
    'browser.select',
    { tab_id: tab, selector: '#size', value: 'm', settle_ms: 0 },
    (b) =>
      (b?.ok === true && b.changed === false && b.index === 1) ||
      `select answered ${JSON.stringify(b)?.slice(0, 300)}`,
    { label: L.same },
  );
  await call(
    'browser.select',
    { tab_id: tab, selector: '#tags', index: 1, settle_ms: 0 },
    (b) =>
      (b?.ok === true && b.value === 'b' && b.multiple === true && b.changed === true) ||
      `select answered ${JSON.stringify(b)?.slice(0, 300)}`,
    { label: L.multiple },
  );
  await readIs(
    "[...document.querySelector('#tags').selectedOptions].map((o) => o.value).join(',')",
    'b',
    `browser.select.multiple.value${suffix}`,
  );
  await failsWith(
    L.disabled,
    'browser.select',
    { selector: '#size', value: 'l', settle_ms: 0 },
    'Error: The option with value "l" of #size is disabled, so nothing was selected',
  );
  await failsWith(
    L.notSelect,
    'browser.select',
    { selector: '#seen', value: 'x', settle_ms: 0 },
    'Error: Element #seen is a <div>, not a native <select>, so nothing was selected: browser.select only sets a native <select>; for a custom dropdown, click it open, then click the option',
  );
}

/**
 * browser.navigate's `history` on history.html, on the
 * extension's tab (suffix '') or a cdp-direct tab ('.cdp'): to page A, then
 * B, back lands on A, forward on B, and reload on B again in a new document
 * (a mark the page held is gone). Two refusals: forward from the last entry
 * (nothing navigated, the tab stays on B) and url with history together.
 * `L` names the cases, spelled out at each call site so tool-cases.mjs
 * finds them; the helper calls are labelled from `suffix`.
 */
async function historyChecks(tab, page, suffix, L) {
  const n = String(Date.now());
  const urlA = new URL(`history.html?n=${n}&p=a`, page).href;
  const urlB = new URL(`history.html?n=${n}&p=b`, page).href;
  const landsOn = (url, title) => (b) =>
    (b?.url === url && b.title === title) || `landed on ${JSON.stringify(b)?.slice(0, 200)}`;
  await call('browser.navigate', { tab_id: tab, url: urlA }, landsOn(urlA, 'e2e history a'), {
    print: false,
    label: `history.navigate-a${suffix}`,
  });
  await call('browser.navigate', { tab_id: tab, url: urlB }, landsOn(urlB, 'e2e history b'), {
    print: false,
    label: `history.navigate-b${suffix}`,
  });
  await call('browser.navigate', { tab_id: tab, history: 'back' }, landsOn(urlA, 'e2e history a'), {
    label: L.back,
  });
  await call(
    'browser.navigate',
    { tab_id: tab, history: 'forward' },
    landsOn(urlB, 'e2e history b'),
    { label: L.forward },
  );
  // A mark in this document: a reload must answer a new one, at the same URL.
  await call(
    'browser.evaluate',
    { tab_id: tab, expression: "(window.__e2eHistoryMark = 'set')" },
    (_b, t) => t === 'set' || `mark answered ${JSON.stringify(t)}`,
    { print: false, label: `browser.navigate.history.mark${suffix}` },
  );
  await call(
    'browser.navigate',
    { tab_id: tab, history: 'reload' },
    landsOn(urlB, 'e2e history b'),
    { label: L.reload },
  );
  await call(
    'browser.evaluate',
    { tab_id: tab, expression: 'typeof window.__e2eHistoryMark' },
    (_b, t) => t === 'undefined' || `after the reload the mark is ${JSON.stringify(t)}`,
    { print: false, label: `browser.navigate.history.reloaded${suffix}` },
  );
  const failsWith = (label, args, want) =>
    recordOnly(label, async () => {
      const t = now();
      const r = await attempt('browser.navigate', { tab_id: tab, ...args }, label);
      if (!r.isError || r.text !== want) {
        throw new StepFailure(
          label,
          `expected isError with exactly ${JSON.stringify(want)}; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
        );
      }
      stepDone(label, t);
    });
  await failsWith(
    L.noForward,
    { history: 'forward' },
    'Error: cannot go forward: this tab has no later history entry, so nothing was navigated',
  );
  await failsWith(
    L.both,
    { url: urlA, history: 'back' },
    'Error: browser.navigate needs exactly one of url or history',
  );
  // Neither refusal moved the tab: it is still on B.
  await call(
    'browser.evaluate',
    { tab_id: tab, expression: 'location.href' },
    (_b, t) => t === urlB || `after the refusals the tab is on ${JSON.stringify(t)}`,
    { print: false, label: `browser.navigate.history.stayed${suffix}` },
  );
}

/**
 * browser.scroll on scroll.html, on the extension's tab
 * (suffix '') or a cdp-direct tab ('.cdp'): the page to its bottom (the
 * content it loads there appears, `expect` met), an element far up brought
 * to the middle of the viewport, `by` pixels from there, a pane scrolled to
 * its own bottom while the page stays, and three refusals: a `within` that
 * does not scroll, an unknown target, and both `to` and `by`. `L` names
 * the cases, spelled out at each call site so tool-cases.mjs finds them; the
 * helper reads are labelled from `suffix`.
 */
async function scrollChecks(tab, page, suffix, L) {
  const url = new URL(`scroll.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: tab, url },
    (b) => b?.url === url || `landed on ${JSON.stringify(b)?.slice(0, 200)}`,
    { print: false, label: `browser.scroll.bottom.navigate${suffix}` },
  );
  // A page read whose answer must be `want`; labelled under the scroll
  // case it checks, so a record-only base run (no browser.scroll) skips it.
  const readIs = (expression, want, label) =>
    call(
      'browser.evaluate',
      { tab_id: tab, expression },
      (_b, t) => t === want || `the page holds ${JSON.stringify(t)}`,
      { print: false, label },
    );
  const failsWith = (label, args, want) =>
    recordOnly(label, async () => {
      const t = now();
      const r = await attempt('browser.scroll', { tab_id: tab, ...args }, label);
      if (!r.isError || r.text !== want) {
        throw new StepFailure(
          label,
          `expected isError with exactly ${JSON.stringify(want)}; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
        );
      }
      stepDone(label, t);
    });
  const answered = (b) => `scroll answered ${JSON.stringify(b)?.slice(0, 300)}`;

  await call(
    'browser.scroll',
    {
      tab_id: tab,
      to: 'bottom',
      expect: { selector_appears: '#more', timeout_ms: 3000 },
    },
    (b) =>
      (b?.ok === true &&
        b.moved === true &&
        b.x === 0 &&
        b.y > 0 &&
        b.y === b.max_y &&
        b.expect?.met === true) ||
      answered(b),
    { label: L.bottom },
  );
  const toFar = await call(
    'browser.scroll',
    { tab_id: tab, to: '#far', settle_ms: 0 },
    (b) => (b?.ok === true && b.moved === true && b.y > 0 && b.y < b.max_y) || answered(b),
    { label: L.toSelector },
  );
  await readIs(
    "(() => { const r = document.getElementById('far').getBoundingClientRect(); return String(Math.abs(r.top + r.height / 2 - innerHeight / 2) <= 1); })()",
    'true',
    `browser.scroll.to-selector.centred${suffix}`,
  );
  // undefined on a base build that refuses the tool (record-only): its
  // follow-up checks fail and are recorded, they do not stop the run.
  const farY = json(toFar)?.y;
  await call(
    'browser.scroll',
    { tab_id: tab, by: { y: -100 }, settle_ms: 0 },
    (b) => (b?.ok === true && b.moved === true && b.y === farY - 100) || answered(b),
    { label: L.by },
  );
  await call(
    'browser.scroll',
    { tab_id: tab, to: 'bottom', within: '#pane', settle_ms: 0 },
    (b) => (b?.ok === true && b.moved === true && b.y === 480 && b.max_y === 480) || answered(b),
    { label: L.within },
  );
  await readIs(
    "String(document.getElementById('pane').scrollTop) + ' ' + String(Math.round(window.scrollY))",
    `480 ${String(farY - 100)}`,
    `browser.scroll.within.page-stays${suffix}`,
  );
  await failsWith(
    L.notScrollable,
    { to: 'bottom', within: '#flat', settle_ms: 0 },
    'Error: Element #flat is not scrollable (its overflow is visible), so nothing was scrolled: give within the element whose content scrolls (overflow auto or scroll), or leave within out to scroll the page',
  );
  await failsWith(L.notFound, { to: '#nope', settle_ms: 0 }, 'Error: Element not found: #nope');
  await failsWith(
    L.both,
    { to: 'top', by: { y: 10 } },
    'Error: browser.scroll needs exactly one of to or by',
  );
}

/**
 * browser.read's structural mode on read.html, on the
 * extension's tab and on a cdp: tab: rows and fields by selectors (text,
 * attr, value, checked, disabled, count; a hidden input's value withheld
 * and listed in hidden; a display:none row skipped), a window paged with
 * offset and marked as cut, rows in an open shadow root after the
 * document's, a min_rows wait that ends short, an invalid selector, and
 * rows passed with a name. A base build without the mode refuses every
 * call, so its results are undefined and read with ?.
 */
async function readChecks(tab, page, suffix, L) {
  const url = new URL(`read.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: tab, url },
    (b) => b?.url === url || `landed on ${JSON.stringify(b)?.slice(0, 200)}`,
    { print: false, label: `browser.read.table.navigate${suffix}` },
  );
  const answered = (b) => `read answered ${JSON.stringify(b)?.slice(0, 400)}`;
  // Key order differs between transports (the extension's answers arrive
  // with sorted keys): compare with keys sorted.
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  const failsWith = (label, args, matches) =>
    recordOnly(label, async () => {
      const t = now();
      const r = await attempt('browser.read', { tab_id: tab, ...args }, label);
      if (!r.isError || !matches(r.text)) {
        throw new StepFailure(
          label,
          `unexpected answer: isError=${String(r.isError)} ${JSON.stringify(r.text.slice(0, 400))}`,
        );
      }
      stepDone(label, t);
    });

  await call(
    'browser.read',
    {
      tab_id: tab,
      rows: '#orders tbody tr',
      fields: {
        id: { selector: '.id' },
        name: { selector: '.name' },
        link: { selector: 'a', attr: 'href' },
        qty: { selector: '.qty', prop: 'value' },
        done: { selector: 'input[type=checkbox]', prop: 'checked' },
        off: { selector: 'button', prop: 'disabled' },
        tags: { selector: '.tag', prop: 'count' },
        token: { selector: 'input[type=hidden]', prop: 'value' },
      },
    },
    (b) =>
      (b?.total === 3 &&
        b?.returned === 3 &&
        same(b?.page_content?.rows, [
          {
            id: '1',
            name: 'Alpha order',
            link: '/item/1',
            qty: '3',
            done: true,
            off: true,
            tags: 2,
            token: null,
          },
          {
            id: '2',
            name: 'Beta order',
            link: '/item/2',
            qty: '5',
            done: false,
            off: false,
            tags: 0,
            token: null,
          },
          {
            id: '3',
            name: 'Gamma order',
            link: null,
            qty: '0',
            done: false,
            off: false,
            tags: 1,
            token: null,
          },
        ]) &&
        same(b?.hidden, [
          { row: 0, field: 'token', reason: 'hidden-input' },
          { row: 1, field: 'token', reason: 'hidden-input' },
        ]) &&
        b?.truncated === undefined) ||
      answered(b),
    { label: L.table },
  );
  await call(
    'browser.read',
    { tab_id: tab, rows: '#log li', offset: 2, max_rows: 3 },
    (b) =>
      (b?.total === 7 &&
        b?.returned === 3 &&
        b?.offset === 2 &&
        same(b?.page_content?.rows, [
          { text: 'Entry 3' },
          { text: 'Entry 4' },
          { text: 'Entry 5' },
        ]) &&
        b?.truncated?.rows === 2 &&
        b?.truncated?.next_offset === 5) ||
      answered(b),
    { label: L.page },
  );
  await call(
    'browser.read',
    { tab_id: tab, rows: '.card' },
    (b) =>
      (b?.total === 2 &&
        same(b?.page_content?.rows, [{ text: 'Light card' }, { text: 'Shadow card' }])) ||
      answered(b),
    { label: L.shadow },
  );
  await failsWith(
    L.waitShort,
    { rows: '#log li', min_rows: 10, timeout_ms: 200 },
    (t) => t === 'Error: browser.read: found 7 rows, fewer than min_rows 10 after 200ms',
  );
  await failsWith(L.invalid, { rows: 'li[[' }, (t) =>
    t.startsWith('Error: browser.read: rows is not a valid selector: '),
  );
  await failsWith(
    L.both,
    { rows: 'li', name: 'x' },
    (t) => t === 'Error: browser.read: pass exactly one of name, id or rows',
  );
}

/**
 * The read_list flow step on flow-read.html, on the
 * extension's tab and on a cdp: tab: a flow clicks "Load more" (three rows
 * appear) and reads them in the same call, a hidden input's value withheld
 * and listed in hidden; a repeat clicks and counts twice (6, then 9 rows);
 * and a detached flow with the step is refused before anything runs. A base
 * build without the step refuses every flow here, so its results are
 * undefined and read with ?.
 */
async function flowReadChecks(tab, page, suffix, L) {
  const url = new URL(`flow-read.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: tab, url },
    (b) => b?.url === url || `landed on ${JSON.stringify(b)?.slice(0, 200)}`,
    { print: false, label: `browser.flow.read-list.navigate${suffix}` },
  );
  const answered = (b) => `flow answered ${JSON.stringify(b)?.slice(0, 400)}`;
  // Key order differs between transports (the extension's answers arrive
  // with sorted keys): compare with keys sorted.
  const canonical = (v) =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

  await call(
    'browser.flow',
    {
      tab_id: tab,
      steps: [
        { wait_for: { selector: '#load', condition: 'visible' } },
        { click: { selector: '#load' } },
        {
          read_list: {
            rows: '#results li',
            fields: {
              name: { selector: '.name' },
              link: { selector: 'a', attr: 'href' },
              token: { selector: 'input[type=hidden]', prop: 'value' },
            },
            min_rows: 3,
            timeout_ms: 2000,
          },
        },
      ],
    },
    (b) => {
      const read = b?.results?.[2]?.read;
      return (
        (b?.ok === true &&
          b?.steps_completed === 3 &&
          b?.results?.[2]?.ok === true &&
          read?.total === 3 &&
          read?.returned === 3 &&
          same(read?.page_content?.rows, [
            { name: 'Result 1', link: '/result/1', token: null },
            { name: 'Result 2', link: '/result/2', token: null },
            { name: 'Result 3', link: '/result/3', token: null },
          ]) &&
          same(read?.hidden, [
            { row: 0, field: 'token', reason: 'hidden-input' },
            { row: 1, field: 'token', reason: 'hidden-input' },
            { row: 2, field: 'token', reason: 'hidden-input' },
          ]) &&
          read?.truncated === undefined) ||
        answered(b)
      );
    },
    { label: L.read },
  );
  await call(
    'browser.flow',
    {
      tab_id: tab,
      steps: [
        {
          repeat: {
            max_iterations: 2,
            steps: [
              { click: { selector: '#load' } },
              { read_list: { rows: '#results li', max_rows: 0 } },
            ],
          },
        },
      ],
    },
    (b) => {
      const its = b?.results?.[0]?.iterations;
      return (
        (b?.ok === true &&
          b?.results?.[0]?.iterations_completed === 2 &&
          its?.[0]?.[1]?.read?.total === 6 &&
          its?.[1]?.[1]?.read?.total === 9 &&
          its?.[1]?.[1]?.read?.returned === 0 &&
          its?.[1]?.[1]?.read?.truncated?.reason === 'max_rows_zero') ||
        answered(b)
      );
    },
    { label: L.repeat },
  );
  await recordOnly(L.detach, async () => {
    const t = now();
    const r = await attempt(
      'browser.flow',
      {
        tab_id: tab,
        detach: true,
        steps: [{ click: { selector: '#load' } }, { read_list: { rows: '#results li' } }],
      },
      L.detach,
    );
    if (
      !r.isError ||
      !r.text.startsWith(
        'Error: browser.flow: a read_list step cannot run in a detached flow: its rows are page text',
      )
    ) {
      throw new StepFailure(
        L.detach,
        `unexpected answer: isError=${String(r.isError)} ${JSON.stringify(r.text.slice(0, 400))}`,
      );
    }
    stepDone(L.detach, t);
  });
}

/**
 * A flow whose find step matches nothing, on interact.html:
 * the text "Tick twice" is on no element, and the #tick button ("Tick") is
 * its near miss. The failure is a normal result: `failure` names the step,
 * the class and the near miss as a candidate to act on, `error` is the
 * short `find: not-found`, and no recovery snapshot is built by default.
 * Every call is labelled under `browser.flow.failure-find`.
 */
async function flowFailureFind(tab, page, suffix) {
  const label = `browser.flow.failure-find${suffix}`;
  const url = new URL(`interact.html?n=${String(Date.now())}`, page).href;
  await call(
    'browser.navigate',
    { tab_id: tab, url },
    (b) => b?.url === url || `landed on ${JSON.stringify(b)?.slice(0, 200)}`,
    { print: false, label: `browser.flow.failure-find.navigate${suffix}` },
  );
  await call(
    'browser.flow',
    { tab_id: tab, steps: [{ find: { text: 'Tick twice' } }] },
    (b, t) => {
      const f = b?.failure;
      const first = f?.found?.candidates?.[0];
      return (
        (b?.ok === false &&
          b.step_kind === 'find' &&
          b.error === 'find: not-found' &&
          b.recovery_snapshot === null &&
          f?.kind === 'find' &&
          f.class === 'not-found' &&
          f.expected?.text === 'Tick twice' &&
          f.found?.count === 0 &&
          first?.selector === '#tick' &&
          first.text === 'Tick') ||
        `flow answered ${t.slice(0, 400)}`
      );
    },
    { label },
  );
}

/** Installs, once, capture listeners that keep the pointer and mouse events
 * the document sees (at most 60), and empties the list. */
const TRACE_ARM_JS = `(() => {
  const w = window;
  if (!w.__e2eTrace) {
    w.__e2eTrace = [];
    for (const type of ['pointermove', 'pointerdown', 'pointerup', 'mousemove', 'mousedown', 'mouseup', 'click']) {
      w.addEventListener(type, (e) => {
        if (w.__e2eTrace.length >= 60) return;
        const t = e.target;
        const name = t && t.id ? '#' + t.id : t && t.tagName ? t.tagName.toLowerCase() : String(t);
        w.__e2eTrace.push([e.type, e.isTrusted, name, Math.round(e.clientX), Math.round(e.clientY)]);
      }, { capture: true, passive: true });
    }
  }
  w.__e2eTrace.length = 0;
  return true;
})()`;
/** Where #add is and how far the page is scrolled: [x, y, width, height]
 * and [scrollX, scrollY]. */
const TRACE_PLACE_JS = `(() => {
  const r = document.querySelector('#add')?.getBoundingClientRect();
  return JSON.stringify({ rect: r ? [r.x, r.y, r.width, r.height].map(Math.round) : null, scroll: [Math.round(scrollX), Math.round(scrollY)] });
})()`;
const TRACE_READ_JS = 'JSON.stringify(window.__e2eTrace || [])';

/**
 * The click.after-scroll diagnostics, printed only for a try that missed:
 * the events the tab's document and the cross-origin frame saw (type,
 * isTrusted, target, client coordinates), #add's rect and the scroll
 * position before and after the click. Read through the harness's own CDP
 * sessions, never through a tool call, so the run's record is the same with
 * or without them; a failure here never fails the case, it is the trace.
 */
async function clickTrace() {
  const cdp = state.cdp;
  const port = String(state.http.address().port);
  const sessions = { page: [], frame: [] };
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const info of targetInfos) {
      let url;
      try {
        url = new URL(info.url);
      } catch {
        continue;
      }
      if (url.port !== port) continue;
      const kind =
        info.type === 'page' && url.hostname === '127.0.0.1' && url.pathname === '/'
          ? 'page'
          : info.type === 'iframe' && url.pathname === '/frame.html'
            ? 'frame'
            : null;
      if (kind === null) continue;
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId: info.targetId,
        flatten: true,
      });
      sessions[kind].push(sessionId);
    }
  } catch (e) {
    sessions.error = errorText(e);
  }
  const each = async (kind, js) => {
    const out = [];
    for (const id of sessions[kind]) {
      try {
        out.push(await cdp.evaluate(js, id));
      } catch (e) {
        out.push(`(${errorText(e).slice(0, 120)})`);
      }
    }
    return out.join(' ; ');
  };
  let placeBefore = '';
  return {
    async arm() {
      await each('page', TRACE_ARM_JS);
      await each('frame', TRACE_ARM_JS);
      placeBefore = await each('page', TRACE_PLACE_JS);
    },
    async read() {
      const page = await each('page', TRACE_READ_JS);
      const frame = await each('frame', TRACE_READ_JS);
      const placeAfter = await each('page', TRACE_PLACE_JS);
      return (
        `page events ${page || '(no page session)'}; cross-origin frame events ${frame || '(no frame session)'}; ` +
        `before ${placeBefore}; after ${placeAfter}` +
        (sessions.error ? `; attach failed: ${sessions.error}` : '')
      );
    },
    async close() {
      for (const id of [...sessions.page, ...sessions.frame]) {
        await cdp.send('Target.detachFromTarget', { sessionId: id }).catch(() => undefined);
      }
    },
  };
}

async function clickAfterScroll(T) {
  const label = 'browser.click.after-scroll';
  const t = now();
  const count = "document.querySelector('#items').children.length";
  const misses = [];
  const trace = await clickTrace();
  try {
    for (let i = 1; i <= 5; i++) {
      await scrollToBottom(T);
      const before = await pageValue(T, count);
      await trace.arm();
      const r = await attempt(
        'browser.click',
        { tab_id: T, selector: '#add', settle_ms: 0 },
        label,
      );
      const seen = await trace.read();
      const after = await pageValue(T, count);
      if (r.isError || r.body?.hit_element) {
        misses.push(`try ${String(i)}: ${r.text.slice(0, 200)}`);
      } else if (after !== before + 1) {
        misses.push(
          `try ${String(i)}: answered ${JSON.stringify(r.body)} but items went ${String(before)} -> ${String(after)}`,
        );
      } else continue;
      console.log(`click.after-scroll try ${String(i)} missed; trace: ${seen}`);
    }
  } finally {
    await trace.close();
  }
  if (misses.length) {
    throw new StepFailure(
      'click.after-scroll',
      `${String(misses.length)} of 5 clicks reported as done did not reach #add: ${misses.join(' | ')}`,
    );
  }
  stepDone(label, t);
}

/**
 * The press must never be delivered to something other than the target.
 * Scrolled to the bottom, the cross-origin frame is drawn where #dl lands
 * once the click scrolls it into view, and Chrome can still route the mouse
 * by the frame drawn before that scroll, into the foreign frame. It showed
 * after a click that opened an alert (the download step follows one): each
 * of the thirty tries opens and closes the alert, scrolls to the bottom,
 * then `browser.download` on #dl must save the file (before the press waited
 * for a move seen on the target, 2 and 6 of 30 failed). Prints the median
 * call time.
 */
async function downloadStressAfterScroll(T, downloadsDir) {
  const label = 'browser.download.stress-after-scroll';
  const t = now();
  const TRIES = 30;
  const misses = [];
  const times = [];
  for (let i = 1; i <= TRIES; i++) {
    // What the download step follows: a click that opened an alert, closed.
    await attempt('browser.click', { tab_id: T, selector: '#alert-btn', settle_ms: 0 }, label);
    await attempt('browser.dialog_respond', { tab_id: T, accept: true }, label);
    await scrollToBottom(T);
    const c = now();
    const r = await attempt(
      'browser.download',
      { tab_id: T, selector: '#dl', timeout_ms: 10_000 },
      label,
    );
    times.push(now() - c);
    if (r.isError || !insideDir(r.body?.path, downloadsDir)) {
      misses.push(`try ${String(i)}: ${r.text.slice(0, 300)}`);
    }
  }
  times.sort((a, b) => a - b);
  const median = Math.round(times[Math.floor(times.length / 2)]);
  console.log(`${label} median ${String(median)} ms over ${String(TRIES)}`);
  if (misses.length) {
    throw new StepFailure(
      'download.stress-after-scroll',
      `${String(misses.length)} of ${String(TRIES)} downloads failed: ${misses.join(' | ')}`,
    );
  }
  stepDone(label, t);
}

/**
 * The capture cases on a cdp: tab `C` showing capture.html at `target`. Its
 * polls carry the label of the case they wait for, so a base build that
 * refuses the tool records them under that (listable) label and the run goes
 * on; pollUntil would record them under the extension's label.
 */
async function cdpCaptureChecks(C, target, describe) {
  const pollCdp = (label, tool, args, ready, timeoutMs = 5_000) =>
    recordOnly(label, async () => {
      const t0 = now();
      for (;;) {
        let res;
        try {
          res = await callTool(tool, args, { label, poll: true });
        } catch (e) {
          throw new StepFailure(label, errorText(e));
        }
        const body = json(res);
        if (!res.isError && ready(body)) return body;
        if (now() - t0 > timeoutMs) {
          throw new StepFailure(
            label,
            `not ready after ${String(timeoutMs)} ms: ${describe(res.isError ? text(res) : body)}`,
          );
        }
        await sleep(100);
      }
    });
  const marker = 'e2e-console-marker 42';
  await pollCdp(
    'browser.console.cdp',
    'browser.console',
    { tab_id: C },
    (b) => Array.isArray(b) && b.some((e) => e.text === marker),
  );
  await call(
    'browser.console',
    { tab_id: C },
    (b) => {
      const e = Array.isArray(b) ? b.find((x) => x.text === marker) : undefined;
      return (e?.level === 'log' && e?.source === 'console') || `no log entry ${describe(e ?? b)}`;
    },
    { label: 'browser.console.cdp' },
  );
  await call(
    'browser.console',
    { tab_id: C, level: 'error' },
    (b) =>
      (Array.isArray(b) &&
        b.every((e) => e.level === 'error') &&
        b.some((e) => e.text === 'e2e-console-error')) ||
      `level error gave ${describe(b)}`,
    { label: 'browser.console.error.cdp' },
  );
  await call(
    'browser.console',
    { tab_id: C, level: 'warn' },
    (b) =>
      (Array.isArray(b) &&
        b.every((e) => e.level === 'warn') &&
        b.some((e) => e.text === 'e2e-console-warn')) ||
      `level warn gave ${describe(b)}`,
    { label: 'browser.console.warn.cdp' },
  );

  const search = new URL(target).search;
  const dataUrl = new URL(`data.json${search}`, target).href;
  const filter = { tab_id: C, url_filter: `data.json${search}` };
  const isData = (e) => e.url === dataUrl && typeof e.finished_at === 'number';
  await pollCdp(
    'browser.network.cdp',
    'browser.network',
    filter,
    (b) => Array.isArray(b) && b.some(isData),
  );
  const listed = await call(
    'browser.network',
    filter,
    (b) => {
      const e = b.find(isData);
      if (!b.every((x) => x.url.includes('data.json'))) return `url_filter let in ${describe(b)}`;
      return (
        (e.method === 'GET' &&
          e.status === 200 &&
          e.mime_type === 'application/json' &&
          typeof e.request_id === 'string') ||
        `entry ${describe(e)}`
      );
    },
    { label: 'browser.network.cdp' },
  );
  // A base build that refuses browser.network leaves no id (record-only run).
  const requestId = (listed ? json(listed) : [])?.find?.(isData)?.request_id ?? 'none';
  await call(
    'browser.network_body',
    { tab_id: C, request_id: requestId },
    (b) =>
      (b?.body === DATA_BODY && b?.base64Encoded === false) ||
      `body ${describe(b)}, expected ${DATA_BODY}`,
    { label: 'browser.network_body.cdp' },
  );

  // The page fetches a URL nobody has fetched yet, 300 ms out, so the wait
  // starts first; it ends when that finished request's URL holds the needle.
  const needle = 'e2e-wait-net-cdp';
  await pageValue(
    C,
    `setTimeout(() => { fetch('/data.json?${needle}=1', { cache: 'no-store' }); }, 300); 'scheduled'`,
  );
  await call(
    'browser.wait_for',
    { tab_id: C, network_url: needle, timeout_ms: 5000 },
    (b) => b?.matched === true || `network_url wait answered ${describe(b)}`,
    { label: 'browser.wait_for.network.cdp' },
  );
}

/** A page value read through browser.evaluate (setup, not a checked step). */
/** Poll a quiet call (not printed, never forced to fail) until `ready(body)`. */
async function pollUntil(tool, args, ready, label, timeoutMs = 5_000) {
  const t0 = now();
  for (;;) {
    const body = json(await call(tool, args, undefined, { print: false, poll: true }));
    if (ready(body)) return body;
    if (now() - t0 > timeoutMs) {
      throw new StepFailure(
        label,
        `not ready after ${String(timeoutMs)} ms: ${JSON.stringify(body)?.slice(0, 300)}`,
      );
    }
    await sleep(100);
  }
}

/** The PNG an image result carries: from the MCP image block when there is
 * one (browser.screenshot), else from `image_b64` (canvas_screenshot). */
function pngOf(b, res) {
  const block = res?.content?.find((c) => c.type === 'image');
  const b64 = block ? block.data : b?.image_b64;
  if (typeof b64 !== 'string' || b64.length === 0) return { error: 'no image data' };
  const bytes = Buffer.from(b64, 'base64');
  try {
    return { img: decodePng(bytes), bytes, mimeType: block?.mimeType };
  } catch (e) {
    return { error: `image does not decode: ${errorText(e)}` };
  }
}

const RED = [255, 0, 0];
const BLUE = [0, 0, 255];

/**
 * Page read and capture: the tab navigates to capture.html (a canvas with a
 * red left half and a blue right half, an open dialog, three console lines
 * and one fetch with a known body), and each tool is asserted on what it
 * promises there. Every case fails under E2E_EXPECT_FAIL=<tool>.
 */
async function pageReadAndCapture(T, page) {
  const target = new URL(`capture.html?n=${String(Date.now())}`, page).href;
  const title = 'e2e capture page';
  const describe = (b) => JSON.stringify(b)?.slice(0, 300);

  // navigate: lands on the URL, waits for load, and the document is new
  // (a mark left on the old one is gone). A failed call is recorded, not
  // thrown: the tab may still have loaded the page, which ping then proves.
  await pageValue(T, '(window.__e2eOldDocument = true)');
  await recorded(() =>
    call(
      'browser.navigate',
      { tab_id: T, url: target },
      (b) => (b?.url === target && b?.title === title) || `landed on ${describe(b)}`,
    ),
  );
  const mark = await pageValue(T, 'window.__e2eOldDocument === true');
  if (mark !== false) {
    throw new StepFailure('navigate', `the old document survived (mark ${String(mark)})`);
  }

  await call(
    'browser.ping',
    { tab_id: T },
    (b) => (b?.url === target && b?.title === title) || `ping says ${describe(b)}`,
  );

  // state: where the tab is, its viewport, and the open <dialog> by its label.
  await call('browser.state', { tab_id: T }, (b) => {
    if (b?.url !== target || b?.title !== title) return `url/title ${describe(b)}`;
    const { w, h } = b.viewport ?? {};
    if (!(Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0)) {
      return `viewport ${describe(b.viewport)}`;
    }
    const dialog = (b.dialogs ?? []).find((d) => d.label === 'e2e note');
    return dialog?.role === 'dialog' || `dialogs ${describe(b.dialogs)}`;
  });

  // canvas_screenshot: the backing store as drawn, and a crop of its right half.
  await call('browser.canvas_screenshot', { tab_id: T }, (b, _t, res) => {
    if (b?.ok !== true || b.format !== 'png') return `result ${describe(b)}`;
    if (b.canvas_pixels?.w !== 64 || b.canvas_pixels?.h !== 32) {
      return `canvas_pixels ${describe(b.canvas_pixels)}`;
    }
    if (b.canvas_size?.w !== 128 || b.canvas_size?.h !== 64) {
      return `canvas_size ${describe(b.canvas_size)}`;
    }
    const { img, error } = pngOf(b, res);
    if (error) return error;
    if (img.width !== 64 || img.height !== 32) return `image is ${img.width}x${img.height}`;
    const [left, right] = [img.pixel(8, 16), img.pixel(56, 16)];
    return (
      (colorNear(left, RED) && colorNear(right, BLUE)) ||
      `left ${left.join(',')} / right ${right.join(',')}, expected red / blue`
    );
  });
  await call(
    'browser.canvas_screenshot',
    { tab_id: T, region: { x: 32, y: 0, w: 32, h: 32 } },
    (b, _t, res) => {
      const r = b?.region;
      if (r?.x !== 32 || r?.y !== 0 || r?.w !== 32 || r?.h !== 32) return `region ${describe(r)}`;
      const { img, error } = pngOf(b, res);
      if (error) return error;
      if (img.width !== 32 || img.height !== 32) return `crop is ${img.width}x${img.height}`;
      const corners = [img.pixel(0, 0), img.pixel(31, 31)];
      return corners.every((p) => colorNear(p, BLUE)) || `crop corners ${describe(corners)}`;
    },
    { label: 'browser.canvas_screenshot.region' },
  );

  // screenshot: a real PNG image block whose size matches the metadata, and
  // the page as painted (the canvas at 128x64 CSS px, red | blue).
  let dpr = 1;
  await call(
    'browser.screenshot',
    { tab_id: T, mode: 'element', selector: '#pic' },
    (b, _t, res) => {
      const { img, bytes, mimeType, error } = pngOf(b, res);
      if (error) return error;
      if (mimeType !== 'image/png' || b?.format !== 'png' || b?.mode !== 'element') {
        return `mime ${String(mimeType)}, meta ${describe(b)}`;
      }
      if (img.width !== b.width || img.height !== b.height || bytes.length !== b.bytes) {
        return `image ${img.width}x${img.height} ${bytes.length} B, meta ${describe(b)}`;
      }
      dpr = img.width / 128;
      if (!(dpr >= 1) || img.height !== 64 * dpr) return `element image ${img.width}x${img.height}`;
      const [left, right] = [img.pixel(32 * dpr, 32 * dpr), img.pixel(96 * dpr, 32 * dpr)];
      return (
        (colorNear(left, RED) && colorNear(right, BLUE)) ||
        `left ${left.join(',')} / right ${right.join(',')}, expected red / blue`
      );
    },
  );
  await call(
    'browser.screenshot',
    { tab_id: T },
    (b, _t, res) => {
      const { img, bytes, error } = pngOf(b, res);
      if (error) return error;
      if (b?.mode !== 'viewport' || img.width !== b.width || img.height !== b.height) {
        return `image ${img.width}x${img.height}, meta ${describe(b)}`;
      }
      if (bytes.length !== b.bytes || img.width < 200 || img.height < 100) {
        return `implausible viewport image ${img.width}x${img.height} ${bytes.length} B`;
      }
      const p = img.pixel(32 * dpr, 16 * dpr);
      return colorNear(p, RED) || `top-left of the canvas is ${p.join(',')}, expected red`;
    },
    { label: 'browser.screenshot.viewport' },
  );

  // console: the page's own lines, with level and text as logged.
  const marker = 'e2e-console-marker 42';
  await pollUntil(
    'browser.console',
    { tab_id: T },
    (b) => Array.isArray(b) && b.some((e) => e.text === marker),
    'console',
  );
  await call('browser.console', { tab_id: T }, (b) => {
    const e = Array.isArray(b) ? b.find((x) => x.text === marker) : undefined;
    return (e?.level === 'log' && e?.source === 'console') || `no log entry ${describe(e ?? b)}`;
  });
  await call(
    'browser.console',
    { tab_id: T, level: 'error' },
    (b) =>
      (Array.isArray(b) &&
        b.every((e) => e.level === 'error') &&
        b.some((e) => e.text === 'e2e-console-error')) ||
      `level error gave ${describe(b)}`,
    { label: 'browser.console.error' },
  );

  // network: the page's fetch, finished, with method, status and type; then
  // network_body returns exactly what the server sent.
  const dataUrl = new URL(`data.json${new URL(target).search}`, page).href;
  const filter = { tab_id: T, url_filter: `data.json${new URL(target).search}` };
  const isData = (e) => e.url === dataUrl && typeof e.finished_at === 'number';
  await pollUntil('browser.network', filter, (b) => Array.isArray(b) && b.some(isData), 'network');
  const listed = await call('browser.network', filter, (b) => {
    const e = b.find(isData);
    if (!b.every((x) => x.url.includes('data.json'))) return `url_filter let in ${describe(b)}`;
    return (
      (e.method === 'GET' &&
        e.status === 200 &&
        e.mime_type === 'application/json' &&
        typeof e.request_id === 'string') ||
      `entry ${describe(e)}`
    );
  });
  const requestId = json(listed).find(isData).request_id;
  await call(
    'browser.network_body',
    { tab_id: T, request_id: requestId },
    (b) =>
      (b?.body === DATA_BODY && b?.base64Encoded === false) ||
      `body ${describe(b)}, expected ${DATA_BODY}`,
  );

  // wait_for in network_url mode: the page fetches a URL nobody has fetched
  // yet (one setup evaluate schedules it 300 ms out, so the wait starts first,
  // and no evaluate is polled), and the wait ends when that finished request's
  // URL contains the needle.
  const needle = 'e2e-wait-net';
  await pageValue(
    T,
    `setTimeout(() => { fetch('/data.json?${needle}=1', { cache: 'no-store' }); }, 300); 'scheduled'`,
  );
  await call(
    'browser.wait_for',
    { tab_id: T, network_url: needle, timeout_ms: 5000 },
    (b) => b?.matched === true || `network_url wait answered ${describe(b)}`,
    { label: 'browser.wait_for.network' },
  );

  // console level "warn" (the value the tool's enum offers) must return the
  // page's console.warn line. Recorded, not thrown: the steps after it still run.
  const all = json(await call('browser.console', { tab_id: T }, undefined, { print: false }));
  const stored = Array.isArray(all) ? all.find((e) => e.text === 'e2e-console-warn') : undefined;
  await recorded(() =>
    call(
      'browser.console',
      { tab_id: T, level: 'warn' },
      (b) =>
        (Array.isArray(b) && b.some((e) => e.text === 'e2e-console-warn')) ||
        `level warn gave ${describe(b)}; the line is stored as ${describe(stored)}`,
      { label: 'browser.console.warn' },
    ),
  );
}

/**
 * Drag, permission, tabs and flow control: the tab navigates to
 * interact.html (an HTML5 draggable card and its drop zone, a button that
 * opens a new tab, a counter a flow clicks up) and each tool is asserted on
 * the effect it promises in the page. Every case fails under
 * E2E_EXPECT_FAIL=<tool>.
 */
async function dragPermissionTabsFlows(T, page, cdp) {
  const nonce = `?n=${String(Date.now())}`;
  const target = new URL(`interact.html${nonce}`, page).href;
  const describe = (b) => JSON.stringify(b)?.slice(0, 300);
  const quiet = { print: false };
  await call(
    'browser.navigate',
    { tab_id: T, url: target },
    (b) => b?.url === target || `landed on ${describe(b)}`,
    quiet,
  );

  // drag: an HTML5 drag of #card onto #zone; the page's drop handler reads
  // the text the dragstart put in the dataTransfer.
  let t = now();
  await call(
    'browser.drag',
    { tab_id: T, from_selector: '#card', to_selector: '#zone', duration_ms: 300 },
    (b) =>
      (b?.drag_mode === 'html5' && b.from?.selector === '#card' && b.to?.selector === '#zone') ||
      `result ${describe(b)}`,
    quiet,
  );
  // A string comes back from evaluate as raw text: JSON-encode it to read it.
  const dropped = await pageValue(
    T,
    "JSON.stringify(document.querySelector('#dropped').textContent)",
  );
  if (dropped !== 'dropped: e2e-card') {
    throw new StepFailure('drag', `the page shows ${JSON.stringify(dropped)}, expected a drop`);
  }
  stepDone('browser.drag', t);

  // set_permission: the state the page reads through navigator.permissions
  // follows each call (granted, denied, then back to prompt), for its origin.
  t = now();
  const origin = new URL(page).origin;
  const geolocation = () =>
    pageValue(
      T,
      "navigator.permissions.query({ name: 'geolocation' }).then((s) => JSON.stringify(s.state))",
    );
  const before = await geolocation();
  const read = [];
  for (const state_ of ['granted', 'denied', 'prompt']) {
    await call(
      'browser.set_permission',
      { tab_id: T, origin, name: 'geolocation', state: state_ },
      (b) =>
        (b?.origin === origin &&
          b.name === 'geolocation' &&
          b.state === state_ &&
          b.applied_as === 'location') ||
        `result ${describe(b)}`,
      quiet,
    );
    read.push(await geolocation());
  }
  if (before !== 'prompt' || read.join() !== 'granted,denied,prompt') {
    throw new StepFailure(
      'set_permission',
      `the page read ${String(before)} then ${read.join(' / ')}, expected prompt then granted / denied / prompt`,
    );
  }
  stepDone('browser.set_permission', t);

  // wait_for_tab: a click that opens a new tab; the tool returns that tab,
  // claimed and connected (ping answers from the opened page).
  t = now();
  const opened = new URL(`opened.html${nonce}`, page).href;
  const [waited] = await Promise.all([
    call(
      'browser.wait_for_tab',
      { opened_from: T, url_substring: 'opened.html', timeout_ms: 15_000 },
      (b) =>
        (b?.matched === true &&
          typeof b.tab_id === 'string' &&
          b.tab_id !== T &&
          b.url === opened &&
          b.claimed === true) ||
        `result ${describe(b)}`,
      quiet,
    ),
    pageValue(T, "document.querySelector('#open-tab').click(), true"),
  ]);
  const N = json(waited).tab_id;
  let pinged;
  for (const t0 = now(); now() - t0 < 5_000; await sleep(100)) {
    // Polled: how many pings ran before the title landed depends on timing.
    pinged = await attempt('browser.ping', { tab_id: N }, 'wait_for_tab', { poll: true });
    if (!pinged.isError && pinged.body?.title === 'e2e opened tab') break;
  }
  if (pinged.isError || pinged.body?.url !== opened || pinged.body?.title !== 'e2e opened tab') {
    throw new StepFailure('wait_for_tab', `the new tab ${N} answers ${pinged.text.slice(0, 300)}`);
  }
  stepDone('browser.wait_for_tab', t);
  const { targetInfos } = await cdp.send('Target.getTargets');
  for (const info of targetInfos.filter((i) => i.type === 'page' && i.url === opened)) {
    await cdp.send('Target.closeTarget', { targetId: info.targetId });
  }

  // flow_status / flow_cancel: a detached flow clicks #tick every 200 ms;
  // its status reads running, it is cancelled, its status reads cancelled
  // with the manifest of what it did, and the counter stops moving.
  // How far the counter got depends on timing, so the recorded reads answer
  // the assertion (a boolean), never the raw count.
  const TICKS = "Number(document.querySelector('#ticks').textContent)";
  const started = json(
    await call(
      'browser.flow',
      {
        tab_id: T,
        detach: true,
        steps: [
          {
            repeat: {
              max_iterations: 200,
              delay_ms: 200,
              steps: [{ click: { selector: '#tick', settle_ms: 0 } }],
            },
          },
        ],
      },
      (b) => (b?.detached === true && typeof b.flow_id === 'string') || `detach ${describe(b)}`,
      quiet,
    ),
  );
  const flowId = started.flow_id;
  const ids = { tab_id: T, flow_id: flowId };
  // The wait is inside ONE evaluate (see `scrollToBottom`): the server counts
  // every evaluate as pending_wrap_up, so a polled wait made the count the
  // next result carries depend on how fast the flow ticked.
  const ticked = await pageValue(
    T,
    `new Promise((r) => { const t0 = Date.now(); const f = () => (${TICKS} >= 2 ? r(true) : Date.now() - t0 > 10000 ? r(false) : setTimeout(f, 20)); f(); })`,
  );
  if (ticked !== true) throw new StepFailure('flow_status', 'the flow never clicked #tick');
  await call(
    'browser.flow_status',
    ids,
    (b) =>
      (b?.flow_id === flowId &&
        b.state === 'running' &&
        b.detached === true &&
        b.manifest === undefined &&
        b.iterations_completed >= 1) ||
      `status ${describe(b)}`,
  );

  t = now();
  await call(
    'browser.flow_cancel',
    ids,
    (b) =>
      (b?.cancel_requested === true &&
        b.flow_id === flowId &&
        (b.state === 'cancelled' || (b.state === 'running' && b.cancelling === true))) ||
      `cancel ${describe(b)}`,
    quiet,
  );
  await pollUntil('browser.flow_status', ids, (b) => b?.state !== 'running', 'flow_cancel');
  // The count at the stop is kept in the page; after five periods of the
  // flow the read answers whether it is unchanged (and the count, only when
  // it is not, for the failure message).
  await pageValue(T, `(window.__e2eTicksAtStop = ${TICKS}) >= 2`);
  await sleep(1_000);
  const still = await pageValue(
    T,
    `${TICKS} === window.__e2eTicksAtStop || \`\${window.__e2eTicksAtStop} -> \${${TICKS}}\``,
  );
  if (still !== true) {
    throw new StepFailure('flow_cancel', `#tick moved after the stop: ${String(still)}`);
  }
  stepDone('browser.flow_cancel', t);
  await call(
    'browser.flow_status',
    ids,
    (b) =>
      (b?.state === 'cancelled' &&
        b.stopped_by === 'cancelled' &&
        typeof b.ended_at === 'number' &&
        Array.isArray(b.manifest)) ||
      `status after cancel ${describe(b)}`,
    { label: 'browser.flow_status.cancelled' },
  );

  // flow_status after the record cap: ten more detached flows end, one at a
  // time (one detached flow per tab). The worker keeps ten records
  // (MAX_DETACHED_FLOW_RECORDS), so the eleventh evicts the oldest finished
  // one and its status answers `unknown`. This is also the only case that
  // reaches the detached-flow store's `remove`.
  for (let i = 0; i < 10; i += 1) {
    const more = json(
      await call(
        'browser.flow',
        { tab_id: T, detach: true, steps: [{ sleep: { ms: 1 } }] },
        (b) => (b?.detached === true && typeof b.flow_id === 'string') || `detach ${describe(b)}`,
        quiet,
      ),
    );
    await pollUntil(
      'browser.flow_status',
      { tab_id: T, flow_id: more.flow_id },
      (b) => b?.state !== 'running',
      'flow_status.evicted',
    );
  }
  await call(
    'browser.flow_status',
    ids,
    (b) =>
      (b?.flow_id === flowId && b.state === 'unknown') || `status after the cap ${describe(b)}`,
    { label: 'browser.flow_status.evicted' },
  );
}

/** Run a step; a StepFailure is printed and recorded (it fails the run)
 * instead of stopping the steps after it. */
async function recorded(step) {
  try {
    await step();
  } catch (e) {
    if (!(e instanceof StepFailure)) throw e;
    console.log(`e2e: FAIL ${errorText(e)}`);
    deferredFailures.push(e.step);
  }
}

/** Scroll to the bottom once the page is quiet. An add click hides #done for
 * 300 ms (index.html); scrolled meanwhile, the page is one line shorter, and
 * the scroll offset the call records differs from run to run. The wait is
 * inside ONE evaluate: the server counts every successful evaluate as
 * pending_wrap_up, so a polled wait would make that count vary. */
async function scrollToBottom(T) {
  const quiet =
    "new Promise((r) => { const f = () => (document.getElementById('done').hidden ? setTimeout(f, 20) : r()); f(); })";
  return pageValue(
    T,
    `${quiet}.then(() => (window.scrollTo(0, document.body.scrollHeight), window.scrollY))`,
  );
}

async function pageValue(T, expression, { poll = false } = {}) {
  const res = await call('browser.evaluate', { tab_id: T, expression }, undefined, {
    print: false,
    poll,
  });
  const b = json(res);
  return b && typeof b === 'object' && 'value' in b ? b.value : b;
}

/**
 * Error paths: one case per ToolFailure kind a Chrome tab can
 * reach, with the exact error text the tool answers today. `unknown-tool` is
 * not here: no MCP path sends one (contract suite only).
 */
async function errorPaths(T) {
  // `want`: the exact error text, or a RegExp when part of it (a stack trace)
  // is Chrome's own and may change between versions.
  const expectError = async (name, tool, args, want, extra) => {
    const label = `error.${name}`;
    const t = now();
    const r = await attempt(tool, { tab_id: T, ...args }, label);
    const matches = want instanceof RegExp ? want.test(r.text) : r.text === want;
    if (!r.isError || !matches) {
      const expected =
        want instanceof RegExp
          ? `text matching ${String(want)}`
          : `exactly ${JSON.stringify(want)}`;
      throw new StepFailure(
        label,
        `expected isError with ${expected}; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
      );
    }
    if (extra) await extra();
    stepDone(label, t);
  };

  // action: a click whose selector matches nothing.
  await expectError(
    'action',
    'browser.click',
    { selector: '#e2e-no-such-element' },
    'Error: Element not found: #e2e-no-such-element',
  );

  // thrown: the evaluated expression throws.
  await expectError(
    'thrown',
    'browser.evaluate',
    { expression: "(() => { throw new Error('e2e-boom'); })()" },
    // The message line exactly, then only that a stack follows: the frame
    // text (`at <anonymous>:1:16`) is Chrome's own and is not pinned.
    /^Error: Error: e2e-boom\n {4}at \S/,
  );

  // timeout: wait_for expires on a selector that never appears.
  // Today it is an ordinary answer, not an error: matched false, reason timeout.
  {
    const label = 'error.timeout';
    const t = now();
    const r = await attempt(
      'browser.wait_for',
      { tab_id: T, selector: '#e2e-never', condition: 'visible', timeout_ms: 300 },
      label,
    );
    if (r.isError || r.body?.matched !== false || r.body?.reason !== 'timeout') {
      throw new StepFailure(
        label,
        `expected matched:false reason:"timeout" and no isError; isError=${String(r.isError)} answer: ${JSON.stringify(r.text.slice(0, 400))}`,
      );
    }
    stepDone(label, t);
  }

  // sensitive: a type into a password field fails (its expect already held);
  // the error text is the executor's own, and the trail stores the marker.
  await expectError(
    'sensitive',
    'browser.type',
    {
      selector: '#pw',
      text: 'e2e-secret-2',
      clear: true,
      settle_ms: 0,
      expect: { selector_appears: '#pw' },
    },
    'Error: expectation not met: selector_appears "#pw" was already present before the action',
    async () => {
      await call(
        'browser.activity',
        { tool: 'browser.type', limit: 1 },
        (b, tx) =>
          (b?.records?.[0]?.payload === '[sensitive field]' && !tx.includes('e2e-secret-2')) ||
          `stored payload is ${JSON.stringify(b?.records?.[0]?.payload)}`,
        { print: false, label: 'browser.activity.error-sensitive' },
      );
    },
  );
}

/**
 * The 1.1.0 rules a jsdom unit test cannot prove: the click resolver on a
 * target with no box, the focus check of type/press, what settle sees
 * in closed shadow roots and frames, and cut snapshot/find results.
 */
async function ruleChecks(T) {
  // No box, no force: refused, nothing clicked.
  let label = 'browser.click.no-box';
  let t = now();
  let r = await attempt('browser.click', { tab_id: T, selector: '#nobox' }, label);
  let result = await pageValue(T, "document.querySelector('#result').textContent");
  if (!/has no visible box/.test(r.text) || r.body?.ok === true || result === 'Hidden clicked') {
    throw new StepFailure(
      'click.no-box',
      `expected a refusal naming "has no visible box" and no click; isError=${String(r.isError)} result=${JSON.stringify(result)} answer: ${r.text.slice(0, 400)}`,
    );
  }
  stepDone(label, t);

  // No box, force: the element's own click(), and the result says so.
  await call(
    'browser.click',
    { tab_id: T, selector: '#nobox', force: true, expect: { text_appears: 'Hidden clicked' } },
    (b, tx) =>
      (typeof b?.programmatic_click === 'string' && /"met":\s*true/.test(tx)) ||
      `programmatic_click ${JSON.stringify(b?.programmatic_click)}; ${tx.slice(0, 300)}`,
    { label: 'browser.click.forced-no-box' },
  );

  // type / press on an element that does not take focus: refused, nothing sent.
  for (const [tool, args, verb] of [
    ['browser.type', { text: 'zzz-unfocused' }, 'typed'],
    ['browser.press', { key: 'x' }, 'pressed'],
  ]) {
    label = `${tool}.no-focus`;
    t = now();
    const before = await pageValue(
      T,
      "[...document.querySelectorAll('input')].map((i) => i.value).join('|')",
    );
    r = await attempt(tool, { tab_id: T, selector: '#nofocus', ...args }, label);
    const after = await pageValue(
      T,
      "[...document.querySelectorAll('input')].map((i) => i.value).join('|')",
    );
    const want = `did not take focus (it is not focusable), so nothing was ${verb}`;
    if (!r.text.includes(want) || r.body?.ok === true || before !== after) {
      throw new StepFailure(
        label.replace(/^browser\./, ''),
        `expected "${want}" and no input changed; inputs ${JSON.stringify(before)} -> ${JSON.stringify(after)}; answer: ${r.text.slice(0, 400)}`,
      );
    }
    stepDone(label, t);
  }

  // A closed shadow root attached after the page observer is watched.
  const settleOf = (b) => b?.settle ?? {};
  await call('browser.click', { tab_id: T, selector: '#make-closed' }, undefined, {
    print: false,
    label: 'make-closed',
  });
  await call(
    'browser.click',
    { tab_id: T, selector: '#poke-closed' },
    (b) => {
      const s = settleOf(b);
      return (
        (s.mutation_count >= 1 && s.unobserved?.shadow_roots === undefined) ||
        `settle ${JSON.stringify(s).slice(0, 500)}`
      );
    },
    { label: 'browser.click.settle-closed-shadow' },
  );
  // Documented limit: a closed root attached while the page parsed, before
  // any observer, cannot be known and is not reported. Informational.
  const early = await call('browser.click', { tab_id: T, selector: '#poke-early' }, undefined, {
    print: false,
    label: 'poke-early',
  });
  const es = settleOf(json(early));
  console.log(
    `browser.click.settle-closed-early info: mutation_count=${String(es.mutation_count)} unobserved=${JSON.stringify(es.unobserved?.shadow_roots ?? null)}`,
  );

  // A same-origin frame is watched, a change made by the click itself
  // and one made during the settle wait; the cross-origin one is reported.
  for (const [selector, label] of [
    ['#poke-frame', 'browser.click.settle-frames'],
    ['#poke-frame-late', 'browser.click.settle-frames-late'],
  ]) {
    await call(
      'browser.click',
      { tab_id: T, selector },
      (b) => {
        const s = settleOf(b);
        const wrong = [];
        if (!(s.mutation_count >= 1)) wrong.push('the same-origin frame change was not counted');
        if (s.unobserved?.cross_origin_frames !== 1) wrong.push('cross_origin_frames is not 1');
        if (!/Cross-origin frames cannot be watched/.test(String(s.unobserved?.hint))) {
          wrong.push('no cross-origin hint');
        }
        return (
          wrong.length === 0 || `${wrong.join('; ')}: settle ${JSON.stringify(s).slice(0, 600)}`
        );
      },
      { label },
    );
  }

  // A cut snapshot says it was cut and how much.
  await call(
    'browser.snapshot',
    { tab_id: T, only_interactive: true, max_interactive: 3 },
    (b, tx) => {
      const cut = b?.truncated;
      return (
        (Number.isInteger(cut?.interactive) &&
          cut.interactive > 0 &&
          Number.isInteger(cut?.next_offset?.interactive ?? cut?.next_offset)) ||
        `truncated ${JSON.stringify(cut)}; ${tx.slice(0, 200)}`
      );
    },
    { label: 'browser.snapshot.cut' },
  );
  // A cut find: 8 matches, 5 candidates, 3 counted as left out.
  await call(
    'browser.find',
    { tab_id: T, text: 'Row action', role: 'button' },
    (b) =>
      (b?.reason === 'multiple-matches' &&
        b?.candidates?.length === 5 &&
        b?.truncated?.candidates === 3) ||
      `reason=${String(b?.reason)} candidates=${String(b?.candidates?.length)} truncated=${JSON.stringify(b?.truncated)}`,
    { label: 'browser.find.cut' },
  );
}

/** Names of the files in `dir` (empty when it does not exist yet). */
const listDir = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);

/** Chrome's own download list, read from the extension's worker. */
const chromeDownloads = (cdp, swSession) =>
  cdp.evaluate(
    'chrome.downloads.search({}).then((l) => l.map((d) => ({ url: d.url, finalUrl: d.finalUrl ?? null, state: d.state, error: d.error ?? null, startTime: d.startTime ?? null, filename: d.filename ?? null, exists: d.exists ?? null, totalBytes: d.totalBytes ?? null, fileSize: d.fileSize ?? null, mime: d.mime ?? null })))',
    swSession,
  );

/** Print `label ok ms`, or fail it when E2E_EXPECT_FAIL names it. */
function stepDone(label, t) {
  const short = label.replace(/^browser\./, '');
  if (EXPECT_FAIL === short) throw new StepFailure(short, 'forced failure (E2E_EXPECT_FAIL)');
  console.log(`${label} ok ${String(Math.round(now() - t))}`);
}

/** A saved path lies directly inside the downloads dir (case-insensitive on Windows). */
function insideDir(path, dir) {
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return typeof path === 'string' && norm(join(path, '..')) === norm(dir);
}

/** The step's failure: the reason, what the tool said, and the whole result,
 * so a product failure (state / error / chrome_download) reads differently
 * from a harness one. */
function downloadFailure(label, why, res) {
  const b = json(res);
  const seen = b
    ? `state=${String(b.state)} error=${String(b.error)} chrome_download=${String(b.chrome_download)}`
    : 'no JSON result';
  return new StepFailure(
    label.replace(/^browser\./, ''),
    `${why}; ${seen}; full result: ${text(res).slice(0, 1500)}`,
  );
}

/** Windows only: what is wrong with a saved file's Mark-of-the-Web (its
 * `:Zone.Identifier` stream with ZoneId=3, as Chrome writes it). */
function markOfTheWebProblems(b) {
  if (process.platform !== 'win32') return [];
  const wrong = [];
  if (b?.mark_of_the_web !== 'written') {
    wrong.push(`mark_of_the_web is ${String(b?.mark_of_the_web)}`);
  }
  try {
    const zone = readFileSync(`${String(b?.path)}:Zone.Identifier`, 'utf8');
    if (!/^ZoneId=3\r?$/m.test(zone)) wrong.push(`Zone.Identifier lacks ZoneId=3: ${zone}`);
  } catch (e) {
    wrong.push(`no Zone.Identifier stream on ${String(b?.path)}: ${errorText(e)}`);
  }
  return wrong;
}

/** What is wrong with a saved download: right place, right bytes, no leftovers. */
function savedProblems(b, downloadsDir, files) {
  const wrong = [];
  if (b?.ok !== true) wrong.push(`ok is ${String(b?.ok)}`);
  if (b?.state !== 'complete') wrong.push(`state is ${String(b?.state)}`);
  if (b?.bytes !== REPORT_BYTES.length) {
    wrong.push(`bytes is ${String(b?.bytes)}, served ${String(REPORT_BYTES.length)}`);
  }
  if (!insideDir(b?.path, downloadsDir)) {
    wrong.push(`path ${String(b?.path)} is not inside ${downloadsDir}`);
  } else if (!existsSync(b.path)) {
    wrong.push(`path ${b.path} does not exist`);
  } else if (!readFileSync(b.path).equals(REPORT_BYTES)) {
    wrong.push('file content differs from the served bytes');
  }
  const found = listDir(downloadsDir);
  if (found.some((n) => /\.(part|crdownload|tmp)$/i.test(n)) || found.length !== files) {
    wrong.push(
      `downloads dir holds [${found.join(', ')}], expected ${String(files)} finished file(s)`,
    );
  }
  return wrong;
}

/**
 * `browser.download`, three ways. The first decides whether the selector
 * capture works on this Chrome at all: it needs the clicked tab's own debugger
 * session to receive `Page.downloadWillBegin`.
 */
async function downloadChecks({ T, origin, downloadsDir, cdp, swSession }) {
  const fileUrl = `${origin}/file.bin`;
  const otherUrl = `${origin}/other.bin`;
  const quiet = (label) => ({ print: false, label });

  // 1. Selector mode: the click starts the download, the tab reports it.
  let label = 'browser.download.selector';
  let t = now();
  let res = await call(
    'browser.download',
    { tab_id: T, selector: '#dl', timeout_ms: 10_000 },
    undefined,
    quiet(label),
  );
  let b = json(res);
  let wrong = savedProblems(b, downloadsDir, 1);
  if (b?.chrome_download !== 'removed') {
    wrong.push(`chrome_download is ${String(b?.chrome_download)}`);
  }
  wrong.push(...markOfTheWebProblems(b));
  if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
  try {
    const left = (await chromeDownloads(cdp, swSession)).filter((d) => d.url === fileUrl);
    if (left.length) {
      throw downloadFailure(label, `Chrome's list still holds ${JSON.stringify(left)}`, res);
    }
  } catch (e) {
    if (e instanceof StepFailure) throw e;
    console.log(
      `${label} note: Chrome's download list unreadable (${errorText(e)}); erase not verified`,
    );
  }
  stepDone(label, t);

  // 2. URL mode on the same file: Chrome's download manager is not involved.
  label = 'browser.download.url';
  t = now();
  res = await call(
    'browser.download',
    { tab_id: T, url: fileUrl, timeout_ms: 10_000 },
    undefined,
    quiet(label),
  );
  wrong = savedProblems(json(res), downloadsDir, 2);
  wrong.push(...markOfTheWebProblems(json(res)));
  if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
  stepDone(label, t);

  // 3. A download that is not the tab's, while a selector that starts none
  //    waits. Another file opened in a second tab (its own target, no debugger
  //    of ours on it): Chrome starts a download, the clicked tab reports none.
  //    Browser.setDownloadBehavior is not used: it would change how the
  //    extension sees downloads.
  label = 'browser.download.unrelated';
  t = now();
  const before = listDir(downloadsDir);
  const waitStart = Date.now();
  const waiting = call(
    'browser.download',
    { tab_id: T, selector: '#idle', timeout_ms: 8000 },
    undefined,
    quiet(label),
  ).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await sleep(1500); // the click is done and the capture is waiting
  let otherTarget;
  try {
    ({ targetId: otherTarget } = await cdp.send('Target.createTarget', { url: otherUrl }));
  } catch (e) {
    await waiting;
    throw new StepFailure(
      'download.unrelated',
      `harness: could not open the second tab: ${errorText(e)}`,
    );
  }
  const answered = await waiting;
  const waitEnd = Date.now();
  if (answered.error) throw answered.error;
  res = answered.value;
  b = json(res);
  wrong = [];
  const unattributed =
    b?.ok === false &&
    b?.state === 'interrupted' &&
    b?.chrome_download === 'left_in_chrome' &&
    /capture failed/.test(String(b?.error));
  const after = listDir(downloadsDir);
  if (after.join('|') !== before.join('|')) {
    wrong.push(`downloads dir changed from [${before.join(', ')}] to [${after.join(', ')}]`);
  }
  // Did Chrome itself create the unrelated download during the wait? Its own
  // list answers (the item's startTime against the wait's wall-clock window);
  // `null` when the list could not say.
  let createdDuringWait = null;
  let harness = null;
  let chromeNote;
  try {
    let item;
    const t0 = now();
    while (!item && now() - t0 < 5000) {
      item = (await chromeDownloads(cdp, swSession)).find((d) => d.url === otherUrl);
      if (!item) await sleep(200);
    }
    if (!item) {
      createdDuringWait = false;
      harness = `Chrome never listed ${otherUrl}, so no download was created during the wait`;
    } else {
      const started = Date.parse(String(item.startTime));
      if (Number.isFinite(started)) {
        createdDuringWait = started >= waitStart - 1000 && started <= waitEnd + 1000;
        if (!createdDuringWait) {
          harness = `Chrome lists ${otherUrl} but it started at ${String(item.startTime)}, outside the wait`;
        }
      }
      if (item.state === 'interrupted' || item.error) {
        wrong.push(`the unrelated download was cancelled: ${JSON.stringify(item)}`);
      }
    }
    chromeNote = item ? `Chrome kept it (${item.state})` : 'not listed by Chrome';
  } catch (e) {
    chromeNote = `Chrome list unreadable (${errorText(e)}), not verified`;
  }
  try {
    await cdp.send('Target.closeTarget', { targetId: otherTarget });
  } catch {
    // a download tab may close itself
  }
  // Only the unattributed outcome passes. A timeout is what a capture that
  // saw nothing answers, so it proves nothing about attribution: it is a
  // harness failure when no download was created during the wait, and a
  // product failure when Chrome shows one was.
  if (!unattributed) {
    if (createdDuringWait === true) {
      wrong.push(
        'Chrome shows the unrelated download was created during the wait, so only the unattributed outcome passes (ok:false, interrupted, left_in_chrome, "capture failed")',
      );
    } else {
      harness ??= `the capture did not answer unattributed (state ${String(b?.state)}) and Chrome's list could not show whether a download was created during the wait`;
    }
  }
  if (harness) {
    console.log(
      `${label} note: nothing was proven about attribution (${harness}); outcome ${String(b?.state)}; ${chromeNote}`,
    );
    throw downloadFailure(
      label,
      `harness: ${harness}${wrong.length ? `; also: ${wrong.join('; ')}` : ''}`,
      res,
    );
  }
  if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
  console.log(`${label} outcome: unattributed (interrupted, left_in_chrome); ${chromeNote}`);
  stepDone(label, t);

  await downloadSituations({ T, origin, downloadsDir, cdp, swSession });
}

/** Chrome's own entry for `url`, once it is no longer in progress (null
 * when Chrome never listed it within 10 s). */
async function chromeEntry(cdp, swSession, url) {
  const t0 = now();
  let item;
  while (now() - t0 < 10_000) {
    item = (await chromeDownloads(cdp, swSession)).find((d) => d.url === url);
    if (item && item.state !== 'in_progress') return item;
    await sleep(200);
  }
  return item ?? null;
}

/** What is wrong with Chrome's kept copy: listed, complete, on disk, and
 * holding the bytes the first request served. */
function keptProblems(item) {
  if (!item) return ['Chrome does not list the download'];
  const wrong = [];
  if (item.state !== 'complete') wrong.push(`Chrome's copy is ${String(item.state)}`);
  if (item.exists === false || !item.filename || !existsSync(item.filename)) {
    wrong.push(`Chrome's file ${String(item.filename)} is gone`);
  } else if (!readFileSync(item.filename).equals(REPORT_BYTES)) {
    wrong.push(`Chrome's file ${item.filename} does not hold the served bytes`);
  }
  return wrong;
}

/**
 * The download situations, through the real browser. A selector-mode
 * capture whose re-fetch cannot be proven identical to Chrome's download
 * fails and keeps Chrome's copy; executable types are
 * refused before anything is written.
 */
async function downloadSituations({ T, origin, downloadsDir, cdp, swSession }) {
  const failedKept = async (label, selector, path, extra) => {
    const t = now();
    const before = listDir(downloadsDir);
    const res = await call(
      'browser.download',
      { tab_id: T, selector, timeout_ms: 10_000 },
      undefined,
      { print: false, label },
    );
    const b = json(res);
    const wrong = [];
    if (b?.ok !== false) wrong.push(`ok is ${String(b?.ok)}`);
    if (b?.chrome_download !== 'left_in_chrome') {
      wrong.push(`chrome_download is ${String(b?.chrome_download)}`);
    }
    // Every capture failure (an HTTP error on the re-fetch, a mismatch, an
    // unknown size) starts with "the capture failed" and says Chrome's copy stays.
    if (!/^the capture failed: /.test(String(b?.error))) {
      wrong.push('error does not start with "the capture failed"');
    }
    if (!/was not erased/.test(String(b?.error))) {
      wrong.push("error does not say Chrome's copy was kept");
    }
    if (extra && !extra.test(String(b?.error))) wrong.push(`error does not match ${String(extra)}`);
    const after = listDir(downloadsDir);
    if (after.join('|') !== before.join('|')) {
      wrong.push(`downloads dir changed from [${before.join(', ')}] to [${after.join(', ')}]`);
    }
    const item = await chromeEntry(cdp, swSession, `${origin}${path}`);
    wrong.push(...keptProblems(item));
    if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
    console.log(
      `${label} outcome: failed, kept (Chrome totalBytes=${String(item.totalBytes)}, requests ${JSON.stringify(served[path]?.methods)}): ${String(b.error).slice(0, 160)}`,
    );
    stepDone(label, t);
  };

  // POST form: Chrome's download came from a POST; the GET re-fetch answers 405.
  await failedKept('browser.download.post', '#dl-post', '/post.pdf');
  // One-time token: the re-fetch answers 200 text/html.
  await failedKept('browser.download.one-time', '#dl-token', '/token.bin');
  // No Content-Length: Chrome cannot report the size, so nothing is proven.
  await failedKept('browser.download.chunked', '#dl-chunked', '/chunked.bin', /size/);

  // gzip: either outcome is safe; anything else (wrong bytes saved, or a
  // failure that erased Chrome's copy) is not. The outcome is printed.
  let label = 'browser.download.gzip';
  let t = now();
  const before = listDir(downloadsDir);
  let res = await call(
    'browser.download',
    { tab_id: T, selector: '#dl-gzip', timeout_ms: 10_000 },
    undefined,
    { print: false, label },
  );
  let b = json(res);
  const item = await chromeEntry(cdp, swSession, `${origin}/gzip.bin`);
  let wrong;
  let outcome;
  if (b?.ok === true) {
    outcome = 'saved';
    wrong = savedProblems(b, downloadsDir, before.length + 1);
    if (b?.chrome_download !== 'removed')
      wrong.push(`chrome_download is ${String(b?.chrome_download)}`);
    wrong.push(...markOfTheWebProblems(b));
  } else {
    outcome = 'failed, kept';
    wrong = keptProblems(item);
    if (b?.chrome_download !== 'left_in_chrome') {
      wrong.push(`chrome_download is ${String(b?.chrome_download)}`);
    }
    const after = listDir(downloadsDir);
    if (after.join('|') !== before.join('|')) wrong.push('downloads dir changed');
  }
  if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
  console.log(
    `${label} outcome: ${outcome} (Chrome totalBytes=${String(item?.totalBytes)} fileSize=${String(item?.fileSize)}; served gzip ${String(gzipSync(REPORT_BYTES).length)} bytes, decoded ${String(REPORT_BYTES.length)}): ${String(b?.error ?? b?.path).slice(0, 200)}`,
  );
  stepDone(label, t);

  // A selector whose click fails says the click failed, not only that no
  // download started.
  label = 'browser.download.click-failed';
  t = now();
  const failed = await attempt(
    'browser.download',
    { tab_id: T, selector: '#nobox', timeout_ms: 3000 },
    label,
  );
  if (
    !failed.text.includes('the click that should start the download failed') ||
    !failed.text.includes('has no visible box') ||
    failed.body?.ok === true
  ) {
    throw new StepFailure('download.click-failed', `answer: ${failed.text.slice(0, 400)}`);
  }
  stepDone(label, t);

  // Executable types are refused, double extension included; nothing written.
  for (const name of ['setup.exe', 'invoice.pdf.exe']) {
    label = `browser.download.refused-${name}`;
    t = now();
    const dirBefore = listDir(downloadsDir);
    res = await call(
      'browser.download',
      { tab_id: T, url: `${origin}/${name}`, timeout_ms: 10_000 },
      undefined,
      { print: false, label },
    );
    b = json(res);
    wrong = [];
    if (b?.ok !== false) wrong.push(`ok is ${String(b?.ok)}`);
    if (b?.path !== null) wrong.push(`path is ${String(b?.path)}`);
    if (!/is an executable file type/.test(String(b?.error))) {
      wrong.push('error does not say "is an executable file type"');
    }
    if (listDir(downloadsDir).join('|') !== dirBefore.join('|'))
      wrong.push('downloads dir changed');
    if (wrong.length) throw downloadFailure(label, wrong.join('; '), res);
    stepDone(label, t);
  }
}

/** Chrome with the extension loaded. `Extensions.loadUnpacked` when this
 * Chrome has it (current stable ignores `--load-extension`); the keyless
 * copy is then loaded later the same way. Otherwise, chosen by that
 * capability and not by version, a relaunch with `--load-extension` for both
 * copies (older Chrome, such as 118, has no such CDP method). */
async function startChrome(chromePath, cdpPort, extDir, keylessDir, pinnedId) {
  const open = async (loadExtensions) => {
    state.chrome = launchChrome({ chromePath, port: cdpPort, loadExtensions });
    temps.push(state.chrome.profile);
    const version = await waitChromeDevtools(state.chrome, cdpPort, 'extension');
    state.cdp = await Cdp.open(version.webSocketDebuggerUrl);
    return version;
  };
  let version = await open([]);
  try {
    const { id: extId } = await state.cdp.send('Extensions.loadUnpacked', { path: extDir });
    return { version, extId, loadedKeylessId: undefined, loadMode: 'Extensions.loadUnpacked' };
  } catch (e) {
    if (!/wasn't found/.test(String(e?.message))) throw e;
  }
  await stopChrome(state.chrome, state.cdp);
  state.cdp.close();
  version = await open([extDir, keylessDir]);
  const ids = await waitExtensionIds(state.cdp, 2, 20_000);
  const extId = ids.includes(pinnedId) ? pinnedId : ids[0];
  const loadedKeylessId = ids.find((id) => id !== extId);
  return { version, extId, loadedKeylessId, loadMode: '--load-extension' };
}
/** The refused path through the real browser: the keyless copy (another id)
 * tries to connect a tab, and the popup-facing result carries the bridge's
 * refusal code and reason, which the server logged for that origin. */
async function refusedExtension(cdp, swSession, page, keylessId) {
  const t = now();
  const url = `${page}?refused`;
  const { targetId: refusedTab } = await cdp.send('Target.createTarget', { url });
  const tabId = await evaluateUntil(
    cdp,
    `chrome.tabs.query({}).then(ts => (ts.find(t => t.url === ${jsLiteral(url)} && t.status === 'complete') || {}).id ?? null)`,
    swSession,
    15_000,
  );
  const { targetId } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${keylessId}/popup.html`,
  });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const result = await evaluateUntil(
    cdp,
    `chrome.runtime.sendMessage(${jsLiteral({ action: 'connect', tabId })})`,
    sessionId,
    15_000,
  );
  await cdp.send('Target.closeTarget', { targetId });
  // Closed so the tab the nine calls drive is the foreground one again.
  await cdp.send('Target.closeTarget', { targetId: refusedTab });
  if (
    result.ok !== false ||
    result.code !== 'ws-handshake-refused' ||
    result.values?.reason !== 'origin-not-allowed'
  ) {
    throw new StepFailure('bridge.refused', JSON.stringify(result));
  }
  const origin = `chrome-extension://${keylessId}`;
  const logged = () =>
    serverStderr.split('\n').find((l) => l.includes(`Rejected WS handshake from origin ${origin}`));
  const t0 = now();
  while (!logged() && now() - t0 < 5_000) await sleep(50);
  if (!logged()) throw new StepFailure('bridge.refused', `no refusal logged for ${origin}`);
  console.log(
    `bridge.refused ok ${origin} -> ${result.code} reason=${result.values.reason} ${String(Math.round(now() - t))}`,
  );
}

/** The interface language through the real built extension (EN | ES in the
 * header): one line per check, `i18n.<check> ok ms`. */
const I18N = {
  en: {
    footer: 'manual · per-tab · loopback only',
    notice: 'Read notice',
    activity: 'Activity',
    status: 'Status',
    cdpDirectEnabled: 'cdp-direct enabled',
    hidePasswordValues: 'Hide password values from agents',
    activityHideSensitive: 'Hide sensitive values in the activity trail',
    idleTtl: 'Idle disconnect',
    claimTtl: 'Claim expiry between agents',
    consoleSection: 'Console settings',
    copy: 'Copy',
  },
  es: {
    footer: 'manual · por pestaña · solo loopback',
    notice: 'Ver aviso',
    activity: 'Actividad',
    status: 'Estado',
    cdpDirectEnabled: 'cdp-direct activado',
    hidePasswordValues: 'Ocultar a los agentes el valor de las contraseñas',
    activityHideSensitive: 'Ocultar los valores sensibles en el registro de actividad',
    idleTtl: 'Desconexión por inactividad',
    claimTtl: 'Vencimiento de la reserva entre agentes',
    consoleSection: 'Ajustes de la consola',
    copy: 'Copiar',
  },
};

async function openPage(cdp, extId, page) {
  const { targetId } = await cdp.send('Target.createTarget', {
    url: `chrome-extension://${extId}/${page}`,
  });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  // Ready once ui-language.ts has applied a language to <html>.
  await evaluateUntil(
    cdp,
    `document.documentElement.lang !== '' && document.readyState === 'complete'`,
    sessionId,
    15_000,
  );
  return { targetId, sessionId };
}

/** Evaluate until `expression` is truthy; a timeout is this check's failure. */
async function expectSoon(cdp, name, expression, sessionId, why) {
  try {
    return await evaluateUntil(cdp, expression, sessionId, 10_000);
  } catch {
    let seen = '';
    try {
      seen = JSON.stringify(
        await cdp.evaluate(
          `document.documentElement.lang + ' | ' + (document.querySelector('header')?.innerText ?? '')`,
          sessionId,
        ),
      );
    } catch {
      // page gone
    }
    throw new StepFailure(name, `${why}; page shows ${seen}`);
  }
}

async function check(name, run) {
  const t = now();
  await run(name);
  if (EXPECT_FAIL === name) throw new StepFailure(name, 'forced failure (E2E_EXPECT_FAIL)');
  console.log(`${name} ok ${String(Math.round(now() - t))}`);
}

async function languageChecks(cdp, extId) {
  const popup = await openPage(cdp, extId, 'popup.html');
  const activity = await openPage(cdp, extId, 'activity.html');
  const admin = await openPage(cdp, extId, 'admin.html');
  const footer = `document.querySelector('[data-i18n="popupFooter"]').textContent.trim()`;
  let from;
  let to;

  await check('i18n.default', async (name) => {
    from = await cdp.evaluate('document.documentElement.lang', popup.sessionId);
    if (from !== 'en' && from !== 'es') throw new StepFailure(name, `html lang is ${String(from)}`);
    to = from === 'en' ? 'es' : 'en';
    await expectSoon(
      cdp,
      name,
      `${footer} === ${jsLiteral(I18N[from].footer)}`,
      popup.sessionId,
      `footer not in ${from}`,
    );
    // Marks that only survive if these pages are never reloaded.
    for (const s of [activity.sessionId, admin.sessionId])
      await cdp.evaluate('window.__e2eNoReload = 1', s);
    // The Admin rows come from the server, in the window's language.
    await expectSoon(
      cdp,
      name,
      `document.querySelector('.admin-section-title')?.textContent === ${jsLiteral(I18N[from].status)}`,
      admin.sessionId,
      `admin status section not in ${from}`,
    );
  });

  await check('i18n.switch', async (name) => {
    await cdp.evaluate(
      `document.querySelector(${jsLiteral(`.lang-switch button[data-lang="${to}"]`)}).click()`,
      popup.sessionId,
    );
    await expectSoon(
      cdp,
      name,
      `document.documentElement.lang === ${jsLiteral(to)} && ${footer} === ${jsLiteral(I18N[to].footer)} && document.querySelector(${jsLiteral(`.lang-switch button[data-lang="${to}"]`)}).getAttribute('aria-pressed') === 'true' && document.getElementById('notice-open').textContent === ${jsLiteral(I18N[to].notice)}`,
      popup.sessionId,
      `popup did not switch to ${to}`,
    );
    // Selector on the title's row, far right, and the header neither wraps nor overflows.
    const layout = await cdp.evaluate(
      `(() => { const h = document.querySelector('header'); const s = h.lastElementChild.getBoundingClientRect(); const t = document.getElementById('app-name').getBoundingClientRect(); const hb = h.getBoundingClientRect(); return { last: h.lastElementChild.className, overflow: h.scrollWidth > h.clientWidth, sameRow: s.top < t.bottom && s.bottom > t.top, right: hb.right - s.right }; })()`,
      popup.sessionId,
    );
    if (layout.last !== 'lang-switch' || layout.overflow || !layout.sameRow || layout.right > 1) {
      throw new StepFailure(name, `header layout ${JSON.stringify(layout)}`);
    }
  });

  await check('i18n.live-windows', async (name) => {
    await expectSoon(
      cdp,
      name,
      `window.__e2eNoReload === 1 && document.documentElement.lang === ${jsLiteral(to)} && document.querySelector('h1').textContent.trim() === ${jsLiteral(I18N[to].activity)}`,
      activity.sessionId,
      'Activity did not follow without reload',
    );
    await expectSoon(
      cdp,
      name,
      `window.__e2eNoReload === 1 && document.querySelector('.admin-section-title')?.textContent === ${jsLiteral(I18N[to].status)}`,
      admin.sessionId,
      'Admin did not follow without reload',
    );
  });

  // Console-only settings: their own section under one visible
  // notice; each row the server's value and no control, then the exact
  // command with a Copy button; no hover info control anywhere.
  await check('admin.console-only', async (name) => {
    const section = await cdp.evaluate(
      `(() => { const title = [...document.querySelectorAll('.admin-section-title')].find((t) => t.textContent === ${jsLiteral(I18N[to].consoleSection)}); const notice = title?.nextElementSibling; return { title: !!title, notice: notice?.classList.contains('admin-section-notice') ? notice.textContent : null, info: document.querySelectorAll('.admin-info, .admin-info-text').length }; })()`,
      admin.sessionId,
    );
    if (!section.title || !section.notice?.trim() || section.info !== 0) {
      throw new StepFailure(name, `console section ${JSON.stringify(section)}`);
    }
    const rows = [
      [
        'cdpDirectEnabled',
        ['true', 'false'].map((v) => `browser-link config set cdp-direct.enabled ${v}`),
      ],
      [
        'hidePasswordValues',
        ['on', 'off'].map((v) => `browser-link config set hide-password-values ${v}`),
      ],
      [
        'activityHideSensitive',
        ['on', 'off'].map((v) => `browser-link config set activity.hide-sensitive ${v}`),
      ],
      ['idleTtl', ['browser-link config set idle-ttl 30']],
      ['claimTtl', ['browser-link config set claim-ttl 10']],
    ];
    for (const [key, commands] of rows) {
      const label = jsLiteral(I18N[to][key]);
      const seen = await cdp.evaluate(
        `(() => { const row = [...document.querySelectorAll('.admin-row')].find((r) => r.querySelector('.admin-row-label')?.textContent === ${label}); if (!row) return null; const line = row.nextElementSibling; const copy = line?.querySelector('button.admin-copy'); return { controls: row.querySelectorAll('input, select, button').length, value: row.querySelector('.admin-row-value')?.textContent ?? null, command: line?.classList.contains('admin-command') ? (line.querySelector('code')?.textContent ?? null) : null, copy: copy?.textContent ?? null, copyName: copy?.getAttribute('aria-label') ?? null }; })()`,
        admin.sessionId,
      );
      if (
        !seen ||
        seen.controls !== 0 ||
        !seen.value ||
        !commands.includes(seen.command) ||
        seen.copy !== I18N[to].copy ||
        !seen.copyName?.trim()
      ) {
        throw new StepFailure(name, `${key} row ${JSON.stringify(seen)}`);
      }
    }
  });

  await check('i18n.persisted', async (name) => {
    await cdp.send('Target.closeTarget', { targetId: popup.targetId });
    const again = await openPage(cdp, extId, 'popup.html');
    await expectSoon(
      cdp,
      name,
      `document.documentElement.lang === ${jsLiteral(to)} && ${footer} === ${jsLiteral(I18N[to].footer)}`,
      again.sessionId,
      'the choice did not survive reopening the popup',
    );
  });
}

async function teardown() {
  try {
    await state.client?.close();
  } catch {
    // server already gone
  }
  killPid(serverPid);
  const unstopped = await stopChromes([
    [state.chrome, state.cdp],
    [state.cdpChrome, state.cdpChromeCdp],
  ]);
  state.cdpChromeCdp?.close();
  state.cdp?.close();
  state.http?.close();
  const left = [];
  // A browser that did not stop keeps its profile.
  const retained = new Set(unstopped.map((f) => f.profile));
  for (const dir of temps) {
    if (!retained.has(dir) && !(await removeDir(dir))) left.push(dir);
  }
  for (const { error } of unstopped) console.error(`e2e: warning, ${error.message}`);
  if (left.length) console.error(`e2e: warning, temp dirs not removed: ${left.join(', ')}`);
}

const T0 = now();
// A browser-link already running (if any) must survive the run untouched.
const primaryBefore = [...new Set(DEFAULT_PORTS.flatMap((p) => portOwners(p)))];
let exitCode = 0;
let timer;
try {
  await Promise.race([
    main(),
    new Promise((_r, rej) => {
      timer = setTimeout(
        () => rej(new StepFailure('total', `over ${String(TOTAL_TIMEOUT_MS / 1000)} s`)),
        TOTAL_TIMEOUT_MS,
      );
    }),
  ]);
  if (recordOnlyFailures.length) {
    console.log(
      `e2e: ${String(recordOnlyFailures.length)} listed case(s) failed, record-only: ${recordOnlyFailures.join(', ')}`,
    );
  }
  if (deferredFailures.length) exitCode = 1;
  else if (RECORD_ONLY.length === 0) {
    // A run that passed must have called every mapped tool under its case.
    const missing = uncalledCases(calledCases);
    if (missing.length) {
      exitCode = 1;
      console.log('e2e: FAIL tool-to-case table: ' + missing.join('; '));
    }
  }
} catch (e) {
  exitCode = 1;
  const why = e instanceof StepFailure ? e.message : `setup: ${String(e?.stack ?? e)}`;
  console.log(`e2e: FAIL ${why}`);
  const tail = serverStderr.split('\n').filter(Boolean).slice(-15);
  if (tail.length) console.error(`server stderr (tail):\n${tail.join('\n')}`);
  // A setup failure (a Chrome that never came up, among them) shows Chrome's own words.
  const chromeErr = state.chrome?.stderr.toString().trim();
  if (!(e instanceof StepFailure) && chromeErr) {
    console.error(`chrome stderr (last ${String(CHROME_STDERR_MAX / 1024)} KB):\n${chromeErr}`);
  }
} finally {
  clearTimeout(timer);
  await teardown();
}
const dead = primaryBefore.filter((pid) => !isAlive(pid));
if (primaryBefore.length === 0) {
  console.log('primary: none on 127.0.0.1:17529/17530');
} else if (dead.length) {
  exitCode = 1;
  console.log(`e2e: FAIL primary: pid ${dead.join(', ')} no longer alive`);
} else {
  console.log(`primary: pid ${primaryBefore.join(', ')} still alive`);
}
try {
  const file = writeResult(resultRecord({ ...browserSeen, ok: exitCode === 0 }));
  console.log(`e2e: browser record in ${file}`);
} catch (e) {
  console.error(`e2e: warning, browser record not written: ${String(e?.message ?? e)}`);
}
if (RECORD_FILE) {
  try {
    record.ok = exitCode === 0;
    record.chrome = browserSeen.jsonVersion?.Browser ?? null;
    mkdirSync(dirname(RECORD_FILE), { recursive: true });
    writeFileSync(RECORD_FILE, `${JSON.stringify(record)}\n`);
    console.log(`e2e: call record (${String(record.calls.length)} calls) in ${RECORD_FILE}`);
  } catch (e) {
    console.error(`e2e: warning, call record not written: ${String(e?.message ?? e)}`);
  }
}
console.log(`e2e: ${exitCode === 0 ? 'ok' : 'FAIL'} in ${String(Math.round(now() - T0))} ms`);
process.exit(exitCode);
