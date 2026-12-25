# Changelog

## [1.6.1](https://github.com/jobshimo/browser-link/compare/v1.6.0...v1.6.1) (2026-12-25)

### Bug Fixes

* confirm owned Chrome exit before removing its profile (#52) ([cef32f1](https://github.com/jobshimo/browser-link/commit/cef32f1ddb8c604b2b8c45ac65fbb5877b29bb78))

## [1.6.0](https://github.com/jobshimo/browser-link/compare/v1.4.89...v1.6.0) (2026-12-24)

### Features

- `browser-link install` and `browser-link uninstall` now handle Codex CLI (`--client codex`), writing to `~/.codex/config.toml` (the folder follows `CODEX_HOME`). Run Codex once first so that its configuration directory exists. The registration is made with `codex mcp` on a temporary copy of the config; an existing registration is left alone, and the edit is refused if Codex would change anything else in the file. The `instructions` command does not edit Codex instructions.

### Changes

- `hide-password-values` is now on by default, which changes what an agent sees: recognized password, one-time-code and card fields show `value_hidden: "filled, N characters"` instead of their value. This also applies after upgrading if you never set it; an explicit setting is kept. To let agents read these values again, run `browser-link config set hide-password-values off`. An extension that predates value hiding ignores the setting, so the server withholds its `snapshot`, `find` and `flow` answers until you reload the extension or turn the setting off; see [docs/upgrading.md](https://github.com/jobshimo/browser-link/blob/main/docs/upgrading.md#updating-the-server-but-keeping-an-old-extension).
- `browser.set_permission` accepts only one concrete `http` or `https` origin: scheme, host and an optional port, with a trailing `/` or `/*` allowed. A wildcard host (`https://*`, `https://*.example.com`), another scheme, `*://*`, `<all_urls>`, a path, a query, a fragment, credentials or a missing scheme now returns `ok:false` and writes no setting. Before, any text was taken and `/*` was appended, so such input could become a permission pattern for many sites, saved in the browser profile. The stored pattern is now built from the parsed origin: the host is lower-cased and the default port is dropped, so `https://example.com/` gives `https://example.com/*` (it used to give `https://example.com//*`). This applies on both the extension and cdp-direct.

### Bug Fixes

- With password values hidden, a password field outside the window a `browser.snapshot` call returns is still remembered, so it stays hidden if the page later turns it into a text field.
- On Windows, `install` and `uninstall` now find a Codex CLI installed with npm or pnpm (`codex.cmd`), not only `codex.exe`. Whether Codex shows as installed and registered is read from its config file alone, without starting the CLI. Without the CLI, `install` reports Codex as not installed and the exit code does not change, and `uninstall` does nothing if there is no entry to remove.
- When the primary stops while a tool call is in flight through a proxy session, the MCP client now gets the `-32000` "browser-link primary disconnected." error with the id of its own request. Before, the error carried a null id, the client could not match it and the call hung.

### Performance

- `browser.snapshot` builds the full details only for the elements in the requested window and those it keeps to compare a later `since` call against, not for every element on the page.
- The text sent when an MCP client connects now holds the core rules and pointers to `browser.manual`, without a page for every tool. The full pages stay in `browser.manual`, and summaries and input schemas in `tools/list`. If `browser.manual` is disabled when the server starts, the startup text includes the tool reference.
- The live Activity view reuses the row totals and agent list while the activity database is unchanged, instead of recomputing them on every poll.

### Documentation

- The README and `browser-link about` named `%APPDATA%\browser-link` as the Windows data folder. The folder is `%LOCALAPPDATA%\browser-link\Data`, where `config.json`, `map.db`, `activity.db` and `downloads/` are. Nothing moved.
- `CONTRIBUTING.md` documents the repository Actions policy that lets the `Promotion source` check run on `pull_request_target`, and how to recreate it.

### Maintenance

- The repository's Claude Code privacy hooks run from any directory, and the push guard judges the repository actually being pushed (`git -C`, `cd`) and blocks pushes whose repository it cannot follow.
- The `ws` dependency is updated to 8.23.2.

A caller that passed a permission pattern instead of an origin to `browser.set_permission` now gets `ok:false` and must pass the page's origin.

## [1.4.89](https://github.com/jobshimo/browser-link/compare/v1.4.88...v1.4.89) (2026-12-20)

### Changes

- Tool results are sent as JSON without indentation. The content is the same, with about a fifth less text.
- `tools/list` now gives each tool's purpose and when to use it, which makes it about a third smaller (120,009 to 80,434 bytes for the 42 tools). Parameter descriptions are unchanged. The full description of a tool and the full text of each parameter are in `browser.manual({ tool })`. The internal `doc` block is no longer sent in `tools/list`.
- The first browser tool call of a session carries three reminders (the `ok` is not proof line, the `ref` line and the `browser.wrap_up` line) instead of the whole rules text. The connect-time instructions and `browser.manual()` are unchanged.
- `browser.wrap_up`: an unknown field error now names the accepted fields, and the description starts with the shape of the two calls.

### Maintenance

- The task bench records how much each call puts into the agent's context (result and argument bytes per tool, loaded tool definitions, context tokens per turn) and can keep transcripts.

A client that showed tool descriptions to people, or that read the `doc` field or the indentation of results, sees shorter descriptions and compact JSON; parsed results are unchanged.

## [1.4.88](https://github.com/jobshimo/browser-link/compare/v1.4.87...v1.4.88) (2026-12-19)

### Fixes

- An unmet `expect` now says the action was dispatched before the check (`action_dispatched: true` in `failure.found` of a flow step), so the effect may have happened without matching. For `selector_appears`, a selector that matches only hidden elements fails with `(matched, but nothing visible)` and `selector_state: "present-hidden"`. The tool descriptions no longer call this case a no-op.
- `browser.snapshot` and `browser.find` now see click targets that the page marks only with a pointer cursor, SVG groups included. They carry `role: "pointer"`, and `find` accepts that role.
- `browser.snapshot` now lists the roles `radio`, `switch`, `menuitemcheckbox`, `menuitemradio` and `option`.
- `browser.find` now matches a radio or checkbox by its label text. When a text matches both a visually hidden control and a visible one, it answers with the visible one.
- On a large page the pointer check covers the first 20000 non-semantic elements and reports the rest as `truncated.not_scanned`.

A `find` by text can now return a different element, or `multiple-matches`, on pages with such targets, and results may carry the new `role: "pointer"` value and the `truncated.not_scanned` and `action_dispatched` fields.

## [1.4.87](https://github.com/jobshimo/browser-link/compare/v1.4.86...v1.4.87) (2026-12-19)

### Fixes

- `browser.select` now reads the select back after the page's handlers ran and settle finished, and answers with what it holds. If the page put the choice back or picked another option, the call fails with `select-reverted:` and says what was asked and what the select holds (for a sensitive select, only what was asked); on success `changed` is true only when the selection differs from before the call, and the result carries `watched_ms` (a revert later than that is not seen) or `read_back: "unavailable"` when the select was gone at read-back.

### Maintenance

- The task bench now loads tools on demand (deferred tool loading) by default, as agents do in practice.
- The task bench has a stage tier: a clipped stage, SVG targets, a checkbox menu, a drag and a tab opened by a click. A new metric counts an action reported as an error although the fixture did record its effect.

## [1.4.86](https://github.com/jobshimo/browser-link/compare/v1.4.85...v1.4.86) (2026-12-19)

### Maintenance

- Development dependencies (`eslint`, `jsdom`, `@types/node`) are updated.

## [1.4.85](https://github.com/jobshimo/browser-link/compare/v1.4.84...v1.4.85) (2026-12-19)

### Documentation

- The requirements say that on Alpine, BusyBox's built-in `lsof` and `ps` are not enough. With BusyBox `lsof` no second agent session can connect, and with BusyBox `ps` `browser-link stop` cannot confirm the server and refuses. After installing the `lsof` and `procps` packages (`apk add lsof procps`) both work.

### Maintenance

- The lockfile now resolves `cross-spawn` 7.1.2, reached through the MCP SDK. A fresh install of the package already resolved it, and the server does not use that code path.
- Development dependencies (`globals`, `typescript-eslint`, `vite`) and GitHub Actions (`actions/setup-node`, the CodeQL action) are updated.

## [1.4.84](https://github.com/jobshimo/browser-link/compare/v1.4.83...v1.4.84) (2026-12-16)

### Fixes

- A second session refused by the primary's process check is now told why (for example, that `lsof` is not installed) and stops at once, instead of waiting four seconds for a handshake time-out.
- A session whose primary closes the connection without an answer fails at once with "Primary closed the connection without giving a reason."
- `browser-link config set` no longer reports a stale token when the primary refused the process itself; it names the primary's reason.
- `browser-link doctor` makes a real multi-agent handshake when a primary is running, and on macOS and Linux reports when `lsof` is not installed.
- After the reconnect window runs out, the proxy log names the reason the last attempt failed.

### Documentation

- The requirements say that macOS and Linux need `lsof`.

## [1.4.83](https://github.com/jobshimo/browser-link/compare/v1.4.82...v1.4.83) (2026-12-15)

### Fixes

- Multi-agent mode works again on Linux with Node 24 and Node 26: the second and later sessions were refused, because those versions show up there as `MainThread` and `node-MainThread` instead of `node`.
- `browser-link stop` and the take-over of an older server recognise a browser-link server again in the same case.

## [1.4.82](https://github.com/jobshimo/browser-link/compare/v1.4.81...v1.4.82) (2026-12-08)

### Fixes

- The server's log lines escape control characters in values received from the extension, so such a value can no longer add or alter a log line.

## [1.4.81](https://github.com/jobshimo/browser-link/compare/v1.4.80...v1.4.81) (2026-12-08)

### Dependencies

- Updated `ws`, the development dependencies and the GitHub Actions used by CI.

## [1.4.80](https://github.com/jobshimo/browser-link/compare/v1.4.79...v1.4.80) (2026-12-08)

### Documentation

- The README is shorter and the reference material now lives in `docs/`.
- Contributors: a local privacy and security audit is required before a push (`AGENTS.md`).

## [1.4.79](https://github.com/jobshimo/browser-link/releases/tag/v1.4.79) (2026-12-07)

### Changes

- Maintenance release. No behaviour change.
