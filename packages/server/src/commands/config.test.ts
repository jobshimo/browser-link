import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as paths from '../map/paths.js';
import {
  getFlowRecordingLine,
  getIdleTtlLine,
  listConfig,
  runConfigCommand,
  setFlowRecording,
  setIdleTtl,
} from './config.js';
import { loadConfig } from '../config.js';
import { IPC_PEER_REFUSAL, IpcServer } from '../bridge/server.js';
import { createServer, type AddressInfo } from 'node:net';
import { generateToken, writeToken } from '../bridge/token.js';
import type { DispatchDeps } from '../bridge/dispatch.js';
import type { PeerProcess } from '../auth/process-identity.js';

const TEST_PEER_LOOKUP = (): Promise<PeerProcess> =>
  Promise.resolve({ pid: process.pid, binaryName: 'node' });

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

let dataDir: string;
let getDataDirSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-config-cmd-'));
  getDataDirSpy = vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
});

afterEach(() => {
  getDataDirSpy.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('getIdleTtlLine / listConfig', () => {
  test('a fresh install shows the value in effect: 30 min, the default (one value, owned by the console)', () => {
    expect(getIdleTtlLine()).toBe('  idle-ttl   30 min (default)');
    expect(getIdleTtlLine('es')).toBe('  idle-ttl   30 min (por defecto)');
    expect(listConfig()).toContain('browser-link config');
  });

  test('reports minutes after a set', async () => {
    await setIdleTtl('15');
    expect(getIdleTtlLine()).toMatch(/15 min/);
  });

  test('reports "never" after set to 0', async () => {
    await setIdleTtl('never');
    expect(getIdleTtlLine()).toMatch(/never/);
  });

  test('es locale uses Spanish labels', async () => {
    await setIdleTtl('20', 'es');
    expect(getIdleTtlLine('es')).toMatch(/20 min/);
    expect(listConfig('es')).toContain('Configuración de browser-link');
  });
});

describe('setIdleTtl parsing + clamping', () => {
  test('accepts "never" and persists 0', async () => {
    await setIdleTtl('never');
    expect(loadConfig().idleTtlMinutes).toBe(0);
  });

  test('accepts "0" as an alias for never', async () => {
    await setIdleTtl('0');
    expect(loadConfig().idleTtlMinutes).toBe(0);
  });

  test('accepts an in-range integer unchanged', async () => {
    await setIdleTtl('45');
    expect(loadConfig().idleTtlMinutes).toBe(45);
  });

  test('clamps an out-of-range integer to the boundary and notes it', async () => {
    const msg = await setIdleTtl('99999');
    expect(loadConfig().idleTtlMinutes).toBe(1440);
    expect(msg).toMatch(/clamped from 99999 to 1440/);
  });

  test('clamps a value below the minimum up to 1', async () => {
    await setIdleTtl('-5');
    expect(loadConfig().idleTtlMinutes).toBe(1);
  });

  test('rejects a non-numeric value with a clear error, without persisting', async () => {
    await expect(setIdleTtl('soon')).rejects.toThrow(/Invalid idle-ttl value/);
    expect(loadConfig().idleTtlMinutes).toBeUndefined();
  });

  test('rejects a decimal value', async () => {
    await expect(setIdleTtl('12.5')).rejects.toThrow(/Invalid idle-ttl value/);
  });

  test('every set stamps a fresh idleTtlUpdatedAt', async () => {
    const before = Date.now();
    await setIdleTtl('10');
    const cfg = loadConfig();
    expect(cfg.idleTtlUpdatedAt).toBeGreaterThanOrEqual(before);
  });
});

describe('setIdleTtl without a running primary', () => {
  test('reports the value was saved and will apply on next connect', async () => {
    const msg = await setIdleTtl('10');
    expect(msg).toMatch(/Idle-disconnect TTL set to 10 min/);
    expect(msg).toMatch(/apply the next time a tab connects/);
  });
});

describe('setIdleTtl with a running primary (live push)', () => {
  let server: IpcServer | null = null;
  let notifiedCalls: Array<{ idleTtlMinutes: number; updatedAt: number }> = [];

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    notifiedCalls = [];
  });

  test('pushes to connected tabs and reports the count', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: (settings) => {
        notifiedCalls.push(settings);
        return 2; // pretend two tabs were notified
      },
    });
    await server.start();
    const { host, port } = server.boundAddress();

    const msg = await setIdleTtl('25', 'en', { host, port });
    expect(msg).toMatch(/Pushed immediately to 2 connected tab\(s\)/);
    expect(notifiedCalls).toHaveLength(1);
    expect(notifiedCalls[0]?.idleTtlMinutes).toBe(25);
  });

  test('reports zero-tabs-connected distinctly from unreachable', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: () => 0,
    });
    await server.start();
    const { host, port } = server.boundAddress();

    const msg = await setIdleTtl('25', 'en', { host, port });
    expect(msg).toMatch(/No tabs are currently connected/);
  });

  test('reports a token rejection distinctly from an unreachable primary', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: () => 1,
    });
    await server.start();
    // Desync the on-disk token from the one the running primary rotated at
    // startup — the situation after a primary restarts mid-command. The
    // hello then gets an explicit hello-reject, which must NOT be reported
    // as "no primary running / multi-agent off".
    writeToken(generateToken());
    const { host, port } = server.boundAddress();

    const msg = await setIdleTtl('25', 'en', { host, port });
    expect(msg).toMatch(/rejected the push/);
    expect(msg).not.toMatch(/Could not reach/);
    // The value itself is still persisted regardless of the push outcome.
    expect(loadConfig().idleTtlMinutes).toBe(25);
  });

  test('a primary that refuses this process is not reported as a stale token', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: async () => ({ ok: false, cause: 'command-missing' }),
      pushSettings: () => 1,
    });
    await server.start();
    const { host, port } = server.boundAddress();

    const en = await setIdleTtl('25', 'en', { host, port });
    expect(en).toContain(
      ` A running primary refused this connection: ${IPC_PEER_REFUSAL.lookupToolMissing} The value is saved and applies the next time a tab connects.`,
    );
    expect(en).not.toMatch(/token/);
    const es = await setIdleTtl('25', 'es', { host, port });
    expect(es).toContain(
      ` Un primary en ejecución rechazó esta conexión: ${IPC_PEER_REFUSAL.lookupToolMissing} El valor quedó guardado y se aplicará la próxima vez que una pestaña se conecte.`,
    );
    expect(es).not.toMatch(/token/);
  });

  test('a primary that closes without a reason is named as such', async () => {
    const raw = createServer((socket) => {
      socket.once('data', () => socket.destroy());
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', () => r()));
    try {
      writeToken(generateToken());
      const port = (raw.address() as AddressInfo).port;
      const en = await setIdleTtl('25', 'en', { host: '127.0.0.1', port });
      expect(en).toContain(
        ' A running primary closed the connection without giving a reason (see its log). The value is saved and applies the next time a tab connects.',
      );
      const es = await setIdleTtl('25', 'es', { host: '127.0.0.1', port });
      expect(es).toContain(
        ' Un primary en ejecución cerró la conexión sin dar un motivo (mirá su log). El valor quedó guardado y se aplicará la próxima vez que una pestaña se conecte.',
      );
    } finally {
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });
});

describe('getFlowRecordingLine / listConfig', () => {
  test('reports "not set via CLI" for a fresh install', () => {
    expect(getFlowRecordingLine()).toMatch(/not set via CLI/);
    expect(listConfig()).toContain('flow-recording');
  });

  test('reports enabled after set to on', async () => {
    await setFlowRecording('on');
    expect(getFlowRecordingLine()).toMatch(/^\s*flow-recording\s+enabled$/);
  });

  test('reports disabled after set to off', async () => {
    await setFlowRecording('off');
    expect(getFlowRecordingLine()).toMatch(/^\s*flow-recording\s+disabled$/);
  });

  test('es locale uses Spanish labels', async () => {
    await setFlowRecording('on', 'es');
    expect(getFlowRecordingLine('es')).toMatch(/habilitado/);
  });
});

describe('setFlowRecording parsing', () => {
  test.each(['on', 'true', 'enabled', 'enable', '1'])('accepts "%s" as enabled', async (raw) => {
    await setFlowRecording(raw);
    expect(loadConfig().flowRecordingEnabled).toBe(true);
  });

  test.each(['off', 'false', 'disabled', 'disable', '0'])(
    'accepts "%s" as disabled',
    async (raw) => {
      await setFlowRecording(raw);
      expect(loadConfig().flowRecordingEnabled).toBe(false);
    },
  );

  test('is case-insensitive and trims whitespace', async () => {
    await setFlowRecording('  ON  ');
    expect(loadConfig().flowRecordingEnabled).toBe(true);
  });

  test('rejects an unrecognized value with a clear error, without persisting', async () => {
    await expect(setFlowRecording('maybe')).rejects.toThrow(/Invalid flow-recording value/);
    expect(loadConfig().flowRecordingEnabled).toBeUndefined();
  });

  test('every set stamps a fresh flowRecordingUpdatedAt', async () => {
    const before = Date.now();
    await setFlowRecording('on');
    const cfg = loadConfig();
    expect(cfg.flowRecordingUpdatedAt).toBeGreaterThanOrEqual(before);
  });
});

describe('setFlowRecording without a running primary', () => {
  test('reports the value was saved and will apply on next connect', async () => {
    const msg = await setFlowRecording('on');
    expect(msg).toMatch(/Flow recording set to enabled/);
    expect(msg).toMatch(/apply the next time a tab connects/);
  });
});

describe('setFlowRecording with a running primary (live push)', () => {
  let server: IpcServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
  });

  test('pushes to connected tabs and reports the count', async () => {
    const notifiedCalls: unknown[] = [];
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: (settings) => {
        notifiedCalls.push(settings);
        return 3;
      },
    });
    await server.start();
    const { host, port } = server.boundAddress();

    const msg = await setFlowRecording('on', 'en', { host, port });
    expect(msg).toMatch(/Pushed immediately to 3 connected tab\(s\)/);
    expect(notifiedCalls).toHaveLength(1);
    expect((notifiedCalls[0] as { flowRecordingEnabled?: boolean }).flowRecordingEnabled).toBe(
      true,
    );
  });
});

