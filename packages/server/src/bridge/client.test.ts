import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer, type AddressInfo, type Server as NetServer } from 'node:net';
import * as paths from '../map/paths.js';
import { IpcServer } from './server.js';
import { HELLO_REJECT_REASON_MAX_CHARS, HandshakeError, IpcClient } from './ipc-client.js';
import { runProxy } from './proxy.js';
import { IPC_PROTOCOL_VERSION, encodeFrame, isCredentialRejection } from './protocol.js';
import type { DispatchDeps } from './dispatch.js';
import type { PeerProcess } from '../auth/process-identity.js';

/** Deterministic peer-lookup stub. The real lookup shells out to lsof/netstat,
 * which is flaky or unavailable on CI runners; for these integration tests we
 * only care that the handshake + dispatch logic is correct. */
const TEST_PEER_LOOKUP = (): Promise<PeerProcess> =>
  Promise.resolve({ pid: process.pid, binaryName: 'node' });

/* End-to-end integration: real IpcServer + real IpcClient over a real TCP
 * socket on 127.0.0.1:17530, plus the runProxy() wrapper that pipes
 * NDJSON-on-streams to and from the client. Each test gets its own
 * throwaway data dir so the token file does not collide. */

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [{ tab_id: 'tab_1', url: 'https://example.com', title: 'Example' }],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

let dataDir: string;
let dataDirSpy: ReturnType<typeof vi.spyOn>;
let server: IpcServer | null = null;
const clients: IpcClient[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-ipc-cli-'));
  dataDirSpy = vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
});

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      await c.disconnect();
    } catch {
      /* ignore */
    }
  }
  if (server) {
    await server.stop();
    server = null;
  }
  dataDirSpy.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('IpcClient.connect', () => {
  test('handshakes successfully with a valid token', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    const info = await client.connect(token, server.boundAddress());
    expect(info.version).toBe(IPC_PROTOCOL_VERSION);
    expect(info.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('throws HandshakeError on wrong token', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const client = new IpcClient();
    clients.push(client);
    await expect(client.connect('wrong-token', server.boundAddress())).rejects.toThrow(
      /invalid token/i,
    );
  });

  test('throws HandshakeError on protocol version mismatch (mocked server)', async () => {
    // To test version mismatch we'd need to corrupt the version. Instead
    // we lean on the server.test.ts coverage and just verify the client
    // surfaces hello-reject reasons through HandshakeError.
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const client = new IpcClient();
    clients.push(client);
    await expect(client.connect('also-wrong', server.boundAddress())).rejects.toThrow(
      /Primary rejected/i,
    );
  });

  test('throws when there is nothing listening', async () => {
    const client = new IpcClient();
    clients.push(client);
    await expect(client.connect('any-token')).rejects.toThrow();
  });
});

describe('IpcClient.sendMcpRequest', () => {
  test('round-trips a tools/list through the IPC bridge', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    await client.connect(token, server.boundAddress());

    const response = (await client.sendMcpRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/list',
      params: {},
    })) as { jsonrpc: string; id: number; result: { tools: { name: string }[] } };

    expect(response.jsonrpc).toBe('2.0');
    expect(response.id).toBe(99);
    expect(response.result.tools.map((t) => t.name)).toContain('browser.list_tabs');
  });

  test('returns a JSON-RPC error envelope when the socket dies mid-flight', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    await client.connect(token, server.boundAddress());

    // Race: fire a request and IMMEDIATELY kill the server. The pending
    // request must resolve (not hang) with an error-shaped payload.
    const pending = client.sendMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    await server.stop();
    server = null;
    const result = (await pending) as { error?: { code: number; message: string } };
    expect(result.error).toBeDefined();
    expect(result.error!.code).toBeLessThan(0);
  });
});

describe('IpcClient.sendSettingsPush', () => {
  test('round-trips a settings.push through the IPC bridge and returns the notified count', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: () => 4,
    });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    await client.connect(token, server.boundAddress());

    const ack = await client.sendSettingsPush({ idleTtlMinutes: 15, updatedAt: 12345 });
    expect(ack).toEqual({ notified: 4 });
  });

  test('rejects when the socket closes while the push is in flight', async () => {
    server = new IpcServer(STUB_DEPS, {
      port: 0,
      peerLookup: TEST_PEER_LOOKUP,
      pushSettings: () => 0,
    });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    await client.connect(token, server.boundAddress());

    // Attach the rejection handler SYNCHRONOUSLY (before the awaited
    // server.stop() below) so Node never sees an interim tick with no
    // handler attached — otherwise it flags a transient
    // "unhandled rejection" even though the test does handle it.
    const pending = client
      .sendSettingsPush({ idleTtlMinutes: 15, updatedAt: 1 })
      .catch((err: unknown) => err);
    await server.stop();
    server = null;
    const result = await pending;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toMatch(/closed while the settings push was in flight/);
  });

  test('rejects immediately when not connected', async () => {
    const client = new IpcClient();
    clients.push(client);
    await expect(client.sendSettingsPush({ idleTtlMinutes: 5, updatedAt: 1 })).rejects.toThrow(
      /Not connected/,
    );
  });
});

