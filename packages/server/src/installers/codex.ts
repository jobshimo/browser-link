import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assertWritable, atomicWrite, readUtf8Strict } from './safe-file.js';
import { ClientNotInstalledError, type DetectResult, type Installer } from './types.js';

const name = 'browser-link';
const configPath = () =>
  resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');

interface CodexCommand {
  file: string;
  /** Arguments that come before Codex's own. */
  prefix: string[];
}

// The script an npm or pnpm shim runs: "%dp0%\…\codex.js" %* (npm) or
// "%~dp0\…\codex.js" %* (pnpm, which writes an absolute path when the target
// is on another drive).
const SHIM_TARGET = /"(?:(%~dp0|%dp0%)[\\/]*|(?=[a-z]:[\\/]))([^"%\r\n]+\.js)"[ \t]+%\*/i;

function shimTarget(shim: string): string | null {
  const match = SHIM_TARGET.exec(readFileSync(shim, 'utf8'));
  if (!match) return null;
  const target = match[1] ? join(dirname(shim), ...match[2].split(/[\\/]+/)) : match[2];
  return existsSync(target) ? target : null;
}

/**
 * How to start the Codex CLI, or null when it is not on PATH.
 *
 * On Windows an npm install of Codex is `codex.cmd`. A bare `codex` only
 * finds `codex.exe`, and Node refuses to spawn a `.cmd` without a shell
 * (EINVAL, the CVE-2024-27980 mitigation). With a shell, the server command
 * and its arguments would go through cmd.exe, which expands %VAR% even inside
 * quotes, so no quoting makes every path safe. Instead, read the script the
 * shim points at and run it with the current Node: no shell on any platform,
 * and every argument reaches Codex unchanged.
 */
function codexCommand(): CodexCommand | null {
  if (process.platform !== 'win32') return { file: 'codex', prefix: [] };
  let unresolved: string | null = null;
  for (const entry of (process.env.PATH ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir)) continue;
    const exe = join(dir, 'codex.exe');
    if (existsSync(exe)) return { file: exe, prefix: [] };
    const shim = join(dir, 'codex.cmd');
    if (!existsSync(shim)) continue;
    const script = shimTarget(shim);
    if (script !== null) return { file: process.execPath, prefix: [script] };
    unresolved ??= shim;
  }
  if (unresolved !== null)
    throw new Error(
      `Cannot run the Codex CLI at ${unresolved}: it is not a shim made by npm or pnpm. ` +
        'Install Codex with npm or put codex.exe on PATH.',
    );
  return null;
}

// Codex may reformat unrelated tables. Run it in a private home, never on the
// live file. Do not include diagnostics or server definitions in error messages.
function run(home: string, ...args: string[]) {
  const codex = codexCommand();
  if (codex === null) return null;
  const result = spawnSync(codex.file, [...codex.prefix, 'mcp', ...args], {
    cwd: home,
    env: { ...process.env, CODEX_HOME: home },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return null;
  if (result.status !== 0)
    throw new Error(
      `Codex CLI failed to ${args[0]} MCP servers. Check config.toml and the CLI version.`,
    );
  return result.stdout;
}

function listed(home: string, server = name) {
  const output = run(home, 'list', '--json');
  if (output === null) return null;
  let servers: unknown;
  try {
    servers = JSON.parse(output);
  } catch {
    throw new Error('Invalid Codex MCP server list.');
  }
  if (!Array.isArray(servers)) {
    throw new Error('Invalid Codex MCP server list.');
  }
  const names = servers.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('name' in entry) || typeof entry.name !== 'string')
      throw new Error('Invalid Codex MCP server list.');
    return entry.name;
  });
  return names.includes(server);
}