describe('runConfigCommand dispatch', () => {
  test('bare "get" lists everything', async () => {
    const out = await runConfigCommand([]);
    expect(out).toContain('browser-link config');
  });

  test('"get idle-ttl" returns just the one line', async () => {
    const out = await runConfigCommand(['get', 'idle-ttl']);
    expect(out).toMatch(/idle-ttl/);
  });

  test('"get" with an unknown key throws', async () => {
    await expect(runConfigCommand(['get', 'bogus'])).rejects.toThrow(/Unknown config key/);
  });

  test('"set idle-ttl <value>" round-trips through loadConfig', async () => {
    await runConfigCommand(['set', 'idle-ttl', '5']);
    expect(loadConfig().idleTtlMinutes).toBe(5);
  });

  test('"set" without a value throws a usage error', async () => {
    await expect(runConfigCommand(['set', 'idle-ttl'])).rejects.toThrow(/Usage/);
  });

  test('"set" with an unknown key throws', async () => {
    await expect(runConfigCommand(['set', 'bogus', '5'])).rejects.toThrow(/Unknown config key/);
  });

  test('an unknown action throws', async () => {
    await expect(runConfigCommand(['bogus'])).rejects.toThrow(/Unknown config action/);
  });

  test('"get flow-recording" returns just the one line', async () => {
    const out = await runConfigCommand(['get', 'flow-recording']);
    expect(out).toMatch(/flow-recording/);
  });

  test('"set flow-recording <value>" round-trips through loadConfig', async () => {
    await runConfigCommand(['set', 'flow-recording', 'on']);
    expect(loadConfig().flowRecordingEnabled).toBe(true);
  });

  test('"set flow-recording" without a value throws a usage error', async () => {
    await expect(runConfigCommand(['set', 'flow-recording'])).rejects.toThrow(/Usage/);
  });
});

