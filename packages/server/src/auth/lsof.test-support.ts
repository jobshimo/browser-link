import { execFileSync } from 'node:child_process';

/* Test support shared by the tests that need the real lsof (macOS and Linux
 * process lookup). Imported only by test files. */

/** Whether lsof can be run on this machine. */
export function lsofAvailable(): boolean {
  try {
    execFileSync('lsof', ['-v'], { stdio: 'ignore', timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

/** Call first in a test that needs lsof. Without it the test is skipped (and
 * shown as skipped), except on CI, where a missing lsof is a failure: the job
 * must provide it, or the real lookup goes untested without anyone noticing.
 * `env` is for this helper's own tests. */
export function requireLsof(
  skip: (note?: string) => never,
  env: { available?: boolean; ci?: boolean } = {},
): void {
  if (env.available ?? lsofAvailable()) return;
  if (env.ci ?? Boolean(process.env.CI)) {
    throw new Error('lsof is not installed; CI must provide it for these tests.');
  }
  skip('lsof is not installed');
}
