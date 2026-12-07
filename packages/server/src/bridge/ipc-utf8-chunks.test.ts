import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer, type Server, type Socket } from 'node:net';
import * as paths from '../map/paths.js';
import { IpcServer } from './server.js';
import { IpcClient } from './ipc-client.js';
import { IPC_PROTOCOL_VERSION, encodeFrame, parseFrame, type Frame } from './protocol.js';
import type { DispatchDeps } from './dispatch.js';
import type { PeerProcess } from '../auth/process-identity.js';

/* A multi-byte UTF-8 character can straddle two socket chunks. Both IPC
 * readers must reassemble the bytes before decoding, so the text arrives
 * exactly as it was sent. These tests split one framed line at every byte
 * offset inside a character (separate writes with a pause between them, so
 * the receiver sees two 'data' events) and compare the text end to end. */

const TEST_PEER_LOOKUP = (): Promise<PeerProcess> =>
  Promise.resolve({ pid: process.pid, binaryName: 'node' });

const STUB_DEPS: DispatchDeps = {
  browserTools: {
    listTabs: () => [],
    callBrowserTool: () => Promise.reject(new Error('not used in this test')),
  },
  disabledTools: () => [],
};

/** Characters of 3 and 4 UTF-8 bytes, with the byte offsets that fall inside. */
const CASES: { name: string; char: string; offsets: number[] }[] = [
  { name: 'em dash (3 bytes)', char: '—', offsets: [1, 2] },
  { name: 'emoji (4 bytes)', char: '\u{1F600}', offsets: [1, 2, 3] },
];

const pause = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Write `line` as two chunks, cut `offset` bytes into the first occurrence of `marker`. */
async function writeSplit(socket: Socket, line: string, marker: string, offset: number) {
  const bytes = Buffer.from(line, 'utf8');
  const at = bytes.indexOf(Buffer.from(marker, 'utf8')) + offset;
  socket.write(bytes.subarray(0, at));
  await pause();
  socket.write(bytes.subarray(at));
}

let dataDir: string;
let dataDirSpy: ReturnType<typeof vi.spyOn>;
let server: IpcServer | null = null;
let fake: Server | null = null;
const sockets: Socket[] = [];
const clients: IpcClient[] = [];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-ipc-utf8-'));
  dataDirSpy = vi.spyOn(paths, 'getDataDir').mockReturnValue(dataDir);
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.disconnect().catch(() => undefined);
  for (const s of sockets.splice(0)) s.destroy();
  if (server) {
    await server.stop();
    server = null;
  }
  if (fake) {
    const f = fake;
    await new Promise<void>((resolve) => f.close(() => resolve()));
    fake = null;
  }
  dataDirSpy.mockRestore();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('IpcClient reads a multi-byte character split across chunks', () => {
  for (const { name, char, offsets } of CASES) {
    for (const offset of offsets) {
      test(`${name} cut ${String(offset)} byte(s) in`, async () => {
        const text = `before ${char} after`;
        // Minimal primary: acks the hello, answers the next request in two chunks.
        const f = createServer((s) => {
          sockets.push(s);
          s.setNoDelay(true);
          let buf = '';
          s.on('data', (d: Buffer) => {
            buf += d.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const frame = parseFrame(buf.slice(0, nl));
              buf = buf.slice(nl + 1);
              if (frame?.kind === 'hello') {
                s.write(
                  encodeFrame({
                    kind: 'hello-ack',
                    version: IPC_PROTOCOL_VERSION,
                    sessionId: 's1',
                  }),
                );
              } else if (frame?.kind === 'mcp.request') {
                const line = encodeFrame({
                  kind: 'mcp.response',
                  requestId: frame.requestId,
                  payload: { jsonrpc: '2.0', id: 1, result: { text } },
                });
                void writeSplit(s, line, char, offset);
              }
            }
          });
        });
        fake = f;
        await new Promise<void>((resolve) => f.listen(0, '127.0.0.1', resolve));
        const port = (f.address() as { port: number }).port;

        const client = new IpcClient();
        clients.push(client);
        await client.connect('tok', { host: '127.0.0.1', port });
        const response = (await client.sendMcpRequest({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
        })) as { result?: { text: string } };

        expect(response.result?.text).toBe(text);
      });
    }
  }
});

describe('IpcServer reads a multi-byte character split across chunks', () => {
  for (const { name, char, offsets } of CASES) {
    for (const offset of offsets) {
      test(`${name} cut ${String(offset)} byte(s) in`, async () => {
        server = new IpcServer(STUB_DEPS, { port: 0, peerLookup: TEST_PEER_LOOKUP });
        await server.start();
        const { host, port } = server.boundAddress();
        const s = await new Promise<Socket>((resolve, reject) => {
          const c = connect({ host, port }, () => resolve(c));
          c.once('error', reject);
        });
        s.setNoDelay(true);
        sockets.push(s);

        // Collect frames from raw bytes so the reader itself cannot corrupt text.
        const frames: Frame[] = [];
        let pending = Buffer.alloc(0);
        s.on('data', (d: Buffer) => {
          pending = Buffer.concat([pending, d]);
          let nl: number;
          while ((nl = pending.indexOf(0x0a)) >= 0) {
            const frame = parseFrame(pending.subarray(0, nl).toString('utf8'));
            pending = pending.subarray(nl + 1);
            if (frame) frames.push(frame);
          }
        });
        const waitFor = async (kind: string) => {
          for (let i = 0; i < 100; i++) {
            const found = frames.find((x) => x.kind === kind);
            if (found) return found;
            await pause(20);
          }
          return undefined;
        };

        s.write(
          encodeFrame({
            kind: 'hello',
            version: IPC_PROTOCOL_VERSION,
            token: server.currentToken(),
          }),
        );
        expect(await waitFor('hello-ack')).toBeDefined();

        // The method name is echoed back in the "Method not found" error.
        const method = `x/${char}/y`;
        const line = encodeFrame({
          kind: 'mcp.request',
          requestId: 7,
          payload: { jsonrpc: '2.0', id: 1, method },
        });
        await writeSplit(s, line, char, offset);

        const response = (await waitFor('mcp.response')) as
          { payload: { error?: { message: string } } } | undefined;
        expect(response?.payload.error?.message).toBe(`Method not found: ${method}`);
      });
    }
  }
});
