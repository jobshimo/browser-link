# Activity trail

The activity trail records every browser tool an agent dispatches: what it
did, where, for which agent, and whether it worked. It is a SQLite file on
disk (`activity.db` in the [data folder](../README.md#where-your-data-lives)),
so it survives closing Chrome and restarting the server, and it is never
uploaded. This page covers the Activity window, the terminal commands, the
friction report, purging, what is recorded and how sensitive fields are
hidden.

## Contents

- [The Activity window](#the-activity-window)
- [From a terminal](#from-a-terminal)
- [Friction report](#friction-report)
- [Purging](#purging)
- [What is recorded](#what-is-recorded)
- [Sensitive fields](#sensitive-fields)
- [Episodes and report sections](#episodes-and-report-sections)
- [Size and storage](#size-and-storage)

## The Activity window

Press **Activity** in the extension popup. It opens a separate window that
stays open while an agent works and can sit on a second monitor.

| Column     | What it holds                                                             |
| ---------- | ------------------------------------------------------------------------- |
| **When**   | Relative time; hover for the exact timestamp                              |
| **Agent**  | Self-declared claim label (`claude-code`, `opencode`); hover for the pid  |
| **Tool**   | Full tool name, with a `flow` badge when the action was a step inside one |
| **Target** | Selector, then payload, then URL, whichever the tool acted on             |
| **Result** | `ok · 88ms`, or the error message. Failed rows are tinted                 |

Filter by agent, by tool or to failures only; the search box filters what is
loaded. **Live** streams new actions (and pauses while the window is hidden).
**Export** saves the visible rows as NDJSON.

A strip under the header always shows how many actions are stored, the disk
they take (the database plus its `-wal` and `-shm` files), the oldest entry,
and a meter of how close the trail is to its 50,000-row ceiling. The meter
turns amber past 80%, when new actions start pushing the oldest out.

## From a terminal

| Command                                                         | What it does                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `browser-link activity`                                         | Recent actions, newest first                                       |
| `browser-link activity --failed`                                | Only what errored                                                  |
| `browser-link activity --agent opencode --tool browser.click`   | Filter by agent, tab, tool, flow or episode (`--limit`, up to 500) |
| `browser-link activity --flow <id> --steps`                     | The outcome of each step of one flow                               |
| `browser-link activity report [--since 7d] [--agent <id>]`      | Friction report (below)                                            |
| `browser-link activity export --out run.ndjson --format ndjson` | Whole trail to a file (`json`, `ndjson` or `csv`)                  |
| `browser-link activity export --redact`                         | Same, with payloads, titles and URL query strings removed          |
| `browser-link activity stats`                                   | Rows stored, size on disk, oldest and newest entry                 |
| `browser-link activity clear --older-than 7d`                   | Delete entries older than a duration                               |
| `browser-link activity clear --from 2026-07-01 --to 2026-07-31` | Delete a date range: counts first, needs `--yes`                   |

Agents read the trail with `browser.activity`, to check their own work or see
what another agent did to a tab. `include_payloads: false` returns the shape
of a long run without every typed string. `browser.activity` is different
from `browser.events`: events are bridge lifecycle (a tab connected, a dialog
opened), 200 entries in memory; the trail is what agents did, on disk.

## Friction report

Each row keeps the evidence of a call even when it returned `ok`: a flag
(`retargeted`, `ref-stale`, `expect-failed`, `timeout`, `unmatched`,
`not-found`, `multiple-matches`, `flow-timeout`, `download-timeout`,
`unsettled`, `hit-mismatch`) and the agent session that ran it.

- Agents call `browser.activity({ summary: true })`, optionally with `since`
  (a timestamp), `since_id` or `agent_id`; any other filter with `summary` is
  an error. It returns
  `{ summary: { records, errors, by_flag, by_tool_errors, evaluate_calls, timeouts, top_failing_targets, sessions } }`:
  the top 10 failing selectors with their tool and last flag, and one line
  per agent session.
- You run `browser-link activity report [--since <duration|iso>] [--agent <id>]`
  for the same report as a table.

The report works on targets and counts; it never needs typed text or
expressions.

## Purging

Press **Purge…** in the window's strip and pick a date range or a preset
(older than 30 days, older than 7 days, everything). **Check how many** shows
the exact count; **Delete permanently** stays disabled until then and
disables itself again when you change a date. A final confirmation names the
number once more. Deleted rows cannot be recovered unless you exported them
first.

From the terminal:

```bash
browser-link activity stats
browser-link activity clear --to 2026-07-31          # counts first, asks for --yes
browser-link activity clear --from 2026-07-01 --to 2026-07-31 --yes
browser-link activity clear --yes                    # every row
```

Every purge that goes ahead compacts the database afterwards, so the deleted
text is gone from disk and the size shown drops. If the compaction fails, the
command says the rows were deleted but the file could not be compacted, and
exits with code 1.

## What is recorded

Rows carry the free text an action moved: the text `browser.type` typed, the
expression `browser.evaluate` ran, the URL `browser.navigate` went to. Without
it the trail could not tell you what an agent did. To keep it out:

- turn off **Record tool payloads in the trail** in the Admin window (`activityRecordPayloads`
  in `config.json`): every row still says which tool ran, where, for whom and
  with what outcome, only the payload column is empty;
- turn off **Record the activity trail** (`activityEnabled`) to record
  nothing.

Both are read when the server starts; restart your MCP client after changing
them. `browser-link activity export --redact` removes payloads, titles and
query strings from an export you hand to someone else.

Flow step outcomes are stored as numbers and fixed codes only, never page
text, typed values or URLs. They are read with
`browser-link activity --flow <id> --steps` and in the report, never through
`browser.activity`.

## Sensitive fields

When `browser.type` or `browser.press` acts on a field the page declares
sensitive (an `<input type="password">`, or an `autocomplete` containing
`current-password`, `new-password`, `one-time-code`, `cc-number` or
`cc-csc`), and `activity.hide-sensitive` is on (the default), the row hides
the value:

- `payload` stores `[sensitive field]`, whether payload recording is on or
  off, also when the call fails;
- `url` loses its query string and fragment;
- in `url`, `title`, `selector` and `error`, the typed text is replaced by the
  marker wherever it appears, ignoring case and also in URL-encoded,
  form-encoded, JSON-escaped or differently normalized form. A typed text
  shorter than 4 characters is not searched for: `title` and `error` become
  the marker whole, `url` keeps its origin and path, `selector` is kept. A
  `press` hides its key in `payload` only.

The tool result carries `sensitive_field: true` or `false`. A `type` or
`press` that never said which field it acted on (it failed with a plain
error, or an extension that was not reloaded answered without
`sensitive_field`) is hidden the same way with `[field not identified]`. If
results of `type` lack `sensitive_field`, reload the extension in
`chrome://extensions` and reconnect your tabs.

`browser-link config set activity.hide-sensitive off` stores such rows like
any other. The setting is read when the server starts recording, so it
applies after a restart. Changing it never rewrites stored rows; purge them
to remove earlier text.

**What is not detected.** Only fields the page marks are detected, and each
row hides only the text of its own call. Stored as typed:

- fields the page does not mark sensitive, even one labelled "password";
  fields inside cross-origin iframes, closed shadow roots and
  `contenteditable` elements;
- `browser.press` on an unmarked field (each key is stored);
- text a later row repeats from an earlier `type`: a `find` text, a
  `navigate` URL, an `evaluate` expression, a page title;
- `browser.flow` rows (they store step kinds, not the text a step typed;
  their `url` and `title` are stored as they are);
- URLs with query strings (`navigate`, `download`);
- a field whose focus changes between the check and the typing.

Other agents can read payloads through `browser.activity`, and bridge clients
can read them too.

## Episodes and report sections

The server groups each agent's calls into episodes, one per stretch of work.
An episode ends at a `browser.wrap_up` that keeps or drops something, after 15
minutes with no call (never while a flow the agent launched is running), or
when the agent claims a tab with a different `task`. Episodes store ids, the
agent's process id and program, times, and the optional `task` label of
`browser.claim_tab` (at most 64 letters, digits, spaces, `.`, `_` or `-`).
Two tasks done back to back with no wrap_up are one episode; the task label
is the way to split them. Read them with
`browser-link activity --episode <id>` and in the report.

`browser-link activity report` adds two sections when there is data in
range, counts only:

- **Reading and flows:** the share of calls following a flow that are
  `browser.evaluate`, `browser.read` calls against stored-reader runs, flows
  with a `read_list` step, and the evaluate share of each episode.
- **Wrap-up:** step 1 and step 2 calls, items applied and rejected, and
  rejections by rule number. Never names, expressions, selectors, values,
  apps or feedback text.

None of this is available through `browser.activity`.

## Size and storage

The trail keeps the latest 50,000 actions and prunes the oldest beyond that;
a single `repeat` can dispatch hundreds of actions, so a small buffer would
not hold a day's work. `activity.db` is separate from the map (`map.db`):
clearing or compacting one never touches the other, and you can delete
`activity.db` at any time. On Linux and macOS the file is readable by its
owner only (mode 0600); on Windows access follows the data folder's
permissions.

## Benchmarking live polls

The bridge reads the requested page on every poll. It reuses global row
statistics and agent counts while the activity database is unchanged, and
still checks the on-disk size for every reply.

Build the server at the baseline and at the change you want to measure. Run
the same script against each build's `dist` directory, for example:

```bash
node scripts/bench-activity.mjs <server-dist> 500 400
node scripts/bench-activity.mjs <server-dist> 50000 400
```

The script seeds an isolated synthetic history, warms the handler, then
alternates filtered and unfiltered empty polls. It reports median and p95
handler time in milliseconds, excluding database setup, WebSocket transport,
and browser rendering. Use the same Node version, hardware, and arguments
for both builds.
