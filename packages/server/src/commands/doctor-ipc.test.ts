import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo, type Server as NetServer } from 'node:net';
import * as paths from '../map/paths.js';
import { IPC_HOST, IPC_PORT } from '../bridge/protocol.js';
import { IPC_PEER_REFUSAL, IpcServer } from '../bridge/server.js';
import type { DispatchDeps } from '../bridge/dispatch.js';
import { PINNED_EXTENSION_ID } from '../auth/extension-id.js';
import {
  formatDoctor,
  probeIpcHandshake,
  runDoctor,
  type DoctorDeps,
  type DoctorReport,
} from './doctor.js';

/* doctor's multi-agent checks: a real hello on the IPC port with the stored
 * token, and whether lsof (the process lookup tool on macOS and Linux) is
 * installed. */

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

let dataDir: string;
let server: IpcServer | null = null;
let raw: NetServer | null = null;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-doctor-ipc-'));
  vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  if (server) await server.stop();
  server = null;
  if (raw) await new Promise<void>((r) => raw!.close(() => r()));
  raw = null;
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

async function rawServer(onSocket: Parameters<typeof createServer>[0]): Promise<number> {
  raw = createServer(onSocket);
  await new Promise<void>((r) => raw!.listen(0, '127.0.0.1', () => r()));
  return (raw.address() as AddressInfo).port;
}

describe('probeIpcHandshake', () => {
  test('a primary that accepts the stored token: ok, and the session is closed again', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: async () => ({ pid: process.pid, binaryName: 'node' }),
    });
    await server.start();
    const { host, port } = server.boundAddress();
    expect(await probeIpcHandshake(host, port)).toEqual({ ok: true });
    for (let i = 0; i < 50 && server.sessionCount() > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(server.sessionCount()).toBe(0);
  });

  test('a primary that refuses this process: the reason it gave', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: async () => ({ ok: false, cause: 'command-missing' }),
    });
    await server.start();
    const { host, port } = server.boundAddress();
    expect(await probeIpcHandshake(host, port)).toEqual({
      ok: false,
      failure: 'rejected',
      detail: IPC_PEER_REFUSAL.lookupToolMissing,
    });
  });

  test('a primary that closes without a reason', async () => {
    const port = await rawServer((socket) => {
      socket.once('data', () => socket.destroy());
    });
    expect(await probeIpcHandshake('127.0.0.1', port, { token: 'stored' })).toEqual({
      ok: false,
      failure: 'closed',
      detail: 'Primary closed the connection without giving a reason.',
    });
  });

  test('a primary that never answers: bounded by the timeout', async () => {
    // Reads (and drops) what arrives, so it sees the client close.
    const port = await rawServer((socket) => socket.resume());
    const t0 = performance.now();
    const result = await probeIpcHandshake('127.0.0.1', port, { token: 'stored', timeoutMs: 300 });
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(result).toMatchObject({ ok: false, failure: 'timeout' });
  });

  test('no token file: no connection is made', async () => {
    let connections = 0;
    const port = await rawServer(() => {
      connections++;
    });
    expect(await probeIpcHandshake('127.0.0.1', port, { token: null })).toMatchObject({
      ok: false,
      failure: 'no-token',
    });
    expect(connections).toBe(0);
  });

  test('never throws: a closed port is a failure, not an exception', async () => {
    const port = await rawServer(() => undefined);
    await new Promise<void>((r) => raw!.close(() => r()));
    raw = null;
    expect(await probeIpcHandshake('127.0.0.1', port, { token: 'stored' })).toMatchObject({
      ok: false,
      failure: 'error',
    });
  });
});

/** Every probe answers at once; overrides replace some. */
function deps(overrides: Partial<DoctorDeps> = {}): Partial<DoctorDeps> {
  return {
    checkPort: async () => ({ listening: true, detail: 'listening' }),
    detectSilentDebugger: async () => ({ detected: null }),
    probeVersion: async () => ({ kind: 'unreachable' }) as const,
    listBridgeProcesses: async () => [],
    readInstalledVersion: () => '1.4.84',
    collectLocal: () => ({
      multiAgent: { enabled: true, autoReelect: true },
      clients: [],
      extension: { path: null },
      map: { dbPath: 'map.db', exists: false, sizeBytes: 0, apps: 0 },
      security: { allowedBrowsers: [], allowedExtensionIds: [] },
    }),
    platform: () => 'linux',
    lookupToolInstalled: async () => true,
    ipcHandshake: async () => ({ ok: true }),
    ...overrides,
  };
}

