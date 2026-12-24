import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getInstaller } from './index.js';

// CI need not have Codex installed. Model its normalization of CRLF, and
// exercise the real file guards and the complete registration lifecycle.
const cli = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawnSync: cli }));

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'browser-link-codex-'));
  file = join(home, 'config.toml');
  vi.stubEnv('CODEX_HOME', home);
  cli.mockReset();
  cli.mockImplementation((bin, argv, options) => {
    expect(bin).toBe('codex');
    expect(options.env.CODEX_HOME).not.toBe(home);
    const copy = join(options.env.CODEX_HOME, 'config.toml');
    const text = readFileSync(copy, 'utf8').replaceAll('\r\n', '\n');
    const block = '\n[mcp_servers.browser-link]\ncommand = "node"\nargs = ["server path.js"]\n';
    if (argv[1] === 'list') {
      expect(argv).toEqual(['mcp', 'list', '--json']);
      const servers = Array.from(text.matchAll(/^\[mcp_servers\.([\w-]+)\]/gm), (m) => ({
        name: m[1],
      }));
      return { status: 0, stdout: JSON.stringify(servers) };
    }
    if (argv[1] === 'add') {
      expect(argv).toEqual(['mcp', 'add', 'browser-link', '--', 'node', 'server path.js']);
      writeFileSync(copy, text + block);
    } else {
      expect(argv).toEqual(['mcp', 'remove', 'browser-link']);
      writeFileSync(copy, text.replace(block, ''));
    }
    return { status: 0, stdout: '' };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test('detects Codex, registers once and removes only browser-link', () => {
  const original = '# Keep this comment\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
  writeFileSync(file, original);
  const installer = getInstaller('codex');
  expect(installer.detect()).toEqual({ installed: true, registered: false, configPath: file });
  installer.install('node', ['server path.js']);
  const installed = readFileSync(file, 'utf8');
  expect(installed).toContain(original);
  expect(installed).toContain('[mcp_servers.browser-link]');
  expect(installed).toContain('command = "node"');
  expect(installed).toContain('args = ["server path.js"]');
  expect(installer.detect().registered).toBe(true);
  installer.install('node', ['server path.js']);
  expect(readFileSync(file, 'utf8')).toBe(installed);
  installer.uninstall();
  expect(installer.detect().registered).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe(original);
});

test('does not write through a CLI that ignores the temporary home', () => {
  writeFileSync(file, '# original');
  cli.mockReturnValue({ status: 0, stdout: '[]' });
  expect(() => getInstaller('codex').install('node', [])).toThrow('CODEX_HOME');
  expect(readFileSync(file, 'utf8')).toBe('# original');
  expect(cli.mock.calls.every(([, args]) => args[1] === 'list')).toBe(true);
});

test('does not expose CLI diagnostics or overwrite a malformed config', () => {
  writeFileSync(file, '[broken');
  cli.mockReturnValue({ status: 1, stderr: 'private diagnostic' });
  expect(() => getInstaller('codex').install('node', [])).toThrow(
    /^Codex CLI failed to list MCP servers. Check config.toml and the CLI version\.$/,
  );
  expect(readFileSync(file, 'utf8')).toBe('[broken');
});

test('refuses unrelated formatting changes without touching the original', () => {
  const original = 'model = "example"';
  writeFileSync(file, original);
  const simulate = cli.getMockImplementation()!;
  cli.mockImplementation((bin, argv, options) => {
    const result = simulate(bin, argv, options);
    if (argv[1] === 'add') {
      const copy = join(options.env.CODEX_HOME, 'config.toml');
      writeFileSync(copy, readFileSync(copy, 'utf8').replace(original, original + '\n'));
    }
    return result;
  });
  expect(() => getInstaller('codex').install('node', ['server path.js'])).toThrow(
    'outside the browser-link entry',
  );
  expect(readFileSync(file, 'utf8')).toBe(original);
});
