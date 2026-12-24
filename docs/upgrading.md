# Upgrading from a version before 1.0

Version 1.0.0 made the checks on who may connect to the bridge stricter, so a
few things that worked before are refused. If you come from 0.52 or older,
follow these steps once, and read the list of changes you will notice.

## Steps

1. **Update the server** with `npm install -g @jobshimo/browser-link@latest`,
   then restart your MCP client.
2. **Reload the extension** in `chrome://extensions` from the folder of the
   version you just installed (`browser-link extension` prints it), so the
   extension and the server have the same version. An extension of 0.51 or
   older, or any extension without the pinned id, is refused, and its popup
   says "it does not accept this extension's id. Reload the extension from the
   installed browser-link version." If the extension's id changes, Chrome
   treats it as a new extension, and its stored settings (idle time-out, flow
   recording, language) start fresh.
3. **Run the browser as the same OS user as the server.** A browser running
   as another user is refused (see [security.md](security.md#who-can-connect)).
4. **Use the console for settings the Admin window used to change.**

## What you will notice

- **The Admin window shows, but no longer changes,** settings that widen what
  an agent may do. Use the console:

  | What                          | Command                                                                                                               |
  | ----------------------------- | --------------------------------------------------------------------------------------------------------------------- |
  | Disable or enable an MCP tool | `browser-link tools disable <tool>` / `browser-link tools enable <tool>`                                              |
  | cdp-direct on or off          | `browser-link config set cdp-direct.enabled true` / `browser-link config set cdp-direct.enabled false`                |
  | cdp-direct grant lifetime     | `browser-link config set cdp-direct.grant-ttl <minutes>` (a whole number of minutes, or `never`)                      |
  | Register with an MCP client   | `browser-link install --client <claude\|opencode\|copilot\|codex>`; to remove: `browser-link uninstall --client <id>` |

- **The idle time-out is set from the console only.** A value chosen in the
  popup in an older version is ignored; the console's value applies (30
  minutes if you never set one). While your old choice differs, the popup
  shows it with the command that keeps it, for example
  `browser-link config set idle-ttl 5`.
- **Text typed into sensitive fields is hidden in new trail rows.** Rows
  stored before the update keep what they hold; purge them with
  `browser-link activity clear --yes` if needed (see
  [activity-trail.md](activity-trail.md#purging)).
- **An extension older than 0.39.0** reports no version, so `list_tabs`
  cannot show a version skew for its tabs.
- **Map exports with pitfalls or mechanisms** lose them when imported into an
  older browser-link, which ignores the unknown fields. Update both sides
  before moving a map.

## Updating the server but keeping an old extension

This applies whatever version you come from. The
`hide-password-values` setting is on unless you turned it off, and an extension
that predates value hiding ignores it. The server then withholds the answer of
`browser.snapshot`, `browser.find` and `browser.flow`, even on a page with no
password field. The call fails with
`the user's setting hide-password-values is on, but the browser answered without
hiding password values`. Unless it was a `dry_run`, a `browser.flow` call has
already run its steps when it fails this way, so check the page before repeating
it.

To fix it, do one of these:

- Update the extension: reload it in `chrome://extensions` from the folder that
  `browser-link extension` prints.
- Allow agents to read password values:
  `browser-link config set hide-password-values off`.
