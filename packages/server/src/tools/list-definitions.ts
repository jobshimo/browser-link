/**
 * What `tools/list` sends for each tool. A definition with a `doc` block is
 * described by its `doc.purpose` and its "When to use" lines; one without is
 * described by its own `description`. The input schema, with every parameter
 * description, is sent as written.
 *
 * The full hand-written `description` and the rest of the `doc` block stay on
 * the in-process definitions, where `browser.manual({ tool })` and the
 * `initialize.instructions` text read them; neither is sent here.
 */

import type { ToolDefinition } from './types.js';

/** One tool as `tools/list` sends it. */
export interface ListedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The `tools/list` description of a definition. */
export function listedDescription(def: ToolDefinition): string {
  if (!def.doc) return def.description;
  const lines = [def.doc.purpose, '', 'When to use:'];
  for (const w of def.doc.when_to_use) lines.push(`- ${w}`);
  return lines.join('\n');
}

/** One definition as `tools/list` sends it: name, short description and the
 * input schema, without the `doc` block. */
export function listedTool(def: ToolDefinition): ListedTool {
  return { name: def.name, description: listedDescription(def), inputSchema: def.inputSchema };
}

/** Every definition as `tools/list` sends it, in the same order. */
export function listedTools(defs: readonly ToolDefinition[]): ListedTool[] {
  return defs.map(listedTool);
}
