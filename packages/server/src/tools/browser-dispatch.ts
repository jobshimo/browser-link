function handleReset(
  deps: BrowserToolDeps,
):
  | { ok: true; dropped_tabs: number; released_claims: number; cleared_events: number }
  | { ok: false; reason: string } {
  if (!deps.resetBridge) {
    return { ok: false, reason: 'reset-not-supported' };
  }
  const result = deps.resetBridge();
  return { ok: true, ...result };
}

/**
 * Dispatcher for browser.* tools. Mirrors the shape of the map dispatcher
 * (`handleMapTool` / `isMapTool`) so both families look the same from
 * runServer().
 *
 * The handlers do not own state: they receive a `BrowserToolDeps` object
 * with the live tab map, the call function, and the claim registry. This
 * makes the dispatcher unit-testable with a fake `callBrowserTool` and a
 * fresh `TabClaimRegistry`.
 *
 * Each invocation also receives an `AgentCaller` so claim/ownership
 * decisions can be made per request. The bridge layers (primary's stdio
 * handler + IPC server) are responsible for supplying it.
 */

import { randomUUID } from 'node:crypto';
import { compareSemver } from '../utils/semver.js';
import { VERSION, readInstalledVersion } from '../version.js';
import { requireTabId } from './responses.js';
import type {
  BridgeEvent,
  BridgeEventKind,
  BridgeEventListener,
  SubscribeOptions,
} from '../bridge/events.js';
import { allowsExecutableDownloads, loadConfig } from '../config.js';
import {
  DOWNLOAD_BRIDGE_SLACK_MS,
  buildFetchDownloadJs,
  clampDownloadTimeoutMs,
  downloadMaxBytes,
  notRefetchableError,
  pickFilename,
  shapeDownloadResult,
  validateRequestedFilename,
  type ChromeReportedDownload,
  type DownloadResult,
  type FetchDownloadOutcome,
} from '../downloads.js';
import type {
  ActionHint,
  ActionHintInput,
  Knowledge,
  KnowledgeInput,
  MapHint,
} from '../map/queries.js';
import { durableTarget, splitUrl } from '../map/keys.js';
import type { ClientInstructionsStatus } from '../manual/status.js';
import type { ActivityInput } from '../activity/types.js';
import { buildActivityRow, serializedBytes } from '../activity/extract.js';
import {
  listAgents as listActivityAgents,
  query as queryActivity,
  redact as redactActivity,
} from '../activity/queries.js';
import { getActivityDb } from '../activity/db.js';
import { isEpisodeTask, type EpisodeCall } from '../activity/episodes.js';
import { carriesDecisions } from '../map/curation.js';
import { recordFeedback } from '../activity/feedback.js';
import { summarizeActivity } from '../activity/summary.js';
import { wrapUpTrailOf } from '../activity/wrap-up.js';
import type { DispatchOutcomeContext } from '../map/learning.js';
import { isCdpTabId } from '../cdp/targets.js';
import {
  parseMeasureCarrier,
  takeMeasure,
  type MeasureCarrier,
} from '../generated/core/support/measure.js';
import { isOnFailure } from '../generated/core/flow/flow-failure.js';
import { navigateTarget } from '../generated/core/tools/page-read.js';
import {
  READ_LIST_FIELD_NAME,
  READ_LIST_LIMITS,
  READ_LIST_PROPS,
  type ReadListField,
  type ReadListProp,
} from '../generated/core/inpage/read-list.js';
import { READ_LIST_MAX_WAIT_MS } from '../generated/core/actions/perform-read-list.js';
import { findTab, listKnownTabs, listTabsForSession, withCallTabMemo } from './tab-lookup.js';
import { cdpUnsupportedToolError, isCdpToolSupported } from '../cdp/support.js';
import { noteTabAction, tabActedSince } from './tab-actions.js';
import {
  formatClaimConflict,
  type AgentCaller,
  type TabClaim,
  type TabClaimRegistry,
} from './tab-claims.js';

// Re-exported so dispatcher consumers can type the list_tabs result without
// importing from map/queries.ts themselves. Type-only: no runtime coupling
// to the map DB module (better-sqlite3 stays out of this file's import
// graph at runtime).
export type { MapHint };

export interface TabSnapshot {
  tab_id: string;
  url: string;
  title: string;
  /** Present ONLY on tabs discovered via cdp-direct (`tab_id` starts with
   * `cdp:`) — omitted entirely for extension tabs so their wire shape stays
   * byte-equivalent to every release before this feature existed. */
  transport?: 'cdp';
  /** The extension's version as sent at `tab.register`. Absent on cdp
   * tabs and on tabs of an extension that predates the field. */
  extension_version?: string;
  /** Build fingerprint of the top document (the observer's `doc_info`).
   * Absent until the page reported one, on cdp tabs and with older
   * extensions. */
  build?: string;
  /** View signature of the top document, from the same report. */
  view_sig?: string;
}

/** Public view of a TabClaim — what other agents and the user are allowed to see.
 * Keeps the wire payload stable even if the internal `TabClaim` grows fields. */
export interface PublicClaim {
  tab_id: string;
  agent_id: string;
  pid: number;
  binary: string;
  label?: string;
  claimed_at: number;
  last_activity_at: number;
  /** Inactivity allowed, in ms; `null` when the console set claim-ttl to never. */
  ttl_ms: number | null;
}

export interface EnrichedTabSnapshot extends TabSnapshot {
  claimed_by: PublicClaim | null;
  claimed_by_me: boolean;
  /** Compact hint that the persistent map has data for this tab's origin —
   * `MapHint` is defined in `map/queries.ts` (the source of truth, next to
   * `getMapHint`) and re-exported above. Omitted entirely (not present as
   * a key) when the map knows nothing, keeping the common "map is empty"
   * case exactly as lean as before this field existed. */
  map?: MapHint;
  /** Present (always `true`) only when `extension_version` is a plain
   * MAJOR.MINOR.PATCH lower than the server's version. */
  extension_outdated?: true;
  /** Present (always `true`) only when `extension_version` is a plain
   * MAJOR.MINOR.PATCH higher than the server's version: the server runs older
   * code than the extension (an update was installed, the server was not
   * restarted). */
  extension_newer?: true;
  /** Present with `extension_outdated` or `extension_newer`: what to ask the
   * user and what does not work until then (`extensionSkewNote`). */
  version_note?: string;
  /** The start pack (see `map/queries.ts`'s `getKnowledge`): what the map
   * knows for this tab's app and path, ranked, with confidence and evidence.
   * Omitted when the map has nothing with evidence. */
  knowledge?: Knowledge;
}

/** An extension tab's version against this server's: `older` or `newer` when
 * `extension_version` is a plain semver that differs; `null` when equal,
 * missing or malformed (nothing reliable to compare) and on cdp tabs. */
function extensionSkew(t: TabSnapshot): 'older' | 'newer' | null {
  if (t.transport === 'cdp' || t.extension_version === undefined) return null;
  if (!/^\d+\.\d+\.\d+$/.test(t.extension_version)) return null;
  const order = compareSemver(t.extension_version, VERSION);
  return order < 0 ? 'older' : order > 0 ? 'newer' : null;
}

/** The first extension that knows `browser.navigate`'s `history`.
 * An older one reads a history call as a navigation to
 * the url "undefined" and fails only after its load timeout. */
const NAVIGATE_HISTORY_EXTENSION = '1.4.65';

/** The refusal of a history navigate on an extension tab that reports a
 * plain semver older than `NAVIGATE_HISTORY_EXTENSION`; null otherwise
 * (cdp tabs, a missing or malformed version: nothing reliable to compare). */
async function historyExtensionRefusal(
  deps: BrowserToolDeps,
  tabId: string,
): Promise<string | null> {
  if (isCdpTabId(tabId)) return null;
  const version = (await findTab(deps, tabId).catch(() => undefined))?.extension_version;
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  if (compareSemver(version, NAVIGATE_HISTORY_EXTENSION) >= 0) return null;
  return (
    `browser.navigate history needs the browser-link extension ${NAVIGATE_HISTORY_EXTENSION} or newer, ` +
    `and this tab runs ${version}: ask the user to reload the extension in chrome://extensions (nothing was navigated)`
  );
}

/** The release where a skew stops being harmless: from 1.1.0 an admin action
 * takes `code` instead of `confirm`, `hide-password-values` exists, and the
 * extension holds a selector-mode download until the server settles it. */
const SKEW_BREAK_VERSION = '1.1.0';

/**
 * The plain note `list_tabs` carries on a tab whose extension and server run
 * different versions: what to ask the user and what does not work until
 * then. Across 1.1.0 it names the known breakage (CHANGELOG 1.1.0, Breaking).
 */
export function extensionSkewNote(
  direction: 'older' | 'newer',
  extension: string,
  server: string,
): string {
  const older = direction === 'older' ? extension : server;
  const newer = direction === 'older' ? server : extension;
  const crosses =
    compareSemver(older, SKEW_BREAK_VERSION) < 0 && compareSemver(newer, SKEW_BREAK_VERSION) >= 0;
  if (direction === 'older') {
    return (
      `extension ${extension} is older than server ${server}: ask the user to reload the extension in chrome://extensions. ` +
      `Until then what changed after ${extension} may be missing` +
      (crosses
        ? ': the Admin window applies no change, snapshot and find answers are withheld while hide-password-values is on, ' +
          "and a selector-mode download can erase Chrome's copy before the server saved the file"
        : '')
    );
  }
  return (
    `extension ${extension} is newer than server ${server}: ask the user to run browser-link stop and restart the agent, ` +
    `so the installed server starts (update it first if it is older than ${extension}). ` +
    `Until then what changed after ${server} may be missing` +
    (crosses
      ? ': the Admin window shows the preview instead of applying a change, ' +
        'and a download the extension holds for the server expires and Chrome saves it as well (a second copy)'
      : '')
  );
}

/** `extension_outdated` or `extension_newer`, plus `version_note`, for one
 * tab; nothing when the versions match or cannot be compared. */
function extensionSkewFields(
  t: TabSnapshot,
): Pick<EnrichedTabSnapshot, 'extension_outdated' | 'extension_newer' | 'version_note'> {
  const skew = extensionSkew(t);
  if (skew === null || t.extension_version === undefined) return {};
  return {
    ...(skew === 'older'
      ? { extension_outdated: true as const }
      : { extension_newer: true as const }),
    version_note: extensionSkewNote(skew, t.extension_version, VERSION),
  };
}

/**
 * Second-block hint for `browser.list_tabs` when the version installed on
 * disk is newer than the one this process is running (an `npm install -g`
 * happened under a live server). `null` otherwise, including when the
 * installed version cannot be read. Meant for `hintToolResponse`: the tab
 * array itself never changes shape.
 */
export function outdatedServerHint(
  running: string = VERSION,
  installed: string | null = readInstalledVersion(),
): string | null {
  if (installed === null || compareSemver(installed, running) <= 0) return null;
  return (
    `server running ${running}, installed ${installed}: this server is outdated; ` +
    `ask the user to run browser-link stop and restart the agent, ` +
    `or to click "Repair connection" in the extension popup`
  );
}

export interface BrowserToolDeps {
  listTabs(): TabSnapshot[];
  callBrowserTool(
    tabId: string,
    tool: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown>;
  /** Optional event-log accessor — when present, `browser.events` returns
   * its slice. When absent (e.g. in unit tests), the tool returns []. */
  recentEvents?(opts: { sinceId?: number; limit?: number }): BridgeEvent[];
  /** Optional push-based event subscription. When present, `wait_for_tab`
   * registers a listener via this hook instead of polling `recentEvents`.
   * `replayWithinMs` in the options lets the listener also receive the
   * last N ms of recent events, which solves the agent-races-its-own-action
   * case (the action fires the `tab-created` event before wait_for_tab
   * finishes registering). The returned function MUST be called to
   * unsubscribe — on match, on timeout, on error. */
  subscribeEvents?: (fn: BridgeEventListener, options?: SubscribeOptions) => () => void;
  /** Claim registry. Optional so existing test fixtures keep compiling — when
   * absent the dispatcher behaves as before (no enforcement, list_tabs
   * returns claimed_by:null for every tab). */
  tabClaims?: TabClaimRegistry;
  /** Soft-reset entry point for `browser.reset`. Drops every connected tab
   * session, releases every claim, clears the event log — without killing
   * the MCP server. Optional so unit tests can omit it. */
  resetBridge?(): { dropped_tabs: number; released_claims: number; cleared_events: number };
  /** Optional persistent-map hint lookup, batched over every DISTINCT tab
   * origin in one call — backs the `map` field `browser.list_tabs` attaches
   * per tab (see `map/queries.ts`'s `getMapHints`). `list_tabs` runs on
   * nearly every agent turn, so resolving hints one origin at a time here
   * would mean one origin lookup per tab on the hottest tool path; batching
   * keeps it to one lookup per `list_tabs` call regardless of tab count.
   * Optional so existing test fixtures keep compiling and so a build
   * without the map DB wired up just omits the field on every tab, same
   * degrade-gracefully pattern as `tabClaims`. */
  getMapHints?(origins: string[]): Map<string, MapHint>;
  /** Optional start-pack lookup (see `map/queries.ts`'s `getKnowledge`):
   * backs the `knowledge` field of `list_tabs` (per tab) and of
   * `navigate` (where it landed). Must not throw; null means "nothing with
   * evidence" and adds no field. Absent in tests and builds without the map. */
  getKnowledge?(input: KnowledgeInput): Knowledge | null;
  /** Optional action-time hint lookup (see `map/queries.ts`'s
   * `getActionHint`): backs the `known` field click/type/press/find carry
   * when their selector (or find key) has evidence on this app. Must not
   * throw; null adds no field. */
  getActionHint?(input: ActionHintInput): ActionHint | null;
  /** Optional cdp-direct target discovery — when present, `browser.list_tabs`
   * merges its result into `listTabs()`'s, and every tab-details lookup on a
   * `cdp:` tab reads it (see `tab-lookup.ts`). Internally gated on
   * `cdp/gate.ts`'s two-step check (enabled + live grant): returns `[]`
   * whenever cdp-direct is off or ungranted, so an extension-only build (or
   * an install that has simply never enabled the feature) behaves exactly
   * as it did before cdp-direct existed. Optional so existing test fixtures
   * keep compiling. */
  listCdpTabs?(): Promise<TabSnapshot[]>;
  /** Optional cdp-direct tool transport — mirrors `callBrowserTool`'s shape
   * exactly. Invoked ONLY for tab_ids `isCdpTabId()` recognizes, and only
   * after `cdpGate()` and the v1 tool-support table both pass (see
   * `routeToolCall` below). Optional so existing test fixtures and any
   * build without cdp-direct wired up keep compiling — those simply never
   * see a `cdp:` tab_id in the first place. */
  callCdpTool?(tabId: string, tool: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  /** Optional out-of-band cancel channel to the extension — sends the
   * `tool.cancel` frame that `browser.flow_cancel` is built on (see
   * `ws-bridge.ts`'s `sendToolCancel`). It is a SEPARATE dep rather than
   * another `callBrowserTool` because it is not a request/response pair:
   * the flow being cancelled is still parked in its own `tool.request` and
   * answers there, so this frame has to overtake it on the same socket
   * with nothing to correlate against. Absent in test fixtures and in any
   * build without the WS bridge wired, in which case `browser.flow_cancel`
   * on an extension tab reports that plainly instead of silently doing
   * nothing. cdp-direct tabs never reach it — that runner is in-process
   * and flips its own flag. */
  cancelFlow?(tabId: string, flowId: string, reason?: 'expired'): void;
  /** Optional cdp-direct permission gate — the live `cdp-direct.enabled` +
   * grant check from `cdp/gate.ts`. Checked on EVERY call that addresses a
   * `cdp:` tab, not cached, so a setting flip or grant expiry mid-session is
   * honoured on the very next tool call. Absent entirely in a build without
   * cdp-direct wired up, in which case any `cdp:` tab_id is treated as
   * unreachable — there is no bypass. */
  cdpGate?(): { ok: true } | { ok: false; error: string };
  /** Optional: watch the tabs a `cdp:` tab opens for one `wait_for_tab` call
   * (`cdp/opened-tabs.ts`). Resolves to the stop that closes its
   * browser-level socket; each page it sees is added to the event log as
   * `tab-created`, where the wait's listener reads it as it reads the
   * extension's. Absent in a build without cdp-direct wired up. */
  watchCdpOpenedTabs?: (
    openerTabId: string,
    options: CdpOpenedTabsWatchOptions,
  ) => Promise<() => void>;
  /** Optional: a wait matched (returned) the `cdp:` tab `tabId`, so later
   * watches do not announce it again (`cdp/opened-tabs.ts`
   * `markOpenedTabReturned`). Only a returned tab counts: one announced to a
   * wait whose `url_substring` did not match stays visible. */
  noteCdpTabReturned?: (tabId: string) => void;
  /** Optional activity-trail sink. Called once per dispatched tool, AFTER the
   * call settles, with the row already assembled — success and failure alike.
   * Injected rather than imported so the dispatcher keeps no opinion about
   * where the trail is stored (or whether one exists at all): unit tests omit
   * it and record nothing, `server.ts` wires it to the SQLite store. Same
   * degrade-gracefully pattern as `tabClaims` and `getMapHints`.
   *
   * MUST NOT THROW and MUST NOT be awaited by the caller — observing an
   * action is never allowed to fail or delay it. */
  recordActivity?(row: ActivityInput): void;
  /** Optional store for a flow's per-step outcomes. Wired with
   * `recordActivity` when the trail is on; with both wired, a real
   * `browser.flow` asks its transport for the measurement carrier
   * (`measure: true`). Same contract as `recordActivity`: never throws,
   * never awaited. */
  recordFlowSteps?(flowId: string, carrier: MeasureCarrier): void;
  /** Per-call collector of the carrier `routeToolCall` lifts off a transport
   * result. Set by `handleBrowserTool` alone, for the one call it observes;
   * never wired by a caller. */
  collectMeasure?(carrier: MeasureCarrier): void;
  /** Mirror of the `activity.record-payloads` config flag. Only `false`
   * disables payloads — an absent value records them, so a deployment that
   * wires `recordActivity` without wiring this gets the full trail it clearly
   * asked for rather than a silently gutted one. */
  recordActivityPayloads?: boolean;
  /** Mirror of the `activity.hide-sensitive` config flag
   * (see `activity/extract.ts`). Only `false` stores sensitive rows
   * unhidden; an absent value hides, the safe side. */
  hideSensitiveActivity?: boolean;
  /** The user's hide-password-values setting, read on
   * every snapshot, find and flow so a change applies to the next call.
   * Absent means off: values are returned, as by default. */
  hidePasswordValues?(): boolean;
  /** Optional map learner (see `map/learning.ts`'s `learnFromDispatch`).
   * Called once per dispatched tool, after the call settles, with the tool,
   * its args, the resolved result or the thrown error, and the tab's URL and
   * title. Independent of `recordActivity`: it runs even when the trail is
   * off. The learner reads its own `map-learning` switch per call.
   *
   * Same contract as `recordActivity`: never awaited, and a throw is caught
   * and logged here so learning can never fail or delay a tool. */
  recordOutcome?(ctx: DispatchOutcomeContext): void;
  /** Writes a `browser.download` file into the human-configured downloads
   * directory and returns the absolute path written (never overwriting —
   * see `downloads.ts`'s `writeDownloadFile`). The agent supplies only a
   * validated basename; where it lands is decided here, not by the caller.
   * Absent in unit tests and builds without a data dir, in which case
   * `browser.download` fails plainly instead of downloading into nowhere. */
  saveDownload?: (filename: string, data: Buffer) => string;
  /** How a file `saveDownload` wrote gets its Mark-of-the-Web: on `win32`
   * its Zone.Identifier stream is written (`downloads.ts`). Defaults to
   * this process's platform and the real stream write; tests inject both. */
  downloadMark?: { platform: NodeJS.Platform; write?: (path: string, content: string) => void };
  /** Appends a server-owned event to the `browser.events` log. Optional —
   * used by `browser.download` for `download-started`/`download-finished`;
   * absent in unit tests that do not care. */
  emitEvent?(kind: BridgeEventKind, data: Record<string, unknown>): void;
  /** Instructions-block status per client for the `browser.manual` index.
   * Optional: absent, the handler detects it live (read-only). Tests inject a
   * fixed list so the output does not depend on the machine's home files. */
  instructionsStatus?(): readonly ClientInstructionsStatus[];
}

/** Closed set of browser tool names. Used both as the discriminant in
 * `handleBrowserTool`'s switch and as the allowlist behind `isBrowserTool`,
 * so adding a tool requires touching one place. The literal-union type lets
 * TypeScript prove the switch is exhaustive at compile time. */
const BROWSER_TOOL_NAMES = [
  'browser.list_tabs',
  'browser.claim_tab',
  'browser.release_tab',
  'browser.my_tabs',
  'browser.manual',
  'browser.ping',
  'browser.navigate',
  'browser.snapshot',
  'browser.find',
  'browser.state',
  'browser.canvas_screenshot',
  'browser.screenshot',
  'browser.console',
  'browser.network',
  'browser.network_body',
  'browser.click',
  'browser.type',
  'browser.press',
  'browser.select',
  'browser.scroll',
  'browser.drag',
  'browser.flow',
  'browser.flow_status',
  'browser.flow_cancel',
  'browser.evaluate',
  'browser.events',
  'browser.activity',
  'browser.reset',
  'browser.wait_for',
  'browser.wait_for_tab',
  'browser.dialog_respond',
  'browser.set_permission',
  'browser.download',
  'browser.wrap_up',
  'browser.read',
  'browser.feedback',
] as const;
type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];
const BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES);

