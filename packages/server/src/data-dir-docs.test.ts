import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printAbout } from './commands/about.js';
import { getDataDir } from './map/paths.js';

/*
 * DRIFT GUARD for the data folder the documentation names on each platform.
 * The folder is whatever `getDataDir()` resolves there; the README table and
 * `about` (both languages) quote it by hand, so they are compared with it
 * here. Each platform is resolved on any host by presenting `process.platform`
 * as that platform and the base folder as a variable name, which then stands
 * in for the variable in the docs.
 */

const README = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'README.md');
const norm = (p: string): string => p.replace(/\\/g, '/');

function resolveFor(platform: NodeJS.Platform, env: Record<string, string | undefined>): string {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const keys = ['BROWSER_LINK_DATA_DIR', 'LOCALAPPDATA', 'XDG_DATA_HOME'];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) delete process.env[key];
  for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return norm(getDataDir());
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const home = norm(homedir());
const folders = {
  macOS: resolveFor('darwin', {}).replace(home, '~'),
  Linux: resolveFor('linux', { XDG_DATA_HOME: '$XDG_DATA_HOME' }),
  LinuxDefault: resolveFor('linux', {}).replace(home, '~'),
  Windows: resolveFor('win32', { LOCALAPPDATA: '%LOCALAPPDATA%' }),
};

function aboutText(language: 'en' | 'es'): string {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  printAbout(language);
  return lines.join('\n');
}

function readmeRow(os: string): string {
  const row = readFileSync(README, 'utf8')
    .split('\n')
    .find((line) => line.startsWith(`| ${os}`));
  return norm(row ?? '');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the data folder the documentation names', () => {
  test('Windows resolves under the local app data folder', () => {
    expect(folders.Windows).toBe('%LOCALAPPDATA%/browser-link/Data');
  });

  test('the README table names the resolved folder of each platform', () => {
    expect(readmeRow('macOS')).toContain(`\`${folders.macOS}/\``);
    expect(readmeRow('Linux')).toContain(`\`${folders.Linux}/\``);
    expect(readmeRow('Linux')).toContain(`\`${folders.LinuxDefault}/\``);
    expect(readmeRow('Windows')).toContain(`\`${folders.Windows}/\``);
  });

  for (const language of ['en', 'es'] as const) {
    test(`about (${language}) lists the resolved folder of each platform for map.db`, () => {
      const text = aboutText(language);
      expect(text).toContain(`macOS    ${folders.macOS}/map.db`);
      expect(text).toContain(`Linux    ${folders.Linux}/map.db`);
      expect(text).toContain(`Windows  ${folders.Windows}/map.db`);
    });
  }
});
