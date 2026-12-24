import { existsSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { INSTALLERS } from '../installers/index.js';
import { getAllowedBrowsers } from '../auth/allowlist.js';
import { PINNED_EXTENSION_ID, allowedExtensionIds } from '../auth/extension-id.js';
import { detectSilentDebuggerFlag, type SilentDebuggerDetection } from '../auth/silent-debugger.js';
import { getDbPath } from '../map/paths.js';
import { listApps } from '../map/queries.js';
import { resolveExtensionPath } from './extension.js';
import type { Language } from './welcome.js';
import { readConfig, type BrowserLinkConfig } from '../config.js';
import { IPC_HOST, IPC_PORT, BRIDGE_PORT } from '../bridge/protocol.js';
import { HandshakeError, IpcClient } from '../bridge/ipc-client.js';
import { readToken } from '../bridge/token.js';
import { INSTRUCTIONS_INSTALLERS, type InstructionsState } from '../agent-instructions/index.js';
import { probeVersion, type VersionProbe } from '../lifecycle/election.js';
import {
  defaultExecFile,
  listBridgeProcessesAsync,
  shortCommand,
  type ProcessEntry,
} from '../lifecycle/processes.js';
import { readInstalledVersion } from '../version.js';
import { compareSemver } from '../utils/semver.js';

const WS_HOST = '127.0.0.1';
const WS_PORT = BRIDGE_PORT;

interface PortStatus {
  listening: boolean;
  detail: string;
}

export function checkPort(host: string, port: number, timeoutMs = 500): Promise<PortStatus> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const settle = (listening: boolean, detail: string) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ listening, detail });
    };
    // The doctor runs this alongside process spawns and synchronous file
    // reads, which can stall the event loop past the timeout. After a stall
    // the timers phase runs before the I/O poll phase, so a connect that
    // already completed would lose the race: decide on the next check phase
    // (setImmediate), after pending I/O callbacks have run.
    const timer = setTimeout(() => {
      setImmediate(() => {
        settle(false, `no response within ${timeoutMs}ms`);
      });
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      settle(true, `something is listening on ${host}:${port}`);
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (err.code === 'ECONNREFUSED') settle(false, 'no MCP server running');
      else settle(false, err.message);
    });
  });
}

export interface DoctorReport {
  ws: { listening: boolean; detail: string; host: string; port: number };
  ipc: { listening: boolean; detail: string; host: string; port: number };
  /** `null` while config.json cannot be read: the mode is unknown. */
  multiAgent: { enabled: boolean | null; autoReelect: boolean | null };
  /** Since 1.0.1: the state of config.json. Only `unreadable` is shown, as a
   * failed check; optional so older report builders still fit. */
  config?: DoctorConfigStatus;
  clients: {
    id: string;
    displayName: string;
    installed: boolean;
    registered: boolean;
    configPath: string;
    /** Set when the client's config file could not be read (for example it
     * does not parse); the other fields are then best-effort. */
    configError?: string;
    instructions?: { state: InstructionsState; filePath: string };
  }[];
  extension: { path: string | null };
  map: { dbPath: string; exists: boolean; sizeBytes: number; apps: number };
  /** `allowedExtensionIds`: the extension ids whose Origin the bridge
   * accepts, the pinned one first. `peerExecutablePaths`: the strict-mode
   * paths in effect; absent when strict mode is off. */
  security: {
    allowedBrowsers: readonly string[];
    allowedExtensionIds: readonly string[];
    peerExecutablePaths?: readonly string[];
  };
  /** v0.20.0: best-effort, informational-only detection of whether a
   * running Chrome/Chromium was launched with
   * `--silent-debugger-extension-api` (see silent-debugger.ts). `detected`
   * is `null` when the probe cannot tell — no Chrome running, tool
   * unavailable, timed out — and the formatter degrades to a neutral line
   * pointing at the README rather than treating that as a failure. */
  silentDebugger: { detected: boolean | null };
  /** Since 0.41.0: the running primary (from its `/version`, `null` when
   * nothing answers it: no server, or one older than 0.41.0) against the
   * version installed on disk. Optional so older report builders still fit. */
  server?: DoctorServerStatus;
  /** Since 0.41.0: every live browser-link bridge process. */
  processes?: DoctorProcess[];
  /** Since 1.4.84: a real hello on the IPC port with the stored token, as an
   * extra session would send it. Present only when the IPC port listens and
   * multi-agent mode is on. */
  ipcHandshake?: DoctorIpcHandshake;
  /** Since 1.4.84, macOS and Linux only: whether `lsof`, the process lookup
   * tool both ports need, is installed. Absent on Windows, or when the check
   * itself failed. */
  lookupTool?: { name: 'lsof'; installed: boolean };
}

