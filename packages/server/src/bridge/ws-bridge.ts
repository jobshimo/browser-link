import { createServer } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type {
  ActivityPurgeMessage,
  AdminActionMessage,
  AdminActionResult,
  AdminDescribeMessage,
  AdminRequestLanguage,
  AdminState,
  ActivityQueryMessage,
  ActivityStatsPayload,
  ExtensionToServer,
  FlowRecordedPayload,
  ServerToExtension,
  SettingsUpdateMessage,
  TabRegisterPayload,
  TabRegisteredPayload,
  ToolResponseMessage,
} from '../messages.js';
import {
  countInRange as countActivityInRange,
  listAgents as listActivityAgents,
  purgeRange as purgeActivityRange,
  query as queryActivity,
  stats as activityStats,
} from '../activity/queries.js';
import {
  lookupPeerProcessDetailed,
  type PeerLookupRequest,
  type PeerLookupResult,
} from '../auth/process-identity.js';
import { VERSION, readInstalledVersion } from '../version.js';
import { handleBridgeHttpRequest } from '../lifecycle/version-endpoint.js';
import { answerRepairRequest } from '../lifecycle/repair.js';
import { isExtensionEventKind, type BridgeEventLog } from './events.js';
import { addFlowFinished, type FlowMeasureSink } from './flow-finished.js';
import { idleTtlMinutesInEffect, loadConfig } from '../config.js';
import { recordAppBuild, saveFlow } from '../map/queries.js';
import { validateFlowSteps } from '../tools/browser-dispatch.js';
import { SensitiveFieldError } from '../activity/sensitive-field-error.js';
import { BRIDGE_PORT } from './protocol.js';
import { checkExtensionFrame } from './frame-check.js';
import {
  HANDSHAKE_GATE_FAILED,
  createHandshakeCheckHandler,
  evaluateHandshake,
  handshakeRefusal,
  isHandshakeCheckRequest,
  printableLogText,
} from './handshake.js';

export const WS_HOST = '127.0.0.1';
export const WS_PORT = BRIDGE_PORT;

export interface TabSession {
  tabId: string;
  url: string;
  title: string;
  ws: WebSocket;
  /** The extension's version as sent in `tab.register`; absent when the
   * extension predates the field. */
  extensionVersion?: string;
  /** Build fingerprint of the top document, from the observer's last
   * `tab-doc-info`; absent until one arrives (older extensions never send it). */
  build?: string;
  /** View signature of the top document, from the same report. */
  viewSig?: string;
}

export interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
  /** The socket the tool.request went out on: a close of THAT socket fails
   * the request at once instead of leaving it to time out. */
  ws?: WebSocket;
  /** The tool name, for the disconnect error message. */
  tool?: string;
}

/**
 * The one place a pending tool request is settled: clears its timeout,
 * removes it from the map, then resolves or rejects. Used for the
 * extension's `tool.response` and for a socket close. Returns false when
 * the id is unknown (already settled or timed out).
 */
export function settlePendingRequest(
  pendingRequests: Map<string, PendingRequest>,
  id: string,
  outcome: { ok: true; result: unknown } | { ok: false; error: string; sensitive_field?: true },
): boolean {
  const pending = pendingRequests.get(id);
  if (!pending) return false;
  clearTimeout(pending.timeout);
  pendingRequests.delete(id);
  if (outcome.ok) pending.resolve(outcome.result);
  else if (outcome.sensitive_field === true) pending.reject(new SensitiveFieldError(outcome.error));
  else pending.reject(new Error(outcome.error));
  return true;
}

/** The settle outcome of one extension `tool.response` frame. Only a literal
 * `sensitive_field: true` on an error is carried (see `SensitiveFieldError`);
 * an older extension sends none and its error settles as before. */
export function toolResponseOutcome(
  msg: ToolResponseMessage,
): { ok: true; result: unknown } | { ok: false; error: string; sensitive_field?: true } {
  if (msg.ok) return { ok: true, result: msg.result };
  return msg.sensitive_field === true
    ? { ok: false, error: msg.error, sensitive_field: true }
    : { ok: false, error: msg.error };
}

/**
 * Reject every request still waiting on `ws` when that socket closes, so the
 * caller learns about the disconnect now instead of a misleading "timed out"
 * 30-90 s later. Requests sent on other sockets are untouched.
 */
export function failPendingRequestsOnClose(
  pendingRequests: Map<string, PendingRequest>,
  ws: WebSocket,
  tabId: string,
  code: number,
): number {
  let failed = 0;
  for (const [id, pending] of [...pendingRequests]) {
    if (pending.ws !== ws) continue;
    const tool = pending.tool ?? 'a tool call';
    settlePendingRequest(pendingRequests, id, {
      ok: false,
      error: `tab ${tabId} disconnected (close code ${code}) while ${tool} was in flight`,
    });
    failed++;
  }
  return failed;
}

function log(msg: string): void {
  console.error(`[browser-link] ${printableLogText(msg)}`);
}

/** Parse one frame to `unknown`; the runtime check in `frame-check.ts` is
 * what turns it into an `ExtensionToServer`. */
function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function send(ws: WebSocket, msg: ServerToExtension): void {
  ws.send(JSON.stringify(msg));
}

