// One task run's isolated world, set up the way the e2e harness isolates its
// cdp-direct leg (run.mjs cdpDirectChecks): a fixture server, a headless
// Chrome without the extension on a free remote-debugging port with a
// throwaway profile, and browser-link's cdp-direct opt-ins given with the
// built CLI inside a temp data dir and HOME (lib.mjs isolatedServerEnv).
// Nothing binds the default ports 17529/17530 or reads the config of a browser-link already running on this machine.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { enableCdpDirect } from '../cdp-direct.mjs';
import {
  Cdp,
  DEFAULT_PORTS,
  freePort,
  isolatedServerEnv,
  killPid,
  launchChrome,
  portOwners,
  removeDir,
  SERVER_CLI,
  stopChromes,
  waitChromeDevtools,
} from '../lib.mjs';
import { attachFirstPage, openPage } from './driver.mjs';
import { startFixtureServer } from './fixture-server.mjs';

/** Budget for the bench Chrome's DevTools endpoint (a cold first start can be slow). */
const DEVTOOLS_MS = 60_000;

/** `dir` is inside `parent` (or is it). */
const inside = (dir, parent) => {
  const rel = relative(resolve(parent), resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * Why a run's setup is not isolated; empty when it is. Checks the ports
 * (none of DEFAULT_PORTS) and that the data dir and HOME the server gets are
 * fresh temp dirs, never the real HOME.
 */
export function isolationErrors(
  { ports, dataDir, homeDir },
  { tmp = tmpdir(), realHome = homedir() } = {},
) {
  const errors = [];
  for (const p of ports) {
    if (DEFAULT_PORTS.includes(p)) errors.push(`port ${String(p)} is one of the default ports`);
  }
  for (const [name, dir] of [
    ['data dir', dataDir],
    ['HOME', homeDir],
  ]) {
    if (!inside(dir, tmp)) errors.push(`${name} is not under the temp dir`);
    if (resolve(dir) === resolve(realHome)) errors.push(`${name} is the real HOME`);
  }
  return errors;
}

/**
 * Set up one run with its tab open on `startPath`. Returns the run's world:
 * `fixture` (records, settings), `isolated` (the server env keys for the MCP
 * config), `serverEnv` (the full env the CLI ran with), `workDir` (the
 * agent's cwd), the ports and `close()`.
 */
export async function openRunEnv({ chromePath, startPath, log = () => {} }) {
  const temps = [];
  const made = (prefix) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    temps.push(d);
    return d;
  };
  let fixture;
  let chrome;
  let cdp;
  const world = { temps };
  const close = async () => {
    const unstopped = await stopChromes([[chrome, cdp]]);
    cdp?.close();
    // A detached flow runner or a server the agent's client left behind.
    for (const port of [world.wsPort, world.ipcPort].filter(Boolean)) {
      for (const pid of portOwners(port)) killPid(pid);
    }
    await fixture?.close();
    const left = [];
    // A browser that did not stop keeps its profile.
    const retained = new Set(unstopped.map((f) => f.profile));
    for (const d of temps) if (!retained.has(d) && !(await removeDir(d))) left.push(d);
    for (const { error } of unstopped) console.error(`bench: warning, ${error.message}`);
    return left;
  };
  try {
    fixture = await startFixtureServer();
    const [wsPort, ipcPort, cdpPort] = [await freePort(), await freePort(), await freePort()];
    Object.assign(world, { wsPort, ipcPort, cdpPort });
    const dataDir = made('bl-bench-data-');
    const homeDir = made('bl-bench-home-');
    const workDir = made('bl-bench-work-');
    const errors = isolationErrors({ ports: [wsPort, ipcPort, cdpPort], dataDir, homeDir });
    if (errors.length) throw new Error(`bench isolation: ${errors.join('; ')}`);
    // The instruction refresh off, as in the e2e harness.
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ instructionsAutoRefresh: false }));
    const ports = { wsPort, ipcPort, dataDir, homeDir };
    const serverEnv = isolatedServerEnv(ports);
    const isolated = isolatedServerEnv(ports, {});

    chrome = launchChrome({ chromePath, port: cdpPort });
    temps.push(chrome.profile);
    const version = await waitChromeDevtools(chrome, cdpPort, 'bench', { budgetMs: DEVTOOLS_MS });
    cdp = await Cdp.open(version.webSocketDebuggerUrl);
    const { sessionId, targetId } = await attachFirstPage(cdp);
    const startUrl = `${fixture.origin}${startPath}`;
    await openPage(cdp, sessionId, startUrl);
    enableCdpDirect({ serverCli: SERVER_CLI, env: serverEnv, port: cdpPort });
    log(`bench: run env ready (chrome ${String(version.Browser)})`);
    return Object.assign(world, {
      fixture,
      cdp,
      sessionId,
      targetId,
      startUrl,
      serverEnv,
      isolated,
      workDir,
      dataDir,
      homeDir,
      browser: version.Browser,
      close,
    });
  } catch (e) {
    await close();
    throw e;
  }
}