export function isBrowserTool(name: string): boolean {
  return BROWSER_TOOL_NAME_SET.has(name);
}

const NAVIGATE_TIMEOUT_MS = 30_000;

/** Full-page captures of very long pages (layout + render + base64) can
 * outlast the bridge's default read timeout, and the byte-cap fallback may
 * capture up to 4 times — budget for the worst case. */
const SCREENSHOT_TIMEOUT_MS = 90_000;

/** Same floor click/type/drag/wait_for already use. Action tools default
 * here when they have no other reason to run longer. */
const ACTION_TIMEOUT_FLOOR_MS = 15_000;
/** Hard ceiling on `settle_timeout_ms` — mirrors MAX_SETTLE_TIMEOUT_MS in
 * the extension's background.ts; kept in sync manually since the two
 * packages don't share a module for this one constant. */
const MAX_SETTLE_TIMEOUT_MS = 10_000;
/** Matches the extension's DEFAULT_SETTLE_TIMEOUT_MS. */
const DEFAULT_SETTLE_TIMEOUT_MS = 2_000;

/** Window of an action's optional `expect` — mirrors
 * DEFAULT_EXPECT_TIMEOUT_MS / MAX_EXPECT_TIMEOUT_MS in the extension's
 * `expect.ts` (and its `cdp/expect.ts` copy); kept in sync manually. */
const DEFAULT_EXPECT_TIMEOUT_MS = 3_000;
/** wait_for_tab's replay window: a `tab-created` at most this old still
 * matches a new wait, and on a `cdp:` opener a page already open when the
 * watch starts is returned only after an action on the opener this recent. */
const WAIT_FOR_TAB_REPLAY_WITHIN_MS = 1500;

/** What the dispatcher passes to `watchCdpOpenedTabs`. */
export interface CdpOpenedTabsWatchOptions {
  /** The watch's socket was lost: the wait ends with this error. */
  onLost: (err: Error) => void;
  /** Whether the opener acted within the replay window before the wait. */
  openerActedRecently: () => boolean;
  /** Whether a url can match the wait's `url_substring`. */
  accepts: (url: string) => boolean;
}

const MAX_EXPECT_TIMEOUT_MS = 10_000;

/** Longest `snapshot({ since })` id forwarded; matches the tool schema's maxLength. */
const MAX_SNAPSHOT_SINCE_LENGTH = 64;

/** The parts an `offset` may name, per tool: the windows the page cuts. */
const SNAPSHOT_OFFSET_PARTS = ['interactive', 'headings', 'text'] as const;
const FIND_OFFSET_PARTS = ['candidates'] as const;

/**
 * Validate an `offset`. Rejected rather than
 * dropped: a dropped offset would silently answer the first window again.
 */
function offsetArg(
  tool: string,
  value: unknown,
  parts: readonly string[],
): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${tool}: offset must be an object like truncated.next_offset`);
  }
  const out: Record<string, number> = {};
  for (const [part, start] of Object.entries(value)) {
    if (!parts.includes(part)) {
      throw new Error(`${tool}: offset.${part} is not one of ${parts.join(', ')}`);
    }
    if (typeof start !== 'number' || !Number.isInteger(start) || start < 0) {
      throw new Error(`${tool}: offset.${part} must be a non-negative integer`);
    }
    out[part] = start;
  }
  return out;
}

const EXPECT_CONDITION_KEYS = [
  'url_changed',
  'selector_appears',
  'selector_disappears',
  'text_appears',
] as const;
const EXPECT_KEYS = new Set<string>([...EXPECT_CONDITION_KEYS, 'timeout_ms']);

/**
 * Validate an action's optional `expect` argument. Returns an error
 * message that starts with `expect` (callers prefix it with the tool or
 * flow-step name), or null when `raw` is absent or well-formed. Rejects
 * rather than clamps an out-of-range window: an expectation that silently
 * waited less than asked would report a failure the caller never earned.
 */
function expectArgError(raw: unknown): string | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'expect must be an object';
  }
  const e = raw as Record<string, unknown>;
  for (const key of Object.keys(e)) {
    if (!EXPECT_KEYS.has(key)) {
      return `expect.${key} is not a known key (url_changed | selector_appears | selector_disappears | text_appears | timeout_ms)`;
    }
  }
  if (e.url_changed !== undefined && typeof e.url_changed !== 'boolean') {
    return 'expect.url_changed must be a boolean';
  }
  for (const key of ['selector_appears', 'selector_disappears', 'text_appears'] as const) {
    if (e[key] !== undefined && (typeof e[key] !== 'string' || e[key].length === 0)) {
      return `expect.${key} must be a non-empty string`;
    }
  }
  if (
    e.timeout_ms !== undefined &&
    (typeof e.timeout_ms !== 'number' ||
      !Number.isFinite(e.timeout_ms) ||
      e.timeout_ms < 1 ||
      e.timeout_ms > MAX_EXPECT_TIMEOUT_MS)
  ) {
    return `expect.timeout_ms must be a number between 1 and ${MAX_EXPECT_TIMEOUT_MS}`;
  }
  if (
    e.url_changed !== true &&
    !EXPECT_CONDITION_KEYS.some((k) => k !== 'url_changed' && e[k] !== undefined)
  ) {
    return 'expect needs at least one of url_changed | selector_appears | selector_disappears | text_appears';
  }
  return null;
}

/** Throwing wrapper for the standalone click/type/press dispatchers. */
function requireValidExpect(tool: string, raw: unknown): void {
  const error = expectArgError(raw);
  if (error) throw new Error(`${tool}: ${error}`);
}

/** Window the bridge must additionally wait out for a valid `expect`
 * (0 when absent). Only called after validation. */
function expectWindowMs(raw: unknown): number {
  if (typeof raw !== 'object' || raw === null) return 0;
  const t = (raw as Record<string, unknown>).timeout_ms;
  return typeof t === 'number' ? Math.min(t, MAX_EXPECT_TIMEOUT_MS) : DEFAULT_EXPECT_TIMEOUT_MS;
}

const PRESS_MODIFIERS = new Set(['Alt', 'Control', 'Meta', 'Shift']);

/** Roles `browser.find` accepts — shared by the standalone find dispatcher
 * and `browser.flow`'s find-step validation so the two cannot drift. */
const FIND_ALLOWED_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'checkbox',
  'tab',
  'menuitem',
  'pointer',
]);

/** Type-predicate narrowing for `browser.press`'s `modifiers` param.
 * `Array.isArray` alone narrows `unknown` to `any[]`, not `unknown[]` —
 * without a named predicate here, `.every(...)` after it does not narrow
 * the element type and the eventual assignment to `string[]` trips
 * `no-unsafe-assignment`. */
function isModifierArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((m) => typeof m === 'string' && PRESS_MODIFIERS.has(m))
  );
}

/**
 * Timeout budget for click / type / press: the bridge has to wait out the
 * action itself PLUS however long the optional settle wait can run for.
 * Mirrors how `browser.drag` computes its budget from `duration_ms` and
 * `browser.wait_for` computes its budget from `timeout_ms` — same
 * `Math.max(floor, requested + overhead)` shape, this time keyed off
 * `settle_timeout_ms`. Unset/invalid input falls back to the default settle
 * timeout, so the returned value is always >= ACTION_TIMEOUT_FLOOR_MS
 * regardless of what the caller passed.
 *
 * INVARIANT WORTH STATING PLAINLY: with today's constants this function
 * always returns exactly ACTION_TIMEOUT_FLOOR_MS (15s), because the worst
 * legal case is MAX_SETTLE_TIMEOUT_MS + 5s overhead = 10s + 5s = the floor.
 * It does not currently "widen" anything — it EXISTS so the budget stays
 * correct by construction if either constant moves. If you change
 * MAX_SETTLE_TIMEOUT_MS or the floor, either keep
 * `ACTION_TIMEOUT_FLOOR_MS >= MAX_SETTLE_TIMEOUT_MS + 5_000` or accept
 * that this function starts returning larger budgets — both are fine,
 * a settle wait silently outliving the bridge timeout is not.
 */
function actionTimeoutWithSettle(settleTimeoutMs: unknown, expectRaw?: unknown): number {
  const requested =
    typeof settleTimeoutMs === 'number' && Number.isFinite(settleTimeoutMs) && settleTimeoutMs >= 0
      ? settleTimeoutMs
      : DEFAULT_SETTLE_TIMEOUT_MS;
  const clamped = Math.min(requested, MAX_SETTLE_TIMEOUT_MS);
  return Math.max(ACTION_TIMEOUT_FLOOR_MS, clamped + expectWindowMs(expectRaw) + 5_000);
}

/** Hard ceiling on `browser.evaluate`'s optional `timeout_ms` — the same
 * "the bridge does not park any single tool call longer than this" ceiling
 * `browser.wait_for_tab` and `browser.flow` already use (see
 * MAX_FLOW_TIMEOUT_MS). */
const MAX_EVALUATE_TIMEOUT_MS = 60_000;

/**
 * Bridge budget for `browser.evaluate`. Unlike wait_for (whose in-page poll
 * loop enforces its own cap), an evaluate has NO in-page bound — the bridge
 * response timeout is the only ceiling — so the caller's `timeout_ms` IS the
 * budget, clamped between the shared action floor (values below 15s behave
 * exactly like the default, keeping the param widen-only) and the 60s
 * single-call parking ceiling. Unset/invalid input returns undefined so the
 * call shape — and thus the bridge/cdp default — stays byte-identical to
 * before the parameter existed.
 */
function evaluateTimeoutMs(requested: unknown): number | undefined {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return undefined;
  return Math.max(ACTION_TIMEOUT_FLOOR_MS, Math.min(requested, MAX_EVALUATE_TIMEOUT_MS));
}

// === browser.flow ========================================================

/** Hard cap on steps per flow — mirrors `maxItems: 20` on the MCP schema
 * (`browser-definitions.ts`) and the extension's own defense-in-depth
 * check in `flow.ts`'s `runFlow`. Enforced here too so an oversized flow
 * is rejected before it ever reaches the extension. */
const MAX_FLOW_STEPS = 20;
/** Same ceiling `browser.wait_for_tab` uses for its own timeout budget —
 * the bridge does not park any single tool call longer than this. A flow
 * whose TRUTHFUL worst-case budget exceeds this ceiling is REJECTED up
 * front (see `validateFlowSteps`), never silently capped: a bridge timeout
 * below the real worst case would drop the response of a flow that is
 * still executing — and an agent retry could then duplicate the actions.
 *
 * A cancel path to the extension DOES exist (`tool.cancel`, the popup's
 * Stop button, `browser.flow_cancel`), but it is human- and agent-driven,
 * not automatic: nothing cancels a flow just because the bridge stopped
 * waiting for it. So for a SYNCHRONOUS flow the up-front rejection stays
 * exactly as it was.
 *
 * What changed with detached execution is the SCOPE of this ceiling, not
 * the ceiling itself. It bounds how long the bridge parks ONE tool call —
 * a turn-economics rule, now that a real lifecycle exists. A `detach: true`
 * flow parks nothing, so the rule does not apply to it; it is bounded by
 * `MAX_DETACHED_FLOW_TIMEOUT_MS` instead. */
const MAX_FLOW_TIMEOUT_MS = 60_000;
/** Ceiling on a DETACHED flow's statically-computed worst-case budget, and
 * the wall-clock deadline the runner self-cancels at (`stopped_by:
 * 'expired'`). Mirrors `MAX_DETACHED_FLOW_MS` in the extension's
 * `flow-registry.ts` and `cdp/detached-flows.ts`; kept in sync manually
 * since the three packages share no module for it.
 *
 * A detached flow keeps its truthful budget and keeps `max_iterations`
 * mandatory — dropping either would make the worst case unknowable, and
 * "unknowable" is precisely what must not be true of a loop that keeps
 * clicking with no agent attached. All that changes is what the budget is
 * checked against. */
const MAX_DETACHED_FLOW_TIMEOUT_MS = 30 * 60_000;
/** Once-per-flow overhead: the WS round trip to the extension plus the
 * recovery snapshot evaluated on the failure path. */
const FLOW_BASE_OVERHEAD_MS = 2_000;
/** Per-step overhead: the step's own in-page evaluate round trip(s) and
 * CDP input dispatches. Those are local calls that typically take tens of
 * milliseconds — 500ms per step is generous without inflating the budget
 * so much that legitimate 20-step flows stop fitting under the ceiling. */
const FLOW_STEP_SLACK_MS = 500;
/** Worst-case settle wait for one settle-enabled click/type/press step
 * inside a flow. Flow steps only expose `settle_ms` (the quiet-PERIOD
 * length), never `settle_timeout_ms` (the overall CAP) — so every
 * settle-enabled action step's true upper bound is the extension's
 * `DEFAULT_SETTLE_TIMEOUT_MS`. A step that explicitly disables settle
 * (`settle_ms: 0`) skips the wait entirely and costs only the slack.
 *
 * Sanity check the constants keep the documented promise: a full 20-step
 * flow of action steps with DEFAULT settle budgets at
 * 2_000 + 20 * (2_000 + 500) = 52_000ms — comfortably under the 60s
 * ceiling. Only genuinely long wait_for-heavy flows hit the rejection. */
const FLOW_ACTION_SETTLE_WORST_MS = DEFAULT_SETTLE_TIMEOUT_MS;
/** Mirror the standalone wait_for contract: default 5s, extension clamps
 * at 30s. The budget uses the same numbers so it never under-models a
 * step the extension would happily run longer. */
const FLOW_WAIT_FOR_DEFAULT_TIMEOUT_MS = 5_000;
const FLOW_WAIT_FOR_MAX_TIMEOUT_MS = 30_000;
/** How much earlier than the bridge timeout the runner's own deadline
 * lands. The runner stops cooperatively at the next step / iteration
 * boundary once the deadline passes and answers with what it has
 * (`stopped_by: "timeout"`); the margin is the time it needs to deliver
 * that answer before the bridge gives up on it. */
const FLOW_DEADLINE_MARGIN_MS = 3_000;
/** Mirror the standalone drag contract: interpolation defaults to 1500ms,
 * the extension clamps `duration_ms` at 60s and each hold at 10s
 * (`MAX_DRAG_DURATION_MS` / `MAX_DRAG_HOLD_MS` in `background.ts`). The
 * budget uses the same numbers so it never under-models a step the
 * extension would happily run longer — a max-duration drag inside a flow
 * honestly exceeds the 60s ceiling and is rejected up front. */
const FLOW_DRAG_DEFAULT_DURATION_MS = 1_500;
const FLOW_DRAG_MAX_DURATION_MS = 60_000;
const FLOW_DRAG_MAX_HOLD_MS = 10_000;
/** Hard cap on one `sleep` step's `ms` — mirrors `MAX_FLOW_SLEEP_MS` in
 * `flow.ts` (both copies), which re-checks it at execution time. Same
 * ceiling a single wait_for step may request, so no one step can park a
 * flow longer than the longest wait already expressible. Out-of-range is
 * rejected, never clamped: a flow that asked to throttle by 60s and
 * silently got 30s would hit a rate-limited backend at twice the
 * intended rate without ever saying so. */
const FLOW_SLEEP_MAX_MS = 30_000;
/** Backstop on `repeat.max_iterations` — mirrors
 * `MAX_FLOW_REPEAT_ITERATIONS` in `flow.ts` (both copies). The binding
 * constraint in practice is the flow's own worst-case budget, which a
 * repeat multiplies by this number and which bites long before 500
 * iterations; this only keeps a typo from producing an absurd budget. */
const FLOW_REPEAT_MAX_ITERATIONS = 500;
/** Same ceiling a standalone `sleep` step may request. */
const FLOW_REPEAT_MAX_DELAY_MS = 30_000;

const FLOW_STEP_KINDS = [
  'find',
  'click',
  'type',
  'press',
  'wait_for',
  'drag',
  'sleep',
  'read_list',
  'repeat',
] as const;
type FlowStepKind = (typeof FLOW_STEP_KINDS)[number];

/** The keys a flow's `read_list` step takes: `browser.read`'s structural
 * mode minus `tab_id`. */
const READ_LIST_STEP_KEYS: ReadonlySet<string> = new Set([
  'rows',
  'within_selector',
  'within_ref',
  'fields',
  'visible_only',
  'max_rows',
  'max_chars',
  'max_bytes',
  'offset',
  'min_rows',
  'timeout_ms',
]);

/** Whether a validated steps array holds a `read_list` step, at the top
 * level or in a repeat body. */
function hasReadListStep(steps: readonly Record<string, unknown>[]): boolean {
  return steps.some((step) => {
    if ('read_list' in step) return true;
    const inner = (step.repeat as { steps?: unknown } | undefined)?.steps;
    return (
      Array.isArray(inner) &&
      inner.some((s) => typeof s === 'object' && s !== null && 'read_list' in s)
    );
  });
}

const FLOW_WAIT_CONDITIONS = new Set(['visible', 'hidden', 'attached', 'detached']);

/** Identify the step kind. A step must have EXACTLY ONE key and that key
 * must be a recognized kind — extra keys (`{find: {...}, mystery: 1}`)
 * reject, matching the schema's `additionalProperties: false`. */
function flowStepKind(step: Record<string, unknown>): FlowStepKind | null {
  const keys = Object.keys(step);
  if (keys.length !== 1) return null;
  const key = keys[0];
  return (FLOW_STEP_KINDS as readonly string[]).includes(key) ? (key as FlowStepKind) : null;
}

export type FlowValidationResult =
  { ok: true; steps: Record<string, unknown>[]; budgetMs: number } | { ok: false; error: string };

/**
 * Server-side validation for `browser.flow`'s `steps` array — defense in
 * depth beyond the MCP JSON schema, since the IPC/proxy path in
 * multi-agent mode can reach `handleBrowserTool` without ever going
 * through schema validation. Mirrors how `browser.find`/`browser.press`
 * re-validate their own required fields here rather than trusting the
 * schema alone.
 *
 * Also computes the flow's TRUTHFUL worst-case time budget (`budgetMs`)
 * in the same pass: base overhead + per-step slack + each wait_for's
 * clamped `timeout_ms` + each settle-enabled action step's settle
 * ceiling. A flow whose budget exceeds `MAX_FLOW_TIMEOUT_MS` is rejected
 * with an actionable error instead of silently capping the enforced
 * bridge timeout below the modeled need — see the ceiling constant's doc
 * for why a mid-flow bridge timeout is worse than an up-front rejection.
 *
 * Deliberately loose on the "implicit target" check: it only confirms a
 * `find` step exists SOMEWHERE earlier in the array before a selector-less
 * `click` — it does not simulate the single-step-lookahead consumption
 * rule `runFlow` enforces at runtime. A flow that passes this check can
 * still fail at runtime with a clear per-step error; this check only
 * catches the flows that could never possibly work.
 *
 * Exported so `map/tools.ts` can validate `browser.map.save`'s optional
 * `flows` recipes with the EXACT same rules `browser.flow` itself enforces
 * — a steps array `browser.flow` would reject must be rejected here too,
 * never a second, slightly-different copy of this logic.
 */
/** Longest `ref` accepted as an action target. Observer refs are
 * `<doc_tag>:e<N>` (a 6-character document tag and a per-document counter),
 * so 64 characters is far beyond any real ref and only bounds what a caller
 * can push into the page. */
const MAX_REF_LENGTH = 64;
const REF_PATTERN = /^[a-z0-9]{1,16}:e[0-9]+$/;
const REF_SHAPE_ERROR =
  'ref must be an element ref like "k3x9ab:e12" (a document tag of 1-16 lowercase letters or digits, ":e" and digits, at most 64 characters)';

/** Whether `ref` is a well-formed observer element ref (`<doc_tag>:e<digits>`,
 * from `snapshot` / `find` / `state`). Only the shape is checked here;
 * whether it names an element of the current document (its tag is that
 * document's) is decided in the page (`ref-stale`). */
function isElementRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length <= MAX_REF_LENGTH && REF_PATTERN.test(ref);
}

/** Whether `by` of a `browser.scroll` is `{ x?, y? }`: no other key, each
 * axis a finite number when present, at least one present. */
function isScrollBy(by: unknown): boolean {
  if (typeof by !== 'object' || by === null || Array.isArray(by)) return false;
  const entries = Object.entries(by);
  return (
    entries.length > 0 &&
    entries.every(
      ([key, value]) =>
        (key === 'x' || key === 'y') && typeof value === 'number' && Number.isFinite(value),
    )
  );
}

/** Throw the tool-prefixed shape error when `ref` is present but malformed. */
function requireValidRef(tool: string, ref: unknown): void {
  if (ref !== undefined && !isElementRef(ref)) throw new Error(`${tool}: ${REF_SHAPE_ERROR}`);
}

/** Bounds of a semantic key: the observer's `semanticKeyFor`
 * path holds at most 8 steps, and no stored or sent string exceeds 200
 * characters. */
const SEMANTIC_KEY_MAX_PATH_STEPS = 8;
const SEMANTIC_KEY_MAX_STRING = 200;
const SEMANTIC_KEY_FIELDS = new Set(['role', 'name', 'path']);
const SEMANTIC_KEY_STEP_FIELDS = new Set(['tag', 'index']);

export interface SemanticKey {
  role: string;
  name: string;
  path?: Array<{ tag: string; index: number }>;
}

/**
 * Shape check for a semantic key `{ role, name, path }` — the observer's
 * `semanticKeyFor` output, `find`'s `key` mode and the map's stored
 * `semantic_key`. `role` is a non-empty string, `name` a string (an element
 * can have an empty name), both at most 200 characters; `path`, when present
 * (required with `requirePath`), is 1–8 `{ tag, index }` steps with a
 * non-empty tag of at most 200 characters and a non-negative integer index
 * (`#shadow` steps use 0). No other field is accepted. Returns the problem
 * as a phrase to append after `key ` / `semantic_key `, or `null`.
 */