const KEY = String.raw`(?:[\w-]+|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*')`;
const KEY_PATH = String.raw`${KEY}(?:[ \t]*\.[ \t]*${KEY})*`;
// A table or array-of-tables header, or the key and the value of an assignment.
const TOML_LINE = new RegExp(
  String.raw`^\s*(?:\[\[?[ \t]*(${KEY_PATH})[ \t]*\]|(${KEY_PATH})[ \t]*=(.*))`,
);
// Tokens in which "[", "=" and "#" are not syntax, longest delimiter first.
const TOML_OPAQUE =
  /"""(?:\\[^]|[^\\])*?"{3,5}(?!")|'''[^]*?'{3,5}(?!')|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|#.*/g;

const segments = (path: string) =>
  (path.match(new RegExp(KEY, 'g')) ?? []).map((key) => key.replace(/^(["'])(.*)\1$/, '$2'));

/**
 * Whether the config defines `mcp_servers.browser-link`, in any of the ways TOML
 * can spell it: a table (or only a sub-table of it), a dotted key or an inline
 * table. It finds the entry and does not validate the file; Codex does that
 * when it is asked to change it.
 */
function hasEntry(text: string): boolean {
  // Drop comments and multi-line strings; one-line strings may be keys.
  const plain = text.replace(TOML_OPAQUE, (token) => (/^(?:#|"""|''')/.test(token) ? '' : token));
  let table: string[] = [];
  for (const line of plain.split(/\r?\n/)) {
    const match = TOML_LINE.exec(line);
    if (!match) continue;
    const header = match.at(1);
    const key = match.at(2);
    if (header !== undefined) table = segments(header);
    const path = key === undefined ? table : [...table, ...segments(key)];
    if (path[0] !== 'mcp_servers') continue;
    if (path[1] === name) return true;
    if (path.length === 1 && /[{,]\s*(["']?)browser-link\1\s*[.=]/.test(match.at(3) ?? ''))
      return true;
  }
  return false;
}

/**
 * State read from the config file alone: this runs on every render of the
 * console and in the running server, so it never starts the CLI.
 *
 * - `installed`: the Codex configuration directory exists. The CLI may still be
 *   missing from PATH; install and uninstall report that when they need it.
 * - `registered`: config.toml defines `mcp_servers.browser-link`.
 */
function detect(): DetectResult {
  const path = configPath();
  const installed = existsSync(dirname(path));
  const text = installed ? readUtf8Strict(path) : null;
  return { installed, registered: text !== null && hasEntry(text), configPath: path };
}

// Accept just a whole browser-link table inserted or deleted between lines.
// Compare the untouched prefix and suffix, including comments and whitespace.
function checkDelta(larger: string, smaller: string) {
  const header = /^\[mcp_servers\.browser-link\]\n/gm;
  for (const match of larger.matchAll(header)) {
    const start = match.index;
    const tail = larger.slice(start + match[0].length);
    const next = tail.search(/^[ \t]*\[/m);
    const end = next < 0 ? larger.length : start + match[0].length + next;
    const prefix = larger.slice(0, start);
    const suffix = larger.slice(end);
    if (
      prefix + suffix === smaller ||
      (prefix.endsWith('\n\n') && prefix.slice(0, -1) + suffix === smaller)
    )
      return;
  }
  throw new Error('Codex would change content outside the browser-link entry.');
}

/** Apply the change; returns whether browser-link was registered before it. */
function apply(change: { command: string; args: string[] } | 'remove'): boolean {
  const path = configPath();
  if (!existsSync(dirname(path))) {
    if (change === 'remove') return false;
    throw new Error('Codex configuration directory not found. Run the Codex CLI once first.');
  }
  assertWritable(path, { allowOutsideHome: !!process.env.CODEX_HOME });
  const original = readUtf8Strict(path);
  // Nothing to remove: succeed without needing the CLI.
  if (change === 'remove' && (original === null || !hasEntry(original))) return false;
  const home = mkdtempSync(join(tmpdir(), 'browser-link-mcp-'));
  const copy = join(home, 'config.toml');
  try {
    writeFileSync(copy, original ?? '', { mode: 0o600 });
    const present = listed(home);
    if (present === null) {
      if (change === 'remove')
        throw new Error('Codex CLI not found on PATH. Cannot verify or remove the registration.');
      throw new ClientNotInstalledError(
        'Codex CLI not found on PATH. Install it or add it to PATH, then try again.',
      );
    }
    if (present === (change !== 'remove')) return present;
    // A wrapper can override CODEX_HOME. Confirm that the CLI reads the
    // scratch file before allowing a command that writes to it.
    const marker = 'probe-' + randomUUID();
    writeFileSync(copy, '[mcp_servers.' + marker + ']\ncommand = "browser-link"\n');
    if (!listed(home, marker)) throw new Error('Codex CLI did not honor CODEX_HOME.');
    writeFileSync(copy, original ?? '');
    const adding = change !== 'remove';
    if (adding) run(home, 'add', name, '--', change.command, ...change.args);
    else run(home, 'remove', name);
    if (listed(home) !== adding) throw new Error('Could not verify the Codex MCP change.');
    const before = (original ?? '').replaceAll('\r\n', '\n');
    const after = (readUtf8Strict(copy) ?? '').replaceAll('\r\n', '\n');
    checkDelta(adding ? after : before, adding ? before : after);
    const candidate = original?.includes('\r\n') ? after.replaceAll('\n', '\r\n') : after;
    if (original?.includes('\r\n') && before.replaceAll('\n', '\r\n') !== original)
      throw new Error('Codex config has mixed line endings.');
    assertWritable(path, { allowOutsideHome: !!process.env.CODEX_HOME });
    if (readUtf8Strict(path) !== original)
      throw new Error('Codex config changed during registration.');
    atomicWrite(path, candidate);
    return present;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export const codexInstaller: Installer = {
  id: 'codex',
  displayName: 'Codex',
  configPath,
  detect,
  install(command, args) {
    return apply({ command, args }) ? 'Already registered in Codex.' : 'Registered in Codex.';
  },
  uninstall() {
    return apply('remove') ? 'Removed from Codex.' : 'No Codex registration found.';
  },
};
