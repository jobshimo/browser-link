import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getInstaller } from './index.js';

// CI need not have Codex installed. Model its normalization of CRLF, and
// exercise the real file guards and the complete registration lifecycle.
const cli = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawnSync: cli }));

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value });
}

let home: string;
let file: string;
beforeEach(() => {
  // The CLI lookup differs per platform; the Windows tests opt in below.
  setPlatform('linux');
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
  Object.defineProperty(process, 'platform', realPlatform);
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

const OTHER = '[mcp_servers.other]\ncommand = "other"\n';
const ENTRY = '[mcp_servers.browser-link]\ncommand = "browser-link"\n';

test('POSIX: runs codex by bare name, without a shell, as before', () => {
  writeFileSync(file, OTHER);
  expect(getInstaller('codex').install('node', ['server path.js'])).toBe('Registered in Codex.');
  expect(cli.mock.calls.map(([bin, argv]) => [bin, argv[1]])).toEqual([
    ['codex', 'list'],
    ['codex', 'list'],
    ['codex', 'add'],
    ['codex', 'list'],
  ]);
  expect(cli.mock.calls.every(([, , options]) => !options.shell)).toBe(true);
});

describe('detect() reads the config file and runs nothing', () => {
  afterEach(() => expect(cli).not.toHaveBeenCalled());

  test('no config directory: not installed', () => {
    const missing = join(home, 'missing');
    vi.stubEnv('CODEX_HOME', missing);
    expect(getInstaller('codex').detect()).toEqual({
      installed: false,
      registered: false,
      configPath: join(missing, 'config.toml'),
    });
  });

  test.each([
    ['no config file', null],
    ['another server', OTHER],
    ['a commented-out entry', '# [mcp_servers.browser-link]\n'],
    ['the header inside a multi-line string', `notes = """\n${ENTRY}"""\n`],
    ['a project path with the same name', '[projects."/work/browser-link"]\ntrusted = true\n'],
    ['the key of an array table', '[mcp_servers]\n[[notes]]\nbrowser-link = 1\n'],
    ['a longer server name', '[mcp_servers.browser-link-dev]\ncommand = "x"\n'],
  ])('%s: installed, not registered', (_label, text) => {
    if (text !== null) writeFileSync(file, text);
    expect(getInstaller('codex').detect()).toEqual({
      installed: true,
      registered: false,
      configPath: file,
    });
  });

  test.each([
    ['the table Codex writes', OTHER + '\n' + ENTRY],
    ['CRLF line endings', (OTHER + '\n' + ENTRY).replaceAll('\n', '\r\n')],
    ['a quoted key and a comment', '[ mcp_servers . "browser-link" ] # mine\ncommand = "x"\n'],
    ['a key of [mcp_servers]', '[mcp_servers]\nbrowser-link = { command = "x" }\n'],
    ['a dotted key', 'mcp_servers.browser-link.command = "x"\n'],
    ['an inline table', 'mcp_servers = { browser-link = { command = "x" } }\n'],
  ])('%s: installed and registered', (_label, text) => {
    writeFileSync(file, text);
    expect(getInstaller('codex').detect()).toEqual({
      installed: true,
      registered: true,
      configPath: file,
    });
  });
});

test('uninstall without a browser-link entry is a no-op that never runs the CLI', () => {
  writeFileSync(file, OTHER);
  expect(getInstaller('codex').uninstall()).toBe('No Codex registration found.');
  expect(cli).not.toHaveBeenCalled();
  expect(readFileSync(file, 'utf8')).toBe(OTHER);
});

describe('Windows', () => {
  // The line of npm's generated shim that names the script it runs.
  const NPM_SHIM =
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  let bin: string;

  beforeEach(() => {
    setPlatform('win32');
    bin = join(home, 'npm bin');
    mkdirSync(bin);
    vi.stubEnv('PATH', `${join(home, 'nothing here')};"${bin}"`);
    writeFileSync(file, OTHER);
  });

  function put(path: string, text: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  test.each([
    ['npm', NPM_SHIM, 'node_modules/@openai/codex/bin/codex.js'],
    [
      'pnpm',
      '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n' +
        '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
      'global/5/node_modules/@openai/codex/bin/codex.js',
    ],
  ])('runs the script behind a codex.cmd made by %s', (_label, shim, target) => {
    put(join(bin, 'codex.cmd'), shim);
    const script = put(join(bin, ...target.split('/')), '');
    const simulate = cli.getMockImplementation()!;
    cli.mockImplementation((command, argv, options) => {
      expect(command).toBe(process.execPath);
      expect(argv[0]).toBe(script);
      expect(options.shell).toBeFalsy();
      return simulate('codex', argv.slice(1), options);
    });
    const installer = getInstaller('codex');
    expect(installer.install('node', ['server path.js'])).toBe('Registered in Codex.');
    expect(installer.uninstall()).toBe('Removed from Codex.');
    expect(readFileSync(file, 'utf8')).toBe(OTHER);
  });

  test('runs a native codex.exe directly', () => {
    const exe = put(join(bin, 'codex.exe'), '');
    const simulate = cli.getMockImplementation()!;
    cli.mockImplementation((command, argv, options) => {
      expect(command).toBe(exe);
      return simulate('codex', argv, options);
    });
    expect(getInstaller('codex').install('node', ['server path.js'])).toBe('Registered in Codex.');
  });

  test('spaces and shell metacharacters reach the CLI verbatim', async () => {
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    cli.mockImplementation(actual.spawnSync);
    put(join(bin, 'codex.cmd'), NPM_SHIM);
    // A stand-in CLI, run for real: what it receives is what it registers.
    put(
      join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      `const fs = require('node:fs');
const path = require('node:path');
const [, verb, name, , command, ...args] = process.argv.slice(2);
const file = path.join(process.env.CODEX_HOME, 'config.toml');
const text = fs.readFileSync(file, 'utf8');
if (verb === 'list') {
  const names = [...text.matchAll(/^\\[mcp_servers\\.([\\w-]+)\\]/gm)].map((m) => ({ name: m[1] }));
  console.log(JSON.stringify(names));
} else {
  fs.writeFileSync(file, text + '\\n[mcp_servers.' + name + ']\\ncommand = ' +
    JSON.stringify(command) + '\\nargs = ' + JSON.stringify(args) + '\\n');
}
`,
    );
    const injected = join(home, 'injected');
    const command = 'C:\\Program Files (x86)\\node & co\\node.exe';
    const args = [`a & echo x > "${injected}"`, '%PATH%', '!x!', '^|<>', 'it\'s "quoted"\\', ''];
    expect(getInstaller('codex').install(command, args)).toBe('Registered in Codex.');
    expect(readFileSync(file, 'utf8')).toBe(
      `${OTHER}\n[mcp_servers.browser-link]\ncommand = ${JSON.stringify(command)}\n` +
        `args = ${JSON.stringify(args)}\n`,
    );
    expect(existsSync(injected)).toBe(false);
  });

  test('names a codex.cmd it cannot resolve instead of running it', () => {
    const shim = put(join(bin, 'codex.cmd'), '@other-launcher run codex %*\r\n');
    expect(() => getInstaller('codex').install('node', [])).toThrow(shim);
    expect(cli).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(OTHER);
  });
});