export function semanticKeyProblem(
  value: unknown,
  opts: { requirePath?: boolean } = {},
): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'must be an object { role, name, path? }';
  }
  const key = value as Record<string, unknown>;
  const unknownField = Object.keys(key).find((f) => !SEMANTIC_KEY_FIELDS.has(f));
  if (unknownField !== undefined) return `has an unknown field "${unknownField}"`;
  const max = SEMANTIC_KEY_MAX_STRING;
  if (typeof key.role !== 'string' || key.role.length === 0 || key.role.length > max) {
    return `role must be a non-empty string of at most ${max} characters`;
  }
  if (typeof key.name !== 'string' || key.name.length > max) {
    return `name must be a string of at most ${max} characters`;
  }
  if (key.path === undefined) return opts.requirePath ? 'path is required' : null;
  const steps = SEMANTIC_KEY_MAX_PATH_STEPS;
  if (!Array.isArray(key.path) || key.path.length === 0 || key.path.length > steps) {
    return `path must be an array of 1 to ${steps} { tag, index } steps`;
  }
  for (const step of key.path as unknown[]) {
    if (typeof step !== 'object' || step === null || Array.isArray(step)) {
      return 'path steps must be { tag, index } objects';
    }
    const s = step as Record<string, unknown>;
    if (Object.keys(s).some((f) => !SEMANTIC_KEY_STEP_FIELDS.has(f))) {
      return 'path steps accept only tag and index';
    }
    if (typeof s.tag !== 'string' || s.tag.length === 0 || s.tag.length > max) {
      return `path step tag must be a non-empty string of at most ${max} characters`;
    }
    if (typeof s.index !== 'number' || !Number.isInteger(s.index) || s.index < 0) {
      return 'path step index must be a non-negative integer';
    }
  }
  return null;
}

/** `{ ref }` when given, else nothing — so a selector call forwards exactly
 * the parameters it always did. */
function refArg(ref: string | undefined): { ref?: string } {
  return ref !== undefined ? { ref } : {};
}

export function validateFlowSteps(
  input: unknown,
  opts: { allowRepeat?: boolean; maxBudgetMs?: number; allowReadList?: boolean } = {},
): FlowValidationResult {
  // A `repeat` body is validated by recursing with this off, which is
  // what enforces "no nesting". Recursing also gets the inner steps the
  // EXACT same per-kind rules and budget model for free — and restarts
  // `hasTarget`, which is precisely right: an implicit target never
  // crosses the repeat boundary in either direction.
  const allowRepeat = opts.allowRepeat !== false;
  // The ceiling the computed budget is judged against. Defaults to the
  // synchronous one, so every existing caller (`browser.map.save`'s flow
  // recipes, `flow.recorded`) keeps the exact rules it had. A detached
  // flow raises it — the budget model, the mandatory `max_iterations` and
  // the up-front rejection are all unchanged, only the number moves.
  const maxBudgetMs = opts.maxBudgetMs ?? MAX_FLOW_TIMEOUT_MS;
  // Only `browser.flow` runs a `read_list` step. Every
  // other caller validates a flow the map or a record keeps, and nothing
  // about a structural read is written there.
  const allowReadList = opts.allowReadList === true;
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: 'steps must be a non-empty array' };
  }
  if (input.length > MAX_FLOW_STEPS) {
    return { ok: false, error: `at most ${MAX_FLOW_STEPS} steps allowed, got ${input.length}` };
  }
  const steps: Record<string, unknown>[] = [];
  let hasTarget = false;
  let budgetMs = FLOW_BASE_OVERHEAD_MS;
  /** Outer steps plus every repeat's inner steps. A ceiling that counted
   * only the outer array would let one repeat smuggle in an arbitrarily
   * long body. */
  let totalSteps = 0;
  for (let i = 0; i < input.length; i++) {
    const raw: unknown = input[i];
    if (typeof raw !== 'object' || raw === null) {
      return { ok: false, error: `step ${i}: must be an object` };
    }
    const step = raw as Record<string, unknown>;
    const kind = flowStepKind(step);
    if (!kind) {
      return {
        ok: false,
        error: `step ${i}: must have exactly one of find | click | type | press | wait_for | drag | sleep | read_list | repeat`,
      };
    }
    const body = step[kind];
    if (typeof body !== 'object' || body === null) {
      return { ok: false, error: `step ${i}: "${kind}" must be an object` };
    }
    const bodyRecord = body as Record<string, unknown>;
    if (
      (kind === 'click' || kind === 'type' || kind === 'press' || kind === 'wait_for') &&
      bodyRecord.ref !== undefined &&
      !isElementRef(bodyRecord.ref)
    ) {
      return { ok: false, error: `step ${i}: ${kind}.${REF_SHAPE_ERROR}` };
    }
    if (kind === 'click' || kind === 'type' || kind === 'press') {
      if (bodyRecord.selector !== undefined && bodyRecord.ref !== undefined) {
        return { ok: false, error: `step ${i}: ${kind} accepts at most one of selector or ref` };
      }
      const expectError = expectArgError(bodyRecord.expect);
      if (expectError) return { ok: false, error: `step ${i}: ${kind}.${expectError}` };
      const settleTimeout = bodyRecord.settle_timeout_ms;
      if (
        settleTimeout !== undefined &&
        (typeof settleTimeout !== 'number' ||
          !Number.isFinite(settleTimeout) ||
          settleTimeout < 0 ||
          settleTimeout > MAX_SETTLE_TIMEOUT_MS)
      ) {
        return {
          ok: false,
          error: `step ${i}: ${kind}.settle_timeout_ms must be a number between 0 and ${MAX_SETTLE_TIMEOUT_MS}`,
        };
      }
    }
    if (kind === 'find') {
      // A flow find only searches by text: its result feeds the next step's
      // implicit selector target.
      if (bodyRecord.ref !== undefined || bodyRecord.key !== undefined) {
        return { ok: false, error: `step ${i}: find steps take text (and role, exact) only` };
      }
      if (typeof bodyRecord.text !== 'string' || bodyRecord.text.length === 0) {
        return { ok: false, error: `step ${i}: find.text is required` };
      }
      if (
        bodyRecord.role !== undefined &&
        (typeof bodyRecord.role !== 'string' || !FIND_ALLOWED_ROLES.has(bodyRecord.role))
      ) {
        return {
          ok: false,
          error: `step ${i}: find.role must be one of button | link | textbox | checkbox | tab | menuitem`,
        };
      }
      hasTarget = true;
      budgetMs += FLOW_STEP_SLACK_MS;
    } else if (kind === 'type') {
      if (typeof bodyRecord.text !== 'string') {
        return { ok: false, error: `step ${i}: type.text is required` };
      }
      budgetMs += flowActionBudgetMs(bodyRecord);
    } else if (kind === 'press') {
      if (typeof bodyRecord.key !== 'string' || bodyRecord.key.length === 0) {
        return { ok: false, error: `step ${i}: press.key is required` };
      }
      budgetMs += flowActionBudgetMs(bodyRecord);
    } else if (kind === 'click') {
      if (bodyRecord.selector === undefined && bodyRecord.ref === undefined && !hasTarget) {
        return {
          ok: false,
          error: `step ${i}: click has no selector and no preceding find to supply an implicit target`,
        };
      }
      budgetMs += flowActionBudgetMs(bodyRecord);
    } else if (kind === 'drag') {
      // Mirror the standalone browser.drag contract checks: each endpoint
      // is a selector OR a complete coordinate pair. Deliberately no
      // implicit-target participation — a drag has TWO endpoint slots, so
      // a preceding find's single selector could not unambiguously fill
      // one; both endpoints are always explicit.
      for (const key of ['from_selector', 'to_selector'] as const) {
        if (bodyRecord[key] !== undefined && typeof bodyRecord[key] !== 'string') {
          return { ok: false, error: `step ${i}: drag.${key} must be a string` };
        }
      }
      for (const key of [
        'from_x',
        'from_y',
        'to_x',
        'to_y',
        'duration_ms',
        'hold_before_move_ms',
        'hold_before_release_ms',
      ] as const) {
        if (
          bodyRecord[key] !== undefined &&
          (typeof bodyRecord[key] !== 'number' || !Number.isFinite(bodyRecord[key]))
        ) {
          return { ok: false, error: `step ${i}: drag.${key} must be a finite number` };
        }
      }
      const hasFrom =
        bodyRecord.from_selector !== undefined ||
        (bodyRecord.from_x !== undefined && bodyRecord.from_y !== undefined);
      const hasTo =
        bodyRecord.to_selector !== undefined ||
        (bodyRecord.to_x !== undefined && bodyRecord.to_y !== undefined);
      if (!hasFrom) {
        return {
          ok: false,
          error: `step ${i}: drag requires from_selector or both from_x and from_y`,
        };
      }
      if (!hasTo) {
        return { ok: false, error: `step ${i}: drag requires to_selector or both to_x and to_y` };
      }
      budgetMs += flowDragBudgetMs(bodyRecord);
    } else if (kind === 'sleep') {
      // A fixed pause. Deliberately no implicit-target participation and
      // no `hasTarget` effect: a sleep names no element at all, so a
      // pending implicit target survives it exactly as it survives a
      // wait_for or a drag.
      if (
        typeof bodyRecord.ms !== 'number' ||
        !Number.isInteger(bodyRecord.ms) ||
        bodyRecord.ms < 1 ||
        bodyRecord.ms > FLOW_SLEEP_MAX_MS
      ) {
        return {
          ok: false,
          error: `step ${i}: sleep.ms must be an integer between 1 and ${FLOW_SLEEP_MAX_MS}`,
        };
      }
      // The pause is spent in full, every time — unlike a wait_for, whose
      // timeout is a ceiling it usually returns well under. Charging the
      // whole thing keeps the budget TRUTHFUL, which is what the up-front
      // rejection depends on.
      budgetMs += bodyRecord.ms + FLOW_STEP_SLACK_MS;
    } else if (kind === 'repeat') {
      if (!allowRepeat) {
        return {
          ok: false,
          error: `step ${i}: a repeat may not contain another repeat — nesting is not supported`,
        };
      }
      // max_iterations is REQUIRED, and that is the whole point: it is
      // what keeps the worst case statically computable, which is what
      // the up-front MAX_FLOW_TIMEOUT_MS rejection rests on. An unbounded
      // loop would make the budget unknowable and force the bridge to
      // either park indefinitely or time out mid-flow.
      const maxIterations = bodyRecord.max_iterations;
      if (
        typeof maxIterations !== 'number' ||
        !Number.isInteger(maxIterations) ||
        maxIterations < 1 ||
        maxIterations > FLOW_REPEAT_MAX_ITERATIONS
      ) {
        return {
          ok: false,
          error: `step ${i}: repeat.max_iterations is required and must be an integer between 1 and ${FLOW_REPEAT_MAX_ITERATIONS}`,
        };
      }
      const whileFound = bodyRecord.while_found;
      if (whileFound !== undefined && (typeof whileFound !== 'string' || whileFound.length === 0)) {
        return { ok: false, error: `step ${i}: repeat.while_found must be a non-empty string` };
      }
      const repeatDelay = bodyRecord.delay_ms;
      if (
        repeatDelay !== undefined &&
        (typeof repeatDelay !== 'number' ||
          !Number.isInteger(repeatDelay) ||
          repeatDelay < 0 ||
          repeatDelay > FLOW_REPEAT_MAX_DELAY_MS)
      ) {
        return {
          ok: false,
          error: `step ${i}: repeat.delay_ms must be an integer between 0 and ${FLOW_REPEAT_MAX_DELAY_MS}`,
        };
      }
      const inner = validateFlowSteps(bodyRecord.steps, {
        allowRepeat: false,
        maxBudgetMs,
        allowReadList,
      });
      if (!inner.ok) return { ok: false, error: `step ${i}: repeat.steps → ${inner.error}` };
      totalSteps += inner.steps.length;
      // The inner budget carries FLOW_BASE_OVERHEAD_MS, a once-per-flow
      // cost that must NOT be charged per iteration — subtract it back
      // out before multiplying. Each iteration additionally costs its
      // inter-iteration delay, plus one round trip for the `while_found`
      // probe when that condition is present.
      const perIterationMs =
        inner.budgetMs -
        FLOW_BASE_OVERHEAD_MS +
        (repeatDelay ?? 0) +
        (whileFound === undefined ? 0 : FLOW_STEP_SLACK_MS);
      budgetMs += maxIterations * perIterationMs;
      // Deliberately does NOT set `hasTarget`: a repeat body's implicit
      // target is scoped to its own iteration and can never satisfy a
      // selector-less click AFTER the repeat.
    } else if (kind === 'read_list') {
      // The rules of `browser.read`'s structural mode, minus `tab_id`. No
      // implicit-target participation: a read names its own rows.
      if (!allowReadList) {
        return {
          ok: false,
          error: `step ${i}: a read_list step runs only in browser.flow: a saved or recorded flow keeps no structural read`,
        };
      }
      const unknownKey = Object.keys(bodyRecord).find((k) => !READ_LIST_STEP_KEYS.has(k));
      if (unknownKey !== undefined) {
        return {
          ok: false,
          error: `step ${i}: read_list: unknown key "${unknownKey.slice(0, 40)}"`,
        };
      }
      let read: { timeout_ms?: number };
      try {
        read = readRowsParams(bodyRecord, `step ${i}: read_list: `);
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
      // A min_rows wait may spend all of its timeout_ms.
      budgetMs += (read.timeout_ms ?? 0) + FLOW_STEP_SLACK_MS;
    } else {
      // wait_for — mirror the standalone dispatcher's contract checks so a
      // bad step fails HERE with a clear message instead of in-page with a
      // misleading "condition not met within timeout (0ms, 0 checks)".
      const modes = [
        bodyRecord.selector,
        bodyRecord.expression,
        bodyRecord.network_url,
        bodyRecord.ref,
      ].filter((v) => v !== undefined);
      if (modes.length !== 1) {
        return {
          ok: false,
          error: `step ${i}: wait_for requires exactly one of selector | expression | network_url | ref`,
        };
      }
      for (const key of ['selector', 'expression', 'network_url'] as const) {
        if (bodyRecord[key] !== undefined && typeof bodyRecord[key] !== 'string') {
          return { ok: false, error: `step ${i}: wait_for.${key} must be a string` };
        }
      }
      if (
        bodyRecord.condition !== undefined &&
        (typeof bodyRecord.condition !== 'string' ||
          !FLOW_WAIT_CONDITIONS.has(bodyRecord.condition))
      ) {
        return {
          ok: false,
          error: `step ${i}: wait_for.condition must be one of visible | hidden | attached | detached`,
        };
      }
      for (const key of ['timeout_ms', 'poll_interval_ms'] as const) {
        if (
          bodyRecord[key] !== undefined &&
          (typeof bodyRecord[key] !== 'number' || !Number.isFinite(bodyRecord[key]))
        ) {
          return { ok: false, error: `step ${i}: wait_for.${key} must be a finite number` };
        }
      }
      budgetMs += flowWaitForBudgetMs(bodyRecord);
    }
    steps.push(step);
    totalSteps++;
  }
  if (totalSteps > MAX_FLOW_STEPS) {
    return {
      ok: false,
      error: `at most ${MAX_FLOW_STEPS} steps allowed (a repeat's inner steps count too), got ${totalSteps}`,
    };
  }
  if (budgetMs > maxBudgetMs) {
    // The remedy line differs by ceiling on purpose. Under the synchronous
    // 60s cap the honest advice now includes `detach: true` — telling
    // someone to "split the flow" when a one-line flag would run the whole
    // thing would be withholding the actual answer. Over the detached
    // ceiling there is no flag left to suggest.
    const remedy =
      maxBudgetMs === MAX_FLOW_TIMEOUT_MS
        ? 'run it with detach: true (its own budget, up to 30 minutes), reduce wait_for timeout_ms or sleep.ms values, or split the flow'
        : 'reduce max_iterations, shorten the body, or split the flow';
    return {
      ok: false,
      error:
        `flow worst-case budget ${Math.ceil(budgetMs / 1000)}s exceeds the ` +
        `${Math.round(maxBudgetMs / 1000)}s ceiling — ${remedy}`,
    };
  }
  return { ok: true, steps, budgetMs };
}

