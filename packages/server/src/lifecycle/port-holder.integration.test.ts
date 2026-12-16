import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { platform } from 'node:os';
import { afterEach, describe, expect, test } from 'vitest';
import { readImageName } from './port-holder.js';
import { isRuntimeName } from './processes.js';

/* The name `ps` reports for Node depends on the Node version, so this reads
 * the real one: a stub cannot notice when a new version changes it. */

let child: ChildProcess | null = null;

afterEach(() => {
  child?.kill('SIGKILL');
  child = null;
});

describe.skipIf(platform() === 'win32')('the image name of a real Node process', () => {
  test('is one of the runtimes browser-link runs under', async () => {
    const script = `process.stdout.write('ready'); process.stdin.resume();`;
    const node = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
    child = node;
    await once(node.stdout, 'data');
    const imageName = readImageName(node.pid ?? 0);
    expect(imageName).not.toBeNull();
    expect(isRuntimeName(imageName ?? ''), `reported as ${String(imageName)}`).toBe(true);
  });
});
