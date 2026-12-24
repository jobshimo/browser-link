import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [baseDir, candidateDir, ...extra] = process.argv.slice(2);
if (!baseDir || !candidateDir || extra.length) {
  console.error('Usage: node scripts/bench-mcp-context.mjs <base-dist> <candidate-dist>');
  process.exit(1);
}

async function payloads(dir) {
  const load = (file) => import(pathToFileURL(join(resolve(dir), file)).href);
  const [
    { SERVER_INSTRUCTIONS },
    { BROWSER_TOOL_DEFINITIONS },
    { MAP_TOOL_DEFINITIONS },
    { listedTools },
  ] = await Promise.all([
    load('tools/server-instructions.js'),
    load('tools/browser-definitions.js'),
    load('map/tools.js'),
    load('tools/list-definitions.js'),
  ]);
  return {
    instructions: JSON.stringify({ instructions: SERVER_INSTRUCTIONS }),
    toolsList: JSON.stringify({
      tools: listedTools([...BROWSER_TOOL_DEFINITIONS, ...MAP_TOOL_DEFINITIONS]),
    }),
  };
}

const base = await payloads(baseDir);
const candidate = await payloads(candidateDir);
assert.ok(base.toolsList === candidate.toolsList, 'Serialized tools/list differs between builds');

const beforeInstructions = Buffer.byteLength(base.instructions);
const afterInstructions = Buffer.byteLength(candidate.instructions);
const list = Buffer.byteLength(base.toolsList);

console.log('UTF-8 JSON bytes (no JSON-RPC envelopes, no notice, all tools enabled):');
console.table({
  instructions: { base: beforeInstructions, candidate: afterInstructions },
  'tools/list': { base: list, candidate: list },
  combined: { base: beforeInstructions + list, candidate: afterInstructions + list },
});