/** Worst case for one click/type/press step: its settle ceiling (unless
 * the step explicitly disables settle with `settle_ms: 0`) plus the
 * per-step slack. */
/**
 * Mint the id that identifies ONE `browser.flow` call for its whole life:
 * carried to the transport in the request params, echoed back on the
 * result, and the handle the popup's Stop button (and, later,
 * `browser.flow_cancel`) uses to name what to stop.
 *
 * Server-minted rather than transport-minted so the agent gets the same
 * id shape whether the tab is reached through the extension or through
 * cdp-direct — and gets it even when the flow never answers.
 *
 * Opaque by contract: nothing may parse it. `randomUUID` (rather than a
 * counter) so ids stay unguessable and never collide across a restart,
 * which matters the moment an id is a capability to STOP something.
 */
function newFlowId(): string {
  return `flow_${randomUUID()}`;
}

/**
 * Stamp `flow_id` onto whatever the transport returned.
 *
 * Applied to BOTH shapes on purpose. A successful flow obviously needs the
 * id; a fail-fast failure needs it just as much, because that payload is
 * exactly when an agent wants to know which run it is looking at — and
 * because a flow can now also come back `ok: true, stopped_by:
 * 'cancelled'`, which is neither a plain success nor an error.
 *
 * Non-object results (there are none today, but the transport boundary is
 * `unknown`) pass through untouched rather than being wrapped: inventing a
 * container would break every existing consumer to decorate a shape that
 * cannot carry the field anyway.
 */
function withFlowId(result: unknown, flowId: string): unknown {
  return withExtras(result, { flow_id: flowId });
}

/** Stamp the addressed `tab_id` onto a transport result. The transports do
 * not know it — the extension only ever sees Chrome tab ids, and the
 * cdp-direct runner keys on `cdp:<targetId>` — but `flow_status`'s
 * contract promises it, and a status payload you cannot trace back to a
 * tab is a status payload you cannot act on. */
function withTabId(result: unknown, tabId: string): unknown {
  return withExtras(result, { tab_id: tabId });
}

/** Merge server-known fields into a transport result. Non-object results
 * (there are none today, but the transport boundary is `unknown`) pass
 * through untouched rather than being wrapped: inventing a container would
 * break every existing consumer to decorate a shape that cannot carry the
 * fields anyway. */
function withExtras(result: unknown, extras: Record<string, unknown>): unknown {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), ...extras };
}

/** Narrow the `flow_id` argument the two lifecycle tools require. Named
 * per-tool so the error says which call was malformed — these two are
 * usually reached from a polling loop, where an unattributed error is
 * markedly harder to place. */
function requireFlowId(args: unknown, tool: string): string {
  const { flow_id } = (args ?? {}) as { flow_id?: unknown };
  if (typeof flow_id !== 'string' || flow_id.length === 0) {
    throw new Error(`${tool}: flow_id required`);
  }
  return flow_id;
}

/** The bridge's own rejection for the `flow` tool outliving its timeout
 * (`ws-bridge.ts`). Deliberately exact: a cdp-direct client error such as
 * `cdp-direct: command "X" timed out after 15000ms` is a transport failure,
 * not a flow that ran out of its budget. */
function isBridgeFlowTimeout(err: unknown): err is Error {
  return err instanceof Error && /^Tool 'flow' timed out after \d+ms/.test(err.message);
}

/**
 * Answer a foreground flow whose bridge timeout fired. Asks the runner to
 * stop (it may be wedged inside one step and would otherwise keep acting
 * after the agent was told the flow ended), then reads its progress back
 * from the flow registry via `flow_status`. The step results themselves
 * live only in the runner, so they are reported as unavailable rather than
 * invented. If the progress cannot be read either, the original error is
 * rethrown tagged with the flow_id so the agent can still ask later.
 */
async function recoverTimedOutFlow(
  tabId: string,
  flowId: string,
  original: Error,
  deps: BrowserToolDeps,
): Promise<unknown> {
  try {
    // 'expired', not a plain cancel: this is the flow running out of time,
    // not a human stop, and the registry must record it that way.
    deps.cancelFlow?.(tabId, flowId, 'expired');
  } catch {
    // Best effort: the status read below is what matters.
  }
  const unrecoverable = new Error(
    `${original.message} (flow_id ${flowId}; its progress could not be recovered — check browser.flow_status before re-running anything, completed steps may be irreversible)`,
  );
  let status: unknown;
  try {
    status = await routeToolCall('flow_status', tabId, { flow_id: flowId }, deps);
  } catch {
    throw unrecoverable;
  }
  const s = (typeof status === 'object' && status !== null ? status : {}) as Record<
    string,
    unknown
  >;
  // NEVER default the count: an unknown flow (a foreground flow that
  // already finished and left the registry) or a status without a number
  // would read as "0 steps done" and invite the agent to re-run
  // irreversible work that really happened.
  if (s.state !== 'running' || typeof s.steps_completed !== 'number') throw unrecoverable;
  return {
    ok: true,
    stopped_by: 'timeout',
    steps_completed: s.steps_completed,
    ...(typeof s.iterations_completed === 'number'
      ? { iterations_completed: s.iterations_completed }
      : {}),
    results: [],
    results_available: false,
    ...(typeof s.state === 'string' ? { flow_state: s.state } : {}),
    flow_id: flowId,
  };
}

function flowActionBudgetMs(body: Record<string, unknown>): number {
  const settleDisabled = body.settle_ms === 0;
  // The worst case of one settle is its TIMEOUT (the cap), never its quiet
  // period `settle_ms`: a page that never goes quiet burns the whole cap on
  // every action. A step that raises `settle_timeout_ms` is charged for it;
  // one that omits it is charged the default cap.
  const settleCap = body.settle_timeout_ms;
  const settleWorstMs =
    typeof settleCap === 'number' && Number.isFinite(settleCap) && settleCap >= 0
      ? Math.min(settleCap, MAX_SETTLE_TIMEOUT_MS)
      : FLOW_ACTION_SETTLE_WORST_MS;
  return (
    (settleDisabled ? 0 : settleWorstMs) +
    (body.expect === undefined ? 0 : expectWindowMs(body.expect)) +
    FLOW_STEP_SLACK_MS
  );
}

/** Worst case for one drag step: its clamped `duration_ms` (default 1500,
 * extension cap 60s) plus both clamped holds (extension cap 10s each)
 * plus the per-step slack. Negative or non-finite values fall back to the
 * defaults, matching the extension's own guard. */
function flowDragBudgetMs(body: Record<string, unknown>): number {
  const num = (v: unknown, fallback: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(v, max) : fallback;
  return (
    num(body.duration_ms, FLOW_DRAG_DEFAULT_DURATION_MS, FLOW_DRAG_MAX_DURATION_MS) +
    num(body.hold_before_move_ms, 0, FLOW_DRAG_MAX_HOLD_MS) +
    num(body.hold_before_release_ms, 0, FLOW_DRAG_MAX_HOLD_MS) +
    FLOW_STEP_SLACK_MS
  );
}

/** Worst case for one wait_for step: its clamped `timeout_ms` (the
 * extension enforces the same 30s cap) plus the per-step slack. */
function flowWaitForBudgetMs(body: Record<string, unknown>): number {
  const requested =
    typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) && body.timeout_ms >= 0
      ? body.timeout_ms
      : FLOW_WAIT_FOR_DEFAULT_TIMEOUT_MS;
  return Math.min(requested, FLOW_WAIT_FOR_MAX_TIMEOUT_MS) + FLOW_STEP_SLACK_MS;
}

/** Convert an internal TabClaim into the wire-safe `PublicClaim`. */
function toPublicClaim(claim: TabClaim): PublicClaim {
  const publicClaim: PublicClaim = {
    tab_id: claim.tab_id,
    agent_id: claim.agent_id,
    pid: claim.pid,
    binary: claim.binary,
    claimed_at: claim.claimed_at,
    last_activity_at: claim.last_activity_at,
    ttl_ms: claim.ttl_ms,
  };
  if (claim.label !== undefined) publicClaim.label = claim.label;
  return publicClaim;
}

/**
 * Route a wire-level tool call (`'click'`, not `'browser.click'`) to the
 * correct transport based on the tab_id's prefix: a `cdp:` tab_id goes to
 * the cdp-direct transport (`deps.callCdpTool`), every other tab_id goes to
 * the extension WS-bridge path (`deps.callBrowserTool`) — EXACTLY the same
 * call this function made before cdp-direct existed, so an extension tab's
 * path through this dispatcher is byte-equivalent.
 *
 * For a `cdp:` tab, this is where the whole cdp-direct permission model is
 * enforced, in order, before `deps.callCdpTool` is ever invoked:
 *   1. `deps.cdpGate()` — `cdp-direct.enabled` + a live grant (see
 *      `cdp/gate.ts`). An agent that reuses/guesses a stale `cdp:` tab_id
 *      after the setting was disabled or the grant expired gets the exact
 *      gate error text, never a confusing downstream failure.
 *   2. The v1 declarative support table (`cdp/support.ts`) — a tool valid
 *      in general but out of cdp-direct's scope (today: download by
 *      selector) gets a clear "not supported over cdp-direct" error
 *      naming the extension transport as the fallback.
 * There is no bypass: every one of the read-tool call sites below and
 * `runAction` (used by every action tool) go through this one function.
 */
function routeToolCall(
  tool: string,
  tabId: string,
  params: unknown,
  deps: BrowserToolDeps,
  timeoutMs?: number,
): Promise<unknown> {
  return callTransport(tool, tabId, params, deps, timeoutMs).then((result) =>
    liftMeasure(result, deps),
  );
}

/**
 * Remove the internal measurement carrier from a transport result, unconditionally: no answer an agent
 * reads ever carries the key, whether or not a sink is wired or the server
 * asked. A well-formed carrier goes to the call's collector, when there is
 * one.
 */
function liftMeasure(result: unknown, deps: BrowserToolDeps): unknown {
  const { value, raw } = takeMeasure(result);
  if (raw !== undefined && deps.collectMeasure) {
    const carrier = parseMeasureCarrier(raw);
    if (carrier !== null) deps.collectMeasure(carrier);
  }
  return value;
}

/** The transport call behind `routeToolCall`: the gate checks above, then the
 * extension bridge or the cdp-direct transport. */
function callTransport(
  tool: string,
  tabId: string,
  params: unknown,
  deps: BrowserToolDeps,
  timeoutMs?: number,
): Promise<unknown> {
  if (isCdpTabId(tabId)) {
    const gate = deps.cdpGate
      ? deps.cdpGate()
      : { ok: false as const, error: 'cdp-direct is not available in this build of browser-link.' };
    if (!gate.ok) return Promise.reject(new Error(gate.error));
    if (!isCdpToolSupported(tool)) return Promise.reject(cdpUnsupportedToolError(tool));
    if (!deps.callCdpTool) {
      return Promise.reject(
        new Error('cdp-direct is not available in this build of browser-link.'),
      );
    }
    return timeoutMs !== undefined
      ? deps.callCdpTool(tabId, tool, params, timeoutMs)
      : deps.callCdpTool(tabId, tool, params);
  }
  // Preserve the pre-cdp-direct call shape — only forward timeoutMs when
  // set so existing assertions and the bridge's default behaviour stay
  // unchanged.
  return timeoutMs !== undefined
    ? deps.callBrowserTool(tabId, tool, params, timeoutMs)
    : deps.callBrowserTool(tabId, tool, params);
}

/** The user's hide-password-values setting, read now. */
function passwordValuesHidden(deps: BrowserToolDeps): boolean {
  return deps.hidePasswordValues?.() === true;
}

/** The wire option that asks the page to hide password values: present only
 * when the setting is on, so with it off every request is as before. */
function hideParam(hide: boolean): { hide_password_values?: true } {
  return hide ? { hide_password_values: true } : {};
}

/**
 * With the setting on, a snapshot, find or flow answer must carry the page's
 * `values_hidden` note: an extension older than this server ignores the
 * option and would return the values. Such an answer is withheld, never
 * passed on. With the setting off the answer is returned untouched.
 */
function requireValuesHidden(tool: string, result: unknown, hide: boolean): unknown {
  if (!hide) return result;
  if (typeof result === 'object' && result !== null && 'values_hidden' in result) return result;
  throw new Error(
    `${tool}: the user's setting hide-password-values is on, but the browser answered without hiding password values (an extension older than this server?), so the answer was withheld${tool === 'browser.flow' ? ' (the flow itself ran)' : ''}. Ask the user to update the browser-link extension.`,
  );
}

/** Run an action through the claim registry. Returns the response payload of
 * the action when the agent is allowed, or throws a descriptive Error otherwise.
 * When no registry is wired (test fixtures, or future configs that disable
 * coordination), behaves like the pre-claim dispatcher. */
async function runAction(
  tool: string,
  tabId: string,
  params: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
  timeoutMs?: number,
): Promise<unknown> {
  if (deps.tabClaims) {
    const outcome = deps.tabClaims.ensureActionAllowed(tabId, caller);
    if (!outcome.ok) {
      throw new Error(formatClaimConflict(caller, outcome.existing));
    }
  }
  // When the tab last acted (start and end): wait_for_tab on a cdp: opener
  // returns a page that was already open only after a recent action.
  noteTabAction(tabId);
  try {
    return await routeToolCall(tool, tabId, params, deps, timeoutMs);
  } finally {
    noteTabAction(tabId);
  }
}

/** Best-effort origin extraction for the map-hint lookup. A tab URL that
 * fails to parse (about:blank, chrome://, a mid-navigation blank string)
 * just yields no hint — never throws and never blocks list_tabs. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * List every tab the agent can see: extension tabs (always) plus cdp-direct
 * tabs (only when `deps.listCdpTabs` is wired AND the two-step gate passes
 * — see `cdp/targets.ts`'s `listCdpTargets`, which returns `[]` silently
 * otherwise). Enrichment (claim status, map hint) is transport-agnostic —
 * both origin-keyed lookups run identically over the merged list, so a
 * cdp-direct tab gets the exact same `claimed_by`/`map` treatment an
 * extension tab does.
 */
