import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// A bounded wait must not leave the losing timer keeping the process alive.
export async function within(ms, work, onTimeout) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          try {
            resolve(onTimeout());
          } catch (error) {
            reject(error);
          }
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function interruptible(signal, work) {
  if (!signal) return Promise.resolve().then(work);
  signal.throwIfAborted();
  let abort;
  return Promise.race([
    new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    }),
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    }),
  ]).finally(() => signal.removeEventListener('abort', abort));
}

export function observeChrome(proc) {
  return new Promise((resolve) => {
    // An unsuccessful spawn has no PID and may not emit 'exit'.
    proc.on('error', (error) => {
      if (!proc.pid) resolve(error);
    });
    proc.once('exit', (code, signal) =>
      resolve(new Error(`Chrome exited (code=${code}, signal=${signal})`)),
    );
  });
}

export async function killOwnedTree(proc) {
  if (!proc.pid) return;
  if (process.platform === 'win32') {
    // taskkill is tied to a live parent PID; do not address it after exit.
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      await exec('taskkill', ['/T', '/F', '/PID', String(proc.pid)], { timeout: 3000 });
    } catch (e) {
      if (proc.exitCode === null && proc.signalCode === null) throw e;
    }
  } else {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
  }
}

export function stopOwnedChrome(chrome, cdp, removeDir) {
  return (chrome.stopped ??= (async () => {
    let exitedBeforeKill;
    try {
      const exited = () => chrome.ended.then(() => true);
      // Without a browser-level socket, there is nothing to ask gracefully.
      if (cdp) {
        const requested = Promise.resolve()
          .then(() => cdp.send('Browser.close'))
          .catch(() => {});
        await within(
          3000,
          () => Promise.race([requested, exited()]),
          () => {},
        );
        await within(5000, exited, () => false);
      }
      // Preserve the result before the process-group sweep: the final
      // confirmation below also succeeds after a forced exit.
      exitedBeforeKill = chrome.proc.exitCode !== null || chrome.proc.signalCode !== null;
      // Sweep detached POSIX helpers even if the browser already exited.
      if (chrome.detached === false && process.platform !== 'win32') {
        if (chrome.proc.exitCode === null && chrome.proc.signalCode === null)
          chrome.proc.kill('SIGKILL');
      } else {
        await killOwnedTree(chrome.proc);
      }
      if (!(await within(5000, exited, () => false))) {
        throw new Error(`Chrome exit was not confirmed; profile retained: ${chrome.profile}`);
      }
    } finally {
      cdp?.close();
    }
    if (!(await removeDir(chrome.profile))) {
      throw new Error(`Chrome profile could not be removed: ${chrome.profile}`);
    }
    return exitedBeforeKill;
  })());
}
