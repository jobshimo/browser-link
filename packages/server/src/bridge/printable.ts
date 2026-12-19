/* Making untrusted text safe to print on one line. Kept in its own module,
 * with no imports, so the IPC client can use it without loading the
 * WebSocket handshake gate. */

/** Control characters (C0, DEL, C1) and the Unicode line separators. */
const LINE_SEPARATORS = String.fromCharCode(0x2028, 0x2029);
const UNPRINTABLE = new RegExp('[\\x00-\\x1f\\x7f-\\x9f' + LINE_SEPARATORS + ']', 'g');

/** A client-supplied Origin made safe for one log line: every control or
 * line-separator character becomes its `\uXXXX` escape. */
export function printableOrigin(origin: string): string {
  return origin.replace(UNPRINTABLE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const NAMED_ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** Text for one log line: every control or line-separator character becomes a
 * visible escape (`\n`, `\r`, `\t`, otherwise `\uXXXX`), so a value received
 * from the peer cannot add or alter a line. Everything else is unchanged. */
export function printableLogText(text: string): string {
  return text.replace(
    UNPRINTABLE,
    (c) => NAMED_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