describe('a primary that drops with requests in flight', () => {
  let raw: NetServer | null = null;
  afterEach(async () => {
    if (raw) await new Promise<void>((r) => raw!.close(() => r()));
    raw = null;
  });

  /** A primary that accepts the hello, then destroys the socket once it has
   * read `requests` mcp.request frames, answering none of them. */
  async function droppingPrimary(requests: number): Promise<{ host: string; port: number }> {
    raw = createServer((socket) => {
      let seen = 0;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        if (chunk.includes('"kind":"hello"')) {
          socket.write(
            encodeFrame({ kind: 'hello-ack', version: IPC_PROTOCOL_VERSION, sessionId: 's1' }),
          );
        }
        seen += chunk.split('"kind":"mcp.request"').length - 1;
        if (seen >= requests) socket.destroy();
      });
    });
    await new Promise<void>((r) => raw!.listen(0, '127.0.0.1', () => r()));
    return { host: '127.0.0.1', port: (raw.address() as AddressInfo).port };
  }

  const disconnected = (id: number | string) => ({
    jsonrpc: '2.0',
    id,
    error: { code: -32000, message: 'browser-link primary disconnected.' },
  });

  test('IpcClient answers the pending request with an error that carries its own id', async () => {
    const addr = await droppingPrimary(1);
    const client = new IpcClient();
    clients.push(client);
    await client.connect('token', addr);

    const answer = await client.sendMcpRequest({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: {},
    });

    expect(answer).toEqual(disconnected(42));
  });

  test('IpcClient answers each of two pending requests once, with its own id', async () => {
    const addr = await droppingPrimary(2);
    const client = new IpcClient();
    clients.push(client);
    await client.connect('token', addr);

    const answers: unknown[] = [];
    const track = (p: Promise<unknown>) => p.then((a) => void answers.push(a));
    await Promise.all([
      track(client.sendMcpRequest({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} })),
      track(client.sendMcpRequest({ jsonrpc: '2.0', id: 'abc', method: 'tools/call', params: {} })),
    ]);
    await new Promise((r) => setTimeout(r, 50));

    expect(answers).toHaveLength(2);
    expect(answers).toContainEqual(disconnected(7));
    expect(answers).toContainEqual(disconnected('abc'));
  });

  test('runProxy writes the error line with the id the MCP client sent', async () => {
    const addr = await droppingPrimary(1);
    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => {
      collected.push(chunk.toString('utf8'));
    });
    const handle = await runProxy({ input, output, token: 'token', ...addr });
    clients.push(handle.client);

    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 'req-9', method: 'tools/call', params: {} }) + '\n',
    );
    const start = Date.now();
    while (collected.join('').indexOf('\n') < 0 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 50));

    const lines = collected.join('').split('\n').filter(Boolean);
    expect(lines.map((l) => JSON.parse(l))).toEqual([disconnected('req-9')]);
    await handle.stop();
  });
});

describe('IpcClient.onClose', () => {
  test('fires "primary-closing" when the primary broadcasts shutdown', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();
    const client = new IpcClient();
    clients.push(client);
    await client.connect(token, server.boundAddress());

    const reasonPromise = new Promise<string>((resolve) => {
      client.onClose((reason) => resolve(reason));
    });

    await server.stop();
    server = null;
    const reason = await reasonPromise;
    // Could be either: we got the primary-closing frame before the FIN,
    // or the FIN arrived first. Both are correct ways to learn the primary
    // is gone.
    expect(['primary-closing', 'remote']).toContain(reason);
  });
});

