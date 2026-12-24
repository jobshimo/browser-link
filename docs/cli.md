# Command line

The `browser-link` command sets up and inspects browser-link: it registers
the server with MCP clients, installs the agent instructions, shows the
extension folder, diagnoses the setup, changes settings, and reads the map,
the activity trail and agent feedback. Run without arguments in a terminal it
opens an interactive console; started by an MCP client over stdio it runs the
MCP server. `browser-link help` lists every command and `--help` after any
command prints that command's help.

## Contents

- [The console](#the-console)
- [Commands](#commands)
- [Option parsing](#option-parsing)
- [Registering with MCP clients](#registering-with-mcp-clients)
- [doctor](#doctor)
- [stop](#stop)
- [Environment variables](#environment-variables)
- [Windows: calling the CLI without the npm shim](#windows-calling-the-cli-without-the-npm-shim)

## The console

`browser-link` in a terminal opens a full-screen console in English or
Spanish. After the first run it opens on a status view: the running server
(version, process id, uptime, ports, whether it is outdated), multi-agent
mode, the instructions block per client, cdp-direct, updates and the activity
trail, with every menu entry and its hotkey below. **Tab** opens the full
menu. The console reads the running server's state; it never starts one.

## Commands

| Command                                                           | What it does                                                                                   |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `browser-link install [--client <claude\|opencode\|copilot\|codex>]`     | Register browser-link in every detected client, or in one                                      |
| `browser-link uninstall [--client <id>]`                          | Remove the registration                                                                        |
| `browser-link instructions`                                       | Show whether the instructions block is installed in each client, and its mode                  |
| `browser-link instructions install [--client <id>] [--with-core]` | Insert or refresh the block (see [configuration](configuration.md#agent-instructions))         |
| `browser-link instructions uninstall [--client <id>]`             | Remove the block, leaving the rest of the file intact                                          |
| `browser-link extension`                                          | Print the bundled extension's folder and the steps to load it                                  |
| `browser-link doctor`                                             | Diagnose the setup                                                                             |
| `browser-link updates`                                            | Check the npm registry for a newer version                                                     |
| `browser-link tools`                                              | Show which MCP tools are enabled                                                               |
| `browser-link tools enable <name…>` / `disable <name…>`           | Turn tools on or off                                                                           |
| `browser-link tools preset <all\|readonly\|no-eval\|no-map>`      | Apply a preset                                                                                 |
| `browser-link multi-agent`                                        | Show multi-agent mode and auto-reelect                                                         |
| `browser-link multi-agent enable \| disable`                      | Turn multi-agent mode on or off                                                                |
| `browser-link multi-agent auto-reelect enable \| disable`         | Turn auto-reelection on or off                                                                 |
| `browser-link config get [<key>]`                                 | Show every setting, or one                                                                     |
| `browser-link config set <key> <value>`                           | Change a setting (keys in [configuration.md](configuration.md#settings))                       |
| `browser-link config restore-defaults [--yes]`                    | Only when `config.json` cannot be read: keep a copy and write the defaults                     |
| `browser-link cdp allow [--minutes <n\|never>]`                   | Grant time-limited cdp-direct access (see [cdp-direct.md](cdp-direct.md))                      |
| `browser-link cdp status`                                         | Show whether cdp-direct is on, the port, the grant and whether the endpoint answers            |
| `browser-link cdp revoke`                                         | Revoke the grant; also stops a running flow                                                    |
| `browser-link map …`                                              | Read and edit the persistent map (see [map.md](map.md#the-map-from-a-terminal))                |
| `browser-link activity …`                                         | Read, report, export and purge the activity trail (see [activity-trail.md](activity-trail.md)) |
| `browser-link feedback [--limit <n>]`                             | What agents reported about browser-link, newest first                                          |
| `browser-link feedback issue <id>`                                | Print an issue draft for that entry; creates it with `gh` only after you type `y`              |
| `browser-link stop [--pid <PID>]`                                 | Stop the browser-link server on the bridge port, or one process you name                       |
| `browser-link about`                                              | The full explanation of what browser-link is and how it works                                  |
| `browser-link version`                                            | Print the version (also `--version`, `-v`); does not load the config                           |
| `browser-link help`                                               | List every command                                                                             |

## Option parsing

The command line is strict:

- `--opt value` and `--opt=value` mean the same everywhere.
- `--help` or `-h`, in any position, prints that command's help and does
  nothing else.
- An unknown option, a repeated option, an option without its value or an
  extra word makes the command refuse: it changes nothing, says what it did
  not understand and exits with code 2.

## Registering with MCP clients

`install` writes the `browser-link` entry into the client's configuration:

| Client             | File                                                             |
| ------------------ | ---------------------------------------------------------------- |
| Claude Code        | `~/.claude.json` (`%USERPROFILE%\.claude.json` on Windows)       |
| OpenCode           | `~/.config/opencode/opencode.json` on every OS                   |
| GitHub Copilot CLI | `~/.copilot/mcp-config.json` (the folder follows `COPILOT_HOME`) |
| Codex CLI | `~/.codex/config.toml` (the folder follows `CODEX_HOME`) |

For Codex, run the CLI once to create its configuration directory and keep
`codex` on PATH. Use `browser-link install --client codex` or
`browser-link uninstall --client codex`. The installer uses `codex mcp`
in a temporary directory, verifies the change and leaves an existing
registration alone. On Windows it runs `codex.exe`, or the script behind the
`codex.cmd` that npm or pnpm creates. Without the CLI,
`install` reports `Codex CLI not found on PATH` and treats Codex as a client
that is not installed, which does not change the exit code. `uninstall` is
refused if there is an entry to remove, and does nothing if there is none. The status shown elsewhere is read from `config.toml` only: Codex
counts as installed when its configuration directory exists. If the CLI would
reformat unrelated settings, the installer refuses the edit. The
`instructions` command does not edit Codex instructions.

Restart the client afterwards.

`install` and `uninstall` change only the `browser-link` entry and keep the
rest of the file byte for byte, line endings included. The write is atomic,
makes no backup copy and keeps the file's permission bits. A config that is a
symlink, lies outside your home folder (unless `COPILOT_HOME` or `CODEX_HOME` points there),
is not valid UTF-8, does not parse, has the wrong shape or repeats the key is
refused and left unchanged, with a message saying what was found. Without
`--client` both commands report every client; a refused client shows
`Refused, nothing written: <reason>` without stopping the others, and the
exit code is 1 when any client was refused.

## doctor

`browser-link doctor` checks the registered clients, the running and the
installed version (for example `running 1.2.0 (pid 4242) / installed 1.3.0 → outdated`,
with what to do), the live browser-link processes, the extension, the map
database, the browser allowlist, the extension ids allowed to connect,
whether strict mode is on, and whether a running Chrome was started with
`--silent-debugger-extension-api`. On macOS and Linux it reports when `lsof`
is not installed. When multi-agent mode is on and a primary is running, it
opens an IPC session with the stored token, as a second agent session would,
closes it at once, and prints whether it was accepted or the reason it was
refused. Its slow checks run in parallel, so a run takes about as long as the
slowest of them.

## stop

- `browser-link stop` asks the operating system which process listens on the
  bridge port (17529) and the IPC port (17530), and stops a holder only when
  it is a browser-link server. It never stops itself or the shell that
  started it. It says a port is "already free" only after a lookup that
  worked; if the lookup failed, it says so, stops nothing and exits with
  code 2. Any other holder is left running and listed with its process id,
  name and the command to stop it. On macOS and Linux it reads the process
  with `ps`; BusyBox `ps` is not enough.
- `browser-link stop --pid <PID>` shows the process as the operating system
  reports it and stops that one process. It refuses when the operating system
  does not list the PID, when the PID is the command itself or one of the
  processes that started it, or when the process neither holds a browser-link
  port nor runs as a browser-link server. A PID that is not a positive whole
  number exits with code 2.

## Environment variables

| Variable                | Effect                                                             |
| ----------------------- | ------------------------------------------------------------------ |
| `BROWSER_LINK_DATA_DIR` | Use another [data folder](../README.md#where-your-data-lives)      |
| `BROWSER_LINK_BIN`      | Override the command written into client configs (for development) |
| `CODEX_HOME` | Codex configuration folder (default `~/.codex`) |
| `COPILOT_HOME`          | GitHub Copilot CLI's config folder (default `~/.copilot`)          |
| `BROWSER_LINK_WS_PORT`  | Bridge port (default 17529), for a second, isolated instance       |
| `BROWSER_LINK_IPC_PORT` | Multi-agent IPC and election port (default 17530)                  |

The two ports accept an integer from 1024 to 65535; any other value is
ignored with one warning. The published extension always connects to 17529,
so a second instance only reaches an extension whose bridge URL was changed
to match.

## Windows: calling the CLI without the npm shim

Each `browser-link …` call from PowerShell or cmd goes through npm's
`browser-link.cmd` or `browser-link.ps1` shim, which starts its own shell
before Node and can take seconds per call. Call the installed CLI directly
instead. Find the global `node_modules` folder with `npm root -g` and add a
function to your PowerShell profile (`notepad $PROFILE`):

```powershell
# replace the path with the output of: npm root -g
function browser-link { node "C:\Users\<user>\AppData\Roaming\npm\node_modules\@jobshimo\browser-link\dist\cli.js" @args }
```

In cmd, use a macro:
`doskey browser-link=node "<npm root -g>\@jobshimo\browser-link\dist\cli.js" $*`.
This only affects your terminal: the MCP server your client starts pays the
shim cost once per session.