async function handleListTabs(
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<EnrichedTabSnapshot[]> {
  const allTabs = await listKnownTabs(deps);

  // Resolve every tab's map hint in ONE batched call over the DISTINCT
  // origins present, instead of one lookup per tab — see `getMapHints`'
  // doc comment in browser-dispatch.ts's BrowserToolDeps for why this
  // matters on a tool that runs nearly every agent turn.
  let hintsByOrigin: Map<string, MapHint> = new Map();
  if (deps.getMapHints) {
    const origins = [...new Set(allTabs.map((t) => originOf(t.url)))].filter(
      (o): o is string => o !== null,
    );
    if (origins.length > 0) hintsByOrigin = deps.getMapHints(origins);
  }

  return allTabs.map((t) => {
    const claim = deps.tabClaims?.getClaim(t.tab_id) ?? null;
    const origin = originOf(t.url);
    const hint = origin ? (hintsByOrigin.get(origin) ?? null) : null;
    const knowledge = knowledgeFor(deps, t.url, t.build);
    return {
      ...t,
      claimed_by: claim ? toPublicClaim(claim) : null,
      claimed_by_me: claim ? claim.agent_id === caller.agent_id : false,
      ...(hint ? { map: hint } : {}),
      ...extensionSkewFields(t),
      ...(knowledge ? { knowledge } : {}),
    } satisfies EnrichedTabSnapshot;
  });
}

/** The start pack for a URL, or null (no lookup wired, no usable origin,
 * nothing with evidence). */
function knowledgeFor(
  deps: BrowserToolDeps,
  url: string | undefined,
  build: string | undefined,
): Knowledge | null {
  if (!deps.getKnowledge) return null;
  const at = splitUrl(url);
  if (!at) return null;
  return deps.getKnowledge({ origin: at.origin, pathname: at.pathname, build: build ?? null });
}

/**
 * Add `known` to a click/type/press/find result when
 * the call named a durable target (a selector, or a find key) that has
 * evidence on this app. Looked up after the call settles and before the
 * learner records it, so it reports the evidence the call was made with.
 * Only the target string reaches the lookup, never typed text or values.
 * The call already ran, so a failed tab lookup returns the result as is.
 */
async function withKnown(
  deps: BrowserToolDeps,
  tool: string,
  action: string,
  args: unknown,
  result: unknown,
): Promise<unknown> {
  if (!deps.getActionHint) return result;
  const target = durableTarget(tool, args);
  if (!target) return result;
  const tab = await findTab(deps, requireTabId(args)).catch(() => undefined);
  const at = splitUrl(tab?.url);
  if (!at) return result;
  const known = deps.getActionHint({
    origin: at.origin,
    pathname: at.pathname,
    build: tab?.build ?? null,
    target: target.target,
    target_kind: target.target_kind,
    action,
  });
  return known ? withExtras(result, { known }) : result;
}

function handleClaimTab(args: unknown, deps: BrowserToolDeps, caller: AgentCaller): unknown {
  const { tab_id, ttl_minutes, label, task } = (args ?? {}) as {
    tab_id?: string;
    ttl_minutes?: number;
    label?: string;
    task?: unknown;
  };
  if (!tab_id) throw new Error('tab_id required');
  // The episode's task: refused
  // before anything is claimed, so a refused task is never stored.
  if (task !== undefined && !isEpisodeTask(task)) {
    throw new Error(
      'browser.claim_tab: task must be 1 to 64 characters of letters, digits, space, ".", "_" or "-"',
    );
  }
  if (!deps.tabClaims) {
    return {
      ok: false,
      reason: 'unsupported',
      message: 'Tab coordination is disabled in this build of browser-link.',
    };
  }
  const outcome = deps.tabClaims.claim(tab_id, caller, { ttlMinutes: ttl_minutes, label });
  if (!outcome.ok) {
    return { ok: false, reason: outcome.reason, existing: toPublicClaim(outcome.existing) };
  }
  return { ok: true, created: outcome.created, claim: toPublicClaim(outcome.claim) };
}

function handleReleaseTab(args: unknown, deps: BrowserToolDeps, caller: AgentCaller): unknown {
  const tab_id = requireTabId(args);
  if (!deps.tabClaims) return { ok: true };
  const result = deps.tabClaims.release(tab_id, caller);
  if (result.ok) return { ok: true };
  const payload: {
    ok: false;
    reason: 'not-owner' | 'not-claimed';
    existing?: PublicClaim;
  } = { ok: false, reason: result.reason };
  if (result.existing) payload.existing = toPublicClaim(result.existing);
  return payload;
}

/**
 * `browser.manual` — server-only: never routes to a tab, never needs a claim.
 * Loaded lazily so the manual (and the map tool definitions it lists) stay
 * out of this module's static import graph.
 */
async function handleManual(args: unknown, deps: BrowserToolDeps): Promise<string> {
  const [{ renderManual }, { detectInstructionsStatus }] = await Promise.all([
    import('../manual/tool.js'),
    import('../manual/status.js'),
  ]);
  return renderManual(args, {
    statuses: () => deps.instructionsStatus?.() ?? detectInstructionsStatus(),
  });
}

function handleMyTabs(deps: BrowserToolDeps, caller: AgentCaller): { claims: PublicClaim[] } {
  if (!deps.tabClaims) return { claims: [] };
  return { claims: deps.tabClaims.myTabs(caller).map(toPublicClaim) };
}

/* ------------------------------ knowledge loop: wrap_up, read, feedback ---
 *
 * The map modules are imported lazily, like the manual: only these calls
 * need them, and a build without a data dir never loads them. */

/** Origin of a connected tab, on either transport, or null. */
async function tabOrigin(deps: BrowserToolDeps, tabId: string): Promise<string | null> {
  const tab = await findTab(deps, tabId);
  return tab ? originOf(tab.url) : null;
}

/** What the agent typed: this session's values and the process ring. */
async function typedFor(caller: AgentCaller): Promise<string[]> {
  const [{ peekSession }, { typedValues }] = await Promise.all([
    import('../map/session.js'),
    import('../map/readers.js'),
  ]);
  return [...(peekSession(caller.agent_id)?.typedValues ?? []), ...typedValues()];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The optional `values` argument: placeholder name → value. */
function valuesArg(tool: string, args: unknown): Record<string, unknown> | null {
  const v = (args as { values?: unknown } | undefined)?.values;
  if (v === undefined) return null;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new Error(`${tool}: values must be an object mapping placeholder names to strings`);
  }
  return v as Record<string, unknown>;
}

/** Where a `browser.flow` run's steps come from. `template` is what the
 * session remembers (placeholders unfilled); `steps` is what runs. */
interface FlowSource {
  steps: unknown;
  template: unknown[];
  name: string | null;
  saved: { id: number; name: string } | null;
  origin: string | null;
}

/**
 * `browser.flow`'s steps: inline `steps` (placeholders filled when `values`
 * is given, untouched otherwise), or with `name` and no `steps`, the saved
 * flow of that name on the tab's app with every placeholder filled.
 */
async function resolveFlowSteps(args: unknown, deps: BrowserToolDeps): Promise<FlowSource> {
  const a = (args ?? {}) as { steps?: unknown; name?: unknown };
  if (a.name !== undefined && (typeof a.name !== 'string' || a.name.length === 0)) {
    throw new Error('browser.flow: name must be a non-empty string');
  }
  const name = typeof a.name === 'string' ? a.name : null;
  const values = valuesArg('browser.flow', args);
  const { fillStepPlaceholders } = await import('../map/curation.js');
  const fill = (steps: unknown, vals: Record<string, unknown>): unknown => {
    try {
      return fillStepPlaceholders(steps, vals);
    } catch (err) {
      throw new Error(`browser.flow: ${errorText(err)}`, { cause: err });
    }
  };
  if (a.steps === undefined && name !== null) {
    const tabId = requireTabId(args);
    const origin = await tabOrigin(deps, tabId);
    if (!origin) throw new Error(`browser.flow: tab ${tabId} has no web app to find "${name}" in`);
    const [{ getDb }, { winnerApp, findFlow, listFlows }] = await Promise.all([
      import('../map/db.js'),
      import('../map/queries.js'),
    ]);
    const app = winnerApp(getDb(), origin);
    const flow = app ? findFlow(app.id, name) : null;
    if (!app || !flow) {
      const saved = app ? listFlows(app.id).map((f) => f.name) : [];
      throw new Error(
        `browser.flow: no saved flow "${name}" for ${origin}` +
          (saved.length > 0 ? ` (saved: ${saved.join(', ')})` : ''),
      );
    }
    const template = Array.isArray(flow.steps) ? flow.steps : [];
    return {
      steps: fill(template, values ?? {}),
      template,
      name: null,
      saved: { id: flow.id, name },
      origin,
    };
  }
  return {
    steps: values ? fill(a.steps, values) : a.steps,
    template: Array.isArray(a.steps) ? a.steps : [],
    name,
    saved: null,
    origin: null,
  };
}

/** Remember a foreground flow run for `wrap_up`, and count a replay of a
 * saved flow that worked. Never throws: it must not break the flow. */
async function rememberFlowRun(
  tabId: string,
  source: FlowSource,
  result: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<void> {
  try {
    const r = (typeof result === 'object' && result !== null ? result : {}) as {
      ok?: unknown;
      stopped_by?: unknown;
    };
    const stoppedBy = typeof r.stopped_by === 'string' ? r.stopped_by : null;
    const ok =
      r.ok === true &&
      (stoppedBy === null || stoppedBy === 'condition' || stoppedBy === 'max_iterations');
    const [{ recordSessionFlow }, { bumpFlowUse }] = await Promise.all([
      import('../map/session.js'),
      import('../map/queries.js'),
    ]);
    recordSessionFlow(caller.agent_id, {
      origin: source.origin ?? (await tabOrigin(deps, tabId)),
      name: source.name,
      saved_name: source.saved?.name ?? null,
      steps: source.template,
      stopped_by: stoppedBy,
      ok,
    });
    if (ok && source.saved) bumpFlowUse(source.saved.id);
  } catch (err) {
    console.error(`[browser-link] flow bookkeeping failed: ${errorText(err)}`);
  }
}

/** A call refused by argument validation before anything ran on the page.
 * It stays on the trail (the agent did ask), but the map learner never sees
 * it: nothing was tried, so there is no outcome to count against the
 * expression or selector. */
class RefusedBeforeRun extends Error {}

/** `browser.evaluate`'s optional `as`: refused before the call runs when it
 * breaks rule 4 (names) or rule 7 (typed values). */
async function requireValidAsName(args: unknown): Promise<void> {
  const as = (args as { as?: unknown } | undefined)?.as;
  if (as === undefined) return;
  const { readerNameProblem } = await import('../map/readers.js');
  const problem = readerNameProblem(as);
  if (problem) throw new RefusedBeforeRun(`browser.evaluate: as ${problem} (curation rule 4)`);
}

/** `browser.wrap_up`: step 1 without a body, step 2 with one (see
 * `map/curation.ts`). */
async function handleWrapUp(
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<unknown> {
  const [{ getDb }, { runWrapUp }, { sessionFor }] = await Promise.all([
    import('../map/db.js'),
    import('../map/curation.js'),
    import('../map/session.js'),
  ]);
  const session = sessionFor(caller.agent_id);
  const tabs = await listTabsForSession(deps, session.origins);
  const origins = [
    ...session.origins,
    ...tabs.map((t) => originOf(t.url)).filter((o): o is string => o !== null && o !== 'null'),
  ];
  const typed = await typedFor(caller);
  const where = feedbackWhere(session.origins, tabs);
  return runWrapUp(getDb(), args, {
    session,
    origins,
    typedValues: typed,
    validateSteps: (steps) => {
      const v = validateFlowSteps(steps);
      return v.ok ? null : v.error;
    },
    recordFeedback: (fb) => {
      recordFeedback(getActivityDb(), { ...fb, agentId: caller.agent_id, ...where });
    },
  });
}

/** The app a feedback entry is about: the session's latest origin and the
 * build of a connected tab on it, when known. */
function feedbackWhere(
  origins: ReadonlySet<string> | undefined,
  tabs: readonly TabSnapshot[],
): { origin: string | null; build: string | null } {
  const list = origins ? [...origins] : [];
  const origin = list.length > 0 ? list[list.length - 1] : null;
  const tab = origin ? tabs.find((t) => originOf(t.url) === origin) : undefined;
  return { origin, build: tab?.build ?? null };
}

/** `browser.read`: run a kept reader of the tab's app by name or id, with
 * its template's placeholders filled from `values`, and count the outcome
 * on the reader. The result is the raw value, as `browser.evaluate`. */
async function handleRead(
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<unknown> {
  const tabId = requireTabId(args);
  const { name, id, rows, timeout_ms } = (args ?? {}) as {
    name?: unknown;
    id?: unknown;
    rows?: unknown;
    timeout_ms?: number;
  };
  if ([name, id, rows].filter((v) => v !== undefined).length !== 1) {
    throw new Error('browser.read: pass exactly one of name, id or rows');
  }
  if (rows !== undefined) return handleReadRows(tabId, args, deps);
  if (name !== undefined && (typeof name !== 'string' || name.length === 0)) {
    throw new Error('browser.read: name must be a non-empty string');
  }
  if (id !== undefined && (typeof id !== 'number' || !Number.isInteger(id))) {
    throw new Error('browser.read: id must be an integer');
  }
  const values = valuesArg('browser.read', args);
  const tab = await findTab(deps, tabId);
  const origin = tab ? originOf(tab.url) : null;
  if (!origin || origin === 'null') {
    throw new Error(`browser.read: tab ${tabId} is not connected or has no web app`);
  }
  const [{ getDb }, { winnerApp }, readers, { fillPlaceholders }] = await Promise.all([
    import('../map/db.js'),
    import('../map/queries.js'),
    import('../map/readers.js'),
    import('../map/curation.js'),
  ]);
  const db = getDb();
  const app = winnerApp(db, origin);
  const ref = typeof name === 'string' ? { name } : { id: id as number };
  const reader = app ? readers.findKeptReader(db, app.id, ref) : null;
  if (!app || !reader) {
    const kept = app
      ? readers
          .listReaders(db, app.id, { status: 'kept' })
          .map((r) => r.name)
          .filter((n): n is string => n !== null)
      : [];
    throw new Error(
      `browser.read: no kept reader ${typeof name === 'string' ? `"${name}"` : `#${String(id)}`} for ${origin}` +
        (kept.length > 0 ? ` (kept: ${kept.join(', ')})` : ''),
    );
  }
  let expression = reader.expression;
  if (reader.template) {
    try {
      expression = fillPlaceholders(reader.template, values ?? {}, 'js');
    } catch (err) {
      throw new Error(`browser.read: ${errorText(err)}`, { cause: err });
    }
  }
  const record = (ok: boolean, result?: unknown): void => {
    try {
      if (loadConfig().mapLearningEnabled === false) return;
      readers.upsertReader(db, {
        appId: app.id,
        expression: reader.expression,
        ok,
        build: tab?.build ?? null,
        resultBytes: ok ? serializedBytes(result) : null,
      });
    } catch (err) {
      console.error(`[browser-link] reader outcome not recorded: ${errorText(err)}`);
    }
  };
  let result: unknown;
  try {
    result = await runAction(
      'evaluate',
      tabId,
      { expression },
      deps,
      caller,
      evaluateTimeoutMs(timeout_ms),
    );
  } catch (err) {
    record(false);
    throw err;
  }
  record(true, result);
  return result;
}

/** The keys `browser.read`'s structural mode takes. */
const READ_ROWS_KEYS: ReadonlySet<string> = new Set([
  'tab_id',
  'rows',
  'within_selector',
  'within_ref',
  'fields',
  'visible_only',
  'max_rows',
  'max_chars',
  'max_bytes',
  'offset',
  'min_rows',
  'timeout_ms',
]);
const READ_FIELD_KEYS: ReadonlySet<string> = new Set(['selector', 'attr', 'prop']);

/** An optional integer argument of the structural read, within its range.
 * `prefix` starts every refusal: `browser.read: `, or a flow step's place. */
function readRowsInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  prefix: string,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      max === Number.MAX_SAFE_INTEGER
        ? `${prefix}${key} must be a non-negative integer`
        : `${prefix}${key} must be an integer from ${String(min)} to ${String(max)}`,
    );
  }
  return value;
}

/** A selector argument: a non-empty string of at most 500 characters. */
function readRowsSelector(value: unknown, what: string, prefix: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > READ_LIST_LIMITS.maxSelectorLength
  ) {
    throw new Error(
      `${prefix}${what} must be a non-empty string of at most ${String(READ_LIST_LIMITS.maxSelectorLength)} characters`,
    );
  }
  return value;
}

/** The `fields` of a structural read, checked. */
function readRowsFields(raw: unknown, prefix: string): Record<string, ReadListField> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(
      `${prefix}fields must be an object of field name → { selector?, attr?, prop? }`,
    );
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > READ_LIST_LIMITS.maxFields) {
    throw new Error(`${prefix}pass at most ${String(READ_LIST_LIMITS.maxFields)} fields`);
  }
  const fields: Record<string, ReadListField> = {};
  for (const [name, spec] of entries) {
    if (!READ_LIST_FIELD_NAME.test(name)) {
      throw new Error(
        `${prefix}field name "${name.slice(0, 40)}" must be a lowercase letter, then lowercase letters, digits or _ (at most 40)`,
      );
    }
    if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
      throw new Error(`${prefix}field "${name}" must be an object { selector?, attr?, prop? }`);
    }
    const s = spec as Record<string, unknown>;
    const unknown = Object.keys(s).find((k) => !READ_FIELD_KEYS.has(k));
    if (unknown !== undefined) {
      throw new Error(`${prefix}field "${name}": unknown key "${unknown.slice(0, 40)}"`);
    }
    const field: ReadListField = {};
    if (s.selector !== undefined)
      field.selector = readRowsSelector(s.selector, `field "${name}": selector`, prefix);
    if (s.attr !== undefined) {
      if (
        typeof s.attr !== 'string' ||
        s.attr.length === 0 ||
        s.attr.length > READ_LIST_LIMITS.maxAttrLength
      ) {
        throw new Error(
          `${prefix}field "${name}": attr must be a non-empty string of at most ${String(READ_LIST_LIMITS.maxAttrLength)} characters`,
        );
      }
      field.attr = s.attr;
    }
    if (s.prop !== undefined) {
      if (typeof s.prop !== 'string' || !(READ_LIST_PROPS as readonly string[]).includes(s.prop)) {
        throw new Error(
          `${prefix}field "${name}": prop must be one of ${READ_LIST_PROPS.join(', ')}`,
        );
      }
      field.prop = s.prop as ReadListProp;
    }
    if (field.attr !== undefined && field.prop !== undefined) {
      throw new Error(`${prefix}field "${name}": attr and prop are exclusive`);
    }
    if (field.prop === 'count' && field.selector === undefined) {
      throw new Error(`${prefix}field "${name}": count needs a selector`);
    }
    fields[name] = field;
  }
  return fields;
}

/** The params of a structural read, checked in the order `browser.read`
 * always checked them; `prefix` starts every refusal. Shared by
 * `browser.read` and the flow's `read_list` step, so a
 * step is refused by exactly the rules of the standalone read. */
function readRowsParams(a: Record<string, unknown>, prefix: string) {
  const rows = readRowsSelector(a.rows, 'rows', prefix);
  if (a.within_selector !== undefined && a.within_ref !== undefined) {
    throw new Error(`${prefix}pass at most one of within_selector or within_ref`);
  }
  const within_selector =
    a.within_selector === undefined
      ? undefined
      : readRowsSelector(a.within_selector, 'within_selector', prefix);
  if (a.within_ref !== undefined && !isElementRef(a.within_ref)) {
    throw new Error(`${prefix}${REF_SHAPE_ERROR}`);
  }
  if (a.visible_only !== undefined && typeof a.visible_only !== 'boolean') {
    throw new Error(`${prefix}visible_only must be a boolean`);
  }
  const { maxRows, maxChars, maxBytes } = READ_LIST_LIMITS;
  return {
    rows,
    within_selector,
    within_ref: a.within_ref,
    fields: readRowsFields(a.fields, prefix),
    visible_only: a.visible_only,
    max_rows: readRowsInt(a, 'max_rows', maxRows.min, maxRows.max, prefix),
    max_chars: readRowsInt(a, 'max_chars', maxChars.min, maxChars.max, prefix),
    max_bytes: readRowsInt(a, 'max_bytes', maxBytes.min, maxBytes.max, prefix),
    offset: readRowsInt(a, 'offset', 0, Number.MAX_SAFE_INTEGER, prefix),
    min_rows: readRowsInt(a, 'min_rows', 0, Number.MAX_SAFE_INTEGER, prefix),
    timeout_ms: readRowsInt(a, 'timeout_ms', 0, READ_LIST_MAX_WAIT_MS, prefix),
  };
}

/**
 * `browser.read`'s structural mode: rows and fields read by core's `read_list` on either
 * transport. No evaluate and no kept reader: nothing reaches the map, and
 * like snapshot it is a read with no claim enforcement. The user's
 * hide-password-values setting is asked of the page as for snapshot, and an
 * answer that did not hide is withheld.
 */
