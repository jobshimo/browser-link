import { StringDecoder } from 'node:string_decoder';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import * as paths from '../map/paths.js';
import { PeerLookupLimiter } from '../auth/peer-lookup-limiter.js';
import type { PeerLookupRequest, PeerLookupResult, PeerProcess } from '../auth/process-identity.js';
import { HandshakeError, IpcClient } from './ipc-client.js';
import { IPC_PROTOCOL_VERSION, encodeFrame, parseFrame, type Frame } from './protocol.js';
import {
  IPC_PEER_REFUSAL,
  IPC_REFUSAL_LINGER_MS,
  IpcServer,
  type IpcServerOptions,
} from './server.js';
import type { DispatchDeps } from './dispatch.js';

/* The IPC port's peer check: the same detailed lookup and
 * limiter as the WebSocket gate, a log line that names the real cause, and
 * what stays IPC-only (Node-family binaries, no strict mode by path). */

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

let dataDir: string;
let server: IpcServer | null = null;
const sockets: Socket[] = [];
let logged: string[];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-ipc-gate-'));
  vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  if (server) await server.stop();
  server = null;
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

async function start(options: IpcServerOptions): Promise<IpcServer> {
  server = new IpcServer(STUB_DEPS, { port: 0, ...options });
  await server.start();
  return server;
}

/** Connect, send a valid hello, and resolve with the first frame kind, or
 * `closed` when the server drops the connection without one. */
function helloOutcome(s: IpcServer): Promise<string> {
  return new Promise((resolve, reject) => {
    const { host, port } = s.boundAddress();
    const socket = connect({ host, port }, () => {
      socket.write(
        encodeFrame({ kind: 'hello', version: IPC_PROTOCOL_VERSION, token: s.currentToken() }),
      );
    });
    sockets.push(socket);
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    socket.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      const nl = buffer.indexOf('\n');
      if (nl >= 0) resolve(parseFrame(buffer.slice(0, nl))?.kind ?? 'invalid');
    });
    socket.on('close', () => resolve('closed'));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET') resolve('closed');
      else reject(err);
    });
  });
}

const rejections = (): string[] =>
  logged.filter((l) => l.startsWith('[browser-link ipc] Rejected IPC connection'));

const NODE: PeerProcess = { pid: process.pid, binaryName: 'node' };
type Lookup = NonNullable<IpcServerOptions['peerLookup']>;

describe('IPC refusal log lines name the real cause', () => {
  test.each<[string, PeerLookupResult, string]>([
    [
      'lookup timeout',
      { ok: false, cause: 'timeout' },
      'could not identify owning process (cause: timeout).',
    ],
    [
      'owner mismatch',
      { ok: false, cause: 'owner-mismatch' },
      'the owning process runs as another OS user (cause: owner-mismatch).',
    ],
    [
      'owner unreadable',
      { ok: false, cause: 'owner-unreadable' },
      'the owner of the owning process could not be read (cause: owner-unreadable).',
    ],
    [
      'endpoint not listed',
      {
        ok: false,
        cause: 'endpoint-not-listed',
        detail: '6 netstat snapshots, 0 rows for the local port in the last',
      },
      'could not identify owning process (cause: endpoint-not-listed; 6 netstat snapshots, 0 rows for the local port in the last).',
    ],
    [
      'output too large',
      { ok: false, cause: 'output-too-large' },
      'could not identify owning process (cause: output-too-large).',
    ],
  ])('%s', async (_label, result, tail) => {
    const s = await start({ peerLookup: async () => result });
    expect(await helloOutcome(s)).toBe('hello-reject');
    expect(rejections()).toHaveLength(1);
    expect(rejections()[0]).toMatch(
      /^\[browser-link ipc\] Rejected IPC connection from 127\.0\.0\.1:\d+: /,
    );
    expect(rejections()[0]?.endsWith(`: ${tail}`)).toBe(true);
    expect(rejections()[0]).not.toContain('(unknown)');
  });

  test('a binary not in the Node list keeps its line', async () => {
    const s = await start({
      peerLookup: async () => ({ ok: true, peer: { pid: 4321, binaryName: 'chrome.exe' } }),
    });
    expect(await helloOutcome(s)).toBe('hello-reject');
    expect(rejections()[0]).toMatch(
      /^\[browser-link ipc\] Rejected IPC connection from 127\.0\.0\.1:\d+: not a known Node process \(chrome\.exe\)\.$/,
    );
  });

  test('a lookup that throws refuses with the failure in the log', async () => {
    const s = await start({
      peerLookup: () => Promise.reject(new Error('lookup\nexploded')),
    });
    expect(await helloOutcome(s)).toBe('hello-reject');
    expect(rejections()[0]).toMatch(
      /^\[browser-link ipc\] Rejected IPC connection from 127\.0\.0\.1:\d+: process lookup failed \(lookup exploded\)\.$/,
    );
  });
});

