import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as paths from '../map/paths.js';
import type { DispatchDeps } from './dispatch.js';
import { IPC_PROTOCOL_VERSION, encodeFrame, parseFrame } from './protocol.js';
import { IpcServer } from './server.js';

/* The IPC port's peer check with the real process lookup: a child started
 * with the Node that runs this suite must be accepted. The name the OS
 * reports for Node depends on the Node version, so a stubbed lookup cannot
 * notice when a new version changes it. */

function lsofAvailable(): boolean {
  try {
    execFileSync('lsof', ['-v'], { stdio: 'ignore', timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

const isUnix = platform() === 'darwin' || platform() === 'linux';

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

let dataDir: string;
let server: IpcServer | null = null;
let child: ChildProcess | null = null;
let logged: string[];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-ipc-real-'));
  vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

afterEach(async () => {
  child?.kill('SIGKILL');
  child = null;
  if (server) await server.stop();
  server = null;
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Send `hello` from a child Node process; resolves with the first line the
 * server answers, or an empty string when it drops the connection. The frame
 * travels through stdin, so the token is never on a command line. */
function answerToChild(port: number, hello: string): Promise<string> {
  const script = `
    const sock = require('node:net').connect({ host: '127.0.0.1', port: ${String(port)} });
    process.stdin.pipe(sock, { end: false });
    sock.pipe(process.stdout);
    sock.on('error', () => process.exit(0));
    sock.on('close', () => process.exit(0));
  `;
  const peer = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
  child = peer;
  return new Promise((resolve, reject) => {
    let out = '';
    peer.stdout.setEncoding('utf8');
    peer.stdout.on('data', (chunk: string) => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl >= 0) resolve(out.slice(0, nl));
    });
    peer.once('error', reject);
    peer.once('close', () => resolve(''));
    peer.stdin.write(hello);
  });
}

describe.skipIf(!isUnix || !lsofAvailable())('the IPC port with the real process lookup', () => {
  test('accepts a child started with the Node that runs the tests', async () => {
    server = new IpcServer(STUB_DEPS, { port: 0 });
    await server.start();
    const answer = await answerToChild(
      server.boundAddress().port,
      encodeFrame({
        kind: 'hello',
        version: IPC_PROTOCOL_VERSION,
        token: server.currentToken(),
      }),
    );
    expect(parseFrame(answer)?.kind, logged.join('\n')).toBe('hello-ack');
  });
});
