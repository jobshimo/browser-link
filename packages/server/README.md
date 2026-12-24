# @jobshimo/browser-link

Let your coding agent see and use the Chrome tabs you choose.

browser-link is an MCP server and a companion Chrome extension. It connects
your MCP client (Claude Code, OpenCode, GitHub Copilot CLI and others) to the
Chrome tabs you connect by hand, so the agent can reproduce a bug in the real
UI, fix the code and check the fix in the same tab. It keeps a local map of
what it learns about each web app, so the next session starts from what
already worked.

> ⚠️ **Important notice**
>
> browser-link is a development tool. It connects an AI agent to the Chrome tabs you choose, and in those tabs the agent acts with your own session: it sees and can use everything the browser holds in them, including active logins, cookies and tokens, autofilled passwords and payment cards, email, documents and any data the page shows or lets you submit. It can click, type, submit forms and download files as you would.
>
> Connect only tabs an agent should operate, disconnect them when you are done, and do not use it on sites whose terms forbid it or with data you cannot afford to expose. Deciding what to grant access to, and what the agent does with that access, is solely the user's responsibility.
>
> The software is provided "as is", without warranty of any kind, under the MIT license. The authors accept no liability for losses, damage or misuse arising from its use.

## Requirements

- Node.js 22.22.2 or later.
- Chrome, Chromium, Edge, Brave or Vivaldi, version 118 or later.
- On macOS and Linux, `lsof` on `PATH`. Without it no tab and no second
  agent session can connect. On Alpine, BusyBox's `lsof` and `ps` are not
  enough; install the `lsof` and `procps` packages.

## Install

```bash
npm install -g @jobshimo/browser-link
browser-link
```

The second command opens an interactive console that walks you through
setup. Every step is also a command:

```bash
browser-link install               # register with Claude Code, OpenCode, GitHub Copilot CLI or Codex CLI
browser-link instructions install  # add a short trigger to the agent's global instructions
browser-link extension             # print the extension folder and how to load it
browser-link doctor                # check the whole setup
```

Restart your MCP client after `install`. Load the extension in
`chrome://extensions` (Developer mode, **Load unpacked**), then press
**Connect this tab** in its popup on every tab the agent should reach.

## What you get

It exposes 42 MCP tools: 36 bridge tools that drive and observe the connected
tabs, and 6 for a persistent UI map.

## The 42 tools, at a glance

| Group                                  | Count | What it covers                                                                                    |
| -------------------------------------- | ----: | ------------------------------------------------------------------------------------------------- |
| Browser bridge — read                  |    17 | tabs, manual, events, activity, snapshot, find, state, screenshots, console, network, waits       |
| Browser bridge — actions               |    15 | navigate, click, type, press, select, scroll, drag, flows, dialogs, permissions, download, claims |
| Browser bridge — JS and knowledge loop |     4 | evaluate, read, wrap_up, feedback                                                                 |
| Persistent UI map                      |     6 | recall, apps, save, record_use, forget, rename_app                                                |

`browser-link tools` shows which of the 42 MCP tools are enabled; any of them
can be turned off, one by one or with a preset (`all`, `readonly`, `no-eval`,
`no-map`).

- **Safe actions.** Clicks hit-test their target and refuse to click the
  wrong element; actions report what changed and can assert the effect they
  need (`expect`).
- **Flows.** Up to 20 steps in one call, bulk work with `repeat`, a dry run
  before irreversible work, and background runs of up to 30 minutes. The
  extension popup has a one-click Stop for every running flow.
- **Persistent map.** Selectors, flow recipes and pitfalls that worked, learned
  per app and offered back with a confidence. Structure only, never page
  content. Inspect it with `browser-link map`.
- **Activity trail.** Every agent action recorded on disk, with a friction
  report; values typed into password and card fields are hidden.
- **Several agents.** Multiple MCP clients share one bridge, the same tabs and
  the same map.

## Security and data

The bridge listens on `127.0.0.1:17529` only. It accepts a connection only
from the browser-link extension, running in a Chromium-based browser as your
OS user, as reported by the operating system. All data (map, activity trail,
settings) stays in a local folder (override with `BROWSER_LINK_DATA_DIR`).
The only request browser-link makes on its own is an update check against
the npm registry.

## Documentation

- [README](https://github.com/jobshimo/browser-link#readme): overview, quick
  start, how it works
- [Tool behaviour](https://github.com/jobshimo/browser-link/blob/main/docs/tools.md)
- [Persistent UI map](https://github.com/jobshimo/browser-link/blob/main/docs/map.md)
- [Command line](https://github.com/jobshimo/browser-link/blob/main/docs/cli.md)
- [Configuration](https://github.com/jobshimo/browser-link/blob/main/docs/configuration.md)
- [Downloads](https://github.com/jobshimo/browser-link/blob/main/docs/downloads.md)
- [Activity trail](https://github.com/jobshimo/browser-link/blob/main/docs/activity-trail.md)
- [cdp-direct mode](https://github.com/jobshimo/browser-link/blob/main/docs/cdp-direct.md)
- [Security model](https://github.com/jobshimo/browser-link/blob/main/docs/security.md)
- [Upgrading from an older version](https://github.com/jobshimo/browser-link/blob/main/docs/upgrading.md)

Report bugs and propose changes as
[issues](https://github.com/jobshimo/browser-link/issues).

## License

MIT — see [LICENSE](https://github.com/jobshimo/browser-link/blob/main/LICENSE).
