import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import * as paths from '../map/paths.js';
import { IpcServer } from './server.js';
import { runProxy } from './proxy.js';
import type { DispatchDeps } from './dispatch.js';
import type { PeerProcess } from '../auth/process-identity.js';

/* The proxy reads the agent's stdin in chunks. A multi-byte character in a
 * JSON-RPC line can straddle two chunks and must reach the primary intact.
 * The unknown method name is echoed back in the "Method not found" error, so
 * the text is observable end to end through the real IPC server. */

const TEST_PEER_LOOKUP = (): Promise<PeerProcess> =>
  Promise.resolve({ pid: process.pid, binaryName: 'node' });

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

const CASES: { name: string; char: string; offsets: number[] }[] = [
  { name: 'em dash (3 bytes)', char: '—', offsets: [1, 2] },
  { name: 'emoji (4 bytes)', char: '\u{1F600}', offsets: [1, 2, 3] },
];

const pause = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let dataDir: string;
let dataDirSpy: ReturnType<typeof vi.spyOn>;
let server: IpcServer | null = null;
let stop: (() => Promise<void>) | null = null;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-proxy-utf8-'));
  dataDirSpy = vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
});

afterEach(async () => {
  if (stop) {
    await stop();
    stop = null;
  }
  if (server) {
    await server.stop();
    server = null;
  }
  dataDirSpy.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('runProxy reads stdin with a multi-byte character split across chunks', () => {
  for (const { name, char, offsets } of CASES) {
    for (const offset of offsets) {
      test(`${name} cut ${String(offset)} byte(s) in`, async () => {
        server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
        await server.start();
        const input = new PassThrough();
        const output = new PassThrough();
        const out: Buffer[] = [];
        output.on('data', (d: Buffer) => out.push(d));
        const handle = await runProxy({
          input,
          output,
          token: server.currentToken(),
          ...server.boundAddress(),
        });
        stop = () => handle.stop();

        const method = `x/${char}/y`;
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method }) + '\n', 'utf8');
        const at = bytes.indexOf(Buffer.from(char, 'utf8')) + offset;
        input.write(bytes.subarray(0, at));
        await pause();
        input.write(bytes.subarray(at));

        for (let i = 0; i < 100 && !Buffer.concat(out).includes(0x0a); i++) await pause(20);
        const line = Buffer.concat(out).toString('utf8').split('\n')[0]!;
        const parsed = JSON.parse(line) as { error?: { message: string } };
        expect(parsed.error?.message).toBe(`Method not found: ${method}`);
      });
    }
  }
});