describe('runDoctor — the IPC handshake', () => {
  test('runs against the IPC port when it listens and multi-agent mode is on', async () => {
    const handshake = vi.fn<DoctorDeps['ipcHandshake']>(async () => ({
      ok: false,
      failure: 'rejected',
      detail: IPC_PEER_REFUSAL.unverified,
    }));
    const report = await runDoctor(deps({ ipcHandshake: handshake }));
    expect(handshake).toHaveBeenCalledWith(IPC_HOST, IPC_PORT);
    expect(report.ipcHandshake).toEqual({
      ok: false,
      failure: 'rejected',
      detail: IPC_PEER_REFUSAL.unverified,
    });
  });

  test('does not run when multi-agent mode is off', async () => {
    const handshake = vi.fn<DoctorDeps['ipcHandshake']>(async () => ({ ok: true }));
    const report = await runDoctor(
      deps({
        ipcHandshake: handshake,
        collectLocal: () => ({
          multiAgent: { enabled: false, autoReelect: false },
          clients: [],
          extension: { path: null },
          map: { dbPath: 'map.db', exists: false, sizeBytes: 0, apps: 0 },
          security: { allowedBrowsers: [], allowedExtensionIds: [] },
        }),
      }),
    );
    expect(handshake).not.toHaveBeenCalled();
    expect(report.ipcHandshake).toBeUndefined();
  });

  test('does not run when nothing listens on the IPC port', async () => {
    const handshake = vi.fn<DoctorDeps['ipcHandshake']>(async () => ({ ok: true }));
    const report = await runDoctor(
      deps({
        ipcHandshake: handshake,
        checkPort: async () => ({ listening: false, detail: 'no MCP server running' }),
      }),
    );
    expect(handshake).not.toHaveBeenCalled();
    expect(report.ipcHandshake).toBeUndefined();
  });

  test('a probe that throws is reported as a failure; doctor still resolves', async () => {
    const report = await runDoctor(
      deps({
        ipcHandshake: () => Promise.reject(new Error('boom')),
        lookupToolInstalled: () => Promise.reject(new Error('boom')),
      }),
    );
    expect(report.ipcHandshake).toEqual({ ok: false, failure: 'error', detail: 'boom' });
    expect(report.lookupTool).toBeUndefined();
  });

  test('the lookup-tool probe starts with the other probes; the handshake once the port answers', async () => {
    const log: string[] = [];
    const releases = new Map<string, () => void>();
    function deferred<T>(name: string, value: T): () => Promise<T> {
      return () => {
        log.push(`start:${name}`);
        return new Promise<T>((resolve) => {
          releases.set(name, () => {
            log.push(`end:${name}`);
            resolve(value);
          });
        });
      };
    }
    const pending = runDoctor(
      deps({
        checkPort: (_host, port) => deferred(`port:${port}`, { listening: true, detail: 'x' })(),
        detectSilentDebugger: deferred('silent', { detected: null }),
        probeVersion: deferred('version', { kind: 'unreachable' } as const),
        listBridgeProcesses: deferred('processes', []),
        lookupToolInstalled: deferred('lsof', true),
        ipcHandshake: deferred('handshake', { ok: true } as const),
      }),
    );
    await Promise.resolve();
    expect(log).toEqual([
      'start:port:17529',
      'start:port:17530',
      'start:silent',
      'start:version',
      'start:processes',
      'start:lsof',
    ]);
    releases.get('port:17530')?.();
    for (let i = 0; i < 5 && !log.includes('start:handshake'); i++) await Promise.resolve();
    expect(log).toContain('start:handshake');
    for (const [name, release] of releases) if (name !== 'port:17530') release();
    releases.get('handshake')?.();
    const report = await pending;
    expect(report.ipcHandshake).toEqual({ ok: true });
    expect(report.lookupTool).toEqual({ name: 'lsof', installed: true });
  });
});

describe('runDoctor — lsof', () => {
  test.each(['linux', 'darwin'] as const)('on %s a missing lsof is reported', async (os) => {
    const report = await runDoctor(
      deps({ platform: () => os, lookupToolInstalled: async () => false }),
    );
    expect(report.lookupTool).toEqual({ name: 'lsof', installed: false });
  });

  test('on Windows it is not checked', async () => {
    const probe = vi.fn(async () => false);
    const report = await runDoctor(deps({ platform: () => 'win32', lookupToolInstalled: probe }));
    expect(probe).not.toHaveBeenCalled();
    expect(report.lookupTool).toBeUndefined();
  });
});