/** The outcome of doctor's IPC handshake. `detail`: the primary's reason
 * for `rejected`, otherwise the error text. */
export type DoctorIpcHandshake =
  | { ok: true }
  | {
      ok: false;
      failure: 'no-token' | 'rejected' | 'closed' | 'timeout' | 'error';
      detail: string;
    };

/** How long doctor's IPC handshake may wait for the primary's answer. The
 * primary answers after its process check, which is quick on macOS and
 * Linux and can take a few seconds on Windows. */
export const DOCTOR_HANDSHAKE_TIMEOUT_MS = 4000;

function handshakeFailure(err: unknown): DoctorIpcHandshake {
  if (err instanceof HandshakeError) {
    if (err.failure === 'rejected') {
      return { ok: false, failure: 'rejected', detail: err.reason ?? err.message };
    }
    if (err.failure === 'closed' || err.failure === 'timeout') {
      return { ok: false, failure: err.failure, detail: err.message };
    }
  }
  return {
    ok: false,
    failure: 'error',
    detail: (err instanceof Error ? err.message : String(err)).replace(/\n|\r/g, ' '),
  };
}

/**
 * Open an IPC session the way an extra agent session does (the stored token,
 * the real hello), then close it at once. Never throws and changes nothing:
 * the session holds no claim and ends before this resolves. Bounded by
 * `timeoutMs`; the client is disconnected whenever its attempt ends, even
 * after this has given up on it. `token`: tests pass it (`null` for no
 * token file); otherwise it is read from disk.
 */