describe('cdp-direct.* keys', () => {
  test('"get" (bare) includes all three cdp-direct lines', async () => {
    const out = await runConfigCommand(['get']);
    expect(out).toMatch(/cdp-direct\.enabled\s+off/);
    expect(out).toMatch(/cdp-direct\.port\s+9222/);
    expect(out).toMatch(/cdp-direct\.grant-ttl\s+60 min/);
  });

  test('"get cdp-direct.enabled" defaults to off', async () => {
    expect(await runConfigCommand(['get', 'cdp-direct.enabled'])).toMatch(/off/);
  });

  test('"set cdp-direct.enabled true" round-trips through loadConfig', async () => {
    const msg = await runConfigCommand(['set', 'cdp-direct.enabled', 'true']);
    expect(loadConfig().cdpDirectEnabled).toBe(true);
    expect(msg).toMatch(/cdp allow/);
  });

  test('"set cdp-direct.enabled" rejects a nonsense value', async () => {
    await expect(runConfigCommand(['set', 'cdp-direct.enabled', 'maybe'])).rejects.toThrow(
      /Invalid cdp-direct\.enabled value/,
    );
  });

  test('"get cdp-direct.port" defaults to 9222', async () => {
    expect(await runConfigCommand(['get', 'cdp-direct.port'])).toMatch(/9222/);
  });

  test('"set cdp-direct.port <n>" round-trips through loadConfig', async () => {
    await runConfigCommand(['set', 'cdp-direct.port', '9333']);
    expect(loadConfig().cdpDirectPort).toBe(9333);
  });

  test('"set cdp-direct.port" clamps an out-of-range value with a note', async () => {
    const msg = await runConfigCommand(['set', 'cdp-direct.port', '99999999']);
    expect(loadConfig().cdpDirectPort).toBe(65535);
    expect(msg).toMatch(/clamped from 99999999 to 65535/);
  });

  test('"set cdp-direct.port" rejects a non-numeric value', async () => {
    await expect(runConfigCommand(['set', 'cdp-direct.port', 'banana'])).rejects.toThrow(
      /Invalid cdp-direct\.port value/,
    );
  });

  test('"get cdp-direct.grant-ttl" defaults to 60 min', async () => {
    expect(await runConfigCommand(['get', 'cdp-direct.grant-ttl'])).toMatch(/60 min/);
  });

  test('"set cdp-direct.grant-ttl never" persists 0', async () => {
    await runConfigCommand(['set', 'cdp-direct.grant-ttl', 'never']);
    expect(loadConfig().cdpDirectGrantTtlMinutes).toBe(0);
    expect(await runConfigCommand(['get', 'cdp-direct.grant-ttl'])).toMatch(/never/);
  });

  test('"set cdp-direct.grant-ttl <minutes>" round-trips through loadConfig', async () => {
    await runConfigCommand(['set', 'cdp-direct.grant-ttl', '15']);
    expect(loadConfig().cdpDirectGrantTtlMinutes).toBe(15);
  });

  test('"get"/"set" on cdp-direct keys is listed in unknown-key errors for genuinely unknown keys', async () => {
    await expect(runConfigCommand(['get', 'cdp-direct.bogus'])).rejects.toThrow(
      /Known keys:.*cdp-direct\.enabled.*cdp-direct\.port.*cdp-direct\.grant-ttl/s,
    );
  });

  test('es locale uses Spanish labels for cdp-direct', async () => {
    await runConfigCommand(['set', 'cdp-direct.enabled', 'true'], 'es');
    const out = await runConfigCommand(['get', 'cdp-direct.enabled'], 'es');
    expect(out).toMatch(/activado/);
  });
});

