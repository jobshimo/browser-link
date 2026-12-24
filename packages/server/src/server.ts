import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeDb } from './map/db.js';
import { getActionHint, getKnowledge, getMapHints } from './map/queries.js';
import { learnFromDispatch } from './map/learning.js';
import { record } from './activity/queries.js';
import { recordFlowSteps } from './activity/flow-steps.js';
import { EpisodeTracker } from './activity/episodes.js';
import { addFlowFinished, type FlowMeasureSink } from './bridge/flow-finished.js';
import { type BrowserToolDeps, type TabSnapshot } from './tools/browser-dispatch.js';
import { buildServerInstructions, buildStartInstructions } from './tools/server-instructions.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ConfigUnreadableError,
  activityHidesSensitive,
  hidesPasswordValues,
  loadConfig,
  readConfig,
  unreadableConfigMessage,
  type BrowserLinkConfig,
  type UnreadableConfig,
} from './config.js';
import { BROWSER_TOOL_DEFINITIONS } from './tools/browser-definitions.js';
import { MAP_TOOL_DEFINITIONS } from './map/tools.js';
import { listedTools } from './tools/list-definitions.js';
import { toolError } from './tools/responses.js';
import { VERSION } from './version.js';
import { resolveDownloadsDir, writeDownloadFile } from './downloads.js';
import { getDataDir } from './map/paths.js';
import { handleToolCall, handleToolsList, type DispatchDeps } from './bridge/dispatch.js';
import { IpcServer } from './bridge/server.js';
import { runProxy } from './bridge/proxy.js';
import { BridgeEventLog, isExtensionEventKind } from './bridge/events.js';
import {
  TabClaimRegistry,
  followFlowFinishedEvents,
  type AgentCaller,
} from './tools/tab-claims.js';
import { checkCdpDirectGate } from './cdp/gate.js';
import { listCdpTargets } from './cdp/targets.js';
import { callCdpTool, setCdpBridgeEventSink, withCdpFootprint } from './cdp/transport.js';
import { setCdpFlowEventSink } from './cdp/detached-flows.js';
import { markOpenedTabReturned, setCdpTabCreatedSink, watchOpenedTabs } from './cdp/opened-tabs.js';
import { inspectPortHolder } from './lifecycle/port-holder.js';
import {
  probeVersion,
  retryBind,
  runElection,
  type ElectionDeps,
  shutdownOnSignal,
  stepDownProcess,
} from './lifecycle/election.js';
import { readProcessStartTime } from './lifecycle/processes.js';
import { createRepairController } from './lifecycle/repair.js';
import { INSTALLED_CLI_PATH, readInstalledCodeMtime } from './lifecycle/version-endpoint.js';
import {
  WS_HOST,
  WS_PORT,
  isAddrInUse,
  pushSettingsToAllTabs,
  sendToolCancel,
  sendToolRequest,
  startWsBridge,
  type PendingRequest,
  type TabSession,
} from './bridge/ws-bridge.js';
import { createPrimaryAdminHandlers } from './admin/primary.js';

export { WS_HOST, WS_PORT };

const DEFAULT_TIMEOUT_MS = 15_000;

function log(msg: string): void {
  console.error(`[browser-link] ${msg}`);
}

function buildCallBrowserTool(
  tabs: Map<string, TabSession>,
  pendingRequests: Map<string, PendingRequest>,
): BrowserToolDeps['callBrowserTool'] {
  return (tabId, tool, params, timeoutMs = DEFAULT_TIMEOUT_MS) =>
    sendToolRequest(tabs, pendingRequests, tabId, randomUUID(), tool, params, timeoutMs);
}

function buildListTabs(tabs: Map<string, TabSession>): () => TabSnapshot[] {
  return () =>
    Array.from(tabs.values()).map((t) => ({
      tab_id: t.tabId,
      url: t.url,
      title: t.title,
      ...(t.extensionVersion !== undefined ? { extension_version: t.extensionVersion } : {}),
      ...(t.build !== undefined ? { build: t.build } : {}),
      ...(t.viewSig !== undefined ? { view_sig: t.viewSig } : {}),
    }));
}