export async function probeIpcHandshake(
  host: string,
  port: number,
  opts: { token?: string | null; timeoutMs?: number } = {},
): Promise<DoctorIpcHandshake> {
  try {
    const token = opts.token === undefined ? readToken() : opts.token;
    if (!token) return { ok: false, failure: 'no-token', detail: 'no multi-agent token file' };
    const timeoutMs = opts.timeoutMs ?? DOCTOR_HANDSHAKE_TIMEOUT_MS;
    const client = new IpcClient(() => undefined);
    const attempt = client
      .connect(token, { host, port, handshakeTimeoutMs: timeoutMs })
      .then((): DoctorIpcHandshake => ({ ok: true }), handshakeFailure)
      .finally(() => client.disconnect());
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<DoctorIpcHandshake>((resolve) => {
      timer = setTimeout(() => {
        resolve({ ok: false, failure: 'timeout', detail: 'the primary did not answer in time' });
      }, timeoutMs + 250);
      timer.unref();
    });
    try {
      return await Promise.race([attempt, deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return handshakeFailure(err);
  }
}

/** Whether lsof can be started: only a missing program (ENOENT) counts as
 * not installed; a run that fails otherwise still found it. */
function lsofInstalled(): Promise<boolean> {
  try {
    defaultExecFile('lsof', ['-v'], { timeout: 2000 });
    return Promise.resolve(true);
  } catch (err) {
    return Promise.resolve((err as NodeJS.ErrnoException).code !== 'ENOENT');
  }
}

export type DoctorConfigStatus =
  { state: 'ok' | 'missing'; path: string } | { state: 'unreadable'; path: string; error: string };

export interface DoctorServerStatus {
  running: { version: string; pid: number; startedAt: string } | null;
  installed: string | null;
  outdated: boolean;
}

export interface DoctorProcess {
  pid: number;
  startedAt: string | null;
  command: string;
}

/** Running vs installed. Outdated only when both are known and the running
 * version is lower. */
export function buildServerStatus(
  probe: VersionProbe,
  installed: string | null,
): DoctorServerStatus {
  const running =
    probe.kind === 'version'
      ? { version: probe.info.version, pid: probe.info.pid, startedAt: probe.info.startedAt }
      : null;
  return {
    running,
    installed,
    outdated:
      running !== null && installed !== null && compareSemver(running.version, installed) < 0,
  };
}

function toDoctorProcess(p: ProcessEntry): DoctorProcess {
  return {
    pid: p.pid,
    startedAt: p.startedAt === null ? null : new Date(p.startedAt).toISOString(),
    command: shortCommand(p.command),
  };
}

/** The part of the report read from local files: synchronous and cheap. */
type DoctorLocal = Pick<
  DoctorReport,
  'multiAgent' | 'clients' | 'extension' | 'map' | 'security' | 'config'
>;

function collectLocal(): DoctorLocal {
  const clients = INSTALLERS.map((i) => {
    let d: ReturnType<typeof i.detect> & { configError?: string };
    try {
      d = i.detect();
    } catch (error) {
      d = {
        installed: true,
        registered: false,
        configPath: i.configPath(),
        configError: error instanceof Error ? error.message : String(error),
      };
    }
    const instructions = INSTRUCTIONS_INSTALLERS.find(
      (installer) => installer.id === i.id,
    )?.detect();
    return {
      id: i.id,
      displayName: i.displayName,
      ...d,
      instructions: instructions && { state: instructions.state, filePath: instructions.filePath },
    };
  });

  const extPath = resolveExtensionPath();
  const dbPath = getDbPath();
  const dbExists = existsSync(dbPath);
  const sizeBytes = dbExists ? statSync(dbPath).size : 0;
  let apps = 0;
  if (dbExists) {
    try {
      apps = listApps().length;
    } catch {
      apps = -1;
    }
  }
  const read = readConfig();
  if (read.state === 'unreadable') {
    // No setting is known: the multi-agent mode is unknown, and the gate
    // accepts no extension at all while the file stays unreadable.
    return {
      multiAgent: { enabled: null, autoReelect: null },
      clients,
      extension: { path: extPath },
      map: { dbPath, exists: dbExists, sizeBytes, apps },
      security: { allowedBrowsers: getAllowedBrowsers(), allowedExtensionIds: [] },
      config: { state: 'unreadable', path: read.path, error: read.error },
    };
  }
  const cfg = read.config;
  return {
    multiAgent: { enabled: cfg.multiAgent === true, autoReelect: cfg.autoReelect === true },
    clients,
    extension: { path: extPath },
    map: { dbPath, exists: dbExists, sizeBytes, apps },
    security: securityReport(cfg),
    config: { state: read.state, path: read.path },
  };
}

/** What the bridge's handshake gate accepts under `cfg`: the browser names,
 * the extension ids (pinned first) and, in strict mode, the paths. */
export function securityReport(cfg: BrowserLinkConfig): DoctorReport['security'] {
  return {
    allowedBrowsers: getAllowedBrowsers(),
    allowedExtensionIds: allowedExtensionIds(cfg.allowedExtensionIds),
    ...(cfg.peerExecutablePaths !== undefined
      ? { peerExecutablePaths: cfg.peerExecutablePaths }
      : {}),
  };
}

/** Injectable probes, so tests pin the concurrency without touching the OS. */
export interface DoctorDeps {
  checkPort: (host: string, port: number) => Promise<PortStatus>;
  detectSilentDebugger: () => Promise<SilentDebuggerDetection>;
  probeVersion: (port: number) => Promise<VersionProbe>;
  listBridgeProcesses: () => Promise<ProcessEntry[]>;
  readInstalledVersion: () => string | null;
  collectLocal: () => DoctorLocal;
  platform: () => NodeJS.Platform;
  lookupToolInstalled: () => Promise<boolean>;
  ipcHandshake: (host: string, port: number) => Promise<DoctorIpcHandshake>;
}

const DEFAULT_DEPS: DoctorDeps = {
  checkPort: (host, port) => checkPort(host, port),
  detectSilentDebugger: () => detectSilentDebuggerFlag(),
  probeVersion: (port) => probeVersion(port),
  listBridgeProcesses: () => listBridgeProcessesAsync(),
  readInstalledVersion,
  collectLocal,
  platform: () => process.platform,
  lookupToolInstalled: lsofInstalled,
  ipcHandshake: (host, port) => probeIpcHandshake(host, port),
};

export async function runDoctor(overrides: Partial<DoctorDeps> = {}): Promise<DoctorReport> {
  const deps: DoctorDeps = { ...DEFAULT_DEPS, ...overrides };
  // Every slow probe is independent: start them all before awaiting any, so
  // the run lasts as long as the slowest one (the WMI/ps process scans),
  // not their sum. The local file reads run while they are in flight.
  const wsCheck = deps.checkPort(WS_HOST, WS_PORT);
  const ipcCheck = deps.checkPort(IPC_HOST, IPC_PORT);
  const pending = Promise.all([
    wsCheck,
    ipcCheck,
    deps.detectSilentDebugger(),
    deps.probeVersion(WS_PORT),
    deps.listBridgeProcesses(),
  ]);
  // lsof is what both ports use to identify a peer on macOS and Linux.
  const os = deps.platform();
  const lookupTool: Promise<DoctorReport['lookupTool']> =
    os === 'linux' || os === 'darwin'
      ? Promise.resolve()
          .then(() => deps.lookupToolInstalled())
          .then(
            (installed) => ({ name: 'lsof', installed }) as const,
            () => undefined,
          )
      : Promise.resolve(undefined);
  const local = deps.collectLocal();
  // The handshake needs a listening port, so it starts once that probe
  // answers, still alongside the slower ones.
  const handshake: Promise<DoctorIpcHandshake | undefined> =
    local.multiAgent.enabled === true
      ? ipcCheck.then((ipc) =>
          ipc.listening
            ? Promise.resolve()
                .then(() => deps.ipcHandshake(IPC_HOST, IPC_PORT))
                .catch(handshakeFailure)
            : undefined,
        )
      : Promise.resolve(undefined);
  const [[ws, ipc, silentDebugger, versionProbe, bridgeProcesses], ipcHandshake, lookup] =
    await Promise.all([pending, handshake, lookupTool]);

  return {
    ws: { ...ws, host: WS_HOST, port: WS_PORT },
    ipc: { ...ipc, host: IPC_HOST, port: IPC_PORT },
    ...local,
    silentDebugger,
    server: buildServerStatus(versionProbe, deps.readInstalledVersion()),
    processes: bridgeProcesses.map(toDoctorProcess),
    ...(ipcHandshake === undefined ? {} : { ipcHandshake }),
    ...(lookup === undefined ? {} : { lookupTool: lookup }),
  };
}

function symbol(ok: boolean): string {
  return ok ? '✓' : '✗';
}

/** Wrap `text` in the ANSI red SGR sequence so terminals (and Ink, which
 * passes ANSI codes through) render it red. We intentionally avoid pulling
 * a colour library into the doctor formatter — one escape pair is cheaper
 * than a dependency. The reset ([39m) only restores the default
 * foreground colour so the rest of the line keeps its surrounding style.
 *
 * Escalating outdated agent-instructions blocks to red was the v0.8.3 ask:
 * yellow was being ignored. Red + a follow-up subline makes the state
 * impossible to miss. */
const RED = '[31m';
const RED_RESET = '[39m';

function red(text: string): string {
  return `${RED}${text}${RED_RESET}`;
}

interface DoctorI18n {
  title: string;
  wsBridge: string;
  wsHint: string;
  clientsHeader: string;
  clientNotInstalled: string;
  clientRegistered: string;
  clientNotRegistered: string;
  clientConfig: string;
  clientConfigError: string;
  clientConfigErrorDetail: string;
  clientInstructions: string;
  instructionsInstalled: (version: string | null) => string;
  instructionsOutdated: (version: string | null) => string;
  /** Subline shown directly below an outdated client — names the
   * installed version (or "legacy" for the unversioned case) and tells
   * the user a refresh is recommended. Surfaced in red along with the
   * status label so the outdated state is impossible to miss. */
  instructionsOutdatedSubline: (version: string | null) => string;
  instructionsNotInstalled: string;
  instructionsNoFile: string;
  instructionsCorrupt: string;
  extensionHeader: string;
  extensionNotFound: string;
  /** v0.20.0: informational-only check — never a ✓/✗ pass-fail, since
   * neither state is wrong. See silent-debugger.ts. */
  silentDebuggerHeader: string;
  silentDebuggerDetected: string;
  silentDebuggerNotDetected: string;
  silentDebuggerUnknown: string;
  mapHeader: string;
  mapPath: string;
  mapNotCreated: string;
  mapSize: string;
  mapApps: string;
  processBinding: string;
  processBindingNone: string;
  processBindingOk: (n: number) => string;
  strictPathsOff: string;
  strictPathsOn: (n: number) => string;
  extensionIdsHeader: string;
  extensionIdPinned: string;
  multiAgentHeader: string;
  multiAgentMode: string;
  autoReelect: string;
  on: string;
  off: string;
  ipcLine: string;
  ipcListening: string;
  ipcFree: string;
  handshakeLine: string;
  handshakeOk: string;
  handshakeRejected: (reason: string) => string;
  handshakeClosed: string;
  handshakeTimeout: string;
  handshakeNoToken: string;
  lookupToolMissing: string;
  serverRunning: (version: string, pid: number) => string;
  serverNoVersion: string;
  serverInstalled: (version: string | null) => string;
  serverOutdated: string;
  processesHeader: string;
  processesNone: string;
  processStarted: (iso: string) => string;
  configHeader: string;
  configUnreadable: (path: string) => string;
  configError: string;
  configRefusing: string;
  configWaysOut: string;
  configGateRefusesAll: string;
  configUnknown: string;
}

const DOCTOR_I18N: Record<Language, DoctorI18n> = {
  en: {
    title: 'browser-link doctor',
    wsBridge: 'WebSocket bridge',
    wsHint:
      '                   (the server is launched by your MCP client; open Claude Code / OpenCode / Copilot CLI to start it)',
    clientsHeader: 'MCP clients:',
    clientNotInstalled: '✗ not installed',
    clientRegistered: '✓ registered',
    clientNotRegistered: '⚠ installed but not registered',
    clientConfig: 'config:',
    clientConfigError: '✗ config could not be read',
    clientConfigErrorDetail: 'error:',
    clientInstructions: 'instructions:',
    instructionsInstalled: (v) => (v === null ? `✓ installed (legacy)` : `✓ installed (v${v})`),
    instructionsOutdated: (v) => (v === null ? `⚠ outdated (legacy)` : `⚠ outdated (v${v})`),
    instructionsOutdatedSubline: (v) =>
      v === null
        ? 'outdated since legacy — refresh recommended.'
        : `outdated since v${v} — refresh recommended.`,
    instructionsNotInstalled: '· not installed',
    instructionsNoFile: '· file not present',
    instructionsCorrupt: '⚠ multiple blocks — resolve manually',
    extensionHeader: 'Chrome extension assets:',
    extensionNotFound: 'not found (run `browser-link extension` for guidance)',
    silentDebuggerHeader: 'Chrome debugger infobar:',
    silentDebuggerDetected:
      '  ✓ --silent-debugger-extension-api detected — the infobar is suppressed for ALL debugger-API extensions, not just this one.',
    silentDebuggerNotDetected:
      '  · not detected — Chrome will show "started debugging this browser" while a tab is connected. See README > FAQ: silencing the debugger infobar.',
    silentDebuggerUnknown:
      '  · could not determine (no Chrome/Chromium process found, or detection unsupported here). See README > FAQ: silencing the debugger infobar.',
    mapHeader: 'Map DB:',
    mapPath: 'path:',
    mapNotCreated: '  (not created yet — will be initialized on first run)',
    mapSize: 'size:',
    mapApps: 'apps tracked:',
    processBinding: 'Process binding:',
    processBindingNone: '  ✗ no allowlist for this OS — incoming WS connections will be rejected.',
    processBindingOk: (n) =>
      `  ✓ accepts WS connections only from processes run by your OS user with one of ${n} known browser binaries.`,
    extensionIdsHeader: '  Extension ids allowed to connect (Origin chrome-extension://<id>):',
    extensionIdPinned: 'pinned',
    strictPathsOff: '  Strict path mode (peerExecutablePaths): off',
    strictPathsOn: (n) =>
      n === 0
        ? '  Strict path mode (peerExecutablePaths): on, no valid absolute path — every peer is refused.'
        : `  Strict path mode (peerExecutablePaths): on, ${n} ${n === 1 ? 'path' : 'paths'}:`,
    multiAgentHeader: 'Multi-agent:',
    multiAgentMode: '  Mode             ',
    autoReelect: '  Auto-reelect     ',
    on: 'on',
    off: 'off',
    ipcLine: '  IPC port         ',
    ipcListening: 'listening (a primary is running)',
    ipcFree: 'free (no primary on this machine)',
    handshakeLine: '  IPC handshake    ',
    handshakeOk: '✓ an extra session can connect',
    handshakeRejected: (reason) => `✗ the primary refused it: ${reason}`,
    handshakeClosed: '✗ the primary closed the connection without giving a reason (see its log)',
    handshakeTimeout: '✗ the primary did not answer in time',
    handshakeNoToken: '✗ the multi-agent token file is missing',
    lookupToolMissing:
      '  ✗ lsof is not installed: tabs and extra sessions cannot connect without it. Install lsof and restart your agent.',
    serverRunning: (v, pid) => `running ${v} (pid ${pid})`,
    serverNoVersion: 'running: no /version answer (none, or older than 0.41.0)',
    serverInstalled: (v) => `installed ${v ?? 'unknown'}`,
    serverOutdated: 'outdated, run `browser-link stop` and restart your agent',
    processesHeader: 'Live browser-link processes:',
    processesNone: 'none',
    processStarted: (iso) => `(started ${iso})`,
    configHeader: 'Config file:',
    configUnreadable: (path) => `✗ cannot be read: ${path}`,
    configError: 'error:',
    configRefusing:
      '  browser-link refuses to work until it is fixed: no tool call runs and no browser connects.',
    configWaysOut:
      '  Two ways out: fix the file by hand so it holds one JSON object, or run `browser-link config restore-defaults`.',
    configGateRefusesAll: '  ✗ every WS connection is refused while config.json cannot be read.',
    configUnknown: 'unknown (config.json cannot be read)',
  },
  es: {
    title: 'browser-link doctor',
    wsBridge: 'Puente WebSocket',
    wsHint:
      '                   (lo arranca tu cliente MCP; abrí Claude Code / OpenCode / Copilot CLI para iniciarlo)',
    clientsHeader: 'Clientes MCP:',
    clientNotInstalled: '✗ no instalado',
    clientRegistered: '✓ registrado',
    clientNotRegistered: '⚠ instalado pero no registrado',
    clientConfig: 'config:',
    clientConfigError: '✗ no se pudo leer la config',
    clientConfigErrorDetail: 'error:',
    clientInstructions: 'instrucciones:',
    instructionsInstalled: (v) => (v === null ? `✓ instaladas (legacy)` : `✓ instaladas (v${v})`),
    instructionsOutdated: (v) =>
      v === null ? `⚠ desactualizadas (legacy)` : `⚠ desactualizadas (v${v})`,
    instructionsOutdatedSubline: (v) =>
      v === null
        ? 'desactualizadas desde legacy — se recomienda refrescar.'
        : `desactualizadas desde v${v} — se recomienda refrescar.`,
    instructionsNotInstalled: '· no instaladas',
    instructionsNoFile: '· sin archivo',
    instructionsCorrupt: '⚠ múltiples bloques — resolvé a mano',
    extensionHeader: 'Assets de la extensión de Chrome:',
    extensionNotFound: 'no encontrada (corré `browser-link extension` para la guía)',
    silentDebuggerHeader: 'Barra del depurador de Chrome:',
    silentDebuggerDetected:
      '  ✓ se detectó --silent-debugger-extension-api — la barra queda silenciada para TODAS las extensiones que usan la API de depurador, no solo esta.',
    silentDebuggerNotDetected:
      '  · no detectada — Chrome va a mostrar "empezó a depurar este navegador" mientras haya una pestaña conectada. Ver README > FAQ: silenciar la barra del depurador.',
    silentDebuggerUnknown:
      '  · no se pudo determinar (no se encontró proceso de Chrome/Chromium, o la detección no está disponible acá). Ver README > FAQ: silenciar la barra del depurador.',
    mapHeader: 'Base de datos del mapa:',
    mapPath: 'ruta:',
    mapNotCreated: '  (todavía no se creó — se inicializa en el primer arranque)',
    mapSize: 'tamaño:',
    mapApps: 'apps registradas:',
    processBinding: 'Validación por proceso:',
    processBindingNone: '  ✗ sin allowlist para este SO — las conexiones WS entrantes se rechazan.',
    processBindingOk: (n) =>
      `  ✓ acepta conexiones WS solo de procesos de tu usuario del SO con uno de ${n} binarios de navegador conocidos.`,
    extensionIdsHeader:
      '  Ids de extensión que pueden conectarse (Origin chrome-extension://<id>):',
    extensionIdPinned: 'fijado',
    strictPathsOff: '  Modo estricto por ruta (peerExecutablePaths): desactivado',
    strictPathsOn: (n) =>
      n === 0
        ? '  Modo estricto por ruta (peerExecutablePaths): activado, sin ninguna ruta absoluta válida — se rechaza todo.'
        : `  Modo estricto por ruta (peerExecutablePaths): activado, ${n} ${n === 1 ? 'ruta' : 'rutas'}:`,
    multiAgentHeader: 'Multi-agente:',
    multiAgentMode: '  Modo             ',
    autoReelect: '  Re-elección auto ',
    on: 'activado',
    off: 'desactivado',
    ipcLine: '  Puerto IPC       ',
    ipcListening: 'escuchando (hay un primary corriendo)',
    ipcFree: 'libre (no hay primary en esta máquina)',
    handshakeLine: '  Handshake IPC    ',
    handshakeOk: '✓ una sesión extra puede conectarse',
    handshakeRejected: (reason) => `✗ el primary la rechazó: ${reason}`,
    handshakeClosed: '✗ el primary cerró la conexión sin dar un motivo (mirá su log)',
    handshakeTimeout: '✗ el primary no respondió a tiempo',
    handshakeNoToken: '✗ falta el archivo del token multi-agente',
    lookupToolMissing:
      '  ✗ lsof no está instalado: sin él no se pueden conectar pestañas ni sesiones extra. Instalá lsof y reiniciá tu agente.',
    serverRunning: (v, pid) => `corriendo ${v} (pid ${pid})`,
    serverNoVersion: 'corriendo: sin respuesta en /version (ninguno, o anterior a 0.41.0)',
    serverInstalled: (v) => `instalado ${v ?? 'desconocido'}`,
    serverOutdated: 'desactualizado, corré `browser-link stop` y reiniciá tu agente',
    processesHeader: 'Procesos browser-link vivos:',
    processesNone: 'ninguno',
    processStarted: (iso) => `(arrancó ${iso})`,
    configHeader: 'Archivo de config:',
    configUnreadable: (path) => `✗ no se puede leer: ${path}`,
    configError: 'error:',
    configRefusing:
      '  browser-link se niega a funcionar hasta que se arregle: no corre ninguna llamada a tools y no se conecta ningún navegador.',
    configWaysOut:
      '  Dos salidas: arreglá el archivo a mano para que tenga un objeto JSON, o corré `browser-link config restore-defaults`.',
    configGateRefusesAll: '  ✗ se rechaza toda conexión WS mientras no se pueda leer config.json.',
    configUnknown: 'desconocido (no se puede leer config.json)',
  },
};

export function formatDoctor(r: DoctorReport, language: Language = 'en'): string {
  const t = DOCTOR_I18N[language];
  const lines: string[] = [];
  lines.push(t.title);
  lines.push('');
  lines.push(`${t.wsBridge}  ${symbol(r.ws.listening)} ${r.ws.host}:${r.ws.port} — ${r.ws.detail}`);
  if (!r.ws.listening) {
    lines.push(t.wsHint);
  }
  if (r.server) {
    const running = r.server.running
      ? t.serverRunning(r.server.running.version, r.server.running.pid)
      : t.serverNoVersion;
    const versions = `${running} / ${t.serverInstalled(r.server.installed)}`;
    lines.push(
      r.server.outdated ? `  ${red(`${versions} → ${t.serverOutdated}`)}` : `  ${versions}`,
    );
  }
  if (r.processes) {
    if (r.processes.length === 0) {
      lines.push(`${t.processesHeader} ${t.processesNone}`);
    } else {
      lines.push(t.processesHeader);
      for (const p of r.processes) {
        const started = p.startedAt ? `  ${t.processStarted(p.startedAt)}` : '';
        lines.push(`  PID ${p.pid}  ${p.command}${started}`);
      }
    }
  }
  // Shown only when it fails, so a readable or missing file prints exactly
  // what it printed before.
  const unreadableConfig = r.config?.state === 'unreadable' ? r.config : null;
  const configUnreadable = unreadableConfig !== null;
  if (unreadableConfig) {
    lines.push('');
    lines.push(`${t.configHeader}  ${red(t.configUnreadable(unreadableConfig.path))}`);
    lines.push(`  ${t.configError} ${red(unreadableConfig.error)}`);
    lines.push(t.configRefusing);
    lines.push(t.configWaysOut);
  }
  lines.push('');
  lines.push(t.clientsHeader);
  for (const c of r.clients) {
    const status =
      c.configError !== undefined
        ? red(t.clientConfigError)
        : !c.installed
          ? t.clientNotInstalled
          : c.registered
            ? t.clientRegistered
            : t.clientNotRegistered;
    lines.push(`  ${c.displayName.padEnd(20)} ${status}`);
    lines.push(`  ${' '.repeat(20)} ${t.clientConfig} ${c.configPath}`);
    if (c.configError !== undefined) {
      lines.push(`  ${' '.repeat(20)} ${t.clientConfigErrorDetail} ${red(c.configError)}`);
    }
    if (!c.instructions) continue;
    const instr = c.instructions.state;
    let instrLabel: string;
    let outdatedSubline: string | null = null;
    switch (instr.kind) {
      case 'installed':
        instrLabel = t.instructionsInstalled(instr.version);
        break;
      case 'installed-outdated':
        // v0.8.3: escalate outdated from yellow to red, and add an
        // explanatory subline. Yellow blended in with the "not registered"
        // warning and users were ignoring it.
        instrLabel = red(t.instructionsOutdated(instr.version));
        outdatedSubline = red(t.instructionsOutdatedSubline(instr.version));
        break;
      case 'not-installed':
        instrLabel = t.instructionsNotInstalled;
        break;
      case 'no-file':
        instrLabel = t.instructionsNoFile;
        break;
      case 'corrupt':
        instrLabel = t.instructionsCorrupt;
        break;
    }
    lines.push(
      `  ${' '.repeat(20)} ${t.clientInstructions} ${instrLabel} (${c.instructions.filePath})`,
    );
    if (outdatedSubline !== null) {
      // Indent so the subline aligns under the instructions: label.
      lines.push(
        `  ${' '.repeat(20)} ${' '.repeat(t.clientInstructions.length)} ${outdatedSubline}`,
      );
    }
  }
  lines.push('');
  lines.push(t.extensionHeader);
  if (r.extension.path) {
    lines.push(`  ${symbol(true)} ${r.extension.path}`);
  } else {
    lines.push(`  ${symbol(false)} ${t.extensionNotFound}`);
  }
  lines.push('');
  lines.push(t.silentDebuggerHeader);
  if (r.silentDebugger.detected === true) {
    lines.push(t.silentDebuggerDetected);
  } else if (r.silentDebugger.detected === false) {
    lines.push(t.silentDebuggerNotDetected);
  } else {
    lines.push(t.silentDebuggerUnknown);
  }
  lines.push('');
  lines.push(t.mapHeader);
  lines.push(`  ${t.mapPath} ${r.map.dbPath}`);
  if (!r.map.exists) {
    lines.push(t.mapNotCreated);
  } else {
    lines.push(`  ${t.mapSize} ${r.map.sizeBytes} bytes`);
    lines.push(`  ${t.mapApps} ${r.map.apps}`);
  }
  lines.push('');
  lines.push(t.processBinding);
  if (r.security.allowedBrowsers.length === 0) {
    lines.push(t.processBindingNone);
  } else {
    lines.push(t.processBindingOk(r.security.allowedBrowsers.length));
    lines.push(
      `    (${r.security.allowedBrowsers.slice(0, 4).join(', ')}${r.security.allowedBrowsers.length > 4 ? ', …' : ''})`,
    );
  }
  if (r.lookupTool?.installed === false) {
    lines.push(red(t.lookupToolMissing));
  }
  if (configUnreadable) {
    lines.push(red(t.configGateRefusesAll));
  } else {
    lines.push(t.extensionIdsHeader);
    for (const id of r.security.allowedExtensionIds) {
      lines.push(
        `    ${id} (${id === PINNED_EXTENSION_ID ? t.extensionIdPinned : 'allowedExtensionIds'})`,
      );
    }
    const strictPaths = r.security.peerExecutablePaths;
    if (strictPaths === undefined) {
      lines.push(t.strictPathsOff);
    } else {
      lines.push(t.strictPathsOn(strictPaths.length));
      for (const p of strictPaths) lines.push(`    ${p}`);
    }
  }
  const onOff = (value: boolean | null): string =>
    value === null ? t.configUnknown : value ? t.on : t.off;
  lines.push('');
  lines.push(t.multiAgentHeader);
  lines.push(`${t.multiAgentMode}${onOff(r.multiAgent.enabled)}`);
  lines.push(`${t.autoReelect}${onOff(r.multiAgent.autoReelect)}`);
  lines.push(`${t.ipcLine}${r.ipc.listening ? t.ipcListening : t.ipcFree}`);
  const handshake = r.ipcHandshake;
  if (handshake) {
    lines.push(
      `${t.handshakeLine}${handshake.ok ? t.handshakeOk : red(handshakeText(handshake, t))}`,
    );
  }
  return lines.join('\n');
}

function handshakeText(failed: Extract<DoctorIpcHandshake, { ok: false }>, t: DoctorI18n): string {
  switch (failed.failure) {
    case 'rejected':
      return t.handshakeRejected(failed.detail);
    case 'closed':
      return t.handshakeClosed;
    case 'timeout':
      return t.handshakeTimeout;
    case 'no-token':
      return t.handshakeNoToken;
    case 'error':
      return `✗ ${failed.detail}`;
  }
}