describe('what the IPC port shares with the WebSocket gate, and what it keeps', () => {
  test('a valid Node peer is accepted, whether the lookup answers a result or a bare peer', async () => {
    const detailed = await start({ peerLookup: async () => ({ ok: true, peer: NODE }) });
    expect(await helloOutcome(detailed)).toBe('hello-ack');
    await detailed.stop();
    const bare = await start({ peerLookup: async () => NODE });
    expect(await helloOutcome(bare)).toBe('hello-ack');
    expect(rejections()).toEqual([]);
  });

  // On Linux, lsof reports the main thread's name as the command, and Node
  // names that thread itself: Node 24 and Node 26 use these two.
  test.each(['MainThread', 'node-MainThread'])(
    'a Node peer reported by its main thread name %s is accepted',
    async (binaryName) => {
      const s = await start({
        peerLookup: async () => ({ ok: true, peer: { ...NODE, binaryName } }),
      });
      expect(await helloOutcome(s)).toBe('hello-ack');
      expect(rejections()).toEqual([]);
    },
  );

  test('the lookup is scoped to the IPC end, bounded by the limiter deadline, and never asks for a path', async () => {
    const lookup = vi.fn<Lookup>(async (_h: string, _p: number, _r: PeerLookupRequest) => NODE);
    const limiter = new PeerLookupLimiter({ maxInFlight: 1, maxWaitMs: 1000, deadlineMs: 2345 });
    const s = await start({ peerLookup: lookup, peerLookupLimiter: limiter });
    expect(await helloOutcome(s)).toBe('hello-ack');
    const [host, , req] = lookup.mock.calls[0] ?? [];
    expect(host).toBe('127.0.0.1');
    expect(req).toEqual({
      serverEndpoint: { host: '127.0.0.1', port: s.boundAddress().port },
      totalTimeoutMs: 2345,
    });
  });

  test('a connection that gets no lookup slot is refused and the log says why', async () => {
    const limiter = new PeerLookupLimiter({ maxInFlight: 1, maxWaitMs: 0, deadlineMs: 60_000 });
    void limiter.run(() => new Promise<PeerLookupResult>(() => undefined));
    const lookup = vi.fn<Lookup>(async () => NODE);
    const s = await start({ peerLookup: lookup, peerLookupLimiter: limiter });
    expect(await helloOutcome(s)).toBe('hello-reject');
    expect(lookup).not.toHaveBeenCalled();
    expect(rejections()[0]).toMatch(
      /: could not identify owning process \(cause: lookup-busy; 1 lookup in flight, no slot free within 0 ms\)\.$/,
    );
  });
});

/** Connect, send a valid hello followed by `extra`. Resolves with the first
 * frame the server sent (`null` when none arrived), how the socket ended, and
 * how long after connecting it closed. With `keepOpen` the peer never closes
 * its end and keeps writing, so it notices only when the server drops the
 * socket. */
