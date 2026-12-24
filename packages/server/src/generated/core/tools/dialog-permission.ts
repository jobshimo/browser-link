// GENERATED from packages/core/src/tools/dialog-permission.ts. Do not edit.
/**
 * Registry entries of `dialog_respond` and `set_permission`. Each handler is the body the extension ran in its own `case`
 * before (`background.ts` `handleDialogRespond`, `handleSetPermission`),
 * with the same result and error texts.
 *
 * - `dialog_respond` requires `dialog-input`: one `Page.handleJavaScriptDialog`,
 *   no probing; with no dialog showing the page's error is the answer.
 * - `set_permission` requires `content-settings`: CDP `Browser.setPermission`
 *   needs a browser-level target, which `chrome.debugger.attach({ tabId })`
 *   does not give in MV3, so the permission goes through the extension's
 *   content settings, under the names that have one.
 *
 * cdp-direct provides both: `dialog-input`, and
 * `content-settings` as a temporary `Browser.setPermission`
 * override on the tab's page connection, under the same names. A port that
 * gives `temporaryNote` gets it in the result, and an unsupported name fails
 * there without the MV3 wording.
 */
import { providedPort } from './requirement.js';
import type { ToolOutcome } from './failure.js';
import type { ToolEntry } from './registry.js';

type Params = Record<string, unknown>;

const result = (value: unknown): ToolOutcome => ({ ok: true, result: value });
const failed = (message: string): ToolOutcome => ({
  ok: false,
  failure: { kind: 'action', message },
});

export interface DialogRespondParams {
  accept: boolean;
  prompt_text?: string;
}

function coerceDialogRespond(p: Params): DialogRespondParams {
  return {
    accept: p.accept === true,
    prompt_text: typeof p.prompt_text === 'string' ? p.prompt_text : undefined,
  };
}

export const dialogRespondTool: ToolEntry<DialogRespondParams, 'dialog-input'> = {
  name: 'dialog_respond',
  requires: ['dialog-input'],
  listed: true,
  coerce: { extension: coerceDialogRespond, 'cdp-direct': coerceDialogRespond },
  handler: async (deps, { accept, prompt_text }) => {
    // No probing: with no dialog open the page's error is propagated; the
    // caller decides whether "no dialog to respond to" is a problem or a race.
    await deps['dialog-input'].respond(accept, prompt_text);
    return result({ accepted: accept });
  },
};

/**
 * The CDP permission name `browser.set_permission` accepts on the wire,
 * mapped to its content setting. Only the names that have a content setting
 * in MV3 are listed; `Browser.setPermission` covers more.
 */
const CONTENT_SETTING_BY_PERMISSION: Record<string, string | undefined> = {
  geolocation: 'location',
  notifications: 'notifications',
  camera: 'camera',
  microphone: 'microphone',
  clipboardReadWrite: 'clipboard',
  clipboardSanitizedWrite: 'clipboard',
  sensors: 'sensors',
};

const STATE_TO_CONTENT_SETTING: Record<string, string | undefined> = {
  granted: 'allow',
  denied: 'block',
  prompt: 'ask',
};

export interface SetPermissionParams {
  origin: string;
  name: string;
  state: string;
}

/** Each field as a string; a non-string becomes its `String(...)` text. */
function coerceSetPermission(p: Params): SetPermissionParams {
  const str = (key: string): string => (typeof p[key] === 'string' ? p[key] : String(p[key]));
  return { origin: str('origin'), name: str('name'), state: str('state') };
}

/** The WHATWG URL fields `originPattern` reads. */
interface ParsedUrl {
  readonly protocol: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly origin: string;
}
// Core compiles with the ES library only, which has no `URL`; every runtime
// it runs in (the extension's service worker, Node for the server) has the
// WHATWG `URL` global, so its constructor is declared here with the fields
// used.
declare const URL: new (input: string) => ParsedUrl;

/**
 * The content-setting pattern for one concrete http or https origin, or
 * `null` when `raw` is not one. The pattern is stored in the browser
 * profile and outlives the session, so anything that could cover more than
 * one origin is refused: a wildcard host (`https://*`, `*.example.com`),
 * a scheme other than http or https (`*://*`, `<all_urls>`), a path, a
 * query, a fragment or credentials. A trailing `/*` is accepted, since that
 * is the pattern this builds anyway.
 */
function originPattern(raw: string): string | null {
  const base = raw.endsWith('/*') ? raw.slice(0, -2) : raw;
  // `new URL` drops an empty `?` or `#`; refuse them before it does.
  if (/[?#]/.test(base)) return null;
  let url: ParsedUrl;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // The parsed host is percent-decoded, so `%2A` is caught here too.
  if (url.hostname === '' || url.hostname.includes('*')) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  // `origin` is the scheme, the lower-cased host and a non-default port.
  return `${url.origin}/*`;
}

export const setPermissionTool: ToolEntry<SetPermissionParams, 'content-settings'> = {
  name: 'set_permission',
  requires: ['content-settings'],
  listed: true,
  coerce: { extension: coerceSetPermission, 'cdp-direct': coerceSetPermission },
  handler: async (deps, { origin, name, state }) => {
    const contentSettings = providedPort(deps['content-settings'], 'content-settings');
    const temporaryNote = contentSettings.temporaryNote;
    const settingKey = CONTENT_SETTING_BY_PERMISSION[name];
    if (!settingKey) {
      const surface = temporaryNote === undefined ? ' by chrome.contentSettings in MV3' : '';
      return failed(
        `set_permission: '${name}' is not supported${surface}. Supported names: ${Object.keys(CONTENT_SETTING_BY_PERMISSION).join(', ')}.`,
      );
    }
    const setting = STATE_TO_CONTENT_SETTING[state];
    if (!setting) {
      return failed(
        `set_permission: unknown state '${state}' (expected granted | denied | prompt).`,
      );
    }
    // A content setting takes a URL pattern, not a bare origin: `/*` makes
    // the pattern cover every path on the origin.
    const primaryPattern = originPattern(origin);
    if (primaryPattern === null) {
      return failed(
        `set_permission: origin must be a concrete http or https origin such as 'https://example.com' or 'http://127.0.0.1:8080' (scheme, host and optional port; no wildcard, credentials, path, query or fragment), got '${origin}'.`,
      );
    }
    try {
      await contentSettings.set(settingKey, primaryPattern, setting);
    } catch (err) {
      return failed(`set_permission: ${err instanceof Error ? err.message : String(err)}`);
    }
    const applied = { origin, name, state, applied_as: settingKey };
    return result(temporaryNote === undefined ? applied : { ...applied, note: temporaryNote });
  },
};