describe('downloads.dir key', () => {
  test('"get downloads.dir" defaults to <dataDir>/downloads', async () => {
    expect(await runConfigCommand(['get', 'downloads.dir'])).toContain(join(dataDir, 'downloads'));
  });

  test('"set downloads.dir <absolute>" round-trips through loadConfig', async () => {
    const target = join(dataDir, 'my-downloads');
    const msg = await runConfigCommand(['set', 'downloads.dir', target]);
    expect(loadConfig().downloadsDir).toBe(target);
    expect(msg).toContain(target);
    expect(await runConfigCommand(['get', 'downloads.dir'])).toContain(target);
  });

  test('"set downloads.dir" rejects a relative path', async () => {
    await expect(runConfigCommand(['set', 'downloads.dir', 'rel/dir'])).rejects.toThrow(/absolute/);
    expect(loadConfig().downloadsDir).toBeUndefined();
  });

  test('"set downloads.dir default" clears the override', async () => {
    await runConfigCommand(['set', 'downloads.dir', join(dataDir, 'x')]);
    await runConfigCommand(['set', 'downloads.dir', 'default']);
    expect(loadConfig().downloadsDir).toBeUndefined();
  });

  test('listConfig includes the downloads.dir line', () => {
    expect(listConfig()).toMatch(/downloads\.dir/);
  });
});

