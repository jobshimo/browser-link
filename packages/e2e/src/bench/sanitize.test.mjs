// Every value the bench splices into page code goes through one helper that
// escapes `<`, `>`, `/`, U+2028 and U+2029 (lib.mjs jsLiteral), so the built
// expression is safe inside a script context and still means the same text.
// Namespace imports, so a missing export fails each test on its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as tasks from './tasks.mjs';

const SEPARATORS = String.fromCharCode(0x2028, 0x2029);
const NASTY = `a</script><b>${SEPARATORS}"'\ end`;
const UNSAFE = new RegExp(`[<>/${SEPARATORS}]`);

/** The string literals of an expression (double-quoted, JSON style). */
const literals = (expr) => expr.match(/"(?:[^"\\]|\\.)*"/g) ?? [];

test('rowOf escapes the selector and the text it embeds', () => {
  const expr = tasks.rowOf('#items tr', NASTY);
  for (const lit of literals(expr)) assert.ok(!UNSAFE.test(lit), `unsafe literal ${lit}`);
  assert.ok(expr.includes('\\u003c\\u002fscript\\u003e'), expr);
  assert.ok(expr.includes('\\u2028\\u2029'), expr);
  // The literals still decode to the values given.
  assert.deepEqual(
    literals(expr).map((l) => JSON.parse(l)),
    ['#items tr', NASTY],
  );
});

test('statusTextIs escapes the text it compares with', () => {
  const expr = tasks.statusTextIs(NASTY);
  for (const lit of literals(expr)) assert.ok(!UNSAFE.test(lit), `unsafe literal ${lit}`);
  assert.deepEqual(
    literals(expr).map((l) => JSON.parse(l)),
    [NASTY],
  );
  assert.match(expr, /^document\.getElementById\('status'\)\.textContent === "/);
});