/** Sentinel error used by the caller to detect a port-in-use and decide
 * whether to fall back to proxy mode. Anything else propagates unchanged. */
export class AddrInUseError extends Error {
  constructor() {
    super(`browser-link: port ${WS_HOST}:${WS_PORT} is already in use.`);
    this.name = 'AddrInUseError';
  }
}

function translateBindError(err: NodeJS.ErrnoException): Error {
  if (err.code === 'EADDRINUSE') return new AddrInUseError();
  return err;
}

export function isAddrInUse(err: unknown): boolean {
  return err instanceof AddrInUseError;
}

let tabIdCounter = 0;
function assignTabId(): string {
  tabIdCounter += 1;
  return `tab_${tabIdCounter}`;
}

export interface WsBridgeOptions {
  /** Test-only: bind another port (0 = any free port). Default `WS_PORT`. */
  port?: number;
  /** Test-only: the version this bridge reports. Default `VERSION`. */
  version?: string;
  /** Starts the popup "Repair connection" restart (see lifecycle/repair.ts).
   * Absent → `bridge.repair` is answered with `ok: false`. */
  onRepair?: () => boolean;
  /** Whether a repair hand-off is in progress (`/version` `repairing`).
   * Absent → always false. */
  isRepairing?: () => boolean;
  /** Agent sessions using this primary (`/version` `sessions`). Absent, or
   * answering `undefined` → the field is left out. */
  getSessionCount?: () => number | undefined;
  /** The admin panel (admin/descriptor.ts, admin/actions.ts), wired by the
   * primary. Absent → `admin.*` is answered with `ok: false`. */
  admin?: AdminHandlers;
  /** Where the measurement carrier of an extension's `flow-finished` event
   * goes: the activity trail, wired by
   * the primary when the trail is on. The carrier is removed from the event
   * either way. */
  onFlowMeasure?: FlowMeasureSink;
  /** Who owns the other end of a handshake's TCP connection, refused unless
   * it runs as this server's OS user. Default `lookupPeerProcessDetailed`
   * (the OS lookup); injectable so tests can drive the real handshake gate
   * from a Node process. */
  lookupPeerProcess?: (
    address: string,
    port: number,
    request: PeerLookupRequest,
  ) => Promise<PeerLookupResult>;
}

/** What the primary hands the bridge to answer `admin.describe` and
 * `admin.action`. Both may reject; the bridge turns that into `ok: false`. */
export interface AdminHandlers {
  /** `language`: the extension's, when its request carried a valid one. */
  describe: (opts?: { language?: AdminRequestLanguage }) => Promise<AdminState>;
  action: (req: {
    id: string;
    value?: string | number | boolean;
    /** The code a preview of this exact action issued (admin/confirmation.ts). */
    code?: string;
    language?: AdminRequestLanguage;
  }) => Promise<AdminActionResult>;
}

/** The effective bind target and reported version. Exported so the
 * defaults are testable without binding the fixed port. */
export function resolveBridgeOptions(options: WsBridgeOptions = {}): {
  host: string;
  port: number;
  version: string;
} {
  return { host: WS_HOST, port: options.port ?? WS_PORT, version: options.version ?? VERSION };
}

/** The `tab.registered` payload: the running version (`serverVersion`, as
 * before), plus the version installed on disk right now and this pid, so
 * the popup can show "running X · installed Y". */
export function buildTabRegisteredPayload(
  tabId: string,
  serverVersion: string,
  installedVersion: string | null,
  serverPid: number,
): TabRegisteredPayload {
  return {
    tabId,
    serverVersion,
    ...(installedVersion !== null ? { installedVersion } : {}),
    serverPid,
  };
}

/** Bring up the WebSocket bridge for the Chrome extension. Resolves only
 * after the server is listening, so the caller can fail fast (and refuse
 * to expose the MCP transport) when the port is taken or any other bind
 * error happens.
 *
 * The bridge owns its HTTP server: WebSocket upgrades go to the
 * `WebSocketServer` (gate: `handshake.ts` `evaluateHandshake`), `GET
 * /handshake-check` answers that gate's verdict on the asking request,
 * `GET /version` answers the election probe and every other plain request
 * is a 404. Closing the returned `WebSocketServer` also closes the HTTP
 * server. */
