import { afterEach, describe, expect, test } from 'vitest';
import { platform } from 'node:os';
import { createServer, type Server, type Socket } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import {
  lookupPeerProcess,
  lookupPeerProcessDetailed,
  type PeerLookupDeps,
} from './process-identity.js';
import { KERNEL_OWNER_SCRIPT, kernelOwnerEnv } from './windows-tcp-owner.js';

const execFileAsync = promisify(execFile);

// Real-loopback tests: lsof (macOS / Linux) or the kernel TCP table read
// through one PowerShell (Windows) must agree on which side is local and who
// owns it.
const isUnix = platform() === 'darwin' || platform() === 'linux';
const isWindows = platform() === 'win32';

async function lsofAvailable(): Promise<boolean> {
  try {
    await execFileAsync('lsof', ['-v'], { timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

/** One lookup command as the real execFile ran it: which program, how long,
 * how it ended, and its output (only real loopback test data). Printed with
 * a failing assertion, and the timings always, so CI names the cause. */
interface TraceEntry {
  file: string;
  ms: number;
  outcome: string;
  stdout?: string;
  stderr?: string;
}

function tracingExecFile(trace: TraceEntry[]): NonNullable<PeerLookupDeps['execFile']> {
  return async (file, args, options) => {
    const t0 = performance.now();
    try {
      const { stdout, stderr } = await execFileAsync(file, [...args], {
        ...options,
        windowsHide: true,
      });
      trace.push({
        file,
        ms: Math.round(performance.now() - t0),
        outcome: 'exit 0',
        stdout,
        stderr,
      });
      return { stdout };
    } catch (err) {
      const e = err as {
        code?: unknown;
        killed?: boolean;
        signal?: unknown;
        stdout?: string;
        stderr?: string;
      };
      trace.push({
        file,
        ms: Math.round(performance.now() - t0),
        outcome: `failed code=${String(e.code)} killed=${String(e.killed)} signal=${String(e.signal)}`,
        stdout: e.stdout,
        stderr: e.stderr,
      });
      throw err;
    }
  };
}

/** The connection under test and every command run, for a failure message. */
const failureContext = (
  serverPort: number,
  peer: { pid: number; localPort: number },
  trace: TraceEntry[],
): string =>
  `server port ${String(serverPort)}, peer pid ${String(peer.pid)} on port ${String(peer.localPort)}\n${JSON.stringify(trace, null, 2)}`;

let server: Server | null = null;
let acceptedSocket: Socket | null = null;
let child: ChildProcess | null = null;

afterEach(async () => {
  acceptedSocket?.destroy();
  acceptedSocket = null;
  if (child && !child.killed) {
    child.kill('SIGKILL');
    child = null;
  }
  if (server) {
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  }
});

/** Listen on a free loopback port; resolves with the port and a promise of
 * the first accepted connection. */
async function listen(): Promise<{ port: number; connection: Promise<Socket> }> {
  server = createServer();
  const connection = new Promise<Socket>((resolve) => {
    server!.once('connection', (sock) => {
      acceptedSocket = sock;
      resolve(sock);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as { port: number }).port, connection };
}

/** Spawn a child node that opens a TCP connection and holds it. The child
 * prints "READY <pid> <localPort>" once connected, then blocks on stdin so
 * the connection can be measured deterministically. */
async function connectFromChild(port: number): Promise<{ pid: number; localPort: number }> {
  const childScript = `
    const net = require('node:net');
    const sock = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => {
      process.stdout.write('READY ' + process.pid + ' ' + sock.localPort + '\\n');
    });
    sock.on('error', (e) => { process.stderr.write('ERR ' + e.message + '\\n'); process.exit(1); });
    // Block forever; the test kills us in afterEach.
    process.stdin.resume();
  `;
  child = spawn(process.execPath, ['-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    child!.stdout!.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const m = buf.match(/READY (\d+) (\d+)/);
      if (m) resolve({ pid: Number(m[1]), localPort: Number(m[2]) });
    });
    child!.stderr!.on('data', (chunk: Buffer) => {
      reject(new Error('child stderr: ' + chunk.toString()));
    });
    child!.once('exit', (code) => reject(new Error('child exited early: ' + code)));
  });
}

describe.skipIf(!isUnix)('lookupPeerProcess against a real localhost connection', () => {
  test('identifies the connecting child process — not the server itself', async () => {
    if (!(await lsofAvailable())) return; // belt-and-suspenders: skip if lsof is missing

    const { port, connection } = await listen();
    const ready = await connectFromChild(port);
    // Wait for the server to actually accept the connection so lsof can see it.
    await connection;

    const peer = await lookupPeerProcess('127.0.0.1', ready.localPort);
    expect(peer).not.toBeNull();
    expect(peer!.pid).toBe(ready.pid);
    // The child IS a node process; the binaryName must reflect that, NOT 'node'
    // pointing at the test runner. We assert on the pid (above) for the strict
    // identity guarantee. On Linux, Node 24 and 26 report their main thread's
    // name (`MainThread`, `node-MainThread`) instead of `node`.
    expect(peer!.binaryName.toLowerCase()).toMatch(/^(node(-mainthread)?|mainthread)$/);
    expect(peer!.pid).not.toBe(process.pid);
  });

  test('reads the same-user child executable path when asked for', async () => {
    if (!(await lsofAvailable())) return;

    const { port, connection } = await listen();
    const ready = await connectFromChild(port);
    await connection;

    const trace: TraceEntry[] = [];
    const res = await lookupPeerProcessDetailed(
      '127.0.0.1',
      ready.localPort,
      { execFile: tracingExecFile(trace) },
      {
        withExecutablePath: true,
      },
    );
    console.log(
      `posix path lookup: ${trace.map((t) => `${t.file} ${String(t.ms)} ms`).join(', ')}`,
    );
    expect(res, failureContext(port, ready, trace)).toMatchObject({ ok: true });
    if (!res.ok) return;
    expect(res.peer.pid).toBe(ready.pid);
    expect(res.peer.executablePath?.startsWith('/')).toBe(true);
    expect(res.peer.executablePath?.toLowerCase()).toContain('node');
  });

  test('returns null when the peer is THIS process (defense in depth)', async () => {
    if (!(await lsofAvailable())) return;

    const { port, connection } = await listen();
    const { createConnection } = await import('node:net');
    const sock = createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', () => resolve());
      sock.once('error', reject);
    });
    await connection;

    try {
      const peer = await lookupPeerProcess('127.0.0.1', sock.localPort!);
      // The peer IS us. Even if lsof resolves correctly, the self-pid guard
      // must reject so we never authenticate against our own process.
      expect(peer).toBeNull();
    } finally {
      sock.destroy();
    }
  });
});

describe.skipIf(!isWindows)('lookupPeerProcessDetailed against a real Windows connection', () => {
  // The kernel-table source answers alone: one PowerShell, no netstat, no
  // CIM, and no fallback log line. A run that needs the fallback fails here,
  // which is the point: it would mean the kernel source does not work on
  // this machine.
  //
  // A fresh CI VM pays a one-time cost on its first PowerShell runs: the
  // first CIM call can take far longer than later ones while WMI started,
  // and the first kernel-table PowerShell was killed at the 5 s
  // command bound, past the bound by design (see
  // LOOKUP_TIMEOUT_MS). So the kernel script is run once first with a
  // generous bound, outside the lookup, and the lookup itself must then
  // answer within its normal bounds.
  test('identifies a same-user child with its image name and executable path, from the kernel table', async () => {
    const { port, connection } = await listen();
    const ready = await connectFromChild(port);
    await connection;

    const w0 = performance.now();
    await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', KERNEL_OWNER_SCRIPT],
      { timeout: 60_000, windowsHide: true, env: kernelOwnerEnv(ready.localPort, process.pid) },
    );
    process.stderr.write(
      `windows kernel warm-up: ${String(Math.round(performance.now() - w0))} ms\n`,
    );

    const trace: TraceEntry[] = [];
    const logs: string[] = [];
    const t0 = performance.now();
    const res = await lookupPeerProcessDetailed(
      '127.0.0.1',
      ready.localPort,
      { execFile: tracingExecFile(trace), log: (line) => logs.push(line) },
      {
        withExecutablePath: true,
        serverEndpoint: { host: '127.0.0.1', port },
      },
    );
    const lookupMs = performance.now() - t0;
    // Written straight to the process's stderr, so the CI log shows the
    // kernel check's time on every run, passing or not.
    process.stderr.write(
      `windows kernel check: ${String(Math.round(lookupMs))} ms in total; ${trace.map((t) => `${t.file} ${String(t.ms)} ms (${t.outcome})`).join(', ')}\n`,
    );
    const context = `${failureContext(port, ready, trace)}\nlog: ${JSON.stringify(logs)}`;
    expect(res, context).toEqual({
      ok: true,
      peer: {
        pid: ready.pid,
        binaryName: 'node.exe',
        executablePath: expect.stringMatching(/node\.exe$/i) as unknown,
      },
    });
    expect(logs, context).toEqual([]);
    expect(
      trace.map((t) => t.file),
      context,
    ).toEqual(['powershell']);
    // The kernel reports the real file, with junctions (such as nvm's
    // C:\nvm4w\nodejs) resolved, in the case it has on disk.
    if (res.ok) {
      expect(res.peer.executablePath?.toLowerCase()).toBe(
        realpathSync.native(process.execPath).toLowerCase(),
      );
    }
  }, 30_000);
});