/**
 * Entry point used by the MCP client over stdio. Decides whether THIS
 * process becomes the primary (binds BRIDGE_PORT, runs the WS bridge + MCP
 * server + optional IPC server) or — when multi-agent mode is enabled
 * and another primary is already running — becomes a thin proxy that
 * forwards MCP stdio frames to the primary over IPC.
 */
export async function runServer(overrides: Partial<RunServerDeps> = {}): Promise<void> {
  const deps: RunServerDeps = {
    serveConfigRefusal: (problem) => serveConfigRefusal(problem),
    start: startWithConfig,
    ...overrides,
  };
  // An unreadable config.json holds no settings this process could honour
  // (deny list, extension ids, strict mode, multi-agent): it binds nothing
  // and only answers the MCP client, so the agent reads why.
  const read = readConfig();
  if (read.state === 'unreadable') {
    await deps.serveConfigRefusal(read);
    return;
  }
  await deps.start(read.config);
}

/** What `runServer` does once config.json is read; injectable so tests
 * never bind this machine's ports. */
export interface RunServerDeps {
  /** Serve the refusal while config.json is unreadable (`serveConfigRefusal`). */
  serveConfigRefusal: (problem: UnreadableConfig) => Promise<unknown>;
  /** Bind, elect or proxy with the effective config. */
  start: (cfg: BrowserLinkConfig) => Promise<void>;
}

/** Shown on every tool call of a refusing server once config.json parses
 * again: this process decided at start, so only a restart reads it. */
export const CONFIG_READABLE_AGAIN_MESSAGE =
  'browser-link started while its config file could not be read, and that file can be read again now. Restart your MCP client so browser-link starts with it.';

/** The same, when the file has since been deleted: a restart starts with the
 * default settings, so it must not say the file can be read. */
export const CONFIG_MISSING_NOW_MESSAGE =
  'browser-link started while its config file could not be read, and that file is gone now. Restart your MCP client so browser-link starts with the default settings.';

/** Every tool, unfiltered: while config.json is unreadable the deny list is
 * unknown, and every call is refused anyway. Listing them lets the agent
 * call one and read the refusal. */
function allToolsList(): { tools: { name: string }[] } {
  return { tools: listedTools([...BROWSER_TOOL_DEFINITIONS, ...MAP_TOOL_DEFINITIONS]) };
}

/** The tool result for a call while config.json is unreadable, logged; null
 * when the file can be read (missing or valid), and the call goes on. */
export function configRefusalFor(toolName: string, logLine: (msg: string) => void = log) {
  const read = readConfig();
  if (read.state !== 'unreadable') return null;
  const message = unreadableConfigMessage(read);
  logLine(`Refused ${toolName}: ${message}`);
  return toolError(message);
}

/**
 * The MCP server of a process started while config.json is unreadable. It
 * binds no port (no browser connection, no IPC, no election), lists every
 * tool and refuses every call with the message; its instructions are the
 * message too. Stays up until the MCP client closes it.
 */
export async function serveConfigRefusal(
  problem: UnreadableConfig,
  transport: Transport = new StdioServerTransport(),
  logLine: (msg: string) => void = log,
): Promise<McpServer> {
  const message = unreadableConfigMessage(problem);
  logLine(message);
  const mcpServer = createMcpServer(message);
  mcpServer.server.setRequestHandler(ListToolsRequestSchema, () =>
    Promise.resolve(allToolsList() as never),
  );
  mcpServer.server.setRequestHandler(CallToolRequestSchema, (req) =>
    Promise.resolve(
      (configRefusalFor(req.params.name, logLine) ??
        toolError(
          readConfig().state === 'missing'
            ? CONFIG_MISSING_NOW_MESSAGE
            : CONFIG_READABLE_AGAIN_MESSAGE,
        )) as never,
    ),
  );
  await mcpServer.connect(transport);
  return mcpServer;
}