describe('config get/set map-learning', () => {
  test('defaults to on and is listed by "config get"', async () => {
    expect(await runConfigCommand(['get', 'map-learning'])).toMatch(
      /map-learning\s+on \(default\)/,
    );
    expect(listConfig()).toMatch(/map-learning/);
    expect(loadConfig().mapLearningEnabled).toBeUndefined();
  });

  test('"set map-learning off" persists false and "on" restores the default', async () => {
    const off = await runConfigCommand(['set', 'map-learning', 'off']);
    expect(off).toMatch(/off/);
    expect(loadConfig().mapLearningEnabled).toBe(false);
    expect(await runConfigCommand(['get', 'map-learning'])).toMatch(/map-learning\s+off/);
    await runConfigCommand(['set', 'map-learning', 'on']);
    expect(loadConfig().mapLearningEnabled).toBeUndefined();
  });

  test('rejects anything but on/off, and a missing value is a usage error', async () => {
    await expect(runConfigCommand(['set', 'map-learning', 'maybe'])).rejects.toThrow(
      /map-learning.*"on" or "off"/,
    );
    await expect(runConfigCommand(['set', 'map-learning'])).rejects.toThrow(/Usage/);
    expect(loadConfig().mapLearningEnabled).toBeUndefined();
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['get', 'map-learning'], 'es')).toMatch(
      /map-learning\s+activado \(por defecto\)/,
    );
  });
});

describe('config get/set claim-ttl', () => {
  test('defaults to 10 minutes, listed by "config get", nothing written', async () => {
    expect(await runConfigCommand(['get', 'claim-ttl'])).toBe('  claim-ttl   10 min (default)');
    expect(listConfig()).toContain('  claim-ttl   10 min (default)');
    expect(loadConfig().claimTtlMinutes).toBeUndefined();
  });

  test('"set <minutes>" persists the minutes; "set never" persists 0', async () => {
    expect(await runConfigCommand(['set', 'claim-ttl', '25'])).toBe(
      'claim-ttl set to 25 min. A claim between agents now expires after 25 min without activity; applies to the next check, no restart needed.',
    );
    expect(loadConfig().claimTtlMinutes).toBe(25);
    expect(await runConfigCommand(['get', 'claim-ttl'])).toBe('  claim-ttl   25 min');
    expect(await runConfigCommand(['set', 'claim-ttl', 'never'])).toBe(
      'claim-ttl set to never (a claim lasts until its agent releases it or disconnects). Applies to the next check, no restart needed.',
    );
    expect(loadConfig().claimTtlMinutes).toBe(0);
    expect(await runConfigCommand(['get', 'claim-ttl'])).toBe(
      '  claim-ttl   never (a claim lasts until its agent releases it or disconnects)',
    );
  });

  test('"set default" removes the key; an out-of-range number is clamped with a note', async () => {
    await runConfigCommand(['set', 'claim-ttl', '5000']);
    expect(loadConfig().claimTtlMinutes).toBe(1440);
    await runConfigCommand(['set', 'claim-ttl', 'default']);
    expect(loadConfig().claimTtlMinutes).toBeUndefined();
  });

  test('rejects anything but minutes, never or default; a missing value is a usage error', async () => {
    await expect(runConfigCommand(['set', 'claim-ttl', 'soon'])).rejects.toThrow(
      'Invalid claim-ttl value: "soon". Use a whole number of minutes (1-1440), "never" or "default".',
    );
    await expect(runConfigCommand(['set', 'claim-ttl'])).rejects.toThrow(/Usage/);
    expect(loadConfig().claimTtlMinutes).toBeUndefined();
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['get', 'claim-ttl'], 'es')).toBe(
      '  claim-ttl   10 min (por defecto)',
    );
  });
});