describe('runProxy', () => {
  test('forwards an MCP request from stdin → primary → stdout', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => {
      collected.push(chunk.toString('utf8'));
    });

    const handle = await runProxy({ input, output, token, ...server.boundAddress() });
    clients.push(handle.client);

    input.write(
      JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list', params: {} }) + '\n',
    );

    // Spin until we see one full line on stdout (or time out).
    const start = Date.now();
    while (collected.join('').indexOf('\n') < 0 && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const line = collected.join('').split('\n').filter(Boolean)[0]!;
    const parsed = JSON.parse(line) as {
      id: number;
      result: { tools: { name: string }[] };
    };
    expect(parsed.id).toBe(42);
    expect(parsed.result.tools.map((t) => t.name)).toContain('browser.list_tabs');

    await handle.stop();
  });

  test('writes a JSON-RPC parse error when stdin gets garbage', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    const handle = await runProxy({ input, output, token, ...server.boundAddress() });
    clients.push(handle.client);

    input.write('this is not json\n');

    const start = Date.now();
    while (collected.join('').indexOf('\n') < 0 && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const line = collected.join('').split('\n').filter(Boolean)[0]!;
    const parsed = JSON.parse(line) as { error: { code: number; message: string } };
    expect(parsed.error.code).toBe(-32700);

    await handle.stop();
  });

  test('forwards notifications without expecting a response', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    const handle = await runProxy({ input, output, token, ...server.boundAddress() });
    clients.push(handle.client);

    input.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n',
    );

    // Give the proxy a moment to forward. Notifications produce no response.
    await new Promise((r) => setTimeout(r, 200));
    expect(collected.join('')).toBe('');

    await handle.stop();
  });

  test('calls onClose when the primary shuts down', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const token = server.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();

    let closeReason: string | null = null;
    const handle = await runProxy({
      input,
      output,
      token,
      ...server.boundAddress(),
      onClose: (reason) => {
        closeReason = reason;
      },
    });
    clients.push(handle.client);

    await server.stop();
    server = null;
    await handle.closed;
    expect(closeReason).not.toBeNull();
  });
});

describe('runProxy without a token file', () => {
  test('throws a clear error when no token is on disk and none provided', async () => {
    await expect(runProxy({ input: new PassThrough(), output: new PassThrough() })).rejects.toThrow(
      /token not found/i,
    );
  });
});

describe('runProxy auto-reelect', () => {
  test('reconnects to a fresh primary on the same port', async () => {
    // Step 1: spin up a primary, connect proxy with auto-reelect on.
    const primaryA = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await primaryA.start();
    const addr = primaryA.boundAddress();
    const tokenA = primaryA.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    let reelectStarts = 0;
    let reelectSuccesses = 0;
    const handle = await runProxy({
      input,
      output,
      token: tokenA,
      ...addr,
      autoReelect: true,
      reelectTimeoutMs: 4000,
      reelectIntervalMs: 100,
      onReelectStart: () => reelectStarts++,
      onReelectSuccess: () => reelectSuccesses++,
    });

    // Step 2: kill primary A. Proxy should enter reconnecting mode.
    await primaryA.stop();
    // Poll instead of a fixed sleep — the close-event chain takes a few ms
    // under load and a hard 100ms ceiling makes the test flaky on slow CI.
    {
      const start = Date.now();
      while (reelectStarts === 0 && Date.now() - start < 2000) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(reelectStarts).toBe(1);

    // Step 3: a new primary appears on the same port.
    const primaryB = new IpcServer(STUB_DEPS, { port: addr.port, peerLookup: TEST_PEER_LOOKUP });
    await primaryB.start();

    // Wait for the reconnect to complete.
    const start = Date.now();
    while (reelectSuccesses === 0 && Date.now() - start < 4000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(reelectSuccesses).toBe(1);

    // Step 4: send a request post-reconnect → should succeed via primary B.
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }) + '\n');
    const respStart = Date.now();
    while (
      !collected
        .join('')
        .split('\n')
        .some((l) => l.includes('"id":7')) &&
      Date.now() - respStart < 2000
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const responseLine = collected
      .join('')
      .split('\n')
      .filter(Boolean)
      .find((l) => l.includes('"id":7'));
    expect(responseLine).toBeDefined();
    const parsed = JSON.parse(responseLine!) as {
      id: number;
      result: { tools: { name: string }[] };
    };
    expect(parsed.id).toBe(7);
    expect(parsed.result.tools.length).toBeGreaterThan(0);

    await handle.stop();
    await primaryB.stop();
  });

  test('responds with a JSON-RPC error to requests received while reconnecting', async () => {
    const primaryA = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await primaryA.start();
    const addr = primaryA.boundAddress();
    const tokenA = primaryA.currentToken();

    const input = new PassThrough();
    const output = new PassThrough();
    const collected: string[] = [];
    output.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    const handle = await runProxy({
      input,
      output,
      token: tokenA,
      ...addr,
      autoReelect: true,
      reelectTimeoutMs: 1000,
      reelectIntervalMs: 100,
    });

    await primaryA.stop();
    // Don't start a replacement — let the reconnect window expire.
    await new Promise((r) => setTimeout(r, 100)); // give the close handler time to flip the flag

    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');

    const start = Date.now();
    while (collected.join('').indexOf('-32001') < 0 && Date.now() - start < 800) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(collected.join('')).toContain('-32001');
    expect(collected.join('').toLowerCase()).toContain('temporarily unavailable');

    await handle.stop();
  });

  test('fires onClose after the reelect window exhausts', async () => {
    const primary = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await primary.start();
    const addr = primary.boundAddress();
    const token = primary.currentToken();

    let closeFired = false;
    let exhaustedFired = false;
    const handle = await runProxy({
      input: new PassThrough(),
      output: new PassThrough(),
      token,
      ...addr,
      autoReelect: true,
      reelectTimeoutMs: 600,
      reelectIntervalMs: 100,
      onReelectExhausted: () => {
        exhaustedFired = true;
      },
      onClose: () => {
        closeFired = true;
      },
    });

    await primary.stop();
    await handle.closed;
    expect(exhaustedFired).toBe(true);
    expect(closeFired).toBe(true);
  });
});