function refusalOf(
  s: IpcServer,
  extra = '',
  keepOpen = false,
): Promise<{ frame: Frame | null; ended: 'close' | 'reset'; closedAfterMs: number }> {
  return new Promise((resolve) => {
    const { host, port } = s.boundAddress();
    const t0 = performance.now();
    const socket = connect({ host, port, allowHalfOpen: keepOpen }, () => {
      socket.write(
        encodeFrame({ kind: 'hello', version: IPC_PROTOCOL_VERSION, token: s.currentToken() }) +
          extra,
      );
    });
    sockets.push(socket);
    let buffer = '';
    let frame: Frame | null = null;
    let ended: 'close' | 'reset' = 'close';
    const decoder = new StringDecoder('utf8');
    socket.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      const nl = buffer.indexOf('\n');
      if (frame === null && nl >= 0) frame = parseFrame(buffer.slice(0, nl));
    });
    const keepWriting = keepOpen
      ? setInterval(() => {
          if (!socket.destroyed) socket.write('ping\n');
        }, 50)
      : null;
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET') ended = 'reset';
    });
    socket.on('close', () => {
      if (keepWriting) clearInterval(keepWriting);
      resolve({ frame, ended, closedAfterMs: performance.now() - t0 });
    });
  });
}

describe('a peer refused before the hello is told why', () => {
  test.each<[string, PeerLookupResult, string]>([
    [
      'the lookup tool is missing',
      { ok: false, cause: 'command-missing' },
      IPC_PEER_REFUSAL.lookupToolMissing,
    ],
    [
      'the lookup output cannot be read',
      { ok: false, cause: 'parse-miss' },
      IPC_PEER_REFUSAL.unverified,
    ],
    ['another OS user', { ok: false, cause: 'owner-mismatch' }, IPC_PEER_REFUSAL.unverified],
    [
      'a binary outside the Node list',
      { ok: true, peer: { pid: 4321, binaryName: 'chrome.exe' } },
      IPC_PEER_REFUSAL.notNode,
    ],
  ])('%s: a hello-reject frame with a generic reason', async (_label, result, reason) => {
    const s = await start({ peerLookup: async () => result });
    const { frame } = await refusalOf(s);
    expect(frame).toEqual({ kind: 'hello-reject', reason });
    // Nothing about the peer or the primary travels to an unauthenticated
    // process: no pid, no process name, no address, no token.
    expect(reason).not.toMatch(/4321|chrome|127\.0\.0\.1|cause:/i);
    expect(reason).not.toContain(s.currentToken());
  });

  test('a lookup that throws is refused as unverified', async () => {
    const s = await start({ peerLookup: () => Promise.reject(new Error('lookup exploded')) });
    const { frame } = await refusalOf(s);
    expect(frame).toEqual({ kind: 'hello-reject', reason: IPC_PEER_REFUSAL.unverified });
  });

  test('the reasons say what to do: install lsof, or read the primary log', () => {
    expect(IPC_PEER_REFUSAL.lookupToolMissing).toContain('lsof');
    for (const reason of Object.values(IPC_PEER_REFUSAL)) {
      expect(reason).toContain("primary's log");
    }
  });

  test('the log lines are the same as before', async () => {
    const s = await start({ peerLookup: async () => ({ ok: false, cause: 'command-missing' }) });
    await refusalOf(s);
    expect(rejections()).toHaveLength(1);
    expect(rejections()[0]).toMatch(
      /^\[browser-link ipc\] Rejected IPC connection from 127\.0\.0\.1:\d+: could not identify owning process \(cause: command-missing\)\.$/,
    );
  });

  test('nothing the refused peer sent is parsed or acted on', async () => {
    const s = await start({ peerLookup: async () => ({ ok: false, cause: 'command-missing' }) });
    // A second hello with the right token and garbage after it: neither may
    // be read as a frame, and no session may open.
    const extra =
      encodeFrame({ kind: 'hello', version: IPC_PROTOCOL_VERSION, token: s.currentToken() }) +
      'not a frame\n';
    const { frame } = await refusalOf(s, extra);
    expect(frame?.kind).toBe('hello-reject');
    expect(s.sessionCount()).toBe(0);
    expect(logged.filter((l) => !l.includes('IPC server listening'))).toEqual(rejections());
  });

  test('the frame arrives even when the peer sent more than the server read (no reset)', async () => {
    const s = await start({ peerLookup: async () => ({ ok: false, cause: 'parse-miss' }) });
    // Unread bytes in the server's receive buffer make a plain close send a
    // TCP reset, which can discard the frame before the peer reads it.
    const extra = 'x'.repeat(256 * 1024);
    for (let i = 0; i < 10; i++) {
      const outcome = await refusalOf(s, extra);
      expect(outcome.frame?.kind, `attempt ${String(i)} ended by ${outcome.ended}`).toBe(
        'hello-reject',
      );
    }
  });

  test('a refused peer that never closes its end cannot hold the socket open', async () => {
    const s = await start({
      peerLookup: async () => ({ ok: false, cause: 'command-missing' }),
      refusalLingerMs: 300,
    });
    const { frame, closedAfterMs } = await refusalOf(s, '', true);
    expect(frame?.kind).toBe('hello-reject');
    expect(closedAfterMs).toBeGreaterThanOrEqual(250);
    expect(closedAfterMs).toBeLessThan(2000);
  });

  test('the linger bound defaults to a short value', () => {
    expect(IPC_REFUSAL_LINGER_MS).toBeGreaterThan(0);
    expect(IPC_REFUSAL_LINGER_MS).toBeLessThanOrEqual(5000);
  });

  test('a refused IpcClient fails at once with the reason, not at its timeout', async () => {
    const s = await start({ peerLookup: async () => ({ ok: false, cause: 'command-missing' }) });
    const client = new IpcClient();
    const t0 = performance.now();
    const err = await client
      .connect(s.currentToken(), { ...s.boundAddress(), handshakeTimeoutMs: 4000 })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(err).toBeInstanceOf(HandshakeError);
    expect((err as Error).message).toBe(`Primary rejected: ${IPC_PEER_REFUSAL.lookupToolMissing}`);
  });
});

