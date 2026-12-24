# Security model

browser-link gives an agent your browser session in the tabs you connect, so
its security model is about who can reach the bridge and how you keep
control of what the agent does. This page covers the checks every connection
must pass and how each refusal is reported, strict mode, the known gaps, the
stop controls, detached flows, automatic reconnection, the flow recorder's
defences against hostile pages, and how sensitive field values are handled.

## Contents

- [Who can connect](#who-can-connect)
- [What stops a connection](#what-stops-a-connection)
- [The server log](#the-server-log)
- [Allowing another extension id](#allowing-another-extension-id)
- [Strict mode](#strict-mode)
- [Known gaps](#known-gaps)
- [Stopping the agent](#stopping-the-agent)
- [Detached flows](#detached-flows)
- [Automatic reconnection](#automatic-reconnection)
- [Flow recording and hostile pages](#flow-recording-and-hostile-pages)
- [Sensitive values](#sensitive-values)

## Who can connect

The WebSocket bridge binds to `127.0.0.1:17529`, never to a public interface.
A connection is accepted only if every check passes:

1. **Origin.** The handshake must carry an `Origin` exactly equal to
   `chrome-extension://celegobaahdoaigibmjmekhopegfkhpe`, the browser-link
   extension, or to an id you allowed. A missing Origin, a web page or any
   other extension is refused before anything else runs. The extension's
   manifest carries a fixed public key, which gives every install that id. A
   fixed id is not proof of identity: an unpacked extension loaded with the
   same key gets the same id.
2. **Owner.** The server asks the operating system which process opened the
   TCP connection. It must run as the same OS user as the server; an owner
   that cannot be read is refused.
3. **Name.** The process must be a Chrome, Chromium, Edge, Brave or Vivaldi
   binary.
4. **Path** (strict mode only). The executable path must be in your list.

How the process is found:

- **macOS and Linux:** `lsof` lists the owner of the connection; its uid must
  equal the server's. `lsof` must be installed and on `PATH`: without it every
  connection is refused (cause `command-missing` in the log), and
  `browser-link doctor` reports it. On Alpine, BusyBox's built-in `lsof` is
  not enough: install the `lsof` package.
- **Windows:** a PowerShell call reads the kernel's TCP table for the process
  that owns the peer end of this connection, then that process's user, image
  name and path, and the server's own user; the two users must be equal. It
  reads the table again before releasing the process, so a reused process id
  is never taken for the owner. Nothing is compiled or written to disk. When
  this check cannot run (PowerShell missing or locked down, a time-out, an
  unreadable reply), the server logs the step that failed and falls back to
  `netstat`, which looks again up to six times over about 1.25 s, plus a
  process query (or `tasklist` when that query fails or is slow). A refusal by
  the kernel-table check (another user, two owners) is final.

No tokens to paste and no manifests to register: the only manual step is
pressing **Connect this tab**. `browser-link doctor` lists the browser
allowlist for your OS, the extension ids allowed to connect, and whether
strict mode is on.

What this means:

- Local processes (curl, scripts, scanners) cannot use the bridge even if they
  find the port.
- Another extension, or an install with another id, cannot connect: its
  Origin carries its own id.
- A process that sends a fake `Origin` header is still refused: the operating
  system reports its real program. Both checks must pass.

## What stops a connection

The extension popup shows the reason for a refusal, and the
[server log](#the-server-log) names its cause.

| Check  | Refused when                                                                                                          | Popup says (short)                               |
| ------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Origin | The `Origin` is missing, or is not exactly `chrome-extension://celegobaahdoaigibmjmekhopegfkhpe` or an id you allowed | it does not accept this extension's id           |
| Owner  | The browser process runs as another OS user than the server, or its owner cannot be read                              | runs as another user / could not read which user |
| Name   | The process is not a Chrome, Chromium, Edge, Brave or Vivaldi binary                                                  | not a supported Chromium-based browser           |
| Path   | Strict mode only: the executable path is not in your list, or cannot be read                                          | the path is not in `peerExecutablePaths`         |

The handshake answers with one of these:

| Status | Reason                                                                                     |
| ------ | ------------------------------------------------------------------------------------------ |
| 403    | `Origin not allowed`: the Origin is missing or not allowed; no process lookup runs         |
| 403    | `Cannot identify peer`: the socket exposes no remote address or port                       |
| 403    | `Peer process unknown`: the lookup found no single owning process; the log names the cause |
| 403    | `Cannot read peer owner`: the OS user of the process, or of the server, could not be read  |
| 403    | `Peer runs as another OS user`                                                             |
| 403    | `Peer is not a Chromium-based browser`                                                     |
| 403    | `Peer executable path not allowed`: strict mode only                                       |
| 500    | `Process lookup failed`: the lookup itself failed                                          |
| 500    | `Handshake check failed`: the check failed unexpectedly; the connection is refused         |

When the program could not be identified, the popup says "The browser-link
server refused the connection: it could not identify the program that opened
the connection." When the reason itself cannot be read, it says "WebSocket
connection failed. Is the MCP server running?"

## The server log

browser-link writes no log file. The server log is the standard error output
of the server process your MCP client starts. In VS Code (GitHub Copilot)
open the Command Palette, run **MCP: List Servers**, select `browser-link`
and choose **Show Output**. For clients that do not show a local server's
output, capture it by hand: run `browser-link stop`, then start
`browser-link 2> server.log | cat` in a POSIX shell such as Git Bash (piping
the output makes it run as the MCP server instead of the console), and read
`server.log`.

## Allowing another extension id

To connect your own build of the extension, add its id to
`allowedExtensionIds` in `config.json`:

```json
{ "allowedExtensionIds": ["abcdefghijklmnopabcdefghijklmnop"] }
```

An id is exactly 32 characters, each a letter from `a` to `p`. Any other entry
(a prefix, a wildcard, a full `chrome-extension://` origin) is dropped with a
warning in the server log. The pinned id is always allowed. This key is
edited by hand only: no command, Admin window, bridge message or MCP tool
writes it.

## Strict mode

`peerExecutablePaths` in `config.json` makes the server also require the
browser's full executable path to be in your list:

```json
{ "peerExecutablePaths": ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"] }
```

- Comparison is case-insensitive on Windows and exact elsewhere. A path that
  cannot be read is refused.
- On Windows the path compared is the running file as the kernel reports it,
  with junctions and symbolic links resolved. A listed entry matches that
  path as written or as it resolves at the moment of the check, so an entry
  through a junction keeps matching while the junction points at the same
  file. When the `netstat` fallback answers, the path is the one the program
  was started with, and the `tasklist` fallback reports no path, so on a
  machine where PowerShell is blocked strict mode refuses every browser.
- The connection can belong to a helper process (on macOS,
  `Google Chrome Helper`); list the path the refusal line in the log names.
- A list with no valid absolute path refuses every browser; a mistyped list
  never turns the check off. Absent or empty means no path check.
- Update the list when the browser moves (a channel switch or a reinstall
  elsewhere), or it stops connecting.
- Like `allowedExtensionIds`, it is edited by hand only.

Strict mode applies to the bridge port only, not to the multi-agent IPC port.

On the IPC port a refused process gets a `hello-reject` frame before the
connection closes. Its reason is generic, because the process has not
authenticated: that the process could not be verified (naming the lookup tool
when it is not installed), or that it is not a Node process. It carries no
process id, process name, user, path, address or token; the primary's log has
the full refusal line. Whatever the refused process sends is discarded
without being interpreted, and its connection is closed after at most two
seconds, or at once when the server stops.

## Known gaps

- **Malware inside the browser** (another extension using `chrome.debugger`,
  code injected into the browser process) passes every check. Such an
  attacker already controls the browser; the bridge adds nothing.
- **Programs that run as your user.** A process that runs as you but is
  confined away from your files while it can still open a loopback
  connection (a Flatpak or Snap app with network access, a macOS App Sandbox
  app with `network.client`, a Windows low-integrity process) passes the
  same-user check, and passes the name check if its binary carries a
  browser's name. Strict mode closes this gap by path.
- On Windows the kernel-table check counts only a row whose two ends are the
  peer's endpoint and the server's. Only the `netstat` fallback also counts a
  socket listed as bound with no foreign port when no row to the server
  exists.

## Stopping the agent

You are the one actor guaranteed to be present while an agent drives your
browser, so you can always end it. The popup's **Flows** panel lists every
running flow across every connected tab with a one-click **Stop**, and the
stop is real: the extension owns the loop, so the next step is never
dispatched. At most one step still lands. Nothing an agent can do through the
MCP tools removes that button. On cdp-direct, which has no popup,
`browser-link cdp revoke` does the same.

Disconnecting a tab in the popup ends access to it at once. A tab with no
tool call for the idle time-out (30 minutes by default) is disconnected.

## Detached flows

`browser.flow({ detach: true })` is the only thing in browser-link that keeps
acting with no agent attached: after such a call your browser can be clicking
on your behalf while no model is in the loop. It exists so that bulk work can
use trusted input and structured failures instead of a raw `evaluate` loop.
Four bounds hold it:

- **You can always stop it**, with the same one-step guarantee.
- **It always ends.** Its worst case is computed before it starts (which is
  why `repeat` requires `max_iterations`), an over-ceiling flow is rejected
  before anything runs, and an absolute 30-minute ceiling ends anything that
  outlives it as `expired`.
- **One per tab.**
- **It never resumes itself.** If Chrome stops the extension's service worker
  during the run, the flow is marked `failed` / `worker-terminated`, because
  resuming could repeat irreversible work.

Nothing about it is on by default: `detach: true` is a per-call flag,
`browser.flow` can be disabled, and the tab had to be connected by hand.

## Automatic reconnection

When a connected tab's socket drops unexpectedly (the primary server crashed
or restarted), the extension keeps retrying with growing delays (1 s, 2 s,
4 s, 8 s, 15 s, then every 30 s) for up to 10 minutes while the tab stays
open, over the same channel as a Connect click. It holds the `alarms`
permission to wake its service worker between attempts.

The trade-off: the server verifies the client's process, but the client does
not authenticate the server (a restarted server has no shared secret to
present). During that window a local process that bound `127.0.0.1:17529`
before the real server could accept the reconnect. That requires code already
running on your machine and a won race for the port, the same precondition
as the gaps above. An explicit disconnect, a closed tab or `browser.reset`
never reconnects; after the 10 minutes, the Connect button is the only way
back.

## Flow recording and hostile pages

[Recording flows by demonstration](map.md#recording-flows-by-demonstration)
is off by default. The recorder reports through a DevTools binding that any
script in the page can call (the site's code, ads, third-party widgets, an
injected script), so several defences keep a page from fabricating steps:

- **Nonce and random names.** Each recording uses a fresh secret nonce and
  three random names for the recorder's in-page globals. A payload without
  the nonce is discarded before parsing, and the names follow no pattern a
  page could scan for.
- **Trusted events only.** Listeners ignore events that are not `isTrusted`,
  so `el.click()` or `dispatchEvent` from page code is never captured. A
  widget the page activates through `.click()` during a demonstration is not
  captured either; repeat the real gesture.
- **Gesture correlation.** A programmatic `focus()` and `blur()` produce
  trusted events, so a `type` step is recorded only when the field's focus
  came from a real pointer or key gesture on it.
- **Stricter validation.** Selectors are length-capped and refused on control
  and invisible formatting characters, so the channel cannot carry a token
  disguised as a selector; `press` keys must be on an allowlist; the tab must
  match the submitting connection; recipe names and descriptions are capped.

Residual risk: a script that can read the recorder's own variables already
controls the page. A page that wraps a real, clickable decoy inside its
target field can get that field marked as gestured by a genuine click and
then force the commit with a scripted blur; this still needs you to click on
the page's layout. The review list in the popup is a convenience, not a
security control.

## Sensitive values

- **To the agent.** By default, `snapshot`, `find`, `browser.read` with
  `rows`, and `browser.flow` (including its `read_list` steps) hide recognized
  [sensitive fields](tools.md#password-values). This is not a boundary
  against other tools such as screenshots or page scripts.
  `browser-link config set hide-password-values off` explicitly allows the
  agent to read these values. Use `on` to restore hiding.
- **In the activity trail.** Text typed into fields the page marks as
  password, one-time code or card fields is replaced by a marker in every
  column of its row, by default (see
  [activity-trail.md](activity-trail.md#sensitive-fields)). Fields the page
  does not mark are stored as typed.
- **In the map.** The map stores structure only; the `wrap_up` rules refuse
  credentials, tokens, cookies, storage access and anything typed in the
  session (see [map.md](map.md#closing-the-loop-wrap_up)).
- **In the popup.** The flow history stores counts, durations and step kinds,
  never page text, selectors or typed values.