describe('config get/set downloads.allow-executables', () => {
  test('defaults to off (refused), listed by "config get", nothing written', async () => {
    expect(await runConfigCommand(['get', 'downloads.allow-executables'])).toBe(
      '  downloads.allow-executables   off: browser.download refuses executable file types (.exe, .msi, .bat, .ps1, .lnk, .js, ...) (default)',
    );
    expect(listConfig()).toContain('  downloads.allow-executables   off: ');
    expect(loadConfig().allowExecutableDownloads).toBeUndefined();
  });

  test('"set on" persists true; "set off" removes the key (off is the default)', async () => {
    expect(await runConfigCommand(['set', 'downloads.allow-executables', 'on'])).toBe(
      'downloads.allow-executables set to on: browser.download may save executable file types; on Windows they carry the Mark-of-the-Web. Applies to the next download, no restart needed.',
    );
    expect(loadConfig().allowExecutableDownloads).toBe(true);
    await runConfigCommand(['set', 'downloads.allow-executables', 'off']);
    expect(loadConfig().allowExecutableDownloads).toBeUndefined();
  });

  test('rejects anything but on/off, and a missing value is a usage error', async () => {
    await expect(runConfigCommand(['set', 'downloads.allow-executables', 'maybe'])).rejects.toThrow(
      'Invalid downloads.allow-executables value: "maybe". Use "on" or "off".',
    );
    await expect(runConfigCommand(['set', 'downloads.allow-executables'])).rejects.toThrow(/Usage/);
    expect(loadConfig().allowExecutableDownloads).toBeUndefined();
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['get', 'downloads.allow-executables'], 'es')).toMatch(
      /^ {2}downloads\.allow-executables {3}desactivado: browser\.download rechaza/,
    );
  });
});

describe('config get/set hide-password-values', () => {
  test('defaults to on, listed by "config get", nothing written', async () => {
    expect(await runConfigCommand(['get', 'hide-password-values'])).toBe(
      '  hide-password-values   on: snapshot and find show "filled, N characters" for password fields (default)',
    );
    expect(listConfig()).toContain('  hide-password-values   on: ');
    expect(loadConfig().hidePasswordValues).toBeUndefined();
  });

  test('"set on" persists true and says it applies to the next call; "off" persists false', async () => {
    expect(await runConfigCommand(['set', 'hide-password-values', 'on'])).toBe(
      'hide-password-values set to on: snapshot and find show "filled, N characters" for password fields (default). Applies to the next snapshot, find or flow, no restart needed.',
    );
    expect(loadConfig().hidePasswordValues).toBe(true);
    expect(await runConfigCommand(['get', 'hide-password-values'])).toMatch(
      /hide-password-values\s+on: snapshot and find show/,
    );
    await runConfigCommand(['set', 'hide-password-values', 'off']);
    expect(loadConfig().hidePasswordValues).toBe(false);
  });

  test('rejects anything but on/off, and a missing value is a usage error', async () => {
    await expect(runConfigCommand(['set', 'hide-password-values', 'maybe'])).rejects.toThrow(
      'Invalid hide-password-values value: "maybe". Use "on" or "off".',
    );
    await expect(runConfigCommand(['set', 'hide-password-values'])).rejects.toThrow(/Usage/);
    expect(loadConfig().hidePasswordValues).toBeUndefined();
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['get', 'hide-password-values'], 'es')).toBe(
      '  hide-password-values   activado: snapshot y find muestran "filled, N characters" en los campos de contraseña (por defecto)',
    );
    expect(await runConfigCommand(['set', 'hide-password-values', 'on'], 'es')).toContain(
      'Se aplica en la próxima llamada a snapshot, find o flow, sin reiniciar.',
    );
  });
});

describe('config get/set activity.hide-sensitive', () => {
  test('defaults to on (hide), listed by "config get", nothing written', async () => {
    expect(await runConfigCommand(['get', 'activity.hide-sensitive'])).toBe(
      '  activity.hide-sensitive   on: a sensitive trail row hides the typed value in every column (default)',
    );
    expect(listConfig()).toContain('  activity.hide-sensitive   on: ');
    expect(loadConfig().activityHideSensitive).toBeUndefined();
  });

  test('"set off" persists false and says it needs a restart and rewrites nothing', async () => {
    expect(await runConfigCommand(['set', 'activity.hide-sensitive', 'off'])).toBe(
      'activity.hide-sensitive set to off: sensitive trail rows are stored like any other, nothing hidden. Applies when the server restarts (restart your MCP client); rows already stored are not rewritten.',
    );
    expect(loadConfig().activityHideSensitive).toBe(false);
    await runConfigCommand(['set', 'activity.hide-sensitive', 'on']);
    expect(loadConfig().activityHideSensitive).toBe(true);
  });

  test('rejects anything but on/off', async () => {
    await expect(runConfigCommand(['set', 'activity.hide-sensitive', 'yes'])).rejects.toThrow(
      'Invalid activity.hide-sensitive value: "yes". Use "on" or "off".',
    );
    await expect(runConfigCommand(['set', 'activity.hide-sensitive'])).rejects.toThrow(/Usage/);
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['set', 'activity.hide-sensitive', 'off'], 'es')).toBe(
      'activity.hide-sensitive configurado a desactivado: las filas sensibles del registro se guardan como cualquier otra, sin ocultar nada. Se aplica al reiniciar el servidor (reiniciá tu cliente MCP); las filas ya guardadas no se modifican.',
    );
    expect(await runConfigCommand(['get', 'activity.hide-sensitive'], 'es')).toBe(
      '  activity.hide-sensitive   desactivado: las filas sensibles del registro se guardan como cualquier otra, sin ocultar nada',
    );
  });
});