describe('stop() does not wait for refused peers', () => {
  test('a refused peer that never closes does not delay stop()', async () => {
    const s = await start({ peerLookup: async () => ({ ok: false, cause: 'command-missing' }) });
    let frameSeen!: () => void;
    const seen = new Promise<void>((r) => (frameSeen = r));
    const { host, port } = s.boundAddress();
    const peer = connect({ host, port, allowHalfOpen: true }, () => {
      peer.write(
        encodeFrame({ kind: 'hello', version: IPC_PROTOCOL_VERSION, token: s.currentToken() }),
      );
    });
    sockets.push(peer);
    peer.on('error', () => undefined);
    peer.on('data', () => frameSeen());
    await seen;
    const t0 = performance.now();
    await s.stop();
    server = null;
    expect(performance.now() - t0).toBeLessThan(IPC_REFUSAL_LINGER_MS / 4);
  });

  test('a refusal decided while stop() runs leaves no socket lingering', async () => {
    let decide!: (r: PeerLookupResult) => void;
    let lookedUp!: () => void;
    const looked = new Promise<void>((r) => (lookedUp = r));
    const s = await start({
      peerLookup: () => {
        lookedUp();
        return new Promise<PeerLookupResult>((r) => (decide = r));
      },
    });
    const { host, port } = s.boundAddress();
    const peer = connect({ host, port, allowHalfOpen: true }, () => {
      peer.write(
        encodeFrame({ kind: 'hello', version: IPC_PROTOCOL_VERSION, token: s.currentToken() }),
      );
    });
    sockets.push(peer);
    peer.on('error', () => undefined);
    await looked;
    const stopping = s.stop();
    server = null;
    const t0 = performance.now();
    decide({ ok: false, cause: 'command-missing' });
    await stopping;
    expect(performance.now() - t0).toBeLessThan(IPC_REFUSAL_LINGER_MS / 4);
  });
});