function startWithConfig(cfg: BrowserLinkConfig): Promise<void> {
  // The bridge stays alive when the MCP client closes its stdio. The
  // connected Chrome tabs keep talking to the WS bridge until the user
  // explicitly disconnects them from the extension popup, or the WS
  // hits its inactivity TTL on the client side. If a zombie ever holds
  // BRIDGE_PORT after a crash, `startServer` falls back to proxy mode (when
  // multi-agent is on) or surfaces a clean EADDRINUSE error pointing
  // the user at `browser-link stop`.
  return startServer({
    bind: () => runPrimary(cfg),
    runProxy: runProxyMode,
    multiAgent: cfg.multiAgent === true,
    election: {
      localVersion: VERSION,
      probe: () => probeVersion(WS_PORT),
      // The OS-verified holder of the port: the take-over kills only it, and
      // only when it is a browser-link server.
      inspectHolder: () => Promise.resolve(inspectPortHolder(WS_PORT)),
      processStartTime: (pid) => readProcessStartTime(pid),
      installedCodeMtime: () => readInstalledCodeMtime(),
      stepDown: (pid) => stepDownProcess(pid),
    },
    log,
  });
}

/** The effects `startServer` orchestrates, injected so the bind → election
 * → step-down → rebind → proxy path is testable without sockets or kills.
 * `runServer` wires the real ones. */
export interface StartServerDeps {
  /** Become the primary (`runPrimary`); rejects with `AddrInUseError` while
   * the bridge port is taken. */
  bind: () => Promise<void>;
  /** Connect to the running primary as a proxy (`runProxyMode`). */
  runProxy: () => Promise<void>;
  multiAgent: boolean;
  election: ElectionDeps;
  log: (msg: string) => void;
  /** The retry loops' delay; real timers when omitted. */
  sleep?: (ms: number) => Promise<void>;
}

/** Bind, or elect a primary when the port is taken, or degrade to a proxy
 * (multi-agent on), or fail with the port-in-use error. */
export async function startServer(deps: StartServerDeps): Promise<void> {
  try {
    await deps.bind();
  } catch (err) {
    if (!isAddrInUse(err)) throw err;
    // Version-aware election (lifecycle/election.ts): a newer process
    // displaces an older primary; otherwise fall through to the existing
    // proxy / error path.
    if (await electPrimary(deps)) return;
    if (deps.multiAgent) {
      // Another primary is already running — degrade to proxy mode so this
      // MCP client can still reach the bridge.
      await deps.runProxy();
      return;
    }
    throw new Error(
      `browser-link: port ${WS_HOST}:${WS_PORT} is already in use by another browser-link instance.\n` +
        `\n` +
        `Enable multi-agent mode if you want multiple MCP clients (Claude + Copilot + OpenCode) to share one bridge:\n` +
        `  • From a terminal: \`browser-link multi-agent enable\`\n` +
        `  • Or open the setup menu: \`browser-link\` → Multi-agent\n` +
        `\n` +
        `Then restart your MCP client. With multi-agent on, this process would have become a proxy instead of erroring.`,
      { cause: err },
    );
  }
}

/** Hand-off race: a repair or take-over predecessor may be exiting right
 * now. Retry the bind briefly before asking who holds the port. */
const HANDOFF_ATTEMPTS = 5;
const HANDOFF_DELAY_MS = 100;
/** After a take-over step-down, or while a repairing primary hands the port
 * over (`await-handoff`): 200 ms × up to 25 (5 s). */
const TAKEOVER_ATTEMPTS = 25;
const TAKEOVER_DELAY_MS = 200;

/**
 * The port is taken. Returns true when this process ended up as the primary
 * (the holder left during the hand-off window, or it was older and stepped
 * down), false when it must defer.
 */
