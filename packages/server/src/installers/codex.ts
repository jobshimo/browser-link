import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { assertWritable, atomicWrite, readUtf8Strict } from './safe-file.js';
import type { Installer } from './types.js';

const name = 'browser-link';
const configPath = () =>
  resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');

// Codex may reformat unrelated tables. Run it in a private home, never on the
// live file. Do not include diagnostics or server definitions in error messages.
function run(home: string, ...args: string[]) {
  const result = spawnSync('codex', ['mcp', ...args], {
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

function registered(home: string, server = name) {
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

function inspect(change?: { command: string; args: string[] } | 'remove') {
  const path = configPath();
  const absent = { installed: false, registered: false, configPath: path };
  if (!existsSync(dirname(path))) return absent;
  assertWritable(path, { allowOutsideHome: !!process.env.CODEX_HOME });
  const original = readUtf8Strict(path);
  const home = mkdtempSync(join(tmpdir(), 'browser-link-mcp-'));
  const copy = join(home, 'config.toml');
  try {
    writeFileSync(copy, original ?? '', { mode: 0o600 });
    const present = registered(home);
    if (present === null) {
      if (change === 'remove' && original !== null) {
        throw new Error('Codex CLI not found on PATH. Cannot verify or remove the registration.');
      }
      return absent;
    }
    const state = { installed: true, registered: present, configPath: path };
    if (!change || present === (change !== 'remove')) return state;
    // A wrapper can override CODEX_HOME. Confirm that the CLI reads the
    // scratch file before allowing a command that writes to it.
    const marker = 'probe-' + randomUUID();
    writeFileSync(copy, '[mcp_servers.' + marker + ']\ncommand = "browser-link"\n');
    if (!registered(home, marker)) throw new Error('Codex CLI did not honor CODEX_HOME.');
    writeFileSync(copy, original ?? '');
    const adding = change !== 'remove';
    if (adding) run(home, 'add', name, '--', change.command, ...change.args);
    else run(home, 'remove', name);
    if (registered(home) !== adding) throw new Error('Could not verify the Codex MCP change.');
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
    return state;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export const codexInstaller: Installer = {
  id: 'codex',
  displayName: 'Codex',
  configPath,
  detect: () => inspect(),
  install(command, args) {
    const state = inspect({ command, args });
    if (!state.installed) throw new Error('Codex CLI or configuration directory not found.');
    return state.registered ? 'Already registered in Codex.' : 'Registered in Codex.';
  },
  uninstall() {
    return inspect('remove').registered ? 'Removed from Codex.' : 'No Codex registration found.';
  },
};