function report(overrides: Partial<DoctorReport> = {}): DoctorReport {
  return {
    ws: { listening: true, detail: 'listening', host: '127.0.0.1', port: 17529 },
    ipc: { listening: true, detail: 'listening', host: '127.0.0.1', port: 17530 },
    multiAgent: { enabled: true, autoReelect: true },
    clients: [],
    extension: { path: null },
    map: { dbPath: 'map.db', exists: false, sizeBytes: 0, apps: 0 },
    security: { allowedBrowsers: ['chrome'], allowedExtensionIds: [PINNED_EXTENSION_ID] },
    silentDebugger: { detected: null },
    ...overrides,
  };
}

const RED = '\x1b[31m';
const RESET = '\x1b[39m';

describe('formatDoctor — the IPC handshake and lsof', () => {
  test.each<[DoctorReport['ipcHandshake'], string, string]>([
    [
      { ok: true },
      '  IPC handshake    ✓ an extra session can connect',
      '  Handshake IPC    ✓ una sesión extra puede conectarse',
    ],
    [
      { ok: false, failure: 'rejected', detail: IPC_PEER_REFUSAL.unverified },
      `  IPC handshake    ${RED}✗ the primary refused it: ${IPC_PEER_REFUSAL.unverified}${RESET}`,
      `  Handshake IPC    ${RED}✗ el primary la rechazó: ${IPC_PEER_REFUSAL.unverified}${RESET}`,
    ],
    [
      {
        ok: false,
        failure: 'closed',
        detail: 'Primary closed the connection without giving a reason.',
      },
      `  IPC handshake    ${RED}✗ the primary closed the connection without giving a reason (see its log)${RESET}`,
      `  Handshake IPC    ${RED}✗ el primary cerró la conexión sin dar un motivo (mirá su log)${RESET}`,
    ],
    [
      { ok: false, failure: 'timeout', detail: 'Handshake timed out — primary did not reply.' },
      `  IPC handshake    ${RED}✗ the primary did not answer in time${RESET}`,
      `  Handshake IPC    ${RED}✗ el primary no respondió a tiempo${RESET}`,
    ],
    [
      { ok: false, failure: 'no-token', detail: 'no token' },
      `  IPC handshake    ${RED}✗ the multi-agent token file is missing${RESET}`,
      `  Handshake IPC    ${RED}✗ falta el archivo del token multi-agente${RESET}`,
    ],
    [
      { ok: false, failure: 'error', detail: 'connect ECONNREFUSED' },
      `  IPC handshake    ${RED}✗ connect ECONNREFUSED${RESET}`,
      `  Handshake IPC    ${RED}✗ connect ECONNREFUSED${RESET}`,
    ],
  ])('%j', (ipcHandshake, en, es) => {
    expect(formatDoctor(report({ ipcHandshake }), 'en').split('\n')).toContain(en);
    expect(formatDoctor(report({ ipcHandshake }), 'es').split('\n')).toContain(es);
  });

  test('without a handshake result no handshake line is printed', () => {
    expect(formatDoctor(report(), 'en')).not.toContain('IPC handshake');
    expect(formatDoctor(report(), 'es')).not.toContain('Handshake IPC');
  });

  test('a missing lsof is a failed check in both languages', () => {
    const r = report({ lookupTool: { name: 'lsof', installed: false } });
    expect(formatDoctor(r, 'en').split('\n')).toContain(
      `${RED}  ✗ lsof is not installed: tabs and extra sessions cannot connect without it. Install lsof and restart your agent.${RESET}`,
    );
    expect(formatDoctor(r, 'es').split('\n')).toContain(
      `${RED}  ✗ lsof no está instalado: sin él no se pueden conectar pestañas ni sesiones extra. Instalá lsof y reiniciá tu agente.${RESET}`,
    );
  });

  test('an installed lsof, or no check at all, prints nothing about it', () => {
    const installed = report({ lookupTool: { name: 'lsof', installed: true } });
    expect(formatDoctor(installed, 'en')).not.toContain('lsof');
    expect(formatDoctor(report(), 'en')).not.toContain('lsof');
  });
});