async function electPrimary(deps: StartServerDeps): Promise<boolean> {
  const { bind, log, sleep } = deps;
  const version = deps.election.localVersion;
  try {
    await retryBind(bind, {
      attempts: HANDOFF_ATTEMPTS,
      delayMs: HANDOFF_DELAY_MS,
      isRetryable: isAddrInUse,
      sleep,
    });
    return true;
  } catch (err) {
    if (!isAddrInUse(err)) throw err;
  }
  const outcome = await runElection(deps.election);
  log(`Primary election: ${outcome.decision} (${outcome.reason}).`);
  if (outcome.decision === 'defer') return false;
  try {
    await retryBind(bind, {
      attempts: TAKEOVER_ATTEMPTS,
      delayMs: TAKEOVER_DELAY_MS,
      isRetryable: isAddrInUse,
      sleep,
    });
    log(
      outcome.decision === 'take-over'
        ? `Took over from PID ${outcome.pid ?? '?'} (running ${version}).`
        : `Repair hand-off from PID ${outcome.pid ?? '?'} complete (running ${version}).`,
    );
    return true;
  } catch (err) {
    if (!isAddrInUse(err)) throw err;
    log(`${outcome.decision}: the port did not free up in time; deferring.`);
    return false;
  }
}

/**
 * Agent sessions using this primary, as `/version` reports them: its own MCP
 * client (only while it is really connected) plus the proxies the IPC server
 * counts (authenticated ones only; `null` when multi-agent is off).
 */
export function agentSessionCount(
  ownClient: boolean,
  ipc: { sessionCount(): number } | null,
): number {
  return (ownClient ? 1 : 0) + (ipc ? ipc.sessionCount() : 0);
}

