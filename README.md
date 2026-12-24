<div align="center">

# browser-link

**Let your coding agent see and use the Chrome tabs you choose.**

[![npm version](https://img.shields.io/npm/v/@jobshimo/browser-link.svg)](https://www.npmjs.com/package/@jobshimo/browser-link)
[![CI](https://github.com/jobshimo/browser-link/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jobshimo/browser-link/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

</div>

browser-link is an MCP server and a companion Chrome extension. It connects
your MCP client (Claude Code, OpenCode, GitHub Copilot CLI and others) to the
Chrome tabs you connect by hand, so the agent can reproduce a bug in the real
UI, fix the code and check the fix in the same tab. It also keeps a local map
of what it learns about each web app, so the next session starts from what
already worked.

> ### ⚠️ Important notice
>
> browser-link is a development tool. It connects an AI agent to the Chrome tabs you choose, and in those tabs the agent acts with your own session: it sees and can use everything the browser holds in them, including active logins, cookies and tokens, autofilled passwords and payment cards, email, documents and any data the page shows or lets you submit. It can click, type, submit forms and download files as you would.
>
> Connect only tabs an agent should operate, disconnect them when you are done, and do not use it on sites whose terms forbid it or with data you cannot afford to expose. Deciding what to grant access to, and what the agent does with that access, is solely the user's responsibility.
>
> The software is provided "as is", without warranty of any kind, under the MIT license. The authors accept no liability for losses, damage or misuse arising from its use.

## Contents

- [What it is](#what-it-is)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Tools at a glance](#tools-at-a-glance)
- [Persistent UI map](#persistent-ui-map)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Stability](#stability)
- [Where your data lives](#where-your-data-lives)
- [Contributing](#contributing)
- [Author](#author)
- [License](#license)

Full documentation: [docs/](docs/README.md).

## What it is

- **A bridge to the tabs you pick.** The agent reaches a tab only after you
  press **Connect this tab** in the extension popup. Every other tab stays
  invisible to it.
- **A full toolset for one tab.** Read the DOM, find elements, click, type,
  press keys, drag, select, scroll, navigate, take screenshots, read console
  and network traffic, answer native dialogs, follow popups, download files,
  pre-grant site permissions and run multi-step flows in one call.
- **A memory per app.** Selectors, flows and pitfalls that worked are kept in
  a local SQLite file and offered back the next time the agent opens the same
  app. Structure only: the map never stores page content.
- **Local.** The bridge listens on loopback only. No account, no telemetry.

What it is not:

- Not a consumer automation product, a scraper or a headless test runner. It
  drives your real browser, with your sessions, while you watch.
- It does not touch tabs you have not connected, and it never launches Chrome.

## Requirements

- Node.js 22.22.2 or later.
- Chrome, Chromium, Edge, Brave or Vivaldi, version 118 or later.
- An MCP client. Registration is automated for Claude Code, OpenCode,
  GitHub Copilot CLI and Codex CLI.
- On macOS and Linux, `lsof` on `PATH`. The server uses it to check which
  process opens a connection; without it no tab and no second agent session
  can connect. Some minimal Linux images and containers do not include it.
  On Alpine, BusyBox's built-in `lsof` and `ps` are not enough: install the
  `lsof` and `procps` packages (`apk add lsof procps`).

CI runs on Windows and Linux. macOS is supported in code; its process check
is covered by unit tests, not by a CI job.

## Quick start

```bash
npm install -g @jobshimo/browser-link
browser-link
```

The second command opens an interactive console (English or Spanish) that
walks you through setup. Every step is also a command:

1. **Register with your MCP client**, then restart the client.

   ```bash
   browser-link install                    # every detected client
   browser-link install --client claude    # or claude | opencode | copilot | codex
   ```

2. **Install the instructions block** (recommended). It adds a short trigger
   to the agent's global instructions file, so the agent looks at the browser
   when you say "the button does nothing" instead of guessing from the code.

   ```bash
   browser-link instructions install
   ```

3. **Load the extension.** `browser-link extension` prints the folder of the
   bundled extension. In Chrome open `chrome://extensions`, turn on
   **Developer mode**, choose **Load unpacked** and select that folder. Reload
   it there after every update of the server.

4. **Connect a tab.** Click the browser-link icon in the toolbar and press
   **Connect this tab** on the tab you want the agent to see.

5. **Ask.** For example: "Look at the open tab and find out why Save does
   nothing." The agent starts with `browser.list_tabs` and works from there.

`browser-link doctor` checks the whole setup: clients, running and installed
versions, the extension, the map database. The full command reference is in
[docs/cli.md](docs/cli.md).

## How it works

```
┌──────────────────────────────────────────────────────────────────┐
│  Your MCP client (Claude Code, OpenCode, Copilot CLI, …)         │
└──────────────────────┬───────────────────────────────────────────┘
                       │  stdio (MCP)
                       ▼
┌──────────────────────────────────────────────────────────────────┐
│  browser-link MCP server (Node.js)                               │
│  ─ listens on 127.0.0.1:17529 (loopback only)                    │
│  ─ exposes browser.* tools and the browser.map.* UI map          │
└──────────────────────┬───────────────────────────────────────────┘
                       │  WebSocket (loopback)
                       ▼
┌──────────────────────────────────────────────────────────────────┐
│  Chrome extension (Manifest V3, ships with the package)          │
│  ─ inert by default                                              │
│  ─ activates per tab when you press "Connect this tab"           │
│  ─ drives the tab through chrome.debugger (DevTools Protocol)    │
└──────────────────────┬───────────────────────────────────────────┘
                       │
                       ▼
                  Browser tab
              (only the connected ones)
```

- **Per-tab consent.** You connect tabs one at a time. Disconnecting a tab in
  the popup revokes access to it at once. A tab that receives no tool call
  for 30 minutes is disconnected automatically (see
  [Idle disconnect](#idle-disconnect)).
- **A stop control you own.** While any `browser.flow` runs, the popup lists
  it under **Flows**, across every connected tab, with a one-click **Stop**.
  The flow stops before its next step and returns what it already did. The
  popup also lists the last 20 finished flows of the current tab: outcome,
  duration and step counts, never page text or typed values. That history
  lives in `chrome.storage.session` and ends with the browser session.
- **Shared by several agents.** The first server that starts owns the bridge;
  servers started by other MCP clients forward to it, so every agent sees the
  same tabs and the same map (see [Multi-agent mode](#multi-agent-mode)).
- **Optional transport without the extension.** [cdp-direct
  mode](#cdp-direct-mode) drives a Chrome you started with
  `--remote-debugging-port`. It is off by default.

### FAQ: silencing the debugger infobar

While a tab is driven through `chrome.debugger`, Chrome shows a yellow
"started debugging this browser" bar on it. This is Chrome's own UI: no
extension can hide it, and browser-link does not try. It is a clear sign of
which tab an agent can act on.

Chrome supports a launch flag that hides it, `--silent-debugger-extension-api`.
You add it yourself when you start the browser:

```bash
# Windows: append to the shortcut's Target field, after the closing quote
"C:\Program Files\Google\Chrome\Application\chrome.exe" --silent-debugger-extension-api
# macOS
open -a "Google Chrome" --args --silent-debugger-extension-api
# Linux
google-chrome --silent-debugger-extension-api
```

The flag applies to the whole browser instance: it hides the bar for every
extension that uses `chrome.debugger`, not only for browser-link. Use it only
if you accept that. `browser-link doctor` reports, on a best-effort basis,
whether a running Chrome was started with it.

## Tools at a glance

browser-link exposes 42 MCP tools: 36 bridge tools and 6 persistent-map tools
(2 read, 4 write). All 42 can be disabled individually (see
[Permissions and presets](#permissions-and-presets)).

| Group                                  | Count |
| -------------------------------------- | ----: |
| Browser bridge — read                  |    17 |
| Browser bridge — actions               |    15 |
| Browser bridge — JS and knowledge loop |     4 |
| Persistent UI map                      |     6 |

**Read** (no claim needed, observation only):

| Tool                        | Purpose                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| `browser.list_tabs`         | Connected tabs, their claims, extension version, and what the map already knows about each app |
| `browser.my_tabs`           | Tabs the calling agent holds a claim on                                                        |
| `browser.manual`            | The agent manual: index, one tool in full, or one topic. Needs no tab                          |
| `browser.events`            | Bridge lifecycle log: tabs registered, dropped, renamed, claimed; detached flows finished      |
| `browser.activity`          | The on-disk [activity trail](#activity-trail), filterable, with a friction summary             |
| `browser.ping`              | Check the link to a tab; returns its title and URL                                             |
| `browser.snapshot`          | Title, URL, text and interactive elements; `since` returns only what changed                   |
| `browser.find`              | Locate one element by visible text, `ref` or semantic key                                      |
| `browser.state`             | URL, title, viewport, focused element, open dialogs, scroll: cheaper than a snapshot           |
| `browser.canvas_screenshot` | Image of a `<canvas>`, for pages drawn without DOM (WebAssembly, WebGL)                        |
| `browser.screenshot`        | Image of the viewport, the full page or one element                                            |
| `browser.console`           | Recent console messages (last 200)                                                             |
| `browser.network`           | Recent network requests (last 200)                                                             |
| `browser.network_body`      | Response body of one request                                                                   |
| `browser.wait_for`          | Wait for a selector, `ref`, JS expression or request URL                                       |
| `browser.wait_for_tab`      | Wait for a popup the tab opens, and claim it                                                   |
| `browser.flow_status`       | Progress and result of a flow, the handle on a detached flow                                   |

**Actions** (most claim the tab on first use):

| Tool                     | Purpose                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `browser.navigate`       | Go to a URL, or back, forward or reload; waits for the load                                 |
| `browser.click`          | Click by selector or `ref`; hit-tests first and refuses to click the wrong element          |
| `browser.type`           | Focus a field and type into it                                                              |
| `browser.press`          | Trusted key press with modifiers                                                            |
| `browser.select`         | Choose an option of a native `<select>`                                                     |
| `browser.scroll`         | Scroll the page or a container                                                              |
| `browser.drag`           | Drag between elements or coordinates (HTML5 or pointer based)                               |
| `browser.flow`           | Run up to 20 steps in one call, with `repeat`, `dry_run` and `detach`                       |
| `browser.flow_cancel`    | Stop a running flow; keeps the partial results                                              |
| `browser.dialog_respond` | Answer a native `alert`, `confirm`, `prompt` or `beforeunload`                              |
| `browser.set_permission` | Pre-grant or pre-deny a browser permission (geolocation, notifications, camera…) for a site |
| `browser.download`       | Save a file without Chrome's "Save as" dialog (see [Downloads](#downloads))                 |
| `browser.claim_tab`      | Reserve a tab for the calling agent                                                         |
| `browser.release_tab`    | Release a claim                                                                             |
| `browser.reset`          | Drop every tab, claim and event on the bridge; the server keeps running                     |

**JS and knowledge loop:**

| Tool               | Purpose                                                                   |
| ------------------ | ------------------------------------------------------------------------- |
| `browser.evaluate` | Run a JavaScript expression in the page and return its result             |
| `browser.read`     | Read list rows by selectors without JS, or run a kept reader by name      |
| `browser.wrap_up`  | Before answering: list what the session learned, then keep or drop it     |
| `browser.feedback` | Leave you a local note about a tool that misbehaved; never opens an issue |

**Persistent UI map:**

| Tool                     | Purpose                                                      |
| ------------------------ | ------------------------------------------------------------ |
| `browser.map.recall`     | What the map knows for an app and route                      |
| `browser.map.apps`       | List known apps                                              |
| `browser.map.save`       | Save selectors, notes, flow recipes, mechanisms and pitfalls |
| `browser.map.record_use` | Mark an entry as verified or failed                          |
| `browser.map.forget`     | Delete an entry or a whole app                               |
| `browser.map.rename_app` | Rename an app key                                            |

Notes:

- `dialog_respond` and `flow_cancel` work without holding the tab's claim: a
  dialog blocks the page, and a stop must never depend on ownership.
- `reset` is global: it takes no tab and affects every agent.
- Finding and acting reach into open shadow roots and same-origin iframes.
  Closed shadow roots and cross-origin iframes are out of reach.

### Behaviour that matters

- **`ok` is not proof.** Actions report what they observed: the element that
  was really hit, how many DOM mutations followed (`settle`), and whether the
  URL or focus changed. A click whose point lands on another element fails
  instead of clicking it.
- **`ref`.** Snapshots and finds give each element a `ref` that stays valid
  for the current document. Prefer it over a selector copied earlier.
- **`settle_ms`.** After an action the tool waits until the page stops
  changing (150 ms of quiet by default). Quiet does not mean the expected
  effect happened.
- **`expect`.** Pass the effect you need (`url_changed`, `selector_appears`,
  `selector_disappears`, `text_appears`) and the call fails when it does not
  happen. The action still ran: check the state before repeating it.
- **Flows.** `browser.flow` runs a sequence in one round trip and stops at the
  first failing step with a structured reason. `repeat` handles bulk work with
  trusted input, `dry_run` checks a flow without acting, and `detach` runs one
  for up to 30 minutes in the background.
- **`wrap_up`.** Before it answers you, the agent calls `browser.wrap_up`
  twice: once to see what the session left pending, once with its decisions.
  The server enforces eight curation rules on what enters the map.

Details: [docs/tools.md](docs/tools.md). When an MCP client connects, the
server sends the core rules and pointers to `browser.manual` rather than
repeating every tool's documentation. Tool summaries and input schemas remain
available through `tools/list`; `browser.manual` serves full tool pages and
topics such as downloads, flows, multi-agent use, and result fields. If
`browser.manual` is disabled when the server starts, the startup text
includes the tool reference instead; tool permissions are unchanged.

## Persistent UI map

The map is a local SQLite file where the agent keeps what it learned about
each web app, so it does not rediscover it every session.

- **Saved by the agent:** selectors, free-form flow notes, gotchas, named flow
  recipes that `browser.flow` can replay, mechanisms (how the app behaves) and
  pitfalls (what does not work).
- **Learned from use:** every click, type, press, find and wait_for on a CSS
  selector or semantic key adds an ok or a failure to that target's counters.
  Targets only, never typed values. Turn it off with
  `browser-link config set map-learning off`.
- **Offered back with evidence:** `list_tabs` and `navigate` carry a small
  start pack of pitfalls, flows and the best selectors for the page, each with
  a confidence (`fresh`, `unverified`, `failing`) and its counts.
- **Curated before it is kept:** what the agent keeps passes the `wrap_up`
  rules: only what worked, no data literals, nothing about you.
- **Recorded by demonstration:** with flow recording turned on, you can show
  a flow once in a connected tab and save it as a recipe from the popup.

Inspect it from a terminal with `browser-link map`, `map show <app>`,
`map forget`, `map export` and `map import`. Details:
[docs/map.md](docs/map.md).

## Configuration

Settings live in `config.json` in the [data folder](#where-your-data-lives).
Change them with `browser-link config set`, the console, or the extension's
**Admin** window. Settings that widen what an agent may do or see are changed
from the console only; the Admin window shows them with the command to copy.
The extension and the console are available in English and Spanish. Details:
[docs/configuration.md](docs/configuration.md).

### Permissions and presets

Every tool can be turned off per machine. Changes apply on the agent's next
call, with no restart.

```bash
browser-link tools                            # what is enabled
browser-link tools disable browser.evaluate   # one tool
browser-link tools preset readonly            # all | readonly | no-eval | no-map
```

The `readonly` preset disables 23 of them: the 19 non-read bridge tools and
the 4 map-write tools, leaving 19 tools on. `no-eval` disables only
`browser.evaluate`; `no-map` disables all 6 persistent-map tools.

### Multi-agent mode

On by default. Several MCP clients share one bridge, the same tabs and the
same map. Agents coordinate with cooperative claims (`browser.claim_tab`)
that expire after 10 minutes without activity. Turn it off with
`browser-link multi-agent disable`.

### Idle disconnect

A connected tab that receives no tool call for 30 minutes is disconnected.
A running flow keeps its tab connected.

```bash
browser-link config set idle-ttl 15      # minutes, 1-1440
browser-link config set idle-ttl never
```

### Downloads

`browser.download` saves a file without the native "Save as" dialog, into a
folder only you choose (`<data folder>/downloads` by default). Files over
25 MiB and executable file types are refused unless you change the setting.
On Windows saved files carry the Mark-of-the-Web. Details:
[docs/downloads.md](docs/downloads.md).

### Activity trail

Every tool call an agent makes is recorded on disk: what, where, which agent
and the outcome. Open it from the popup's **Activity** button, or with
`browser-link activity`. Text typed into fields the page marks as passwords,
one-time codes or card numbers is hidden. The trail keeps the latest 50,000 actions. Details:
[docs/activity-trail.md](docs/activity-trail.md).

### cdp-direct mode

An opt-in transport that drives a Chrome started with
`--remote-debugging-port`, without the extension. It has no per-tab consent
and no popup, so it needs two steps from you: enable the feature, then issue a
time-limited grant. `browser-link cdp revoke` ends the grant and stops a
running flow.

```bash
browser-link config set cdp-direct.enabled true
browser-link cdp allow --minutes 15
```

Details: [docs/cdp-direct.md](docs/cdp-direct.md).

## Security model

- **Loopback only.** The bridge binds to `127.0.0.1:17529` and is never
  reachable from another machine.
- **Only the extension.** Every connection must carry the Origin of the
  browser-link extension (a fixed id on every install) or of an id you allowed
  in `config.json`.
- **Only your browser.** Before accepting a connection the server asks the
  operating system which process opened it. It must run as your OS user and be
  Chrome, Chromium, Edge, Brave or Vivaldi. Strict mode can also require the
  browser's exact executable path.
- **You can always stop it.** The popup's Stop button reaches every running
  flow. Detached flows are bounded to 30 minutes, run one per tab, and are
  never resumed after the extension restarts.

The model does not protect against malware already running inside your
browser, or against another program that runs as your user, can reach
loopback and carries a browser's name (strict mode closes that last case).
Details, including every refusal reason: [docs/security.md](docs/security.md).

## Stability

browser-link follows [semver](https://semver.org). These change only in a
major release: MCP tool names, their input schemas and documented result
fields; CLI commands and flags; `config.json` keys; the map database, whose
migrations only move forward. The protocol between the extension and the
server and the in-page observer are internal and may change in any release;
the server and the bundled extension are versioned together.

Upgrading from an older version: see [docs/upgrading.md](docs/upgrading.md).

## Where your data lives

Everything stays on your machine, in one folder:

| OS      | Folder                                                                  |
| ------- | ----------------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/browser-link/`                           |
| Linux   | `$XDG_DATA_HOME/browser-link/` (default `~/.local/share/browser-link/`) |
| Windows | `%LOCALAPPDATA%\browser-link\Data\`                                     |

| File                | Holds                                                               |
| ------------------- | ------------------------------------------------------------------- |
| `map.db`            | The persistent UI map                                               |
| `activity.db`       | The activity trail; safe to delete, nothing else depends on it      |
| `config.json`       | Settings and per-tool permissions                                   |
| `multi-agent-token` | Token for agents sharing the bridge; renewed at every primary start |
| `update-check.json` | Cached result of the update check                                   |
| `downloads/`        | Files saved by `browser.download`, unless you chose another folder  |

Set `BROWSER_LINK_DATA_DIR` to use another folder.

**What talks to the network.** The bridge listens on loopback only. The one
request browser-link makes on its own is the update check, a `GET` of the
package's dist-tags on `registry.npmjs.org` that carries nothing but the
package name. It runs while the console is open (at start and every six
hours), when the Admin window opens, and on `browser-link updates`; the MCP
server alone does not run it, and it cannot be turned off. Everything else
happens only when you ask: `browser.download` fetches the URL it is given,
and an update from the console runs `npm install -g`.

## Contributing

Bug reports and proposals are welcome as
[issues](https://github.com/jobshimo/browser-link/issues). Open an issue
before a pull request. Pull requests go to `staging`, the default branch,
from a branch of your fork, without a version bump. `beta` (an experimental
pre-release) and `main` (the published release) only receive promotions. See [CONTRIBUTING.md](CONTRIBUTING.md#branches-and-pull-requests) for
the branches, the checks and the development setup, and [AGENTS.md](AGENTS.md)
for the content rules of this public repository.

## Author

**Martín Miguel Bernal** — [github.com/jobshimo](https://github.com/jobshimo)

## License

[MIT](./LICENSE) — © 2026 Martín Miguel Bernal
