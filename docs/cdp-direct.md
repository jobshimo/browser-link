# cdp-direct mode

cdp-direct is an optional transport that lets the server drive Chrome tabs
directly through Chrome's remote debugging port, without the extension: no
`chrome.debugger` attach, no popup, no per-tab Connect. It suits a Chrome you
already run with `--remote-debugging-port` for other tooling. It is off by
default because it removes two signals the extension gives you, so it needs
two separate steps from you before any agent can use it. This page covers the
trade-off, setup, which tools work, and how connections and flows behave.

## Contents

- [The security trade-off](#the-security-trade-off)
- [Enable, grant, use, revoke](#enable-grant-use-revoke)
- [How cdp: tabs appear](#how-cdp-tabs-appear)
- [Tool support](#tool-support)
- [Flows on cdp-direct](#flows-on-cdp-direct)
- [The connection clock](#the-connection-clock)

## The security trade-off

With the extension, each tab has two signals: your explicit **Connect this
tab** click, and Chrome's yellow "started debugging this browser" bar while
the tab is attached. cdp-direct has neither: once Chrome listens on the
debugging port, any page on it can be driven, with no per-tab consent and no
indicator on the tab. Two independent opt-ins are required:

1. **The feature**, `cdp-direct.enabled`, off by default and stored in
   `config.json`.
2. **A live grant** you issue, which expires on its own (60 minutes by
   default; `never` is allowed but weakens the setup).

Both are command-line actions, so an agent with shell access on your machine
can run them too: they are a consent step for you, not a barrier against an
agent that already has a shell. What holds on the Chrome side is that the
port is open only if you started Chrome with `--remote-debugging-port`, and
the grant is time-limited and visible in `browser-link cdp status`.

A tool call that reaches a `cdp:` tab without both fails with one of two
errors naming the missing step:

```
cdp-direct is disabled. The user can enable it with: browser-link config set cdp-direct.enabled true
cdp-direct requires an active grant. Ask the user to run: browser-link cdp allow
```

**`cdp revoke` is the stop control.** There is no popup and no Stop button on
this transport. `browser-link cdp revoke` ends the grant; a running flow
checks the grant before every step, so it stops within one step and returns
everything it completed. Every other tool call checks the grant when it
starts.

**Port squatting.** browser-link checks that the debugging endpoint reports a
Chrome browser before trusting it, but a local process that binds the port
before Chrome could imitate it and feed the agent fake page content. That
requires code already running on your machine, the same precondition under
which the extension transport's process check offers no protection. The
connection is loopback only, so no remote party can reach it.

## Enable, grant, use, revoke

```bash
# 1. Start Chrome with the debugging port open (browser-link never starts Chrome).
google-chrome --remote-debugging-port=9222                                             # Linux
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222   # Windows
open -a "Google Chrome" --args --remote-debugging-port=9222                            # macOS

# 2. Turn the feature on (stored; still unusable without a grant).
browser-link config set cdp-direct.enabled true

# 3. Grant time-limited access.
browser-link cdp allow                    # uses cdp-direct.grant-ttl (60 minutes by default)
browser-link cdp allow --minutes 15
browser-link cdp allow --minutes never    # never expires; weakens the setup

# 4. Check the state at any time.
browser-link cdp status                   # enabled, port, grant remaining, endpoint reachable

# 5. Revoke; this also stops a running flow.
browser-link cdp revoke
```

Other settings:

```bash
browser-link config set cdp-direct.port 9333       # loopback only; the host is always 127.0.0.1
browser-link config set cdp-direct.grant-ttl 15    # default lifetime of later grants
```

## How cdp: tabs appear

With both conditions met, `browser.list_tabs` also returns the browser's page
targets (excluding `devtools://` and `chrome-extension://` pages) with
`tab_id` values such as `cdp:<targetId>` and `transport: "cdp"`, next to your
extension tabs, which keep working unchanged.

Claims, `browser.read` by name, saved flows, the map's hints, the `known`
field, the activity trail's URL and title, and other cross-cutting features
work on a `cdp:` tab as on an extension tab. A `cdp:` tab lists `build` and
`view_sig` only once browser-link holds a connection to it from an earlier
call: `list_tabs` never connects and never runs script in a page. If tab
discovery fails, a call still answers, without map hints and with no page in
its trail row. Recording flows by demonstration needs the popup, so it does
not apply here; replaying a saved recipe works the same.

## Tool support

Tools that reach into the page run the same in-page logic and the same
DevTools commands on both transports, with the same result shapes.

| Supported on `cdp:` tabs                                                                                                                                                                                                                                                                                                                                                     | Not supported                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `list_tabs`, `ping`, `snapshot`, `find`, `state`, `screenshot`, `canvas_screenshot`, `click`, `type`, `press`, `select`, `scroll`, `drag` (also as a flow step), `evaluate`, `wait_for`, `navigate`, `flow` (with `detach`), `flow_status`, `flow_cancel`, `dialog_respond`, `wait_for_tab`, `console`, `network`, `network_body`, `download` (`url` mode), `set_permission` | `download` (`selector` mode) |

Notes:

- **Console and network.** The connection enables Chrome's console and
  network capture when it opens, with the extension's 200-entry limits.
  Buffers are raw (headers and post data included). Capture starts at
  browser-link's first call to the tab: `console` also holds the earlier
  console history Chrome replays then, `network` only requests made since.
  `network_body` answers only for requests the current connection saw.
- **`set_permission`** is a temporary DevTools override on browser-link's own
  connection to the tab, not the saved site setting the extension writes. It
  takes the same names and states, and lasts while browser-link stays
  connected to the tab (see [the connection clock](#the-connection-clock));
  another DevTools client disconnecting can clear it earlier. The result says
  so in `note`.
- **`download` in selector mode** is refused: Chrome gives a DevTools client
  no way to hold a download until it is saved. Pass `url`, or use an
  extension tab.
- **`dialog_respond`.** A JavaScript dialog that opened while browser-link had
  no connection to the tab (before its first call, or after an idle close)
  cannot be seen or answered; calls on that tab fail with "the page did not
  answer Page.enable within 15 s" until you close the dialog in the browser.
- **`wait_for_tab`** opens, for the length of the call, a browser-level
  DevTools connection that only discovers targets. It reports a page only when
  the waiting tab opened it (`window.open`, a `target=_blank` link). A page
  opened before the call is returned only when an action ran on that tab in
  the last 1.5 s (or runs during the wait) and no earlier wait returned it;
  several such pages make the call fail naming them. Verified on headless
  Chrome only.

## Flows on cdp-direct

The flow runner for `cdp:` tabs runs inside the server, so `detach`,
`flow_status` and `flow_cancel` behave as on extension tabs: one detached
flow per tab, the 30-minute `expired` ceiling, the same manifest and its
128 KB limit, one `flow-finished` event. The differences:

- There is no Stop button; `browser-link cdp revoke` stops a detached flow
  within one step and reports `stopped_by: "grant-revoked"`. An agent must not
  retry after it: the grant is gone.
- If the server process ends, its flows end with it. Detached-flow state is
  per process, so a server restart loses the manifests (the extension keeps
  them for the browser session).
- A foreground flow is registered while it runs, but its id is returned only
  with its result, after which it is `unknown`.

## The connection clock

The server keeps one connection per `cdp:` tab it drives:

- It closes the connection after 5 minutes without a call on that tab; the
  next call opens it again.
- A connection whose console or network buffers hold an entry is kept 30
  minutes instead. Almost every used tab falls here, because the replayed
  console history fills the buffers at the first call. Only a tool call on
  the tab restarts this clock, not console or network events.
- A connection with a pending JavaScript dialog is kept until the dialog is
  answered or the tab closes.
- A running flow holds its tab's connection for at most the flow's maximum
  duration (60 s in the foreground, 30 minutes detached); when the flow ends,
  the clock restarts from its last step. A long single call holds nothing.
- The buffers are dropped with the connection.

These values are internal, not settings.