async function runPrimary(cfg: BrowserLinkConfig): Promise<void> {
  // Whether this primary's own MCP client is there: it has completed the
  // MCP handshake and its stdin has not ended. A primary started without a
  // client (or one left serving after its client went away) reports none.
  let ownClient = false;
  let reportSessions: () => number | undefined = () => undefined;
  const tabs = new Map<string, TabSession>();
  const pendingRequests = new Map<string, PendingRequest>();
  const events = new BridgeEventLog();
  // Where a detached flow's measurement carrier goes once a flow-finished
  // intake lifts it: the activity
  // trail, only when it is on. The intakes remove the carrier either way.
  const flowMeasureSink: FlowMeasureSink | undefined =
    cfg.activityEnabled !== false
      ? (flowId, carrier) => {
          recordFlowSteps(flowId, carrier);
        }
      : undefined;
  // First event of every primary: who am I and when did I start. The agent
  // sees this when calling browser.events after a "Tab not connected".
  events.add('primary-elected', {
    pid: process.pid,
    multiAgent: cfg.multiAgent === true,
  });

  // Popup "Repair connection" (lifecycle/repair.ts): restart on the
  // installed code. Wired here because only the primary owns the sockets,
  // the IPC server and the process.
  const repair = createRepairController({
    execPath: process.execPath,
    cliPath: INSTALLED_CLI_PATH,
    spawn: (command, args, options) => spawn(command, args, options),
    terminateSockets: () => {
      for (const client of wss.clients) client.terminate();
    },
    stopIpc: () => (ipcServer ? ipcServer.stop() : Promise.resolve()),
    exit: (code) => {
      closeDb();
      process.exit(code);
    },
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  });

  // Bind the WS bridge first. AddrInUseError propagates up to runServer()
  // so the caller can decide between proxy mode and a clear error.
  const wss = await startWsBridge(tabs, pendingRequests, events, {
    ...(flowMeasureSink === undefined ? {} : { onFlowMeasure: flowMeasureSink }),
    onRepair: () => repair.start(),
    isRepairing: () => repair.inProgress,
    getSessionCount: () => reportSessions(),
    // Admin panel (popup): describe/act on this primary's settings through
    // the same helpers the console uses. Doctor runs only on its button.
    admin: createPrimaryAdminHandlers({
      version: VERSION,
      tabsConnected: () => tabs.size,
      connectedExtensionVersion: () => {
        for (const session of tabs.values()) {
          if (session.extensionVersion !== undefined) return session.extensionVersion;
        }
        return null;
      },
    }),
  });

  // Cooperative tab ownership across MCP clients. Claim events are mirrored
  // into the bridge event log so `browser.events` doubles as an audit trail.
  const tabClaims = new TabClaimRegistry({
    onEvent: (e) => {
      switch (e.kind) {
        case 'tab-claimed':
          events.add('tab-claimed', {
            tab_id: e.tab_id,
            agent_id: e.agent_id,
            pid: e.pid,
            binary: e.binary,
            label: e.label,
            ttl_ms: e.ttl_ms,
            auto: e.auto,
          });
          return;
        case 'tab-released':
          events.add('tab-released', {
            tab_id: e.tab_id,
            agent_id: e.agent_id,
            reason: e.reason,
          });
          return;
        case 'tab-claim-rejected':
          events.add('tab-claim-rejected', {
            tab_id: e.tab_id,
            requester_agent_id: e.requester_agent_id,
            existing_agent_id: e.existing_agent_id,
          });
          return;
      }
    },
  });

  // Sweep stale claims once a minute. Inactivity-based TTL — claims of agents
  // that crashed or went silent without disconnecting their IPC eventually
  // free up the tabs for someone else.
  const pruneTimer = setInterval(() => tabClaims.pruneStale(), 60_000);
  pruneTimer.unref();

  // A detached flow on a cdp: tab has no extension to push a
  // `bridge.event` frame, so its one-per-flow summary is added here
  // directly. Same event kind, same payload shape, same "exactly one per
  // flow, never one per iteration" rule as the extension path.
  // The same intake as the extension's: the measurement carrier is lifted
  // off before the event reaches the log.
  setCdpFlowEventSink((data) => {
    addFlowFinished(events, data, flowMeasureSink);
  });
  // The dialog-opening / dialog-closed events of a cdp: tab,
  // added the same way: only the kinds an extension may push.
  setCdpBridgeEventSink((kind, data) => {
    if (isExtensionEventKind(kind)) events.add(kind, data);
  });
  // The tab-created of a page a cdp: tab opened: raised for a
  // target cdp-direct never dialed, so its sink is keyed by the new cdp: id
  // rather than bound to a connection. Same payload as the extension's once
  // the bridge adds `tab_id`.
  setCdpTabCreatedSink((tabId, data) => {
    events.add('tab-created', { ...data, tab_id: tabId });
  });

  // A detached flow holds its agent's claim until its
  // `flow-finished` summary arrives (from either transport), or until its
  // own 30-minute ceiling.
  followFlowFinishedEvents(tabClaims, (fn) => events.subscribe(fn));

  // Read once at wiring time, not per call: a trail that switched itself on
  // and off mid-session would have gaps nothing explains. Both default ON —
  // only an explicit `false` disables. Taken from the config this primary
  // started with (read by `runServer`), never from a later read that could
  // find the file unreadable and fall back to the defaults.
  const activityEnabled = cfg.activityEnabled !== false;
  const recordActivityPayloads = cfg.activityRecordPayloads !== false;
  // See `activityHidesSensitive` and its default in config.ts.
  const hideSensitiveActivity = activityHidesSensitive(cfg);
  // Episodes: one tracker per
  // primary, so a restart starts with an empty cache. It reads the agents'
  // flow holds so a running flow is never an idle gap.
  const episodes = new EpisodeTracker({
    flowActivity: (agentId, now) => tabClaims.flowActivity(agentId, now),
  });

  const deps: BrowserToolDeps = {
    listTabs: buildListTabs(tabs),
    callBrowserTool: buildCallBrowserTool(tabs, pendingRequests),
    cancelFlow: (tabId, flowId, reason) => {
      sendToolCancel(tabs, tabId, flowId, reason);
    },
    recentEvents: (opts) => events.recent(opts),
    subscribeEvents: (fn, options) => events.subscribe(fn, options),
    tabClaims,
    // list_tabs is on the hot path of nearly every agent turn — a map DB
    // problem (locked file, corrupt schema) must never take tab listing
    // down with it. Degrade to "no hints" rather than letting the error
    // propagate.
    getMapHints: (origins) => {
      try {
        return getMapHints(origins);
      } catch {
        return new Map();
      }
    },
    // The start pack (list_tabs, navigate) and action hints (click, type,
    // press, find) read the same map DB on hot paths: same rule as the hint
    // above, a map problem means no field, never a failed tool call.
    getKnowledge: (input) => {
      try {
        return getKnowledge(input);
      } catch {
        return null;
      }
    },
    getActionHint: (input) => {
      try {
        return getActionHint(input);
      } catch {
        return null;
      }
    },
    // Activity trail. Wired only when enabled, so a disabled config means the
    // dispatcher takes its zero-overhead path (no timing call, no row build)
    // rather than building rows it then drops on the floor.
    //
    // `record` already swallows its own failures; the guard here is about the
    // config read, which happens once at wiring time and must not be able to
    // stop a server from starting.
    ...(activityEnabled
      ? {
          recordActivity: (row) => {
            record(row, undefined, episodes);
          },
          recordFlowSteps: (flowId, carrier) => {
            recordFlowSteps(flowId, carrier);
          },
          recordActivityPayloads,
          hideSensitiveActivity,
        }
      : {}),
    // Read on every snapshot, find and flow so a change
    // from the console or the extension applies to the next call. A config
    // that cannot be read throws, and the call is refused, like the tool
    // deny list: it never falls back to showing values the user hid.
    hidePasswordValues: () => hidesPasswordValues(loadConfig()),
    // Map learning (see map/learning.ts). Wired unconditionally and
    // independent of the activity toggle: the learner reads its own
    // `map-learning` switch per call, so `browser-link config set
    // map-learning off` applies without a restart. The dispatcher already
    // catches a throw; it never reaches the tool.
    recordOutcome: (ctx) => {
      learnFromDispatch(ctx);
    },
    // cdp-direct wiring — see cdp/gate.ts, cdp/targets.ts, cdp/transport.ts.
    // Each call re-checks the live enabled+grant gate itself; there is no
    // caching here that could let a disabled/revoked setting linger.
    listCdpTabs: async () => withCdpFootprint(await listCdpTargets()),
    callCdpTool,
    cdpGate: () => checkCdpDirectGate(),
    watchCdpOpenedTabs: (openerTabId, options) => watchOpenedTabs(openerTabId, options),
    noteCdpTabReturned: (tabId) => {
      markOpenedTabReturned(tabId);
    },
    // browser.download writes here. The directory is re-read per download so
    // `browser-link config set downloads.dir` applies without a restart.
    saveDownload: (filename, data) =>
      writeDownloadFile(resolveDownloadsDir(loadConfig(), getDataDir()), filename, data),
    emitEvent: (kind, data) => {
      events.add(kind, data);
    },
    resetBridge: () => {
      // Close every WS to the extension first so the client side flips to
      // "Not connected" before we drop the local state. Best-effort: a tab
      // whose socket already died just no-ops.
      const droppedTabs = tabs.size;
      for (const session of tabs.values()) {
        try {
          session.ws.close();
        } catch {
          /* socket already gone */
        }
      }
      tabs.clear();
      // Reject every pending tool request so the caller does not hang.
      for (const pending of pendingRequests.values()) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('browser.reset: bridge state was wiped'));
      }
      pendingRequests.clear();
      const releasedClaims = tabClaims.releaseAll().length;
      const clearedEvents = events.clear();
      // First event of the fresh state — keeps `browser.events` honest.
      events.add('primary-elected', {
        pid: process.pid,
        multiAgent: cfg.multiAgent === true,
        reason: 'reset',
      });
      log(
        `browser.reset: dropped ${droppedTabs} tab(s), released ${releasedClaims} claim(s), cleared ${clearedEvents} event(s).`,
      );
      return {
        dropped_tabs: droppedTabs,
        released_claims: releasedClaims,
        cleared_events: clearedEvents,
      };
    },
  };

  // The primary's own MCP client (Claude/Copilot/OpenCode connecting via stdio
  // directly to THIS process) always uses this caller identity. Proxies that
  // arrive over IPC get their own per-session AgentCaller (see bridge/server.ts).
  const PRIMARY_CALLER: AgentCaller = {
    agent_id: 'primary',
    pid: process.pid,
    binary: 'node',
    label: 'primary',
  };

  // Live deny-list lookup: re-reads config.json on every tools/list and
  // tools/call so changes from the CLI/UI take effect immediately, without
  // restarting the MCP client. The file is small and the read is bounded
  // (one JSON.parse per call); this matches the human-scale frequency of
  // MCP tool invocations.
  const initialDisabled = cfg.disabledTools ?? [];
  if (initialDisabled.length > 0) {
    log(
      `Tool filter active at boot — ${initialDisabled.length} disabled: ${initialDisabled.join(', ')} (live; reflects config.json on every call).`,
    );
  }

  // Keep the agent-instructions blocks current on boot: every client whose
  // block exists but is older than this server (`installed-outdated`) is
  // refreshed in place through its installer — the same atomic, home-guarded
  // write `browser-link instructions install` does — unless the user set
  // `instructionsAutoRefresh: false`. A client without a block, or with a
  // corrupt file, is never touched. Best effort: a per-installer failure is
  // logged and reported to the agent, never aborts the server start.
  // The outcome feeds the instructions the agent receives: when a block was
  // refreshed or is still outdated, the connect-time text starts with a
  // one-line notice. Both transports share this start-time text.
  let serverInstructions: string;
  try {
    const start = buildStartInstructions(undefined, {
      autoRefresh: cfg.instructionsAutoRefresh !== false,
      disabledTools: initialDisabled,
    });
    serverInstructions = start.text;
    for (const r of start.refreshed) {
      log(
        `Agent instructions refreshed for ${r.displayName} (now v${VERSION}); restart the client to load it.`,
      );
    }
    for (const f of start.failed) {
      log(`Agent instructions refresh FAILED for ${f.displayName}: ${f.message}`);
    }
    const outdated = start.statuses.filter((s) => s.state.kind === 'installed-outdated');
    if (outdated.length > 0) {
      const names = outdated.map((s) => s.displayName).join(', ');
      log(
        `Agent instructions OUTDATED for ${outdated.length} client(s) — ${names}. Run \`browser-link instructions install\` to refresh the global .md blocks.`,
      );
    }
  } catch (err) {
    log(
      `Skipping agent-instructions freshness check: ${err instanceof Error ? err.message : String(err)}`,
    );
    serverInstructions = buildServerInstructions({ disabledTools: initialDisabled });
  }

  const dispatchDeps: DispatchDeps = {
    browserTools: deps,
    // Throws while config.json is unreadable, so no call runs against an
    // unknown deny list. The stdio handlers below refuse before reaching it;
    // the IPC server (proxies) answers the throw as a JSON-RPC error that
    // carries the same message, logged here.
    disabledTools: () => {
      try {
        return loadConfig().disabledTools ?? [];
      } catch (err) {
        if (err instanceof ConfigUnreadableError) log(`Refused a proxied request: ${err.message}`);
        throw err;
      }
    },
  };

  // We use `McpServer` (the non-deprecated high-level class) but reach
  // through `.server` for `setRequestHandler` — the SDK docs explicitly
  // expose the underlying Server for "advanced usage like sending
  // notifications or setting custom request handlers", which is exactly
  // what we need: one dispatcher for tools/list and tools/call instead
  // of per-tool callbacks.
  const mcpServer = createMcpServer(serverInstructions);

  // The SDK's request-handler return types include task/streaming variants we
  // never produce. Cast keeps the shared dispatch module SDK-agnostic.
  // While config.json is unreadable: every tool is listed (the deny list is
  // unknown) and every call answers the refusal, as a tool result the agent
  // reads. Both re-read the file, so fixing it applies on the next call.
  mcpServer.server.setRequestHandler(ListToolsRequestSchema, () =>
    Promise.resolve(
      (readConfig().state === 'unreadable'
        ? allToolsList()
        : handleToolsList(dispatchDeps)) as never,
    ),
  );
  mcpServer.server.setRequestHandler(
    CallToolRequestSchema,
    async (req) =>
      (configRefusalFor(req.params.name) ??
        (await handleToolCall(
          { name: req.params.name, arguments: req.params.arguments, caller: PRIMARY_CALLER },
          dispatchDeps,
        ))) as never,
  );

  // Optional: open the IPC bridge for proxy connections, but only when
  // multi-agent mode is opt-in via config. Default is off — this keeps
  // behaviour identical for users who never enable the feature.
  let ipcServer: IpcServer | null = null;
  if (cfg.multiAgent === true) {
    ipcServer = new IpcServer(dispatchDeps, {
      // Lets `browser-link config set idle-ttl` reach already-connected
      // tabs immediately instead of waiting for their next reconnect — see
      // ws-bridge.ts's pushSettingsToAllTabs and cli.ts's config command.
      pushSettings: (settings) => pushSettingsToAllTabs(tabs, settings),
      instructions: serverInstructions,
    });
    try {
      await ipcServer.start();
    } catch (err) {
      // Surface and keep going. The primary MCP server still works for the
      // current client even if multi-agent failed to come up.
      log(`Multi-agent IPC failed to start: ${err instanceof Error ? err.message : String(err)}`);
      ipcServer = null;
    }
  }

  // The stdio transport never notices its stdin ending, so watch it here.
  mcpServer.server.oninitialized = () => {
    ownClient = true;
  };
  mcpServer.server.onclose = () => {
    ownClient = false;
  };
  process.stdin.once('end', () => {
    ownClient = false;
  });
  const ipcForCount = ipcServer;
  reportSessions = () => agentSessionCount(ownClient, ipcForCount);

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  log(`MCP server ready on stdio (role=primary${ipcServer ? ', multi-agent=on' : ''})`);

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.once(sig, () => {
      // Tell connected proxies we're going down (primary-closing) so they can
      // trigger auto-reelect instead of hitting a dead socket, and wait for
      // that close, bounded, before exiting.
      const ipc = ipcServer;
      void shutdownOnSignal({
        stopIpc: ipc ? () => ipc.stop() : null,
        closeDb,
        exit: (code) => process.exit(code),
      });
    });
  }
}