describe('config get/set downloads.max-mb', () => {
  test('"get downloads.max-mb" shows the 25 MiB default', async () => {
    expect(await runConfigCommand(['get', 'downloads.max-mb'])).toBe(
      '  downloads.max-mb   25 MiB (default)',
    );
    expect(listConfig()).toContain('  downloads.max-mb   25 MiB (default)');
  });

  test('"set downloads.max-mb <n>" persists it and get shows it', async () => {
    expect(await runConfigCommand(['set', 'downloads.max-mb', '50'])).toBe(
      'downloads.max-mb set to 50 MiB. Applies to the next browser.download, no restart needed.',
    );
    expect(loadConfig().downloadsMaxMb).toBe(50);
    expect(await runConfigCommand(['get', 'downloads.max-mb'])).toBe('  downloads.max-mb   50 MiB');
  });

  test('"set downloads.max-mb default" removes the key', async () => {
    await runConfigCommand(['set', 'downloads.max-mb', '50']);
    expect(await runConfigCommand(['set', 'downloads.max-mb', 'default'])).toBe(
      'downloads.max-mb set to 25 MiB (default). Applies to the next browser.download, no restart needed.',
    );
    expect(loadConfig().downloadsMaxMb).toBeUndefined();
  });

  test('an out-of-range whole number is clamped to [1, 64] with a note', async () => {
    expect(await runConfigCommand(['set', 'downloads.max-mb', '9000'])).toBe(
      'downloads.max-mb set to 64 MiB (clamped from 9000 to 64). Applies to the next browser.download, no restart needed. 64 MiB is the ceiling: the file crosses the extension socket base64-encoded in one message.',
    );
    expect(loadConfig().downloadsMaxMb).toBe(64);
    await runConfigCommand(['set', 'downloads.max-mb', '0']);
    expect(loadConfig().downloadsMaxMb).toBe(1);
  });

  test('a non-integer value is refused and nothing is written; a missing value is a usage error', async () => {
    for (const raw of ['abc', '2.5', '']) {
      await expect(runConfigCommand(['set', 'downloads.max-mb', raw])).rejects.toThrow(
        `Invalid downloads.max-mb value: "${raw}". Use a whole number of MiB (1-64) or "default".`,
      );
    }
    await expect(runConfigCommand(['set', 'downloads.max-mb'])).rejects.toThrow(/Usage/);
    expect(loadConfig().downloadsMaxMb).toBeUndefined();
  });

  test('the key is listed in usage and unknown-key errors', async () => {
    await expect(runConfigCommand(['get', 'bogus'])).rejects.toThrow(/downloads\.max-mb/);
    await expect(runConfigCommand(['set', 'downloads.max-mb'])).rejects.toThrow(
      /config set downloads\.max-mb <1..64|default>|default>/,
    );
  });

  test('speaks Spanish too', async () => {
    expect(await runConfigCommand(['get', 'downloads.max-mb'], 'es')).toBe(
      '  downloads.max-mb   25 MiB (por defecto)',
    );
    expect(await runConfigCommand(['set', 'downloads.max-mb', '50'], 'es')).toBe(
      'downloads.max-mb configurado a 50 MiB. Se aplica en la próxima browser.download, sin reiniciar.',
    );
    await expect(runConfigCommand(['set', 'downloads.max-mb', 'x'], 'es')).rejects.toThrow(
      'Valor de downloads.max-mb inválido: "x". Usá un número entero de MiB (1-64) o "default".',
    );
  });
});
