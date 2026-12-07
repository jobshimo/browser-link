// The DevTools wait of each Chrome launch: its own budget, the slow-start line, the timeout message.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { DEVTOOLS_BUDGET_MS, waitChromeDevtools } from './lib.mjs';

const fakeChrome = () => ({
  proc: { exitCode: null, signalCode: null },
  stderr: { toString: () => '' },
});

async function capture(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    return {
      lines,
      result: await fn().then(
        (v) => ({ v }),
        (e) => ({ e }),
      ),
    };
  } finally {
    console.log = orig;
  }
}

async function serve() {
  const srv = http.createServer((_q, r) => r.end('{"webSocketDebuggerUrl":"ws://x"}'));
  await new Promise((res) => {
    srv.listen(0, '127.0.0.1', res);
  });
  return srv;
}

test('the first (extension) launch gets 60 s and the cdp-direct launch keeps 20 s', () => {
  assert.equal(DEVTOOLS_BUDGET_MS.extension, 60_000);
  assert.equal(DEVTOOLS_BUDGET_MS['cdp-direct'], 20_000);
});

test('an unknown launch label is refused rather than given a default budget', async () => {
  const { result } = await capture(() => waitChromeDevtools(fakeChrome(), 1, 'nope'));
  assert.match(result.e.message, /no DevTools budget for the "nope" launch/);
});

test('a ready launch logs its time and, past the old budget, the slow-start line', async () => {
  const srv = await serve();
  try {
    const port = srv.address().port;
    const fast = await capture(() => waitChromeDevtools(fakeChrome(), port, 'extension'));
    assert.ok(fast.result.v);
    assert.equal(fast.lines.length, 1);
    assert.match(fast.lines[0], /^e2e: extension chrome devtools ready in \d+ ms$/);
    const slow = await capture(() =>
      waitChromeDevtools(fakeChrome(), port, 'extension', { slowMs: -1 }),
    );
    assert.equal(slow.lines.length, 2);
    assert.match(
      slow.lines[1],
      /^e2e: extension chrome devtools took \d+ ms, more than the old -1 ms budget \(now 60000 ms\)$/,
    );
  } finally {
    srv.close();
  }
});

test('a timeout names the launch and its budget', async () => {
  const { result } = await capture(() =>
    waitChromeDevtools(fakeChrome(), 1, 'extension', { budgetMs: 100 }),
  );
  assert.match(
    result.e.message,
    /\(extension launch: no DevTools endpoint within its 100 ms budget, after \d+ ms; chrome still running; DevTools port never announced on stderr\)/,
  );
});