export function startWsBridge(
  tabs: Map<string, TabSession>,
  pendingRequests: Map<string, PendingRequest>,
  events: BridgeEventLog,
  options: WsBridgeOptions = {},
): Promise<WebSocketServer> {
  const { host, port, version } = resolveBridgeOptions(options);
  const lookupPeerProcess =
    options.lookupPeerProcess ??
    ((address: string, peerPort: number, request: PeerLookupRequest) =>
      lookupPeerProcessDetailed(address, peerPort, {}, request));
  return new Promise((resolve, reject) => {
    const answerHandshakeCheck = createHandshakeCheckHandler(lookupPeerProcess);
    const httpServer = createServer((req, res) => {
      if (isHandshakeCheckRequest(req)) {
        void answerHandshakeCheck(req, res);
        return;
      }
      handleBridgeHttpRequest(req, res, version, options.isRepairing, options.getSessionCount);
    });
    const wss = new WebSocketServer({
      server: httpServer,
      // Refuse the upgrade unless the gate accepts its Origin and the OS
      // confirms the peer runs as this server's OS user and is a
      // Chromium-based browser (and, in the opt-in strict mode, runs from a
      // listed executable path). The check happens before any application
      // bytes are exchanged.
      verifyClient: (info, cb) => {
        // At most one verdict, and always one: anything that throws on the
        // way (the evaluation, the log, the refusal) refuses with 500.
        let answered = false;
        const answer: typeof cb = (...args) => {
          if (answered) return;
          answered = true;
          cb(...args);
        };
        evaluateHandshake(info.req, lookupPeerProcess)
          .then((verdict) => {
            if (!verdict.accepted) {
              log(verdict.logLine);
              const { status, message } = handshakeRefusal(verdict.reason);
              answer(false, status, message);
              return;
            }
            answer(true);
          })
          .catch((err: unknown) => {
            answer(false, 500, HANDSHAKE_GATE_FAILED);
            try {
              log(
                `Rejected WS handshake: the gate failed (${err instanceof Error ? err.message : String(err)}).`,
              );
            } catch {
              // Logging is what failed; the upgrade is refused anyway.
            }
          });
      },
    });

    let settled = false;

    wss.on('listening', () => {
      settled = true;
      const address = httpServer.address();
      const boundPort = typeof address === 'object' && address !== null ? address.port : port;
      log(`WebSocket listening on ws://${host}:${boundPort}`);
      resolve(wss);
    });

    // An external HTTP server outlives `wss.close()` unless closed with it.
    wss.on('close', () => {
      httpServer.close();
    });

    wss.on('error', (err: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        wss.close();
        reject(translateBindError(err));
        return;
      }
      // Post-listening errors: log but keep running; ws will emit per-connection
      // errors separately.
      log(`WebSocket server error: ${err.message}`);
    });

    wss.on('connection', (ws) => {
      let assignedTabId: string | null = null;
      let currentKind = 'unknown';

      const handleFrame = (raw: RawData): void => {
        // `raw` from ws is Buffer | ArrayBuffer | Buffer[]. Normalize to
        // a single utf-8 string so safeParse can't see '[object Object]'
        // when the platform hands us an unexpected shape.
        const text = Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8');
        const checked = checkExtensionFrame(safeParse(text));
        if (!checked.ok) {
          // The kind only, never the payload: the frame is untrusted input.
          log(`Dropped malformed frame (kind: ${checked.kind})`);
          return;
        }
        const msg = checked.msg;
        currentKind = msg.kind;

        if (msg.kind === 'tab.register' && !assignedTabId) {
          // The extension may pass `previousTabId` so we can preserve the
          // browser-link tab id across primary swaps. We honour it when it
          // is free; otherwise we assign a new id and emit `tab-renamed`
          // so the agent can recover.
          const previousTabId =
            typeof msg.payload.previousTabId === 'string' ? msg.payload.previousTabId : undefined;
          if (previousTabId && !tabs.has(previousTabId) && /^tab_\d+$/.test(previousTabId)) {
            assignedTabId = previousTabId;
            // Bump the counter so future fresh assignments don't collide.
            const n = parseInt(previousTabId.slice('tab_'.length), 10);
            if (Number.isFinite(n) && n > tabIdCounter) tabIdCounter = n;
          } else {
            assignedTabId = assignTabId();
          }
          tabs.set(assignedTabId, buildTabSession(assignedTabId, msg.payload, ws));
          send(ws, {
            kind: 'tab.registered',
            payload: buildTabRegisteredPayload(
              assignedTabId,
              version,
              readInstalledVersion(),
              process.pid,
            ),
          });
          log(`Tab registered: ${assignedTabId} -> ${msg.payload.url}`);
          // Hand the freshly-connected tab the idle-TTL in effect (the
          // console owns it, 1.3.0) and the CLI's flow-recording choice, if
          // it made one — see buildRegisterSettingsUpdate below.
          send(ws, buildRegisterSettingsUpdate(loadConfig()));
          if (previousTabId && previousTabId !== assignedTabId) {
            events.add('tab-renamed', {
              previous: previousTabId,
              current: assignedTabId,
              url: msg.payload.url,
              title: msg.payload.title,
            });
            log(`Tab id renamed: ${previousTabId} -> ${assignedTabId}`);
          } else {
            events.add('tab-registered', {
              tabId: assignedTabId,
              url: msg.payload.url,
              title: msg.payload.title,
            });
          }
          return;
        }

        if (msg.kind === 'tool.response') {
          settlePendingRequest(pendingRequests, msg.id, toolResponseOutcome(msg));
          return;
        }

        if (msg.kind === 'bridge.event') {
          // `tab-doc-info` updates the session and the
          // map's build history; it is page identity, not an agent-facing
          // event, so it never enters the event log (and needs no slot in
          // the extension-pushable allowlist below).
          if (msg.eventKind === 'tab-doc-info') {
            const outcome = applyTabDocInfo(tabs, ws, assignedTabId, msg.tabId, msg.data);
            if (!outcome.ok) {
              log(`Ignoring tab-doc-info for ${String(msg.tabId)}: ${outcome.reason}`);
              return;
            }
            recordDocInfoBuild(outcome.url, outcome.build);
            return;
          }
          // Closed allowlist — the extension can only push the kinds tied to
          // popup awareness (dialogs / new tabs). Lifecycle kinds (primary-elected,
          // tab-registered, etc.) stay server-owned so they can't be spoofed
          // from the renderer side.
          if (!isExtensionEventKind(msg.eventKind)) {
            log(`Ignoring bridge.event with unknown/forbidden kind: ${msg.eventKind}`);
            return;
          }
          if (msg.eventKind === 'tab-navigated') {
            const outcome = applyTabNavigated(tabs, ws, assignedTabId, msg.tabId, msg.data);
            if (!outcome.ok) {
              log(`Ignoring tab-navigated for ${String(msg.tabId)}: ${outcome.reason}`);
              return;
            }
          }
          const data: Record<string, unknown> = { ...msg.data };
          if (msg.tabId) data.tab_id = msg.tabId;
          // The one flow-finished intake (shared with cdp-direct): the
          // measurement carrier never reaches the log.
          if (msg.eventKind === 'flow-finished') {
            addFlowFinished(events, data, options.onFlowMeasure);
            return;
          }
          events.add(msg.eventKind, data);
          return;
        }

        if (msg.kind === 'flow.recorded') {
          // Defense in depth: the payload names the tab it came from, but a
          // connection may only save flows FOR ITSELF. Reject a mismatch
          // (or a save before this connection registered a tab) so the
          // `flow-recorded` event log entry's tab_id is trustworthy and one
          // tab cannot attribute a recipe to another. `assignedTabId` is
          // the id THIS socket registered under (set in the tab.register
          // handler above).
          const result =
            assignedTabId && msg.payload.tab_id === assignedTabId
              ? handleFlowRecordedMessage(msg.payload, events)
              : ({
                  kind: 'flow.recorded.result',
                  ok: false,
                  error: 'flow.recorded: tab_id does not match this connection',
                } as ServerToExtension);
          send(ws, result);
          return;
        }

        if (msg.kind === 'activity.purge') {
          // The one DESTRUCTIVE frame the extension can send, and irreversible.
          // The window resolves a count with `dry_run` first and puts that
          // number in front of the user before this ever arrives for real.
          send(ws, handleActivityPurgeMessage(msg));
          return;
        }

        if (msg.kind === 'bridge.repair') {
          // Popup "Repair connection". Any authenticated socket may ask (the
          // popup reaches the bridge through whichever tab is connected); the
          // ack goes out before the restart starts.
          answerRepairRequest(
            msg,
            (reply) => {
              send(ws, reply);
            },
            options.onRepair,
          );
          return;
        }

        // Untabbed request/response frames, through the same router the tests
        // exercise (`routeRequestMessage`), so the tested path is the live one.
        //
        // `activity.query`: read-only and deliberately NOT scoped to
        // `assignedTabId`, unlike `flow.recorded` above. The Activity window's
        // whole job is showing what happened across every tab and every agent,
        // and it reaches the bridge through whichever tab's socket happens to be
        // open. A per-connection scope here would silently hide most of the
        // trail. The connection is already authenticated (browser allowlist +
        // peer process identity at handshake), and the trail never leaves the
        // machine, so "any authenticated extension connection may read the
        // local trail" is the intended boundary.
        //
        // `admin.describe` / `admin.action`: same boundary. The action side is
        // a closed allowlist, and every disk write needs the single-use code
        // its own preview issued (admin/actions.ts, admin/confirmation.ts), so
        // the socket can only reach the writes the console already offers,
        // and only in two steps. Async (doctor, update check): the reply goes
        // out only while the socket is still open.
        const reply = routeRequestMessage(msg, options.admin);
        if (reply instanceof Promise) {
          void reply
            .then((r) => {
              if (ws.readyState === WebSocket.OPEN) send(ws, r);
            })
            .catch((error: unknown) => {
              failSocket(msg.kind, error);
            });
          return;
        }
        if (reply !== null) send(ws, reply);
      };

      // An exception while handling one frame costs that socket, never the
      // process or the other sockets (their tabs are keyed by their own ws).
      const failSocket = (kind: string, error: unknown): void => {
        log(
          `Error handling ${kind} frame, closing the socket: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        ws.close(1011, 'internal error');
      };

      ws.on('message', (raw) => {
        try {
          handleFrame(raw);
        } catch (error) {
          failSocket(currentKind, error);
        }
      });

      ws.on('close', (code: number) => {
        failPendingRequestsOnClose(pendingRequests, ws, assignedTabId ?? 'unregistered', code);
        if (assignedTabId) {
          tabs.delete(assignedTabId);
          events.add('tab-disconnected', buildTabDisconnectedData(assignedTabId, code));
          log(`Tab disconnected: ${assignedTabId}`);
        }
      });

      ws.on('error', (err) => {
        log(`WS connection error: ${err.message}`);
      });
    });

    httpServer.listen(port, host);
  });
}

/**
 * Build the `settings.update` a freshly-registered tab receives.
 *
 * The idle-TTL pair is always there: the console owns the one
 * value, so the tab gets the value in effect, the 30-minute default when
 * `config set idle-ttl` never ran, and `0` for "never". Its `updatedAt` is
 * the CLI's timestamp (0 when never set) only so an extension older than
 * 1.3.0 keeps parsing it.
 *
 * The flow-recording pair is still sent only once `config set
 * flow-recording` ran (its `false` is a real value and pushes): that toggle
 * stays editable from the popup, newest write wins (see messages.ts's
 * SettingsUpdatePayload doc). Exported so the register-path push is
 * unit-testable without binding the fixed WS port.
 */
export function buildRegisterSettingsUpdate(cfg: {
  idleTtlMinutes?: number;
  idleTtlUpdatedAt?: number;
  flowRecordingEnabled?: boolean;
  flowRecordingUpdatedAt?: number;
}): SettingsUpdateMessage {
  const settings: SettingsUpdateMessage['settings'] = {
    idleTtlMinutes: idleTtlMinutesInEffect(cfg),
    updatedAt: cfg.idleTtlUpdatedAt ?? 0,
  };
  if (cfg.flowRecordingEnabled !== undefined) {
    settings.flowRecordingEnabled = cfg.flowRecordingEnabled;
    settings.flowRecordingUpdatedAt = cfg.flowRecordingUpdatedAt ?? 0;
  }
  return { kind: 'settings.update', settings };
}

/**
 * Push a `settings.update` to every currently-connected extension tab.
 * Called from the IPC bridge's `settings.push` handler (see
 * `bridge/server.ts`'s `pushSettings` option) when `browser-link config set
 * idle-ttl` / `config set flow-recording` runs while a primary is already
 * up — the "on demand, while connected" half of the precedence contract;
 * the "on (re)connect" half lives inline in `startWsBridge`'s
 * `tab.register` handler above (via `buildRegisterSettingsUpdate`), since a
 * tab that connects AFTER this push already gets the fresh value from
 * config.json directly. Returns how many tabs were sent the update, so the
 * CLI can report something more useful than "done" (e.g. "0 tabs
 * connected — applies next time one connects").
 */
export function pushSettingsToAllTabs(
  tabs: Map<string, TabSession>,
  settings: SettingsUpdateMessage['settings'],
): number {
  let notified = 0;
  for (const session of tabs.values()) {
    if (session.ws.readyState !== WebSocket.OPEN) continue;
    send(session.ws, { kind: 'settings.update', settings });
    notified += 1;
  }
  return notified;
}

/**
 * Validate + persist a `flow.recorded` message from the extension (see the
 * extension's `background.ts`'s `saveRecording`) and build the
 * `flow.recorded.result` reply. Exported so it is unit-testable directly,
 * without binding the fixed WS port — same rationale as
 * `buildRegisterSettingsUpdate` above.
 *
 * `steps` is validated with the EXACT same `validateFlowSteps` rules
 * `browser.flow` and `browser.map.save`'s `flows` array enforce — an
 * invalid recording (over the step cap, a malformed step, an over-budget
 * wait_for) is rejected here with the same actionable error message an
 * agent would see from `browser.flow`, sent back to the popup so the user
 * knows WHY the save failed rather than it silently vanishing.
 * `origin` is untrusted free text from the extension and is canonicalized
 * the normal way (`saveFlow` -> `upsertApp` -> `canonicalOrigin`), exactly
 * like every other write path into the map.
 *
 * On success, emits a SERVER-OWNED `flow-recorded` bridge event (see
 * `events.ts` — this kind is deliberately absent from
 * `EXTENSION_EVENT_KINDS`, so it can only ever be produced by a recording
 * that actually passed validation and landed in the map, never spoofed via
 * a raw `bridge.event`) so `browser.events` surfaces the new recipe to any
 * agent watching, per the mission's "agents notice new recipes" requirement.
 */
/** Length caps on the free-text fields of a recorded flow — consistent
 * with the selector cap on the recorder side and the map's general "store
 * UI structure, not blobs" posture. Generous enough for any real recipe
 * name / caution note, small enough that the channel cannot be used to
 * park large payloads in the map DB. */
export const MAX_FLOW_NAME_LENGTH = 200;
export const MAX_FLOW_DESCRIPTION_LENGTH = 2000;

export function handleFlowRecordedMessage(
  payload: FlowRecordedPayload,
  events: BridgeEventLog,
): ServerToExtension {
  // `payload` arrives over the wire as a `JSON.parse` cast to
  // `FlowRecordedPayload` (see `safeParse` above) — the static type is not
  // enforced at runtime, so every field needs its own check here regardless
  // of what the TS type claims. `name`/`description` already get one below;
  // `origin` needs the same treatment before it reaches `saveFlow` ->
  // `canonicalOrigin`: a non-string value either gets silently coerced by
  // `new URL()` into some unrelated string, or falls through
  // `canonicalOrigin`'s catch-all and gets stored completely as-is — either
  // way a bogus, non-origin value would land in the map indistinguishable
  // from a real one.
  if (typeof payload.origin !== 'string' || payload.origin.trim().length === 0) {
    return { kind: 'flow.recorded.result', ok: false, error: 'flow.recorded: origin is required' };
  }
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (name.length === 0) {
    return { kind: 'flow.recorded.result', ok: false, error: 'flow.recorded: name is required' };
  }
  if (name.length > MAX_FLOW_NAME_LENGTH) {
    return {
      kind: 'flow.recorded.result',
      ok: false,
      error: `flow.recorded: name exceeds ${MAX_FLOW_NAME_LENGTH} characters`,
    };
  }
  if (
    payload.description !== undefined &&
    (typeof payload.description !== 'string' ||
      payload.description.length > MAX_FLOW_DESCRIPTION_LENGTH)
  ) {
    return {
      kind: 'flow.recorded.result',
      ok: false,
      error: `flow.recorded: description must be a string of at most ${MAX_FLOW_DESCRIPTION_LENGTH} characters`,
    };
  }
  const validated = validateFlowSteps(payload.steps);
  if (!validated.ok) {
    return { kind: 'flow.recorded.result', ok: false, error: `flow.recorded: ${validated.error}` };
  }
  try {
    const { app, flow } = saveFlow({
      origin: payload.origin,
      name,
      description: payload.description ?? null,
      steps: validated.steps,
    });
    events.add('flow-recorded', {
      tab_id: payload.tab_id,
      app_key: app.app_key,
      origin: app.origin,
      name: flow.name,
      step_count: validated.steps.length,
    });
    return { kind: 'flow.recorded.result', ok: true, name: flow.name };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      kind: 'flow.recorded.result',
      ok: false,
      error: `flow.recorded: could not save — ${message}`,
    };
  }
}

/**
 * Send a `tool.cancel` frame to one tab — the server-side half of the kill
 * switch, behind `browser.flow_cancel`.
 *
 * Fire-and-forget BY DESIGN, and the one place in this module that is.
 * There is nothing to correlate a reply to: the flow being cancelled is
 * still parked in its own `tool.request` and answers there, cleanly, with
 * `stopped_by: 'cancelled'` and its partial results — or, when it was
 * detached, has no open call to answer through at all. Cancellation is
 * cooperative with a worst case of one step, so a synchronous "cancelled:
 * true" here would be a claim this function cannot make; `flow_cancel`
 * reads the real state back with a `flow_status` call instead.
 *
 * Returns whether the frame went out. `false` means the tab is not
 * connected — the caller surfaces the standard not-connected error from
 * the status call that follows, rather than two competing diagnoses.
 */
/**
 * Answer one `activity.query` frame.
 *
 * Exported so it is unit-testable directly, same as
 * `handleFlowRecordedMessage`. Never throws: a trail read that fails comes
 * back as `ok: false` with a message the window can render, because a broken
 * audit panel must not take the bridge connection down with it.
 */
export function handleActivityQueryMessage(msg: ActivityQueryMessage): ServerToExtension {
  try {
    const q = msg.query ?? {};
    const page = queryActivity({
      ...(typeof q.since_id === 'number' ? { sinceId: q.since_id } : {}),
      ...(typeof q.before_id === 'number' ? { beforeId: q.before_id } : {}),
      ...(typeof q.tab_id === 'string' ? { tabId: q.tab_id } : {}),
      ...(typeof q.agent === 'string' ? { agent: q.agent } : {}),
      ...(typeof q.tool === 'string' ? { tool: q.tool } : {}),
      ...(typeof q.flow_id === 'string' ? { flowId: q.flow_id } : {}),
      ...(q.outcome === 'ok' || q.outcome === 'error' ? { outcome: q.outcome } : {}),
      ...(typeof q.limit === 'number' ? { limit: q.limit } : {}),
    });
    return {
      kind: 'activity.result',
      request_id: msg.request_id,
      ok: true,
      records: page.records,
      latest_id: page.latestId,
      total: page.total,
      agents: listActivityAgents(),
      stats: toStatsPayload(activityStats()),
    };
  } catch (error) {
    return {
      kind: 'activity.result',
      request_id: msg.request_id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ADMIN_UNAVAILABLE = 'admin panel unavailable';

/** The frame's `language` when it is one the server speaks; anything else
 * (absent, an older extension, a typo) means the configured language. */
function requestedAdminLanguage(value: unknown): { language?: AdminRequestLanguage } {
  return value === 'en' || value === 'es' ? { language: value } : {};
}

/**
 * Answer one `admin.describe` or `admin.action` frame. Exported so it is
 * unit-testable directly, like `handleActivityQueryMessage`. Never rejects:
 * a handler that throws, a malformed frame or a bridge without handlers
 * comes back as `ok: false`. Only the typed fields of an action reach the
 * handler.
 */
export async function handleAdminMessage(
  msg: AdminDescribeMessage | AdminActionMessage,
  admin?: AdminHandlers,
): Promise<ServerToExtension> {
  if (msg.kind === 'admin.describe') {
    if (!admin) {
      return {
        kind: 'admin.state',
        request_id: msg.request_id,
        ok: false,
        error: ADMIN_UNAVAILABLE,
      };
    }
    try {
      return {
        kind: 'admin.state',
        request_id: msg.request_id,
        ok: true,
        state: await admin.describe(requestedAdminLanguage(msg.language)),
      };
    } catch (error) {
      return {
        kind: 'admin.state',
        request_id: msg.request_id,
        ok: false,
        error: errorMessage(error),
      };
    }
  }
  const fail = (error: string): ServerToExtension => ({
    kind: 'admin.action.result',
    request_id: msg.request_id,
    result: { ok: false, error },
  });
  if (!admin) return fail(ADMIN_UNAVAILABLE);
  const raw: unknown = msg.id;
  if (typeof raw !== 'string') return fail('admin.action: id must be a string');
  const code: unknown = msg.code;
  // Refused with a reply rather than dropped: a write sent with a malformed
  // code must not silently degrade into a preview the caller never sees.
  if (code !== undefined && typeof code !== 'string') {
    return fail('admin.action: code must be a string');
  }
  const value: unknown = msg.value;
  const req = {
    id: raw,
    ...(typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? { value }
      : {}),
    // A `confirm` flag, which older extensions sent, is not forwarded: only
    // the code a preview issued can apply a write.
    ...(typeof code === 'string' ? { code } : {}),
    ...requestedAdminLanguage(msg.language),
  };
  try {
    return {
      kind: 'admin.action.result',
      request_id: msg.request_id,
      result: await admin.action(req),
    };
  } catch (error) {
    return fail(errorMessage(error));
  }
}

/**
 * The request/response frames the bridge answers without a tab scope:
 * `activity.query` (synchronous, as before) and `admin.*` (asynchronous).
 * `null` for every other kind. Exported so the dispatch is testable without
 * binding the bridge port.
 */
export function routeRequestMessage(
  msg: ExtensionToServer,
  admin?: AdminHandlers,
): ServerToExtension | Promise<ServerToExtension> | null {
  if (msg.kind === 'activity.query') return handleActivityQueryMessage(msg);
  if (msg.kind === 'admin.describe' || msg.kind === 'admin.action') {
    return handleAdminMessage(msg, admin);
  }
  return null;
}

/** camelCase store shape → snake_case wire shape. One mapper so the two can
 * never drift into reporting different numbers under the same name. */
function toStatsPayload(s: ReturnType<typeof activityStats>): ActivityStatsPayload {
  return {
    rows: s.rows,
    bytes: s.bytes,
    oldest_at: s.oldestAt,
    newest_at: s.newestAt,
    max_rows: s.maxRows,
  };
}

/**
 * Answer one `activity.purge` frame.
 *
 * `dry_run` is not a courtesy — it is how the window can promise the user a
 * real number before an irreversible delete. Both paths return fresh stats so
 * the panel's size readout updates from the same round trip that changed it.
 */
export function handleActivityPurgeMessage(msg: ActivityPurgeMessage): ServerToExtension {
  try {
    const range = {
      ...(typeof msg.from === 'string' ? { from: msg.from } : {}),
      ...(typeof msg.to === 'string' ? { to: msg.to } : {}),
    };
    const dryRun = msg.dry_run === true;
    const removed = dryRun ? countActivityInRange(range) : purgeActivityRange(range);
    return {
      kind: 'activity.purge.result',
      request_id: msg.request_id,
      ok: true,
      removed,
      dry_run: dryRun,
      stats: toStatsPayload(activityStats()),
    };
  } catch (error) {
    return {
      kind: 'activity.purge.result',
      request_id: msg.request_id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Apply a `tab-navigated` report to the tab's session so
 * `list_tabs` shows the current URL and title rather than the ones captured
 * at registration. Accepted only for the tab THIS connection registered and
 * still owns (same defence as `flow.recorded`), with a non-empty string
 * `url`. An empty `title` keeps the previous one: the observer reports
 * `doc_start` before the new document's `<title>` is parsed. Returns the
 * values now on the session, or why nothing was changed.
 */
export function applyTabNavigated(
  tabs: Map<string, TabSession>,
  ws: WebSocket,
  assignedTabId: string | null,
  tabId: unknown,
  data: unknown,
): { ok: true; url: string; title: string } | { ok: false; reason: string } {
  const session = assignedTabId ? tabs.get(assignedTabId) : undefined;
  if (!session || tabId !== assignedTabId || session.ws !== ws) {
    return { ok: false, reason: 'tab_id does not match this connection' };
  }
  const payload = (typeof data === 'object' && data !== null ? data : {}) as Record<
    string,
    unknown
  >;
  const { url, title } = payload;
  if (typeof url !== 'string' || url.length === 0) {
    return { ok: false, reason: 'malformed tab-navigated payload' };
  }
  if (title !== undefined && typeof title !== 'string') {
    return { ok: false, reason: 'malformed tab-navigated payload' };
  }
  session.url = url;
  if (typeof title === 'string' && title.length > 0) session.title = title;
  return { ok: true, url: session.url, title: session.title };
}

/** A page identity hash as `tab-doc-info` carries it (the observer sends 8
 * lowercase hex digits; anything that is not short lowercase hex is refused,
 * since the values are echoed to the agent by `list_tabs`). */
const DOC_IDENTITY_HASH = /^[0-9a-f]{1,64}$/;

/**
 * Apply a `tab-doc-info` report to the tab's session: the top document's
 * build fingerprint and view signature, which `list_tabs` shows and the map
 * learner keys outcomes on. Accepted only for the tab THIS connection
 * registered and still owns (same defence as `tab-navigated`), with a
 * non-empty string `url` and hash-shaped `build`/`view_sig`.
 */
export function applyTabDocInfo(
  tabs: Map<string, TabSession>,
  ws: WebSocket,
  assignedTabId: string | null,
  tabId: unknown,
  data: unknown,
): { ok: true; url: string; build: string; viewSig: string } | { ok: false; reason: string } {
  const session = assignedTabId ? tabs.get(assignedTabId) : undefined;
  if (!session || tabId !== assignedTabId || session.ws !== ws) {
    return { ok: false, reason: 'tab_id does not match this connection' };
  }
  const payload = (typeof data === 'object' && data !== null ? data : {}) as Record<
    string,
    unknown
  >;
  const { url, build, view_sig } = payload;
  if (
    typeof url !== 'string' ||
    url.length === 0 ||
    typeof build !== 'string' ||
    !DOC_IDENTITY_HASH.test(build) ||
    typeof view_sig !== 'string' ||
    !DOC_IDENTITY_HASH.test(view_sig)
  ) {
    return { ok: false, reason: 'malformed tab-doc-info payload' };
  }
  session.build = build;
  session.viewSig = view_sig;
  return { ok: true, url, build, viewSig: view_sig };
}

/**
 * Remember the build a page reported in the map (`app_builds`, see
 * map/queries.ts `recordAppBuild`). Honours the `map-learning` switch, read
 * per call; never throws, so a map DB problem never breaks the bridge.
 */
export function recordDocInfoBuild(url: string, build: string): void {
  try {
    const origin = new URL(url).origin;
    if (origin === 'null') return;
    if (loadConfig().mapLearningEnabled === false) return;
    recordAppBuild(origin, build);
  } catch (err) {
    log(`map build record failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Longest `extensionVersion` stored from a register payload; anything
 * longer is not a version and is dropped. */
const MAX_EXTENSION_VERSION_LENGTH = 64;

/** The characters a version string is made of (semver core, pre-release and
 * build parts). The value is echoed to the agent in `list_tabs`, so free
 * text (spaces, line breaks, markup) is never stored. */
const EXTENSION_VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/**
 * The session stored for a freshly registered tab. `extensionVersion` is
 * kept only when it is a non-empty, version-shaped string of sane length, so
 * an older extension (no field) or a malformed value leaves the session
 * without it.
 */
export function buildTabSession(
  tabId: string,
  payload: TabRegisterPayload,
  ws: WebSocket,
): TabSession {
  const session: TabSession = { tabId, url: payload.url, title: payload.title, ws };
  const version: unknown = payload.extensionVersion;
  if (
    typeof version === 'string' &&
    version.length > 0 &&
    version.length <= MAX_EXTENSION_VERSION_LENGTH &&
    EXTENSION_VERSION_SHAPE.test(version)
  ) {
    session.extensionVersion = version;
  }
  return session;
}

/**
 * Payload of the `tab-disconnected` event. `clean` is false only for close
 * code 1006 (abnormal closure: the peer's process or socket died without a
 * close frame) — the one drop the extension retries. Every other code is a
 * deliberate close (manual Disconnect, tab closed, idle sweep, navigation),
 * which the extension never retries; `browser.list_tabs`' empty-list hint
 * reads this to avoid telling an agent to wait for a reconnect that will not
 * happen.
 */
export function buildTabDisconnectedData(
  tabId: string,
  code: number,
): { tabId: string; code: number; clean: boolean } {
  return { tabId, code, clean: code !== 1006 };
}

export function sendToolCancel(
  tabs: Map<string, TabSession>,
  tabId: string,
  flowId: string,
  reason?: 'expired',
): boolean {
  const session = tabs.get(tabId);
  if (!session || session.ws.readyState !== WebSocket.OPEN) return false;
  send(session.ws, {
    kind: 'tool.cancel',
    flow_id: flowId,
    ...(reason === undefined ? {} : { reason }),
  });
  return true;
}

/** Build the callback that sends a tool.request frame to a specific tab and
 * resolves with the matching tool.response (or rejects on timeout). Kept here
 * because it touches the same `tabs` / `pendingRequests` maps the bridge
 * owns. */
export function sendToolRequest(
  tabs: Map<string, TabSession>,
  pendingRequests: Map<string, PendingRequest>,
  tabId: string,
  id: string,
  tool: string,
  params: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const session = tabs.get(tabId);
  if (!session) {
    // Auto-hint pointing the agent at `browser.events`. The event log
    // tracks tab-renamed entries that explain stale tab_ids after a
    // primary swap, so the agent can self-recover instead of failing.
    return Promise.reject(
      new Error(
        `Tab not connected: ${tabId}. The Chrome extension may have re-registered with a new id ` +
          `after a primary change. Call browser.events (look for tab-renamed entries with previous=${tabId}) ` +
          `to find the current id, then retry the call on it.`,
      ),
    );
  }
  return new Promise<unknown>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Tool '${tool}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timeout, ws: session.ws, tool });
    send(session.ws, { kind: 'tool.request', id, tool, params });
  });
}
