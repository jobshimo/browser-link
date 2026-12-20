import { describe, expect, test } from 'vitest';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { BROWSER_TOOL_DEFINITIONS } from './browser-definitions.js';
import { MAP_TOOL_DEFINITIONS } from '../map/tools.js';
import { listedTool, listedTools } from './list-definitions.js';
import type { ToolDefinition } from './types.js';

const ALL: ToolDefinition[] = [...BROWSER_TOOL_DEFINITIONS, ...MAP_TOOL_DEFINITIONS];

/** UTF-8 bytes of the JSON a client keeps after parsing `tools/list` with
 * the SDK schema: the whole list, and each tool by name. */
function clientSizes(tools: readonly unknown[]) {
  const parsed = ListToolsResultSchema.parse({ tools }).tools;
  return {
    total: Buffer.byteLength(JSON.stringify(parsed), 'utf8'),
    byName: Object.fromEntries(
      parsed.map((t) => [t.name, Buffer.byteLength(JSON.stringify(t), 'utf8')]),
    ),
  };
}

describe('tools/list definitions', () => {
  test('a tool with a doc block is described by its purpose and its when-to-use lines', () => {
    const click = ALL.find((d) => d.name === 'browser.click')!;
    const listed = listedTool(click);
    const expected = [
      click.doc!.purpose,
      '',
      'When to use:',
      ...click.doc!.when_to_use.map((w) => `- ${w}`),
    ].join('\n');
    expect(listed.description).toBe(expected);
    expect(listed.description).not.toBe(click.description);
  });

  test('a tool without a doc block keeps its description unchanged', () => {
    const plain: ToolDefinition = {
      name: 'browser.plain',
      description: 'A plain tool. It has no doc block.',
      inputSchema: { type: 'object', properties: {} },
    };
    expect(listedTool(plain).description).toBe(plain.description);
  });

  test('names, input schemas and order are the definitions as written', () => {
    const listed = listedTools(ALL);
    expect(listed.map((t) => t.name)).toEqual(ALL.map((d) => d.name));
    for (const [i, def] of ALL.entries()) {
      expect(listed[i]!.inputSchema).toEqual(def.inputSchema);
      expect(JSON.stringify(listed[i]!.inputSchema)).toBe(JSON.stringify(def.inputSchema));
    }
  });

  test('the doc block is not sent', () => {
    for (const tool of listedTools(ALL)) {
      expect(Object.keys(tool).sort()).toEqual(['description', 'inputSchema', 'name']);
    }
  });

  test('the listed definitions leave the in-process definitions untouched', () => {
    const click = ALL.find((d) => d.name === 'browser.click')!;
    const before = JSON.stringify(click);
    listedTools(ALL);
    expect(JSON.stringify(click)).toBe(before);
    expect(click.doc).toBeDefined();
  });

  test('what a client receives is 80,506 bytes in all, with these per-tool sizes', () => {
    const sizes = clientSizes(listedTools(ALL));
    expect(sizes.total).toBe(80_506);
    expect(sizes.byName['browser.find']).toBe(2_748);
    expect(sizes.byName['browser.click']).toBe(3_825);
    expect(sizes.byName['browser.snapshot']).toBe(2_627);
    expect(sizes.byName['browser.flow']).toBe(16_612);
  });

  test('what goes on the wire is what a client keeps after parsing', () => {
    const listed = listedTools(ALL);
    expect(Buffer.byteLength(JSON.stringify(listed), 'utf8')).toBe(clientSizes(listed).total);
  });
});
