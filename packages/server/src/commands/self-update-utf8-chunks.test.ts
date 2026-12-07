import { describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { readInstalledPackageVersion, runSelfUpdate } from './self-update.js';

// Never run the real `stop` from a test (see self-update.test.ts).
vi.mock('./free-port.js', () => ({
  runFreePort: vi.fn(() => ({
    portState: 'free',
    ok: true,
    pid: null,
    imageName: null,
    message: 'free',
  })),
}));

type SpawnLike = typeof import('node:child_process').spawn;

/* npm's output is read from a pipe in chunks. A multi-byte character in it
 * (a user name in the global prefix path, an error message) can straddle two
 * chunks and must still arrive intact. */

const CASES: { name: string; char: string; offsets: number[] }[] = [
  { name: 'em dash (3 bytes)', char: '—', offsets: [1, 2] },
  { name: 'emoji (4 bytes)', char: '\u{1F600}', offsets: [1, 2, 3] },
];

/** A fake child whose stream emits `text` as two Buffer chunks cut `offset`
 * bytes into `char`. */
function splitChild(
  stream: 'stdout' | 'stderr',
  text: string,
  char: string,
  offset: number,
  exitCode: number,
): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const out = new EventEmitter() as NodeJS.ReadableStream;
  const err = new EventEmitter() as NodeJS.ReadableStream;
  child.stdout = out;
  child.stderr = err;
  const bytes = Buffer.from(text, 'utf8');
  const at = bytes.indexOf(Buffer.from(char, 'utf8')) + offset;
  setImmediate(() => {
    const target = stream === 'stdout' ? out : err;
    target.emit('data', bytes.subarray(0, at));
    target.emit('data', bytes.subarray(at));
    child.emit('close', exitCode);
  });
  return child;
}

describe('readInstalledPackageVersion reads npm stdout split across chunks', () => {
  for (const { name, char, offsets } of CASES) {
    for (const offset of offsets) {
      test(`${name} cut ${String(offset)} byte(s) in`, async () => {
        const root = `/home/u${char}/node_modules`;
        const readVersion = vi.fn(() => '1.2.0');
        await readInstalledPackageVersion({
          spawnImpl: vi.fn(() =>
            splitChild('stdout', `${root}\n`, char, offset, 0),
          ) as unknown as SpawnLike,
          command: 'npm',
          argvPrefix: [],
          useShell: false,
          cwd: '/home/u',
          packageName: 'pkg',
          readVersion,
        });
        expect(readVersion).toHaveBeenCalledWith(join(root, 'pkg', 'package.json'));
      });
    }
  }
});

describe('runSelfUpdate reads npm stderr split across chunks', () => {
  for (const { name, char, offsets } of CASES) {
    for (const offset of offsets) {
      test(`${name} cut ${String(offset)} byte(s) in`, async () => {
        const stderr = `npm error path /home/u${char}/lib`;
        const result = await runSelfUpdate('1.2.0', 'en', undefined, {
          packageName: '@example/pkg',
          npmBin: 'npm',
          useShell: false,
          os: 'linux',
          skipFreePort: true,
          consoleHoldsNativeModule: () => false,
          spawnImpl: vi.fn(() =>
            splitChild('stderr', stderr, char, offset, 1),
          ) as unknown as SpawnLike,
        });
        expect(result.stderr).toBe(stderr);
      });
    }
  }
});
