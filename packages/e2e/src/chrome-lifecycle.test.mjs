import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchChrome, stopChrome } from './lib.mjs';

test('shutdown returns true for a graceful exit, including repeated cleanup', async (t) => {
  const profile = mkdtempSync(join(tmpdir(), 'bl-graceful-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const proc = { exitCode: null, signalCode: null };
  let exit;
  const ended = new Promise((resolve) => {
    exit = resolve;
  });
  const chrome = { proc, ended, profile };
  const cdp = {
    send(method) {
      if (method === 'Browser.close') {
        proc.exitCode = 0;
        exit();
      }
    },
    close() {},
  };
  assert.equal(await stopChrome(chrome, cdp), true);
  assert.equal(existsSync(profile), false);
  assert.equal(await stopChrome(chrome), true);
});

test(
  'shutdown verifies a forced exit before removing only its own profile',
  {
    skip: process.platform === 'win32',
    timeout: 15_000,
  },
  async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'bl-fake-chrome-'));
    const other = join(fixture, 'unowned');
    const executable = join(fixture, 'fake-browser');
    writeFileSync(other, 'keep');
    writeFileSync(executable, '#!/usr/bin/env node\nsetInterval(() => {}, 1_000);\n', {
      mode: 0o700,
    });
    const chrome = launchChrome({ chromePath: executable, port: 0 });
    try {
      const graceful = await stopChrome(chrome, { send: () => new Promise(() => {}), close() {} });
      assert.equal(graceful, false);
      assert.equal(chrome.proc.signalCode, 'SIGKILL');
      assert.equal(existsSync(chrome.profile), false);
      assert.equal(existsSync(other), true);
    } finally {
      if (chrome.proc.exitCode === null && chrome.proc.signalCode === null) {
        await new Promise((resolve) => {
          chrome.proc.once('exit', resolve);
          chrome.proc.kill('SIGKILL');
        });
      }
      rmSync(chrome.profile, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);