async function handleReadRows(
  tabId: string,
  args: unknown,
  deps: BrowserToolDeps,
): Promise<unknown> {
  const a = (args ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(a).find((k) => !READ_ROWS_KEYS.has(k));
  if (unknown !== undefined) {
    throw new Error(
      `browser.read: ${unknown.slice(0, 40)} does not apply to rows (it is for a kept reader or unknown)`,
    );
  }
  const params = readRowsParams(a, 'browser.read: ');
  const hide = passwordValuesHidden(deps);
  const sent = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
  const result = await routeToolCall(
    'read_list',
    tabId,
    { ...sent, ...hideParam(hide) },
    deps,
    Math.max(ACTION_TIMEOUT_FLOOR_MS, (params.timeout_ms ?? 0) + 5_000),
  );
  return requireValuesHidden('browser.read', result, hide);
}

/** `browser.feedback`: store one note about a tool that misbehaved, in the
 * local activity DB. Only the user turns it into an issue. */
async function handleFeedback(
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<{ id: number; stored: 'local' }> {
  const a = (args ?? {}) as Record<string, unknown>;
  const field = (key: 'tool' | 'observed' | 'expected'): string => {
    const v = a[key];
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > 500) {
      throw new Error(
        `browser.feedback: ${key} must be a non-empty string of at most 500 characters`,
      );
    }
    return v;
  };
  const item = { tool: field('tool'), observed: field('observed'), expected: field('expected') };
  const { containsTypedValue, hasSecretValue } = await import('../map/readers.js');
  const text = `${item.tool}\n${item.observed}\n${item.expected}`;
  if (containsTypedValue(text, await typedFor(caller))) {
    throw new Error(
      'browser.feedback: contains something typed this session (curation rule 7): describe the tool, not the data',
    );
  }
  if (hasSecretValue(text)) {
    throw new Error(
      'browser.feedback: looks like it carries a credential or storage value (curation rule 3)',
    );
  }
  const { peekSession } = await import('../map/session.js');
  const where = feedbackWhere(peekSession(caller.agent_id)?.origins, deps.listTabs());
  const { id } = recordFeedback(getActivityDb(), { ...item, agentId: caller.agent_id, ...where });
  return { id, stored: 'local' };
}

/**
 * `browser.activity` — read the persistent action trail.
 *
 * Distinct from `browser.events`, which is a 200-entry in-memory ring of
 * BRIDGE LIFECYCLE events (a tab connected, a dialog opened) that dies with
 * the process. This reads what agents actually DID: every dispatched tool,
 * on disk, across restarts, with the agent that ran it named.
 *
 * Reading the trail is itself recorded, like any other tool. That is
 * deliberate — "which agent went looking at the log" is exactly the kind of
 * thing an audit trail should not quietly omit about itself.
 */
function handleActivity(args: unknown): unknown {
  const {
    summary,
    since,
    agent_id,
    since_id,
    tab_id,
    agent,
    tool,
    flow_id,
    outcome,
    limit,
    include_payloads,
  } = (args ?? {}) as {
    summary?: boolean;
    since?: string;
    agent_id?: string;
    since_id?: number;
    tab_id?: string;
    agent?: string;
    tool?: string;
    flow_id?: string;
    outcome?: 'ok' | 'error';
    limit?: number;
    include_payloads?: boolean;
  };
  // The friction report: aggregated with GROUP BY in activity/summary.ts.
  // Takes only the window filters (since_id, since, agent_id). A records-only
  // filter passed alongside is refused by name rather than silently ignored:
  // a summary that quietly dropped `agent` would read as that agent's report.
  if (summary === true) {
    const unsupported = Object.entries({
      agent,
      tab_id,
      tool,
      flow_id,
      outcome,
      limit,
      include_payloads,
    })
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name);
    if (unsupported.length > 0) {
      throw new Error(`browser.activity: summary: true does not accept: ${unsupported.join(', ')}`);
    }
    return {
      summary: summarizeActivity(getActivityDb(), {
        ...(typeof since_id === 'number' ? { sinceId: since_id } : {}),
        ...(typeof since === 'string' ? { since } : {}),
        ...(typeof agent_id === 'string' ? { agentId: agent_id } : {}),
      }),
    };
  }
  const page = queryActivity({
    ...(typeof since_id === 'number' ? { sinceId: since_id } : {}),
    ...(typeof tab_id === 'string' ? { tabId: tab_id } : {}),
    ...(typeof agent === 'string' ? { agent } : {}),
    ...(typeof tool === 'string' ? { tool } : {}),
    ...(typeof flow_id === 'string' ? { flowId: flow_id } : {}),
    ...(outcome === 'ok' || outcome === 'error' ? { outcome } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
    ...(typeof since === 'string' ? { since } : {}),
    ...(typeof agent_id === 'string' ? { agentId: agent_id } : {}),
  });
  return {
    // `include_payloads: false` lets an agent pull the shape of the trail
    // without dragging typed text and evaluate expressions into its context —
    // useful when summarising a long run, and the cheaper response by far.
    // Omitted means true (the default); read here rather than as a
    // destructuring default so summary mode can tell "passed" from "omitted".
    records:
      include_payloads === undefined || include_payloads
        ? page.records
        : page.records.map(redactActivity),
    latest_id: page.latestId,
    total: page.total,
    agents: listActivityAgents(),
  };
}

/** URL schemes `browser.download`'s url mode accepts — the ones an in-page
 * `fetch` can read. `javascript:`, `file:`, `chrome:` and the rest are
 * refused before anything reaches the page. */
const DOWNLOAD_URL_SCHEMES = new Set(['http:', 'https:', 'blob:', 'data:']);

/** The extension's answer to the `download` wire tool. `unattributed`: a
 * download appeared in Chrome during the wait but could not be tied to the
 * clicked tab with certainty, so it was left alone. `download_id` is present
 * when the extension holds the captured download until `download_settle`
 * (an older extension cancelled it already and sends none). */
interface DownloadCapture {
  state: 'captured' | 'timeout' | 'unattributed';
  download_id?: number;
  url?: string;
  filename?: string;
  mime?: string;
  /** Chrome's total size of the download; null or absent when it did not
   * know it (no Content-Length) or the extension predates the field. */
  total_bytes?: number | null;
  /** The HTTP method of the request that started the download, when the
   * extension can know it. Chrome's download API and `Page.downloadWillBegin`
   * report none today, so this is absent; see `runDownload`. */
  method?: string;
}

/** What became of Chrome's own download in selector mode: `removed` (cancelled
 * and erased, only after the file was written), `cancelled` (the erase
 * failed), `left_in_chrome` (untouched: Chrome carries on with it), or
 * `unknown` (the extension could not be asked). */
type ChromeDownloadOutcome = 'removed' | 'cancelled' | 'left_in_chrome' | 'unknown';

type BrowserDownloadResult = DownloadResult & {
  chrome_download?: ChromeDownloadOutcome;
  /** Present when the file was saved but what became of Chrome's own copy is
   * not known (`chrome_download: 'unknown'`). */
  chrome_download_note?: string;
};

/** What the extension's `download_settle` may answer and the server takes at
 * face value. Anything else, `not_held` (the extension holds no such download:
 * unknown id, already settled, hold expired) and values a newer extension may
 * add included, is `unknown`: the server never claims what it was not told. */
const CHROME_DOWNLOAD_OUTCOMES = new Set(['removed', 'cancelled', 'left_in_chrome']);

/**
 * `browser.download` — get a file onto disk without ever surfacing Chrome's
 * native "Save as" dialog (which nothing in CDP or the page can press).
 *
 *   - url mode: fetch the URL in the page (page credentials) and write it.
 *   - selector mode: the extension arms a `chrome.downloads` capture, clicks
 *     the element and HOLDS the download the clicked tab reported (Chrome
 *     neither prompts nor saves it), and hands back its URL. That URL is
 *     fetched exactly like url mode and the file written here; only then
 *     does `download_settle` tell the extension whether it was saved, and
 *     it cancels and erases Chrome's own copy only if it was.
 *
 * The bytes are always written here, by the server, into the directory the
 * human configured (`downloads.dir`). See `downloads.ts` for why Chrome's
 * own download manager cannot be told to skip the dialog from an extension.
 *
 * Every outcome is a `DownloadResult` — a timeout or a failed fetch reports
 * what it knows (url, mime, bytes so far) rather than throwing; only invalid
 * arguments and transport failures throw.
 */
async function handleDownload(
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<BrowserDownloadResult> {
  const tabId = requireTabId(args);
  const { selector, url, filename, timeout_ms } = (args ?? {}) as {
    selector?: unknown;
    url?: unknown;
    filename?: unknown;
    timeout_ms?: unknown;
  };
  const hasSelector = typeof selector === 'string' && selector.length > 0;
  const hasUrl = typeof url === 'string' && url.length > 0;
  if (hasSelector === hasUrl) {
    throw new Error('browser.download: provide exactly one of selector, url');
  }
  if (hasUrl && !DOWNLOAD_URL_SCHEMES.has(urlScheme(url))) {
    throw new Error('browser.download: url must be an http(s), blob: or data: URL');
  }
  const requested = filename === undefined ? undefined : validateRequestedFilename(filename);
  const save = deps.saveDownload;
  if (!save) {
    throw new Error('browser.download is not available in this build (no download directory).');
  }
  const timeoutMs = clampDownloadTimeoutMs(timeout_ms);

  // Every download-started gets exactly one download-finished — on a result
  // AND on a throw (claim conflict, bridge timeout, "already waiting"), so
  // browser.events never shows a download that started and silently vanished.
  deps.emitEvent?.('download-started', { tab_id: tabId, mode: hasSelector ? 'selector' : 'url' });
  try {
    const result = await runDownload(
      tabId,
      hasSelector ? { selector } : { url: url as string },
      { requested, timeoutMs, save },
      deps,
      caller,
    );
    deps.emitEvent?.('download-finished', {
      tab_id: tabId,
      state: result.state,
      filename: result.filename,
      bytes: result.bytes,
      ...(result.path ? { path: result.path } : {}),
    });
    return result;
  } catch (err) {
    deps.emitEvent?.('download-finished', {
      tab_id: tabId,
      state: 'interrupted',
      filename: null,
      bytes: 0,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * The two bridge hops of `browser.download`, under ONE deadline: the capture
 * gets `timeoutMs`, and the in-page fetch gets only what the capture left.
 * Each hop's bridge timeout is its own budget plus `DOWNLOAD_BRIDGE_SLACK_MS`
 * — slack that is only ever spent when the bridge itself stalls, since both
 * the capture and the fetch enforce their budgets and answer on their own.
 */
async function runDownload(
  tabId: string,
  source: { selector: string } | { url: string },
  opts: {
    requested: string | undefined;
    timeoutMs: number;
    save: (filename: string, data: Buffer) => string;
  },
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<BrowserDownloadResult> {
  const { requested, timeoutMs } = opts;
  const deadline = Date.now() + timeoutMs;
  if (!('selector' in source)) {
    return fetchAndSave(tabId, { url: source.url, mime: null }, opts, deadline, deps, caller);
  }
  const capture = (await runAction(
    'download',
    tabId,
    { selector: source.selector, timeout_ms: timeoutMs },
    deps,
    caller,
    timeoutMs + DOWNLOAD_BRIDGE_SLACK_MS,
  )) as DownloadCapture;
  if (capture.state === 'unattributed') {
    return {
      ok: false,
      state: 'interrupted',
      path: null,
      filename: requested ?? null,
      bytes: 0,
      mime: null,
      url: null,
      error: `the capture failed: a download appeared in Chrome within ${timeoutMs}ms after clicking ${source.selector}, but it could not be tied to this tab with certainty, so it was left alone in Chrome (not cancelled, not saved here). If it is the file you want, pass its link as url, or ask the user.`,
      chrome_download: 'left_in_chrome',
    };
  }
  if (capture.state !== 'captured' || typeof capture.url !== 'string') {
    return {
      ok: false,
      state: 'timeout',
      path: null,
      filename: requested ?? null,
      bytes: 0,
      mime: null,
      url: null,
      error: `no download started within ${timeoutMs}ms after clicking ${source.selector}`,
    };
  }
  const captured = { url: capture.url, suggested: capture.filename, mime: capture.mime ?? null };
  const downloadId = capture.download_id;
  // An older extension cancelled its download already and holds nothing.
  if (typeof downloadId !== 'number') {
    return fetchAndSave(tabId, captured, opts, deadline, deps, caller);
  }
  // The extension holds Chrome's download until told what happened here:
  // it is cancelled and erased only once the file is written, and released
  // untouched otherwise — also when the fetch throws.
  //
  // The file is written (and Chrome's copy erased) only when it is
  // certainly the right one. The re-fetch is a GET, so a download whose
  // request was not a GET is never fetched again. Chrome does not report the
  // method (neither `DownloadItem` nor `Page.downloadWillBegin` carries it),
  // so when it is unknown the re-fetch must match everything Chrome did
  // report (size when known, type when known, final URL) instead: a POST
  // answer fetched again with GET gets an error status, another page or
  // other bytes, and fails that check. With neither a size nor a type to
  // compare, nothing is erased.
  if (typeof capture.method === 'string' && capture.method.toUpperCase() !== 'GET') {
    const refused: BrowserDownloadResult = {
      ok: false,
      state: 'interrupted',
      path: null,
      filename: pickFilename({
        url: captured.url,
        suggested: captured.suggested,
        ...(requested !== undefined ? { requested } : {}),
      }),
      bytes: 0,
      mime: captured.mime,
      url: captured.url,
      error: notRefetchableError(capture.method.toUpperCase()),
    };
    return withChromeDownload(refused, await settleHeldDownload(tabId, downloadId, false, deps));
  }
  const expected = {
    url: capture.url,
    mime: capture.mime ?? null,
    totalBytes: capture.total_bytes ?? null,
  };
  let result: BrowserDownloadResult;
  try {
    result = await fetchAndSave(tabId, captured, { ...opts, expected }, deadline, deps, caller);
  } catch (err) {
    const outcome = await settleHeldDownload(tabId, downloadId, false, deps);
    const note = CHROME_DOWNLOAD_NOTES.failed[outcome];
    // The same error object keeps its class (`RefusedBeforeRun` is read by
    // the trail); only its text gains what the settle reported.
    if (note && err instanceof Error) err.message = `${err.message}; ${note}`;
    throw err;
  }
  const outcome = await settleHeldDownload(tabId, downloadId, result.ok, deps);
  return withChromeDownload(result, outcome);
}

/** Tell the extension whether the file was written; answer what became of
 * Chrome's own download. Never throws: a failed settle is `unknown` (the
 * extension then releases the download untouched when its hold expires). */
async function settleHeldDownload(
  tabId: string,
  downloadId: number,
  saved: boolean,
  deps: BrowserToolDeps,
): Promise<ChromeDownloadOutcome> {
  try {
    // Not through the claim check: this is the tail of the same call, and a
    // refused settle would leave the user's browser holding the download.
    const answer = (await routeToolCall(
      'download_settle',
      tabId,
      { download_id: downloadId, saved },
      deps,
      DOWNLOAD_BRIDGE_SLACK_MS,
    )) as { chrome_download?: unknown } | undefined;
    const outcome = answer?.chrome_download;
    return typeof outcome === 'string' && CHROME_DOWNLOAD_OUTCOMES.has(outcome)
      ? (outcome as ChromeDownloadOutcome)
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

const CHROME_DOWNLOAD_NOTES: {
  /** Appended to the text of a download that failed. */
  failed: Record<ChromeDownloadOutcome, string>;
  /** Added to a download that was saved, when what became of Chrome's own
   * copy is not known. */
  saved: Partial<Record<ChromeDownloadOutcome, string>>;
} = {
  failed: {
    removed: '',
    cancelled: '',
    left_in_chrome:
      "Chrome's own download was left untouched and continues in Chrome (Chrome may ask the user where to save it).",
    unknown:
      "the extension could not be told the outcome; it releases Chrome's own download untouched when its hold expires.",
  },
  saved: {
    unknown:
      "The file was saved, but whether Chrome's own copy was removed is not known, so there may be a second copy in Chrome's downloads.",
  },
};

function withChromeDownload(
  result: BrowserDownloadResult,
  chromeDownload: ChromeDownloadOutcome,
): BrowserDownloadResult {
  if (result.ok) {
    const note = CHROME_DOWNLOAD_NOTES.saved[chromeDownload];
    return {
      ...result,
      chrome_download: chromeDownload,
      ...(note ? { chrome_download_note: note } : {}),
    };
  }
  const note = CHROME_DOWNLOAD_NOTES.failed[chromeDownload];
  if (!note) return { ...result, chrome_download: chromeDownload };
  return {
    ...result,
    error: `${result.error ?? 'download did not complete'}; ${note}`,
    chrome_download: chromeDownload,
  };
}

/** Fetch `source.url` in the page within what is left of `deadline` and
 * write it. */
async function fetchAndSave(
  tabId: string,
  source: { url: string; suggested?: string; mime: string | null },
  opts: {
    requested: string | undefined;
    timeoutMs: number;
    save: (filename: string, data: Buffer) => string;
    /** A held Chrome download (selector mode): the file is saved only when
     * the re-fetch matches what Chrome reported. */
    expected?: ChromeReportedDownload;
  },
  deadline: number,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<BrowserDownloadResult> {
  const { requested, timeoutMs, save } = opts;
  const sourceUrl = source.url;
  const capturedMime = source.mime;
  const sources = {
    url: sourceUrl,
    suggested: source.suggested,
    ...(requested !== undefined ? { requested } : {}),
  };
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return {
      ok: false,
      state: 'timeout',
      path: null,
      filename: pickFilename(sources),
      bytes: 0,
      mime: capturedMime,
      url: sourceUrl,
      error: `the ${timeoutMs}ms budget ran out before the file could be fetched`,
    };
  }
  // Read per call: `config set downloads.max-mb` and
  // `downloads.allow-executables` apply to the next download, no restart.
  const config = loadConfig();
  const outcome = (await runAction(
    'evaluate',
    tabId,
    {
      expression: buildFetchDownloadJs({
        url: sourceUrl,
        timeoutMs: remainingMs,
        maxBytes: downloadMaxBytes(config),
      }),
    },
    deps,
    caller,
    remainingMs + DOWNLOAD_BRIDGE_SLACK_MS,
  )) as FetchDownloadOutcome;
  return shapeDownloadResult(outcome, sources, save, {
    fallbackMime: capturedMime,
    allowExecutables: allowsExecutableDownloads(config),
    markOfTheWeb: deps.downloadMark ?? { platform: process.platform },
    ...(opts.expected ? { expected: opts.expected } : {}),
  });
}

/**
 * `browser.network({ headers: false })`: drop `request_headers` and
 * `response_headers` from every entry. Done here, not in the extension, so
 * the option works with every extension version and the request the tab
 * receives stays exactly what it was. Anything that is not an array of
 * objects passes through untouched.
 */
function withoutNetworkHeaders(entries: unknown): unknown {
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return entry;
    const {
      request_headers: _request,
      response_headers: _response,
      ...rest
    } = entry as Record<string, unknown>;
    return rest;
  });
}

function urlScheme(url: string): string {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

function handleEvents(
  args: unknown,
  deps: BrowserToolDeps,
): { events: BridgeEvent[]; latest_id: number } {
  const { since_id, limit } = (args ?? {}) as { since_id?: number; limit?: number };
  if (!deps.recentEvents) return { events: [], latest_id: 0 };
  const events = deps.recentEvents({ sinceId: since_id, limit });
  const latest_id = events.length > 0 ? events[events.length - 1].id : (since_id ?? 0);
  return { events, latest_id };
}

/**
 * Dispatch a browser tool call.
 *
 * The switch is intentional: every reachable arm is matched against the
 * closed `BrowserToolName` literal union, so the `name` string can only
 * reach a known handler (or fall through to the `default` throw). This
 * pattern is what CodeQL's `js/unvalidated-dynamic-method-call` accepts as
 * a fixed allowlist — a Map-of-handlers lookup looks identical at runtime
 * but is flagged because the static analyser can't prove the bound.
 */
async function dispatchBrowserTool(
  name: string,
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<unknown> {
  if (!isBrowserTool(name)) throw new Error(`Unknown browser tool: ${name}`);
  const toolName = name as BrowserToolName;
  switch (toolName) {
    case 'browser.list_tabs':
      return handleListTabs(deps, caller);
    case 'browser.claim_tab':
      return handleClaimTab(args, deps, caller);
    case 'browser.release_tab':
      return handleReleaseTab(args, deps, caller);
    case 'browser.my_tabs':
      return handleMyTabs(deps, caller);
    case 'browser.manual':
      return handleManual(args, deps);
    case 'browser.ping':
      return routeToolCall('ping', requireTabId(args), {}, deps);
    case 'browser.navigate': {
      const { wait_for_load = true } = args as { wait_for_load?: boolean };
      const tabId = requireTabId(args);
      // A url, or a move through the tab's history: exactly
      // one, refused here before the tab is claimed or the bridge called.
      const target = navigateTarget(args ?? {});
      if ('error' in target) throw new Error(target.error);
      if ('history' in target) {
        const refusal = await historyExtensionRefusal(deps, tabId);
        if (refusal !== null) throw new Error(refusal);
      }
      const result = await runAction(
        'navigate',
        tabId,
        { ...target, wait_for_load },
        deps,
        caller,
        NAVIGATE_TIMEOUT_MS,
      );
      if (!deps.getKnowledge) return result;
      // The start pack of where it landed: the result's final URL when it
      // has one, else the tab's (re-read after the navigation).
      const tab = await findTab(deps, tabId).catch(() => undefined);
      const landed = (result as { url?: unknown } | null)?.url;
      const knowledge = knowledgeFor(
        deps,
        typeof landed === 'string' && landed.length > 0 ? landed : tab?.url,
        tab?.build,
      );
      return knowledge ? withExtras(result, { knowledge }) : result;
    }
    case 'browser.snapshot': {
      const { within_selector, only_interactive, exclude, max_interactive, since, offset } =
        (args ?? {}) as {
          within_selector?: string;
          only_interactive?: boolean;
          exclude?: unknown;
          max_interactive?: number;
          since?: unknown;
          offset?: unknown;
        };
      const snapshotOffset = offsetArg('browser.snapshot', offset, SNAPSHOT_OFFSET_PARTS);
      const filterExclude = Array.isArray(exclude)
        ? exclude.filter((v): v is string => typeof v === 'string')
        : undefined;
      // A snapshot_id is short (`<doc_id>:s<N>`); anything else is dropped defensively,
      // like non-string exclude entries, and the call answers a full snapshot.
      const sinceId =
        typeof since === 'string' && since.length <= MAX_SNAPSHOT_SINCE_LENGTH ? since : undefined;
      const hide = passwordValuesHidden(deps);
      const snapshot = await routeToolCall(
        'snapshot',
        requireTabId(args),
        {
          within_selector,
          only_interactive,
          exclude: filterExclude,
          max_interactive,
          since: sinceId,
          ...(snapshotOffset ? { offset: snapshotOffset } : {}),
          ...hideParam(hide),
        },
        deps,
      );
      return requireValuesHidden('browser.snapshot', snapshot, hide);
    }
    case 'browser.find': {
      const { text, role, exact, ref, key, offset } = (args ?? {}) as {
        text?: unknown;
        role?: unknown;
        exact?: unknown;
        ref?: unknown;
        key?: unknown;
        offset?: unknown;
      };
      requireValidRef('browser.find', ref);
      // The three modes are strictly exclusive, and role/exact/offset only
      // refine a text search: an option a mode would ignore is rejected,
      // never dropped.
      const modes = [text, ref, key].filter((mode) => mode !== undefined).length;
      if (modes > 1) throw new Error('browser.find needs exactly one of text, ref or key');
      if ((ref !== undefined || key !== undefined) && (role !== undefined || exact !== undefined)) {
        throw new Error('browser.find: role and exact apply to text mode only');
      }
      if ((ref !== undefined || key !== undefined) && offset !== undefined) {
        throw new Error('browser.find: offset applies to text mode only');
      }
      const findOffset = offsetArg('browser.find', offset, FIND_OFFSET_PARTS);
      const hide = passwordValuesHidden(deps);
      if (key !== undefined) {
        const problem = semanticKeyProblem(key);
        if (problem !== null) throw new Error(`browser.find: key ${problem}`);
        const found = await routeToolCall(
          'find',
          requireTabId(args),
          { key: key as SemanticKey, ...hideParam(hide) },
          deps,
        );
        return withKnown(
          deps,
          'browser.find',
          'find',
          args,
          requireValuesHidden('browser.find', found, hide),
        );
      }
      if (ref !== undefined) {
        // With a ref, find describes that element (see buildFindJs).
        const described = await routeToolCall(
          'find',
          requireTabId(args),
          { ref: ref as string, ...hideParam(hide) },
          deps,
        );
        return requireValuesHidden('browser.find', described, hide);
      }
      if (typeof text !== 'string' || text.length === 0) {
        throw new Error('browser.find: text required');
      }
      if (role !== undefined && (typeof role !== 'string' || !FIND_ALLOWED_ROLES.has(role))) {
        throw new Error(
          'browser.find: role must be one of button | link | textbox | checkbox | tab | menuitem',
        );
      }
      // find is a read tool: no claim enforcement, no userGesture concerns.
      const found = await routeToolCall(
        'find',
        requireTabId(args),
        {
          text,
          role,
          exact: exact === true,
          ...(findOffset ? { offset: findOffset } : {}),
          ...hideParam(hide),
          // The internal resolution record,
          // asked for only by a server that strips and records the carrier,
          // like a flow's step records. A find by ref or key makes none.
          ...(deps.collectMeasure ? { measure: true } : {}),
        },
        deps,
      );
      return requireValuesHidden('browser.find', found, hide);
    }
    case 'browser.state':
      // state is a read tool, same bucket as find/snapshot: no claim
      // enforcement, no params beyond tab_id.
      return routeToolCall('state', requireTabId(args), {}, deps);
    case 'browser.canvas_screenshot': {
      const { selector, region, format } = (args ?? {}) as {
        selector?: unknown;
        region?: unknown;
        format?: unknown;
      };
      if (selector !== undefined && typeof selector !== 'string') {
        throw new Error('browser.canvas_screenshot: selector must be a string when provided');
      }
      let normalizedRegion: { x: number; y: number; w: number; h: number } | undefined;
      if (region !== undefined) {
        if (typeof region !== 'object' || region === null) {
          throw new Error('browser.canvas_screenshot: region must be an object {x,y,w,h}');
        }
        const r = region as Record<string, unknown>;
        for (const key of ['x', 'y', 'w', 'h']) {
          if (typeof r[key] !== 'number' || !Number.isFinite(r[key])) {
            throw new Error(`browser.canvas_screenshot: region.${key} must be a finite number`);
          }
        }
        if ((r.w as number) <= 0 || (r.h as number) <= 0) {
          throw new Error('browser.canvas_screenshot: region.w and region.h must be > 0');
        }
        normalizedRegion = {
          x: r.x as number,
          y: r.y as number,
          w: r.w as number,
          h: r.h as number,
        };
      }
      if (format !== undefined && format !== 'png' && format !== 'jpeg') {
        throw new Error('browser.canvas_screenshot: format must be "png" or "jpeg"');
      }
      // canvas_screenshot is a read tool — multiple agents can inspect the
      // same canvas in parallel. No claim enforcement.
      return routeToolCall(
        'canvas_screenshot',
        requireTabId(args),
        { selector, region: normalizedRegion, format },
        deps,
      );
    }
    case 'browser.screenshot': {
      const {
        mode = 'viewport',
        selector,
        format = 'png',
        quality,
        max_dimension,
      } = (args ?? {}) as Record<string, unknown>;
      if (mode !== 'viewport' && mode !== 'full_page' && mode !== 'element') {
        throw new Error('browser.screenshot: mode must be "viewport", "full_page" or "element"');
      }
      if (selector !== undefined && typeof selector !== 'string') {
        throw new Error('browser.screenshot: selector must be a string when provided');
      }
      if (mode === 'element' && !selector) {
        throw new Error('browser.screenshot: selector is required for mode "element"');
      }
      if (mode !== 'element' && selector !== undefined) {
        throw new Error('browser.screenshot: selector is only valid with mode "element"');
      }
      if (format !== 'png' && format !== 'jpeg') {
        throw new Error('browser.screenshot: format must be "png" or "jpeg"');
      }
      if (
        quality !== undefined &&
        (typeof quality !== 'number' || !Number.isInteger(quality) || quality < 0 || quality > 100)
      ) {
        throw new Error('browser.screenshot: quality must be an integer between 0 and 100');
      }
      if (
        max_dimension !== undefined &&
        (typeof max_dimension !== 'number' ||
          !Number.isInteger(max_dimension) ||
          max_dimension < 100 ||
          max_dimension > 16_000)
      ) {
        throw new Error(
          'browser.screenshot: max_dimension must be an integer between 100 and 16000',
        );
      }
      // Read tool — several agents may capture the same tab. No claim
      // enforcement. A full-page capture of a long page can take a while.
      return routeToolCall(
        'screenshot',
        requireTabId(args),
        { mode, selector, format, quality, max_dimension },
        deps,
        SCREENSHOT_TIMEOUT_MS,
      );
    }
    case 'browser.console': {
      const { level } = (args ?? {}) as { level?: string };
      return routeToolCall('console', requireTabId(args), { level }, deps);
    }
    case 'browser.network': {
      const { url_filter, headers } = (args ?? {}) as { url_filter?: string; headers?: unknown };
      if (headers !== undefined && typeof headers !== 'boolean') {
        throw new Error('browser.network: headers must be a boolean');
      }
      const entries = await routeToolCall('network', requireTabId(args), { url_filter }, deps);
      return headers === false ? withoutNetworkHeaders(entries) : entries;
    }
    case 'browser.network_body': {
      const { request_id } = args as { request_id: string };
      return routeToolCall('network_body', requireTabId(args), { request_id }, deps);
    }
    case 'browser.click': {
      const {
        selector,
        ref,
        force = false,
        settle_ms,
        settle_timeout_ms,
        expect: expectArg,
      } = args as {
        selector?: string;
        ref?: string;
        force?: boolean;
        settle_ms?: number;
        settle_timeout_ms?: number;
        expect?: unknown;
      };
      if ((selector === undefined) === (ref === undefined)) {
        throw new Error('browser.click needs exactly one of selector or ref');
      }
      requireValidRef('browser.click', ref);
      requireValidExpect('browser.click', expectArg);
      const clicked = await runAction(
        'click',
        requireTabId(args),
        { selector, ...refArg(ref), force, settle_ms, settle_timeout_ms, expect: expectArg },
        deps,
        caller,
        actionTimeoutWithSettle(settle_timeout_ms, expectArg),
      );
      return withKnown(deps, 'browser.click', 'click', args, clicked);
    }
    case 'browser.type': {
      const {
        selector,
        ref,
        text,
        clear = false,
        settle_ms,
        settle_timeout_ms,
        expect: expectArg,
      } = args as {
        selector?: string;
        ref?: string;
        text: string;
        clear?: boolean;
        settle_ms?: number;
        settle_timeout_ms?: number;
        expect?: unknown;
      };
      if ((selector === undefined) === (ref === undefined)) {
        throw new Error('browser.type needs exactly one of selector or ref');
      }
      requireValidRef('browser.type', ref);
      requireValidExpect('browser.type', expectArg);
      const typed = await runAction(
        'type',
        requireTabId(args),
        { selector, ...refArg(ref), text, clear, settle_ms, settle_timeout_ms, expect: expectArg },
        deps,
        caller,
        actionTimeoutWithSettle(settle_timeout_ms, expectArg),
      );
      return withKnown(deps, 'browser.type', 'type', args, typed);
    }
    case 'browser.press': {
      const {
        key,
        modifiers,
        selector,
        ref,
        settle_ms,
        settle_timeout_ms,
        expect: expectArg,
      } = (args ?? {}) as {
        key?: unknown;
        modifiers?: unknown;
        selector?: unknown;
        ref?: unknown;
        settle_ms?: number;
        settle_timeout_ms?: number;
        expect?: unknown;
      };
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error('browser.press: key required');
      }
      let normalizedModifiers: string[] = [];
      if (modifiers !== undefined) {
        if (!isModifierArray(modifiers)) {
          throw new Error(
            'browser.press: modifiers must be an array of Alt | Control | Meta | Shift',
          );
        }
        normalizedModifiers = modifiers;
      }
      if (selector !== undefined && typeof selector !== 'string') {
        throw new Error('browser.press: selector must be a string when provided');
      }
      requireValidRef('browser.press', ref);
      if (selector !== undefined && ref !== undefined) {
        throw new Error('browser.press accepts at most one of selector or ref');
      }
      requireValidExpect('browser.press', expectArg);
      const pressed = await runAction(
        'press',
        requireTabId(args),
        {
          key,
          modifiers: normalizedModifiers,
          selector,
          ...refArg(ref as string | undefined),
          settle_ms,
          settle_timeout_ms,
          expect: expectArg,
        },
        deps,
        caller,
        actionTimeoutWithSettle(settle_timeout_ms, expectArg),
      );
      // `key` here is the keyboard key, never a target: only `selector` counts.
      return withKnown(deps, 'browser.press', 'press', args, pressed);
    }
    case 'browser.select': {
      const {
        selector,
        ref,
        value,
        label,
        index,
        settle_ms,
        settle_timeout_ms,
        expect: expectArg,
      } = (args ?? {}) as {
        selector?: unknown;
        ref?: unknown;
        value?: unknown;
        label?: unknown;
        index?: unknown;
        settle_ms?: number;
        settle_timeout_ms?: number;
        expect?: unknown;
      };
      if ((selector === undefined) === (ref === undefined)) {
        throw new Error('browser.select needs exactly one of selector or ref');
      }
      if (selector !== undefined && typeof selector !== 'string') {
        throw new Error('browser.select: selector must be a string');
      }
      requireValidRef('browser.select', ref);
      if ([value, label, index].filter((v) => v !== undefined).length !== 1) {
        throw new Error('browser.select needs exactly one of value, label or index');
      }
      if (value !== undefined && typeof value !== 'string') {
        throw new Error('browser.select: value must be a string');
      }
      if (label !== undefined && typeof label !== 'string') {
        throw new Error('browser.select: label must be a string');
      }
      if (
        index !== undefined &&
        (typeof index !== 'number' || !Number.isInteger(index) || index < 0)
      ) {
        throw new Error('browser.select: index must be a non-negative integer');
      }
      requireValidExpect('browser.select', expectArg);
      // Not learned by the map (only click/type/press/find/wait_for are), so
      // no `known` hint: the result is the action's own.
      return runAction(
        'select',
        requireTabId(args),
        {
          selector,
          ...refArg(ref as string | undefined),
          value,
          label,
          index,
          settle_ms,
          settle_timeout_ms,
          expect: expectArg,
        },
        deps,
        caller,
        actionTimeoutWithSettle(settle_timeout_ms, expectArg),
      );
    }
    case 'browser.scroll': {
      const {
        to,
        by,
        within,
        settle_ms,
        settle_timeout_ms,
        expect: expectArg,
      } = (args ?? {}) as {
        to?: unknown;
        by?: unknown;
        within?: unknown;
        settle_ms?: number;
        settle_timeout_ms?: number;
        expect?: unknown;
      };
      if ((to === undefined) === (by === undefined)) {
        throw new Error('browser.scroll needs exactly one of to or by');
      }
      if (to !== undefined && (typeof to !== 'string' || to.length === 0)) {
        throw new Error(
          'browser.scroll: to must be "top", "bottom", a CSS selector or an element ref',
        );
      }
      if (by !== undefined && !isScrollBy(by)) {
        throw new Error(
          'browser.scroll: by must be { x?, y? } with at least one finite number of pixels',
        );
      }
      if (within !== undefined && (typeof within !== 'string' || within.length === 0)) {
        throw new Error('browser.scroll: within must be a CSS selector or an element ref');
      }
      requireValidExpect('browser.scroll', expectArg);
      // Not learned by the map, so no `known` hint: the result is the action's own.
      return runAction(
        'scroll',
        requireTabId(args),
        { to, by, within, settle_ms, settle_timeout_ms, expect: expectArg },
        deps,
        caller,
        actionTimeoutWithSettle(settle_timeout_ms, expectArg),
      );
    }
    case 'browser.drag': {
      const {
        from_selector,
        from_x,
        from_y,
        to_selector,
        to_x,
        to_y,
        duration_ms,
        hold_before_move_ms,
        hold_before_release_ms,
      } = (args ?? {}) as {
        from_selector?: string;
        from_x?: number;
        from_y?: number;
        to_selector?: string;
        to_x?: number;
        to_y?: number;
        duration_ms?: number;
        hold_before_move_ms?: number;
        hold_before_release_ms?: number;
      };
      const fromOk = from_selector || (typeof from_x === 'number' && typeof from_y === 'number');
      const toOk = to_selector || (typeof to_x === 'number' && typeof to_y === 'number');
      if (!fromOk) throw new Error('browser.drag: provide from_selector or both from_x and from_y');
      if (!toOk) throw new Error('browser.drag: provide to_selector or both to_x and to_y');
      // Drag can run for `duration_ms` + holds. Give the bridge enough
      // headroom over the configured movement before timing out — but
      // never less than 15s so trivial drags use the same floor as click/type.
      const timeoutMs = Math.max(
        15_000,
        (duration_ms ?? 1500) + (hold_before_move_ms ?? 0) + (hold_before_release_ms ?? 0) + 10_000,
      );
      return runAction(
        'drag',
        requireTabId(args),
        {
          from_selector,
          from_x,
          from_y,
          to_selector,
          to_x,
          to_y,
          duration_ms,
          hold_before_move_ms,
          hold_before_release_ms,
        },
        deps,
        caller,
        timeoutMs,
      );
    }
    case 'browser.flow': {
      const { dry_run, detach, on_failure } = (args ?? {}) as {
        dry_run?: unknown;
        detach?: unknown;
        on_failure?: unknown;
      };
      // Refused before anything runs: a typo must not silently fall back to
      // the per-kind snapshot default.
      if (on_failure !== undefined && !isOnFailure(on_failure)) {
        throw new Error('browser.flow: on_failure must be one of "snapshot" | "none"');
      }
      // `name` without `steps` replays a saved flow of
      // the tab's app; `values` fills `<PLACEHOLDER>` tokens either way.
      const source = await resolveFlowSteps(args, deps);
      const steps = source.steps;
      // Strict `=== true` on both: anything else runs the flow FOR REAL,
      // in the foreground. A dry run that silently became a real run, or a
      // foreground run that silently detached, are the worst failures
      // these flags could have, so only the exact boolean opts in.
      const dryRun = dry_run === true;
      const detached = !dryRun && detach === true;
      // A DRY RUN is validated against the DETACHED ceiling regardless of
      // whether `detach` was passed. The alternative — which is what
      // shipped in v0.25.0 — makes an oversized flow impossible to project
      // at all: the rejection fires before anything is dispatched, so
      // "would this even start, and how many times?" becomes unanswerable
      // for exactly the flows where the answer matters most. A dry run
      // dispatches nothing, so there is no run to be too long; the
      // projection reports `requires_detach` and the caller learns which
      // mode it needs instead of being told to split a flow it could have
      // detached.
      const validated = validateFlowSteps(steps, {
        ...(dryRun || detached ? { maxBudgetMs: MAX_DETACHED_FLOW_TIMEOUT_MS } : {}),
        allowReadList: true,
      });
      if (!validated.ok) throw new Error(`browser.flow: ${validated.error}`);
      // A detached flow's record outlives the call
      // (the extension's manifest, cdp-direct's own model), and a read's
      // rows are page text, so it is refused here, for both transports,
      // before anything runs.
      if (detached && hasReadListStep(validated.steps)) {
        throw new Error(
          'browser.flow: a read_list step cannot run in a detached flow: its rows are page text, and a detached flow keeps its record after the call. Run the flow without detach, or read with browser.read once it finished.',
        );
      }
      const flowId = newFlowId();
      // budgetMs is the flow's truthful worst case and validateFlowSteps
      // already rejected anything above the applicable ceiling, so the
      // enforced timeout is never below the modeled need — only the shared
      // action floor can raise it. A dry run dispatches nothing and only
      // probes `while_found`, and a detached launch returns as soon as the
      // transport has registered the flow, so both get the plain action
      // floor instead of a budget modelling work the CALL will never wait
      // for.
      const flowTabId = requireTabId(args);
      const foreground = !dryRun && !detached;
      const flowTimeoutMs = foreground
        ? Math.max(ACTION_TIMEOUT_FLOOR_MS, validated.budgetMs)
        : ACTION_TIMEOUT_FLOOR_MS;
      const hide = passwordValuesHidden(deps);
      // The flow's steps run inside the transport, never
      // through `runAction`, so the claim is held for the flow's life and
      // its clock restarts from the last step. Bounded by the flow's own
      // maximum: the call's timeout in the foreground, the detached ceiling
      // otherwise. A detached flow's hold is released by its `flow-finished`
      // summary (`followFlowFinishedEvents`, wired in server.ts).
      if (!dryRun) {
        deps.tabClaims?.holdForFlow(
          flowTabId,
          caller.agent_id,
          flowId,
          detached ? MAX_DETACHED_FLOW_TIMEOUT_MS : flowTimeoutMs,
        );
      }
      let result: unknown;
      try {
        result = await runAction(
          'flow',
          flowTabId,
          {
            steps: validated.steps,
            flow_id: flowId,
            ...(dryRun ? { dry_run: true } : {}),
            ...(detached ? { detach: true } : {}),
            ...(on_failure === undefined ? {} : { on_failure }),
            // A RELATIVE duration, not a timestamp: the extension and the
            // server do not share a clock.
            ...(foreground ? { deadline_ms: flowTimeoutMs - FLOW_DEADLINE_MARGIN_MS } : {}),
            ...hideParam(hide),
            // The internal measurement carrier, asked for only by a server
            // that strips it and records it (`routeToolCall`, the
            // flow-finished intakes): an older transport ignores the flag,
            // and a newer one never sends the key unasked. A detached run's
            // carrier comes back on its flow-finished event.
            ...(!dryRun && deps.collectMeasure ? { measure: true } : {}),
          },
          deps,
          caller,
          flowTimeoutMs,
        );
      } catch (err) {
        deps.tabClaims?.releaseFlowHold(flowId);
        // The runner's own deadline normally answers first. This is the
        // backstop for a runner stuck INSIDE one step past the bridge
        // timeout: recover what the registry knows instead of losing it.
        if (!foreground || isCdpTabId(flowTabId) || !isBridgeFlowTimeout(err)) throw err;
        return recoverTimedOutFlow(flowTabId, flowId, err, deps);
      }
      if (foreground) deps.tabClaims?.releaseFlowHold(flowId);
      result = requireValuesHidden('browser.flow', result, hide);
      // A projection is only useful if it says which mode the flow needs —
      // see the dry-run comment above.
      const decorated = dryRun
        ? withExtras(result, {
            budget_ms: validated.budgetMs,
            requires_detach: validated.budgetMs > MAX_FLOW_TIMEOUT_MS,
          })
        : result;
      if (foreground) await rememberFlowRun(flowTabId, source, result, deps, caller);
      return withFlowId(decorated, flowId);
    }
    case 'browser.flow_status': {
      const tabId = requireTabId(args);
      const flowId = requireFlowId(args, 'browser.flow_status');
      // A read tool, same bucket as find/snapshot: no claim enforcement.
      // Observing what a flow did must never depend on owning the tab —
      // in multi-agent mode the agent that needs to see a runaway is
      // routinely not the one that started it.
      const status = await routeToolCall('flow_status', tabId, { flow_id: flowId }, deps);
      return withTabId(withFlowId(status, flowId), tabId);
    }
    case 'browser.flow_cancel': {
      const tabId = requireTabId(args);
      const flowId = requireFlowId(args, 'browser.flow_cancel');
      // Deliberately NOT behind `runAction`'s claim guard, for the same
      // reason `browser.dialog_respond` is not: this is a kill switch.
      // Making the ability to STOP a runaway loop conditional on holding
      // the tab claim would mean the one agent that can see the problem is
      // the one agent that cannot fix it.
      if (isCdpTabId(tabId)) {
        // In-process runner: one call both flips the flag and reads the
        // resulting state back.
        const status = await routeToolCall('flow_cancel', tabId, { flow_id: flowId }, deps);
        return withExtras(withTabId(withFlowId(status, flowId), tabId), { cancel_requested: true });
      }
      if (!deps.cancelFlow) {
        throw new Error('browser.flow_cancel: the extension bridge is not wired in this build.');
      }
      // The out-of-band `tool.cancel` frame overtakes the flow's own parked
      // `tool.request` on the same socket — that is the whole point of it
      // not being a request/response pair. Then read the state back: WS
      // ordering guarantees the extension processed the cancel first, so
      // the status below already reflects it (`cancelling: true` while the
      // runner walks to its next check, then a terminal state).
      deps.cancelFlow(tabId, flowId);
      const status = await routeToolCall('flow_status', tabId, { flow_id: flowId }, deps);
      return withExtras(withTabId(withFlowId(status, flowId), tabId), { cancel_requested: true });
    }
    case 'browser.evaluate': {
      const { expression, timeout_ms } = args as { expression: string; timeout_ms?: number };
      // `as` names the registry row (still `pending`);
      // a bad name is refused before anything runs.
      await requireValidAsName(args);
      return runAction(
        'evaluate',
        requireTabId(args),
        { expression },
        deps,
        caller,
        evaluateTimeoutMs(timeout_ms),
      );
    }
    case 'browser.events':
      return handleEvents(args, deps);
    case 'browser.activity':
      return handleActivity(args);
    case 'browser.wrap_up':
      return handleWrapUp(args, deps, caller);
    case 'browser.read':
      return handleRead(args, deps, caller);
    case 'browser.feedback':
      return handleFeedback(args, deps, caller);
    case 'browser.reset':
      return handleReset(deps);
    case 'browser.wait_for_tab': {
      const { opened_from, url_substring, timeout_ms } = (args ?? {}) as {
        opened_from?: string;
        url_substring?: string;
        timeout_ms?: number;
      };
      if (typeof opened_from !== 'string' || opened_from.length === 0) {
        throw new Error('browser.wait_for_tab: opened_from required');
      }
      // A cdp: opener has no extension to announce the tabs it opens: the
      // wait opens a browser-level watch for its own duration
      // (`cdp/opened-tabs.ts`), which adds the same `tab-created`
      // event to the log; the listener below reads both alike. Gate first,
      // so a disabled/ungranted setup gets the standard gate error.
      let watchCdp: ((onLost: (err: Error) => void) => Promise<() => void>) | null = null;
      if (isCdpTabId(opened_from)) {
        const gate = deps.cdpGate
          ? deps.cdpGate()
          : {
              ok: false as const,
              error: 'cdp-direct is not available in this build of browser-link.',
            };
        if (!gate.ok) throw new Error(gate.error);
        const watch = deps.watchCdpOpenedTabs;
        if (!watch) throw new Error('cdp-direct is not available in this build of browser-link.');
        const needle = typeof url_substring === 'string' ? url_substring.toLowerCase() : null;
        const waitStartedAt = Date.now();
        watchCdp = (onLost) =>
          watch(opened_from, {
            onLost,
            // The extension's replay window, measured on the opener's actions.
            openerActedRecently: () =>
              tabActedSince(opened_from, waitStartedAt - WAIT_FOR_TAB_REPLAY_WITHIN_MS),
            accepts: (url) => needle === null || url.toLowerCase().includes(needle),
          });
      }
      if (!deps.subscribeEvents) {
        return {
          matched: false,
          elapsed_ms: 0,
          reason: 'events-unavailable',
        };
      }
      const MAX_TIMEOUT_MS = 60_000;
      const requestedTimeout =
        typeof timeout_ms === 'number' && timeout_ms > 0 ? timeout_ms : 10_000;
      const timeoutMs = requestedTimeout < MAX_TIMEOUT_MS ? requestedTimeout : MAX_TIMEOUT_MS;
      const needle = typeof url_substring === 'string' ? url_substring.toLowerCase() : null;
      const startedAt = Date.now();
      // Push-based wait. The listener is registered FIRST (synchronously);
      // a `replayWithinMs` of 1500 covers the parallel-dispatch race where
      // the source event landed in the buffer milliseconds before this
      // handler was reached. Older events are not replayed — they belong
      // to a previous flow.
      const REPLAY_WITHIN_MS = WAIT_FOR_TAB_REPLAY_WITHIN_MS;
      const subscribe = deps.subscribeEvents;
      const tabClaims = deps.tabClaims;
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        let unsubscribe: () => void = () => {
          /* placeholder */
        };
        // The cdp: watch's stop, once it started; a watch that starts after
        // the wait settled is stopped as soon as it resolves (below).
        let stopWatch: () => void = () => {
          /* no watch, or not started yet */
        };
        const finish = (): boolean => {
          if (settled) return false;
          settled = true;
          unsubscribe();
          clearTimeout(timer);
          stopWatch();
          return true;
        };
        const settleWith = (payload: unknown): void => {
          if (finish()) resolve(payload);
        };
        const listener: BridgeEventListener = (e) => {
          if (settled) return;
          if (e.kind !== 'tab-created') return;
          if (e.data.opened_from !== opened_from) return;
          const eUrl = typeof e.data.url === 'string' ? e.data.url : '';
          if (needle !== null && !eUrl.toLowerCase().includes(needle)) return;
          const eTabId = typeof e.data.tab_id === 'string' ? e.data.tab_id : null;
          if (eTabId === null) return;
          // Match — auto-claim. The wait IS the explicit intent. If a race
          // lost us the claim, the caller still gets matched:true with a
          // conflict description so it can decide whether to retry or surface.
          let claimed = false;
          let claim_conflict: string | undefined;
          if (tabClaims) {
            const outcome = tabClaims.claim(eTabId, caller);
            if (outcome.ok) {
              claimed = true;
            } else {
              claim_conflict = `existing claim by ${outcome.existing.agent_id} (${outcome.existing.label ?? outcome.existing.binary})`;
            }
          } else {
            claimed = true;
          }
          if (watchCdp) deps.noteCdpTabReturned?.(eTabId);
          settleWith({
            matched: true,
            tab_id: eTabId,
            url: eUrl,
            elapsed_ms: Date.now() - startedAt,
            claimed,
            ...(claim_conflict !== undefined ? { claim_conflict } : {}),
          });
        };
        const timer = setTimeout(() => {
          settleWith({
            matched: false,
            elapsed_ms: Date.now() - startedAt,
            reason: 'timeout',
          });
        }, timeoutMs);
        unsubscribe = subscribe(listener, { replayWithinMs: REPLAY_WITHIN_MS });
        if (watchCdp) {
          watchCdp((err) => {
            if (finish()) reject(err);
          }).then(
            (stop) => {
              if (settled) stop();
              else stopWatch = stop;
            },
            (err: unknown) => {
              if (finish()) reject(err instanceof Error ? err : new Error(String(err)));
            },
          );
        }
      });
    }
    case 'browser.dialog_respond': {
      const { accept, prompt_text } = (args ?? {}) as {
        accept?: boolean;
        prompt_text?: string;
      };
      if (typeof accept !== 'boolean') {
        throw new Error('browser.dialog_respond: accept must be a boolean');
      }
      // dialog_respond is an action because it changes page state, but it
      // does NOT need the claim guard: the agent only knows there is a
      // dialog because it read browser.events, and unblocking a frozen
      // tab should not require holding the claim. Other agents may also
      // be observing — first responder wins.
      return routeToolCall('dialog_respond', requireTabId(args), { accept, prompt_text }, deps);
    }
    case 'browser.set_permission': {
      const { origin, name, state } = (args ?? {}) as {
        origin?: string;
        name?: string;
        state?: string;
      };
      if (typeof origin !== 'string' || origin.length === 0) {
        throw new Error('browser.set_permission: origin required');
      }
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error('browser.set_permission: name required');
      }
      if (state !== 'granted' && state !== 'denied' && state !== 'prompt') {
        throw new Error('browser.set_permission: state must be one of granted | denied | prompt');
      }
      return runAction('set_permission', requireTabId(args), { origin, name, state }, deps, caller);
    }
    case 'browser.download':
      return handleDownload(args, deps, caller);
    case 'browser.wait_for': {
      const { selector, ref, expression, network_url, condition, timeout_ms, poll_interval_ms } =
        (args ?? {}) as {
          selector?: string;
          ref?: string;
          expression?: string;
          network_url?: string;
          condition?: string;
          timeout_ms?: number;
          poll_interval_ms?: number;
        };
      const modes = [selector, expression, network_url, ref].filter((v) => v !== undefined);
      if (modes.length !== 1) {
        throw new Error(
          'browser.wait_for: provide exactly one of selector, expression, network_url, ref',
        );
      }
      requireValidRef('browser.wait_for', ref);
      if ((selector !== undefined || ref !== undefined) && condition !== undefined) {
        const ok = ['visible', 'hidden', 'attached', 'detached'].includes(condition);
        if (!ok) {
          throw new Error(
            'browser.wait_for: condition must be one of visible | hidden | attached | detached',
          );
        }
      }
      // wait_for is a read tool: no claim enforcement. Per-request timeout
      // has to cover the worst case the caller asked for, plus a small
      // overhead for the final round-trip when the condition fires.
      const requestTimeoutMs = Math.max(15_000, (timeout_ms ?? 5000) + 5_000);
      return routeToolCall(
        'wait_for',
        requireTabId(args),
        {
          selector,
          ...refArg(ref),
          expression,
          network_url,
          condition,
          timeout_ms,
          poll_interval_ms,
        },
        deps,
        requestTimeoutMs,
      );
    }
    default: {
      // The earlier `isBrowserTool(name)` check makes this branch unreachable
      // for any value within `BrowserToolName`. The exhaustive cast surfaces a
      // compile error if a future tool name is added to the union but missed
      // here.
      const _exhaustive: never = toolName;
      throw new Error(`Unhandled browser tool: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Public entry point: dispatch a browser tool and record it to the activity
 * trail.
 *
 * Deliberately a DECORATOR around `dispatchBrowserTool` rather than a hook
 * threaded through its arms. The switch has thirty-odd cases and exists to do
 * exactly one thing — route a name to a handler. Recording is a second
 * concern with a different lifetime, and thirty call sites of the same
 * bookkeeping is thirty chances to forget one. Wrapping means a tool added
 * tomorrow is recorded on the day it is added, by nobody's effort.
 *
 * Three properties this shape guarantees, none of which a per-arm hook would:
 *
 *   - A THROWN call is recorded too, with `outcome: 'error'`. The failures are
 *     the rows you want most when reconstructing what an agent did.
 *   - Recording never changes what the caller sees. The result is returned and
 *     the error rethrown, untouched.
 *   - Recording can never break a call. `recordActivity` is documented as
 *     non-throwing, and the `catch` here holds that line even if a future sink
 *     forgets to.
 */
export async function handleBrowserTool(
  name: string,
  args: unknown,
  deps: BrowserToolDeps,
  caller: AgentCaller,
): Promise<unknown> {
  // One cdp discovery shared by every tab lookup of this call.
  deps = withCallTabMemo(deps, name);
  // No sink wired (unit tests, builds without a data dir) — straight through,
  // zero overhead, no timing call.
  if (!deps.recordActivity && !deps.recordOutcome) {
    return dispatchBrowserTool(name, args, deps, caller);
  }

  // The measurement carrier `routeToolCall` lifts off this call's transport
  // result, kept for the trail.
  let measure: MeasureCarrier | undefined;
  if (deps.recordActivity && deps.recordFlowSteps) {
    deps = {
      ...deps,
      collectMeasure: (carrier) => {
        measure = carrier;
      },
    };
  }

  const startedAt = Date.now();
  let result: unknown;
  try {
    result = await dispatchBrowserTool(name, args, deps, caller);
  } catch (error) {
    await observe(deps, name, args, caller, startedAt, {
      result: undefined,
      error,
      measure,
    });
    throw error;
  }
  await observe(deps, name, args, caller, startedAt, {
    result,
    error: undefined,
    measure,
  });
  return result;
}

/** Hand one settled call to both observers: the trail and the map learner.
 * The tab is resolved once, AFTER the call, so a `navigate` row shows where
 * it landed. `startedAt` is the call's real start (the episode tracker
 * measures between starts); the duration ends here. Never throws. */
async function observe(
  deps: BrowserToolDeps,
  name: string,
  args: unknown,
  caller: AgentCaller,
  startedAt: number,
  settled: { result: unknown; error: unknown; measure?: MeasureCarrier },
): Promise<void> {
  const endedAt = Date.now();
  let tab: TabSnapshot | undefined;
  try {
    const tabId = extractTabIdArg(args);
    tab = tabId === null ? undefined : await findTab(deps, tabId);
  } catch {
    tab = undefined;
  }
  if (deps.recordActivity) {
    writeTrail(deps, name, args, caller, { startedAt, endedAt }, settled, tab);
  }
  if (deps.recordOutcome && !(settled.error instanceof RefusedBeforeRun)) {
    try {
      deps.recordOutcome({
        tool: name,
        args,
        result: settled.result,
        error: settled.error,
        url: tab?.url ?? null,
        title: tab?.title ?? null,
        ...(tab?.build !== undefined ? { build: tab.build } : {}),
        ...(tab?.view_sig !== undefined ? { viewSig: tab.view_sig } : {}),
      });
    } catch (err) {
      // Learning must never break the call it learns from.
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[browser-link] map learning failed for ${name}: ${message}`);
    }
  }
}

/** What the episode tracker needs of one settled call: who, when it started
 * and ended, whether it was a decision-carrying wrap_up that succeeded, and
 * the `task` argument of a successful claim_tab, the only source of a task. */
function episodeCall(
  name: string,
  args: unknown,
  caller: AgentCaller,
  error: unknown,
  startedAt: number,
  endedAt: number,
): EpisodeCall {
  const call: EpisodeCall = {
    agentId: caller.agent_id,
    pid: caller.pid,
    binary: caller.binary,
    startedAt,
    endedAt,
  };
  if (error !== undefined) return call;
  if (name === 'browser.wrap_up' && carriesDecisions(args)) call.endsEpisode = true;
  if (name === 'browser.claim_tab') {
    const task = (args as { task?: unknown } | null | undefined)?.task;
    if (isEpisodeTask(task)) call.task = task;
  }
  return call;
}

function extractTabIdArg(args: unknown): string | null {
  if (typeof args !== 'object' || args === null) return null;
  const value = (args as { tab_id?: unknown }).tab_id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Assemble the row, resolve the tab's URL/title from the live tab table, and
 * hand it to the sink. Swallows everything: see the contract above. */
function writeTrail(
  deps: BrowserToolDeps,
  name: string,
  args: unknown,
  caller: AgentCaller,
  { startedAt, endedAt }: { startedAt: number; endedAt: number },
  { result, error, measure }: { result: unknown; error: unknown; measure?: MeasureCarrier },
  tab: TabSnapshot | undefined,
): void {
  try {
    const built = buildActivityRow(args, {
      tool: name,
      caller,
      durationMs: endedAt - startedAt,
      // `undefined` is the success signal buildRow expects; a caught `undefined`
      // throw (legal in JS, vanishingly rare) would otherwise read as success.
      ...(error === undefined ? { result } : { error: error ?? new Error('unknown error') }),
      agentId: caller.agent_id,
      recordPayloads: deps.recordActivityPayloads !== false,
      hideSensitive: deps.hideSensitiveActivity !== false,
      // The tab's URL and title are the two columns that make a row readable
      // a week later, and only the dispatcher can see the tab table. Passed
      // in, not set afterwards, so the hide-sensitive rule covers them too.
      ...(tab ? { page: { url: tab.url, title: tab.title } } : {}),
    });
    // A text find's resolution record goes on its own row; `record` writes
    // it to the CLI-only columns.
    const withResolution =
      measure?.resolution !== undefined && name === 'browser.find'
        ? { ...built, resolution: measure.resolution }
        : built;
    // The call as the episode tracker reads it; `record` stamps the row's episode from it.
    // A successful wrap_up's structure (map learning loop design, step 0):
    // the step and its counts, read from the result, never its items.
    const wrapUp =
      name === 'browser.wrap_up' && error === undefined ? wrapUpTrailOf(result) : undefined;
    const row = {
      ...withResolution,
      ...(wrapUp !== undefined ? { wrapUp } : {}),
      episode: episodeCall(name, args, caller, error, startedAt, endedAt),
    };
    deps.recordActivity?.(row);
    // A foreground flow's step records, after its row (where `steps_dropped`
    // goes), keyed by the flow id the row carries.
    if (measure !== undefined && name === 'browser.flow' && row.flowId) {
      deps.recordFlowSteps?.(row.flowId, measure);
    }
  } catch {
    // Observation must never break the observed. A row we failed to build is
    // a row we do not write.
  }
}
