import { describe, expect, test } from 'vitest';
import {
  hintToolResponse,
  imageToolResponse,
  toolError,
  toolResponse,
  toolResultText,
} from './responses.js';

const nested = {
  ok: true,
  items: [
    { id: 1, tags: ['a', 'b'] },
    { id: 2, tags: [] },
  ],
  meta: { n: 2 },
};

describe('tool result text is compact', () => {
  test('a plain result has no indentation or newline and parses to the same value', () => {
    const text = toolResponse(nested).content[0];
    expect(text).toEqual({ type: 'text', text: JSON.stringify(nested) });
    expect((text as { text: string }).text).not.toMatch(/\n/);
    expect(JSON.parse((text as { text: string }).text)).toEqual(nested);
  });

  test('a result with a hint keeps the data block compact and the hint block as it was', () => {
    const res = hintToolResponse(nested, 'try again');
    expect(res.content).toEqual([
      { type: 'text', text: JSON.stringify(nested) },
      { type: 'text', text: 'hint: try again' },
    ]);
  });

  test('the metadata block of an image result is compact and has no image data', () => {
    const res = imageToolResponse({
      ok: true,
      format: 'png',
      size: { w: 1, h: 2 },
      image_b64: 'QUJD',
    });
    expect(res.content[0]).toEqual({
      type: 'text',
      text: JSON.stringify({ ok: true, format: 'png', size: { w: 1, h: 2 } }),
    });
    expect(res.content[1]).toEqual({ type: 'image', data: 'QUJD', mimeType: 'image/png' });
  });

  test('toolResultText is the one serialiser: compact JSON, strings passed through', () => {
    expect(toolResultText(nested)).toBe(JSON.stringify(nested));
    expect(toolResultText('plain text payload')).toBe('plain text payload');
  });

  test('an error result is still the plain Error: line', () => {
    expect(toolError('boom')).toEqual({
      content: [{ type: 'text', text: 'Error: boom' }],
      isError: true,
    });
  });

  test('a string result is not re-stringified', () => {
    expect(toolResponse('a\n  b').content[0]).toEqual({ type: 'text', text: 'a\n  b' });
  });
});
