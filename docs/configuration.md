# Configuration

This page covers every setting of browser-link and where to change it: the
languages, the extension's Admin window, the agent instructions block,
per-tool permissions and presets, multi-agent mode, updating while a server
is running, and the idle time-outs. Settings are stored in `config.json` in
the [data folder](../README.md#where-your-data-lives). Downloads, the
activity trail and cdp-direct have their own pages.

## Contents

- [Settings](#settings)
- [Language](#language)
- [Admin window](#admin-window)
- [Agent instructions](#agent-instructions)
- [Permissions and presets](#permissions-and-presets)
- [Multi-agent mode](#multi-agent-mode)
- [Updating while a server is running](#updating-while-a-server-is-running)
- [Idle time-outs](#idle-time-outs)
- [An unreadable config.json](#an-unreadable-configjson)

## Settings

`browser-link config get` lists every setting; `browser-link config set <key> <value>`
changes one.

| Key                           | Values                               | Default                   | Described in                                            |
| ----------------------------- | ------------------------------------ | ------------------------- | ------------------------------------------------------- |
| `idle-ttl`                    | minutes (1-1440) or `never`          | 30                        | [Idle time-outs](#idle-time-outs)                       |
| `claim-ttl`                   | minutes (1-1440), `never`, `default` | 10                        | [Multi-agent mode](#multi-agent-mode)                   |
| `flow-recording`              | `on`, `off`                          | `off`                     | [map.md](map.md#recording-flows-by-demonstration)       |
| `map-learning`                | `on`, `off`                          | `on`                      | [map.md](map.md#what-the-map-learns-by-itself)          |
| `hide-password-values`        | `on`, `off`                          | `on`                      | [tools.md](tools.md#password-values)                    |
| `activity.hide-sensitive`     | `on`, `off`                          | `on`                      | [activity-trail.md](activity-trail.md#sensitive-fields) |
| `downloads.dir`               | absolute path or `default`           | `<data folder>/downloads` | [downloads.md](downloads.md#settings)                   |
| `downloads.max-mb`            | 1-64 or `default`                    | 25                        | [downloads.md](downloads.md#settings)                   |
| `downloads.allow-executables` | `on`, `off`                          | `off`                     | [downloads.md](downloads.md#settings)                   |
| `cdp-direct.enabled`          | `true`, `false`                      | `false`                   | [cdp-direct.md](cdp-direct.md)                          |
| `cdp-direct.port`             | port number                          | 9222                      | [cdp-direct.md](cdp-direct.md)                          |
| `cdp-direct.grant-ttl`        | minutes (1-1440) or `never`          | 60                        | [cdp-direct.md](cdp-direct.md)                          |

Some settings are `config.json` keys you change from the Admin window or by
hand:

| Key                         | Meaning                                                                                               | Default |
| --------------------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| `activityEnabled`           | Record the activity trail                                                                             | `true`  |
| `activityRecordPayloads`    | Keep the text an action moved (typed text, expressions, URLs) in the trail                            | `true`  |
| `instructionsAutoRefresh`   | Refresh an outdated instructions block when the server starts                                         | `true`  |
| `multiAgent`, `autoReelect` | Multi-agent mode (also `browser-link multi-agent`)                                                    | `true`  |
| `language`                  | Console language, `en` or `es`                                                                        | `en`    |
| `allowedExtensionIds`       | Extra extension ids allowed to connect (see [security.md](security.md#allowing-another-extension-id)) | none    |
| `peerExecutablePaths`       | Strict mode (see [security.md](security.md#strict-mode))                                              | none    |

The activity switches and multi-agent settings are read when the server
starts; restart your MCP client after changing them.

## Language

The console follows `language` in `config.json` (English or Spanish). The
extension (popup, Activity and Admin windows, product notice) has its own
**EN | ES** selector at the right of each window's header; until you pick one
it follows the browser's language, and open windows follow a change at once.
The two choices are independent.

## Admin window

The popup's **Admin** button opens the panel in its own window. It shows the
same sections and options as the console's status view, built by the
server, and needs at least one connected tab to reach it.

From the Admin window you can change the console language, multi-agent mode,
auto-reelect, the instructions auto-refresh and the activity trail switches,
run `doctor` and an update check, and install or remove the instructions
block per client.

Settings that widen what an agent may do or see are only shown there, under
**Console settings**, each with its current value and the console command to
copy: each MCP tool, cdp-direct (on or off, port, grant lifetime), the two
hide settings, the downloads folder, executable downloads, the idle
disconnect, the claim expiry and MCP client registration. Anything that can
reach the bridge, an agent included, could otherwise grant them, so the
server refuses such a write from the window.

- **Every change that writes to disk asks first.** The server answers with a
  one-line preview and a single-use code, bound to that exact change and
  valid for two minutes, and applies the change only with that code. A changed
  value, a second use or an expired code is refused. `doctor` runs at once.
- **What the code does not prove.** It stops one-frame writes, replays and a
  value changed after the preview. It does not prove that a person clicked: a
  process that passed the bridge's checks runs as your OS user and could edit
  `config.json` directly.
- **Same validation as the CLI.** Changes go through the same code paths as
  `browser-link multi-agent`, `config set` and `instructions`.
- **Not from the popup:** stopping the server and updating it end the server
  that answers the popup, so they appear as console commands to run.

## Agent instructions

Registering the tools is not enough: an agent uses what its instructions
point at. browser-link reaches the agent through three channels, all
rendered from one source in the server:

1. **Connect-time rules.** The MCP `initialize` instructions start with a core
   of at most 2,000 characters: when to look at the browser, the rules that
   avoid wasted calls, and where the rest is. The first browser tool call of
   each agent session returns three of those lines (the `ok` is not proof
   rule, acting on the latest `ref`, and calling `browser.wrap_up` before
   answering) as a second text block; the connect-time instructions and
   `browser.manual()` carry the rest.
2. **The installed block.** `browser-link instructions install` writes a
   trigger of under 600 characters (what browser-link is and when to use it)
   between marker comments into the agent's global instructions file. With
   `--with-core` the block also holds the core rules (about 2,700
   characters); the block records its mode.

   | Client             | File                                                       |
   | ------------------ | ---------------------------------------------------------- |
   | Claude Code        | `~/.claude/CLAUDE.md`                                      |
   | OpenCode           | `~/.config/opencode/AGENTS.md`                             |
   | GitHub Copilot CLI | `~/.copilot/AGENTS.md` (the folder follows `COPILOT_HOME`) |

3. **`browser.manual` on demand.** With no arguments it returns the index
   (version, block status per client, one line per tool, the topic list);
   `{ tool }` returns one tool in full and `{ topic }` one topic.

Installing again replaces the block in place. Install puts exactly one line
ending before the block (none into an empty file); uninstall removes the
block and that line ending, and nothing else. The rest of the file is kept
byte for byte, CRLF line endings included. The write is atomic and makes no
backup copy. A file that is not valid UTF-8, or has a begin marker with no end
marker, is refused and left unchanged. `browser-link doctor` shows
`⚠ outdated` when the block is older than the server.

**Refresh at start.** When the server starts, every client whose block is
installed but older than the server is refreshed in place, keeping its mode.
A client without a block, or whose file is corrupt, is never touched. After a
refresh, the first line of the connect-time text asks you to restart the
client. If a refresh fails, that line names the command to run and the
reason. Set `"instructionsAutoRefresh": false` in `config.json` to keep your
blocks exactly as they are.

## Permissions and presets

Every MCP tool can be turned off per machine, from the console's
**Permissions** screen (Space toggles a tool, Enter applies a preset, `s`
saves) or from the shell:

```bash
browser-link tools                                # current state
browser-link tools disable browser.evaluate       # block JavaScript execution
browser-link tools disable browser.set_permission # block permission grants
browser-link tools preset readonly                # observation only
browser-link tools enable browser.click           # turn one back on
```

| Preset     | What it disables                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `all`      | Nothing; every tool enabled (default).                                                                                                                                                                                                                                                                                                                                                                                                     |
| `readonly` | The 19 non-read bridge tools (`navigate`, `click`, `type`, `press`, `select`, `scroll`, `drag`, `flow`, `flow_cancel`, `dialog_respond`, `set_permission`, `download`, `claim_tab`, `release_tab`, `reset`, `evaluate`, `read`, `wrap_up`, `feedback`) and the 4 map-write tools (`save`, `record_use`, `forget`, `rename_app`): 23 disabled. Leaves the 17 read bridge tools and the 2 map-read tools (`recall`, `apps`): 19 tools total. |
| `no-eval`  | Only `browser.evaluate`: the agent can drive the page but not run arbitrary JavaScript.                                                                                                                                                                                                                                                                                                                                                    |
| `no-map`   | All 6 persistent-map tools. Bridge tools stay on.                                                                                                                                                                                                                                                                                                                                                                                          |

`readonly` keeps `browser.flow_status` on, so you can still watch a flow you
are not allowed to start. The deny list is stored in `config.json` and re-read
on every tool listing and call, so a change applies on the agent's next call.

## Multi-agent mode

Multi-agent mode is on by default (`multiAgent` and `autoReelect`). The first
browser-link server that starts becomes the primary and binds the bridge
port. A server started by another MCP client becomes a proxy that forwards to
the primary over an IPC port (`127.0.0.1:17530`), so every client sees the
same tabs and the same map. The IPC port applies the same process check as
the bridge: only Node-family programs of your OS user that present a fresh
token from `multi-agent-token` are accepted. Strict mode by path applies to
the bridge port only.

When the process check refuses a session, the primary tells it why before it
closes the connection, and the session stops with that reason, for example
`Primary rejected: this process could not be verified: the process lookup
tool is not installed (lsof on macOS and Linux). See the primary's log.` The
reason is deliberately generic; the primary's log names the cause.
`browser-link doctor` makes the same handshake and prints the result.

```bash
browser-link multi-agent disable                 # one client, exclusive access
browser-link multi-agent auto-reelect disable
```

**Re-election.** When the primary's client closes, proxies wait through two
reconnect attempts (24 seconds by default); calls during the wait get a
`-32001 "temporarily unavailable"` error. When a new primary binds the port,
traffic resumes.

**Events.** The primary keeps an in-memory log of bridge events
(`primary-elected`, `tab-registered`, `tab-disconnected`, `tab-renamed`,
`tab-claimed`, `tab-released`, `tab-claim-rejected`, `flow-recorded`,
`flow-finished`), read with `browser.events`. When a call fails with "Tab not
connected", the error tells the agent to read the events, where a
`tab-renamed` entry maps the old tab id to the new one. The extension asks a
new primary to keep a tab's previous id when it reconnects.

**Claims.** `browser.claim_tab` gives an agent a cooperative hold on a tab;
`browser.release_tab` ends it and `browser.my_tabs` lists the agent's
claims. The primary clears stale claims, so a crashed agent never holds a tab
for ever.

- An agent may pass `ttl_minutes` (at most 60). Otherwise the claim follows
  `claim-ttl`: 10 minutes by default, 1-1440, `never` (until the agent
  releases or disconnects) or `default`. A claim reports it as `ttl_ms`
  (`null` for never).
- A running flow holds its agent's claim for at most the flow's maximum
  duration (its budget, at most 60 s, in the foreground; 30 minutes
  detached); when the flow ends the expiry counts from its last step. A long
  single call such as `wait_for` holds no claim.
- Claims live in the primary's memory: after a primary restart no claim
  survives, and a detached flow still running in the extension is unclaimed
  until an agent acts on its tab.

## Updating while a server is running

`npm install -g @jobshimo/browser-link` replaces the files on disk, but a
running server keeps the code it started with. browser-link handles that as
follows:

- **The newer process takes the port.** A server that finds the bridge port
  taken asks the running primary for `GET http://127.0.0.1:17529/version`
  (`{ name, version, pid, startedAt, installedVersion, repairing, sessions? }`;
  answered only for a loopback `Host` header, `403` otherwise). If the primary
  is older, the new process stops it and binds in its place, but only after
  the operating system confirms that the process on the port is the one the
  primary named and runs this package as a server. Otherwise nothing is
  stopped, and the server log names the holder and the command
  `browser-link stop --pid <PID>`. A same-version primary that reports
  `repairing: true` is handing the port over, so the new process waits up to
  5 s for it. A step-down never targets the starting process or its
  ancestors. Connected tabs reconnect by themselves.
- **Running and installed versions are visible.** `doctor`, `list_tabs` and
  the popup ("Server running X · installed Y") show when the running server is
  outdated.
- **Repair connection.** The popup's button asks the running server to
  restart on the installed code; the extension then reconnects. The repair
  also ends the MCP server process of the client that started it, and the
  client starts a new one. If starting the new process fails, the running
  server keeps serving.
- **The console's Updates screen asks first.** It shows what an update would
  touch (the running server, how many agent sessions use it, what will be
  stopped) and runs nothing until you answer `y`. The install stops after 10
  minutes at most, `c` cancels it sooner; a cancel only asks npm to stop, and
  the result says how to check for a leftover process. "Installed" means the
  version was read back from npm's global folder. The last step is reloading
  the extension in `chrome://extensions`.
- **A server is stopped only on Windows.** Windows keeps the loaded native
  database module locked, so the update stops the running primary first; its
  agents lose browser-link until their client restarts. On macOS and Linux
  nothing is stopped and the next server to start takes over. If another
  browser-link process still holds the module, the result says to close every
  console and MCP client and run `npm install -g @jobshimo/browser-link` in a
  new terminal. When the console itself loaded the module (Doctor or a map
  screen), the update refuses before doing anything and gives the same steps.

## Idle time-outs

**Idle disconnect.** A connected tab that receives no tool call for 30
minutes is disconnected: the socket closes, the debugger detaches and the
popup shows "Not connected". The value is changed only from the console;
the popup and the Admin window show it read-only.

```bash
browser-link config get idle-ttl
browser-link config set idle-ttl 15       # 1-1440 minutes
browser-link config set idle-ttl never    # never disconnect
```

- Values outside 1-1440 are clamped; a non-numeric value is rejected.
- A lower value counts from each tab's last activity, so a tab already idle
  longer disconnects at the next sweep (within about a minute).
- `config set idle-ttl` pushes the value to connected tabs through the
  running primary (multi-agent mode); otherwise it applies when a tab next
  connects.
- A running flow keeps its tab connected, for at most the flow's maximum
  duration. A single call still running, such as a long `wait_for` or
  `download`, also keeps it connected; a call that never answers stops
  holding after 10 minutes.

**Claim expiry** is described under [Multi-agent mode](#multi-agent-mode).
**cdp-direct connections and grants** have their own clocks, described in
[cdp-direct.md](cdp-direct.md).

## An unreadable config.json

A `config.json` that does not parse, or is not one JSON object, never falls
back to the defaults: browser-link refuses to work until it is fixed. No new
browser connection is accepted, every tool call answers with the file, the
error and the two ways out, and no command overwrites the file. Fix it by
hand, or run `browser-link config restore-defaults --yes`: it keeps a copy
next to it (`config.json.unreadable-<date and time>`), writes the defaults and
lists every setting to re-enter from the copy. A missing `config.json` means
the defaults.
