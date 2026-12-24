import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getInstaller } from '../installers/index.js';
import { installAll, installFor } from './install.js';

/* `installAll` runs every client. A refused client must not hide what the
 * others did, and must make the command fail (exit code 1). */

let home: string;
const saved = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  USERPROFILE: process.env.USERPROFILE,
  COPILOT_HOME: process.env.COPILOT_HOME,
  CODEX_HOME: process.env.CODEX_HOME,
  BROWSER_LINK_BIN: process.env.BROWSER_LINK_BIN,
};

const paths = () => ({
  claude: join(home, '.claude.json'),
  opencode: join(home, '.config', 'opencode', 'opencode.json'),
  copilot: join(home, '.copilot', 'mcp-config.json'),
});

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'browser-link-installall-'));
  if (process.platform === 'win32') process.env.USERPROFILE = home;
  else process.env.HOME = home;
  delete process.env.COPILOT_HOME;
  delete process.env.CODEX_HOME;
  delete process.env.BROWSER_LINK_BIN;
  process.exitCode = undefined;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  process.exitCode = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe('installAll', () => {
  test('all clients succeed: the reports are as before and the exit code is untouched', () => {
    const p = paths();
    put(p.claude, '{}\n');
    put(p.opencode, '{"$schema": "https://opencode.ai/config.json"}\n');
    put(p.copilot, '{"mcpServers": {"browser-link": {}}}\n');
    expect(installAll()).toEqual([
      {
        client: 'claude',
        displayName: 'Claude Code',
        installedClient: true,
        message: `Added browser-link entry (user scope) to ${p.claude}.`,
      },
      {
        client: 'opencode',
        displayName: 'OpenCode',
        installedClient: true,
        message: `Added browser-link entry to ${p.opencode}.`,
      },
      {
        client: 'copilot',
        displayName: 'GitHub Copilot CLI',
        installedClient: true,
        message: `Updated browser-link entry in ${p.copilot}.`,
      },
      {
        client: 'codex',
        displayName: 'Codex',
        installedClient: false,
        message: `Codex config not found at ${join(home, '.codex', 'config.toml')}. Install Codex first.`,
      },
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  test('a client that is not installed is reported and is not a failure (previous behaviour)', () => {
    const p = paths();
    put(p.claude, '{}\n');
    const reports = installAll();
    expect(reports.map((r) => r.installedClient)).toEqual([true, false, false, false]);
    expect(reports[1].message).toBe(
      `OpenCode config not found at ${p.opencode}. Install OpenCode first.`,
    );
    expect(process.exitCode).toBeUndefined();
  });

  test('a refused client is reported with its reason, the others still run, exit code 1', () => {
    const p = paths();
    put(p.claude, '{}\n');
    put(p.opencode, '{ not json\n');
    put(p.copilot, '{}\n');
    const reports = installAll();
    expect(reports).toHaveLength(4);
    expect(reports[0]).toMatchObject({
      installedClient: true,
      message: expect.stringMatching(/^Added/),
    });
    expect(reports[1]).toMatchObject({ client: 'opencode', installedClient: false, refused: true });
    expect(reports[1].message).toMatch(
      new RegExp(`^Refused, nothing written: Could not parse OpenCode config at `),
    );
    expect(reports[2]).toMatchObject({
      installedClient: true,
      message: expect.stringMatching(/^Added/),
    });
    expect(readFileSync(p.opencode, 'utf8')).toBe('{ not json\n');
    expect(readFileSync(p.copilot, 'utf8')).toContain('"browser-link"');
    expect(process.exitCode).toBe(1);
  });

  test('a Codex config without the Codex CLI is a client that is not installed, not a failure', () => {
    const file = join(home, '.codex', 'config.toml');
    put(file, 'model = "example"\n');
    process.env.PATH = home;
    const expected = {
      client: 'codex',
      displayName: 'Codex',
      installedClient: false,
      message: 'Codex CLI not found on PATH. Install it or add it to PATH, then try again.',
    };
    expect(installAll().find((r) => r.client === 'codex')).toEqual(expected);
    expect(process.exitCode).toBeUndefined();
    // Naming the client gives the same report, as for the other clients.
    expect(installFor('codex')).toEqual(expected);
    expect(readFileSync(file, 'utf8')).toBe('model = "example"\n');
  });

  test('any other error from install() is still a refusal with exit code 1', () => {
    const p = paths();
    // A repeated key parses, so detect() accepts it and only install() refuses.
    const original = '{"mcpServers": {}, "mcpServers": {}}\n';
    put(p.claude, original);
    expect(getInstaller('claude').detect().installed).toBe(true);
    const report = installAll().find((r) => r.client === 'claude');
    expect(report).toMatchObject({ installedClient: false, refused: true });
    expect(report?.message).toMatch(/^Refused, nothing written: .*is ambiguous/);
    expect(process.exitCode).toBe(1);
    expect(readFileSync(p.claude, 'utf8')).toBe(original);
  });

  test('installFor on one refused client still throws its reason (previous behaviour)', () => {
    put(paths().claude, '[]\n');
    expect(() => installFor('claude')).toThrow('is not in the expected shape');
  });
});