/** The primary's MCP server. `serverInfo.version` is the running VERSION,
 * the same value the IPC bridge and the WS bridge report. */
export function createMcpServer(instructions: string): McpServer {
  return new McpServer(
    { name: 'browser-link', version: VERSION },
    { capabilities: { tools: {} }, instructions },
  );
}

/** Connect to the running primary as a proxy and pipe MCP stdio through.
 * When autoReelect is enabled in config, the proxy survives IPC drops
 * by waiting for a fresh primary to appear and reconnecting. */
async function runProxyMode(): Promise<void> {
  const cfg = loadConfig();
  const autoReelect = cfg.autoReelect === true;
  log(
    `Port in use — connecting as proxy to the running primary` +
      (autoReelect ? ' (auto-reelect on).' : '.'),
  );
  let exiting = false;
  const handle = await runProxy({
    autoReelect,
    onClose: (reason) => {
      if (exiting) return;
      exiting = true;
      log(`Primary connection closed (${reason}). Exiting so the MCP client can respawn.`);
      // Exit with non-zero so the MCP client knows something abnormal happened.
      process.exit(reason === 'primary-closing' ? 0 : 1);
    },
  });
  log(
    `Proxy ready — forwarding MCP frames to the primary` +
      (autoReelect ? ' (auto-reelect on).' : '.'),
  );
  // Wait until the IPC connection drops AND any reelect window expires;
  // runProxy resolves once the pipe is wired so this await holds the
  // process alive.
  await handle.closed;
}