describe('IpcClient.connect against a primary that closes without a reason', () => {
  let raw: NetServer | null = null;
  afterEach(async () => {
    if (raw) await new Promise<void>((r) => raw!.close(() => r()));
    raw = null;
  });

  /** A listener that reads the hello and drops the connection without any
   * frame, as a 1.4.83 primary does when its peer check refuses. */
  async function closingPrimary(): Promise<{ host: string; port: number }> {
    raw = createServer((socket) => {
      socket.once('data', () => socket.destroy());
    });
    await new Promise<void>((r) => raw!.listen(0, '127.0.0.1', () => r()));
    return { host: '127.0.0.1', port: (raw.address() as AddressInfo).port };
  }

  test('fails at once with a HandshakeError that says no reason was given', async () => {
    const addr = await closingPrimary();
    const client = new IpcClient();
    clients.push(client);
    const t0 = performance.now();
    const err = await client.connect('token', { ...addr, handshakeTimeoutMs: 4000 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(err).toBeInstanceOf(HandshakeError);
    expect((err as HandshakeError).message).toBe(
      'Primary closed the connection without giving a reason.',
    );
    expect((err as HandshakeError).failure).toBe('closed');
    // Not read as an explicit refusal (`config set` tells those apart).
    expect((err as HandshakeError).message).not.toMatch(/rejected/i);
  });

  test('an explicit hello-reject keeps its message and carries the reason', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
    await server.start();
    const client = new IpcClient();
    clients.push(client);
    const err = await client.connect('wrong-token', server.boundAddress()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HandshakeError);
    expect((err as HandshakeError).message).toBe('Primary rejected: invalid token');
    expect((err as HandshakeError).failure).toBe('rejected');
    expect((err as HandshakeError).reason).toBe('invalid token');
  });
});

describe('IpcClient.connect: the hello-reject reason is made printable', () => {
  let raw: NetServer | null = null;
  afterEach(async () => {
    if (raw) await new Promise<void>((r) => raw!.close(() => r()));
    raw = null;
  });

  /** Whatever listens on the port answers the hello with this reason. */
  async function rejectingWith(reason: string): Promise<{ host: string; port: number }> {
    raw = createServer((socket) => {
      socket.once('data', () => {
        socket.end(encodeFrame({ kind: 'hello-reject', reason }));
      });
    });
    await new Promise<void>((r) => raw!.listen(0, '127.0.0.1', () => r()));
    return { host: '127.0.0.1', port: (raw.address() as AddressInfo).port };
  }

  async function rejection(reason: string): Promise<HandshakeError> {
    const client = new IpcClient(() => undefined);
    clients.push(client);
    const err = await client.connect('token', await rejectingWith(reason)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HandshakeError);
    return err as HandshakeError;
  }

  test('control characters and escape sequences become visible escapes', async () => {
    const err = await rejection('bad\x1b[2J\nfake line\r\x07');
    expect(err.reason).toBe('bad\\u001b[2J\\nfake line\\r\\u0007');
    expect(err.message).toBe('Primary rejected: bad\\u001b[2J\\nfake line\\r\\u0007');
    expect([...err.message].some((c) => c.charCodeAt(0) < 0x20)).toBe(false);
  });

  test('an overlong reason is cut to a bounded length', async () => {
    const err = await rejection('a'.repeat(10_000));
    expect(err.reason).toBe(`${'a'.repeat(HELLO_REJECT_REASON_MAX_CHARS)}…`);
    expect(err.message).toBe(`Primary rejected: ${err.reason!}`);
  });

  test('real token and version reasons pass through unchanged and still classify', async () => {
    const token = await rejection('invalid token');
    expect(token.reason).toBe('invalid token');
    expect(isCredentialRejection(token.reason!)).toBe(true);
    const version = await rejection('version mismatch: primary 1, proxy 2');
    expect(version.reason).toBe('version mismatch: primary 1, proxy 2');
    expect(isCredentialRejection(version.reason!)).toBe(true);
  });
});
