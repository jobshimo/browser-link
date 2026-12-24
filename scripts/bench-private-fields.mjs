// Run after compiling the server: node scripts/bench-private-fields.mjs [server-dist]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const requireCore = createRequire(new URL('../packages/core/package.json', import.meta.url));
const { JSDOM } = requireCore('jsdom');
const dist = pathToFileURL(resolve(process.argv[2] ?? 'packages/server/dist') + '/');
const { hidesPasswordValues } = await import(new URL('config.js', dist));
const { buildSnapshotJs, buildFindJs } = await import(
  new URL('generated/core/inpage/builders.js', dist)
);

// Only synthetic controls; report counts, never input contents.
const dom = new JSDOM(
  '<input type="password"><input autocomplete="one-time-code"><input autocomplete="cc-number"><input type="text">',
  { runScripts: 'outside-only' },
);
const { window } = dom;
const fields = [...window.document.querySelectorAll('input')];
fields.forEach((field, i) => {
  Object.defineProperty(field, 'offsetParent', { value: window.document.body });
  field.value = 'sample-' + i;
});
for (const [setting, config] of Object.entries({
  default: {},
  on: { hidePasswordValues: true },
  off: { hidePasswordValues: false },
})) {
  const options = { hide_password_values: hidesPasswordValues(config) };
  const result = window.eval(buildSnapshotJs(options));
  assert.equal(result.interactive.length, fields.length);
  assert.equal(result.interactive.at(-1).value, fields.at(-1).value);
  const sensitive = fields.slice(0, -1);
  const exposed = sensitive.filter((field) => JSON.stringify(result).includes(field.value)).length;
  const matches = sensitive.filter(
    (field) => window.eval(buildFindJs({ ...options, text: field.value, exact: true })).matched,
  ).length;
  console.log({ setting, sensitive: sensitive.length, exposed, matches });
  assert.equal(exposed, options.hide_password_values ? 0 : sensitive.length);
  assert.equal(matches, exposed);
}
window.close();
