# Persistent UI map

The map is a local SQLite file (`map.db`, in the
[data folder](../README.md#where-your-data-lives)) where the agent keeps what
it learned about each web app: selectors, flow recipes, how the app behaves
and what does not work. The next session gets it back instead of
rediscovering it. Part of the map is written by the agent, part is learned
from use, and what the agent keeps is curated by server-side rules. You can
inspect and edit it from a terminal with `browser-link map`.

## Contents

- [What the agent saves](#what-the-agent-saves)
- [What the map learns by itself](#what-the-map-learns-by-itself)
- [How the map answers](#how-the-map-answers)
- [Closing the loop: wrap_up](#closing-the-loop-wrap_up)
- [Recording flows by demonstration](#recording-flows-by-demonstration)
- [The map from a terminal](#the-map-from-a-terminal)

## What the agent saves

The six `browser.map.*` tools read and write the map. Everything is keyed by
app; an app is identified by its origin and an `app_key`.

**Entries**, per app and route, of three kinds:

| Kind         | What it looks like                                                                   | When the agent saves it                                             |
| ------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| **selector** | `{ selector: "button[aria-label='Save']", evidence?: "found via snapshot" }`         | A CSS selector tied to a stable purpose                             |
| **flow**     | `{ steps: [{action:'click', selector:'#chip'}, {action:'wait', ms:500}, …] }`        | A free-form note about a multi-step path, not replayable as is      |
| **gotcha**   | `{ body: "Synthetic dblclick does not fire the React handler — use full sequence" }` | A non-obvious fact about the app that would take time to rediscover |

A selector entry may also carry the `semantic_key` a `browser.find` single
match returned (`{ selector, semantic_key: { role, name, path } }`). Save it
when the selector is a structural `:nth-of-type(` fallback, which breaks when
the page reorders. At recall such an entry comes back with
`prefer: 'semantic_key'`: target it with
`browser.find({ key: payload.semantic_key })`. A key is refused on an entry
saved with `ambiguous: true`. A `ref` is never stored: it dies with its
document.

**Named flow recipes**, one per name and app, are directly replayable with
`browser.flow`. Their steps are validated against the `browser.flow` step
grammar before they are written. `browser.map.save({ flows: [{ name, description?, steps }] })`
creates or replaces a recipe; `browser.map.recall` returns the app's recipes
(`name`, `description`, `steps`, `use_count`). To replay one, recall it,
replace placeholder text such as `"<QUERY>"` with the real value, and call
`browser.flow`, or call `browser.flow({ tab_id, name, values })` directly.

**Mechanisms and pitfalls.** A mechanism is how the app behaves underneath; a
pitfall is what does not work or misleads.
`browser.map.save({ mechanisms: [{ key, description }], pitfalls: [{ key, description, symptom? }] })`
creates or replaces them by key. `browser.map.recall` returns pitfalls first,
then mechanisms, entries and flows. They describe behaviour, never content:

| Allowed                                                                        | Forbidden                                 |
| ------------------------------------------------------------------------------ | ----------------------------------------- |
| "A GET of an item URL marks it read server-side"                               | "Item 4812 is read"                       |
| "The next-page link returns ok but does not navigate (it listens for mouseup)" | "User jane@example.com has 3 open orders" |
| "Items processed is rendered client-side, not present in the fetched HTML"     | Any real ID, name, date or message text   |

**Placeholder rule.** No layer stores domain data (ids, names, dates, message
text). Free text inside a flow note or recipe uses a placeholder such as
`<QUERY>` or `<NAME>`, never the value the user typed.

Each entry carries `verified_at` and `failed_at`, so the agent knows whether
it is fresh or known to be broken; `browser.map.record_use({ ok: false })`
marks one that stopped working.

## What the map learns by itself

Every `browser.click`, `browser.type`, `browser.press`, `browser.find` and
`browser.wait_for` that addressed a durable target adds one ok or one failure
to that target's counters, per app and route, with no work by the agent.

- **The target** is the CSS selector, or the semantic key of a
  `browser.find({ key })`. A call that used only a `ref`, or a `find` by
  text, teaches nothing.
- **Ok** means a proven effect: the call carried an `expect` (so it was met),
  a `find` or `wait_for` matched, or `settle.mutation_count > 0`. A quiet call
  proves nothing and is not counted.
- **A failure** keeps one reason from a fixed list: `retargeted`,
  `ref-stale`, `expect-failed`, `not-found`, `multiple-matches`, `unmatched`
  (a `wait_for` that never matched), `timeout`, `unsettled`
  (`settle.settled: false`), `hit-mismatch` (`hit_element` is not the
  target).
- **Which app.** The counts go to the most recently seen app of the tab's
  origin. Only an origin with no app gets a new one, keyed by host
  (`app.example.com` becomes `app-example-com`). The tab title is never used.
- **Bounded.** At most 200 learned targets per app; past that, the least used
  is evicted.
- **Targets only.** What was typed, what `evaluate` ran and which key was
  pressed are never read by the learner.

Learning is on by default and independent of the activity trail. It applies
to the next action, with no restart:

```bash
browser-link config get map-learning
browser-link config set map-learning off
browser-link config set map-learning on
```

Turning it off stops new learning; what was learned stays until you
`browser-link map forget` the app.

## How the map answers

**Keys.** Learned records are keyed by origin and path pattern: the URL path
with id-like segments (digits, UUIDs, hex runs of 8 or more, long
base64url-like tokens) replaced by `:id`, so `/invoices/48213` and
`/invoices/7` share `/invoices/:id`. The page observer also reports a build
fingerprint (a hash of the page's script and stylesheet URLs, query strings
removed) and a view signature (a hash of its first headings and landmark
roles). `list_tabs` shows both per tab as `build` and `view_sig`.

**Confidence.** Each item offered carries `confidence` and its raw evidence
(`ok_n`, `fail_n`, `last_reason`, `last_ok_build`, `last_fail_build`,
`last_ok_at`):

| Confidence   | Meaning                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `fresh`      | Worked on the build the tab runs now, with no structural failure since                                                                 |
| `unverified` | Worked before, but not yet on this build, the build is unknown, or one structural failure happened since it last worked                |
| `failing`    | Two or more structural failures on this build since it last worked (on a page with no known build, two or more recorded with no build) |

Structural reasons are `not-found`, `multiple-matches`, `retargeted`,
`hit-mismatch`, and `expect-failed` when repeated. Situational reasons
(`timeout`, `unsettled`, `unmatched`, `ref-stale`) are counted but never
change confidence. Nothing is deleted for failing.

**Where it shows up.**

- `browser.list_tabs` carries a `map` field for a tab whose origin has saved
  knowledge. When the app's map is small (at most 5 items and under 2 KB) the
  content comes inline; otherwise the agent calls `browser.map.recall` before
  taking a snapshot.
- `list_tabs` (per tab) and `navigate` (where it landed) carry `knowledge`, a
  start pack of pitfalls, mechanisms, kept JS readers, flows and the best
  learned selectors for the current path pattern, ranked and cut to 2 KB.
  Failing targets appear only under `warnings`.
- `click`, `type`, `press` and `find` on a target with evidence return
  `known: { confidence, ok_n, fail_n, last_reason, alternative? }`, where
  `alternative` is the best fresh target for the same action on that path.
- `browser.map.recall` returns `learned` (up to 50 targets) after `entries`.
  With `scope: 'app'` it returns everything for the app; with `scope: 'all'`,
  everything for every app of the origin. The default is `scope: 'path'`.

## Closing the loop: wrap_up

What is recorded automatically is a candidate. What is worth keeping is
decided by the agent, once, before it answers you, with two calls to
`browser.wrap_up`:

1. **No arguments** returns, per app the session touched (at most 2 KB): the
   pending JS readers (id, the start of the expression, counters, result
   size), the flows it ran, the targets it learned, friction by reason, and
   pitfall candidates the server wrote from repeated structural failures.
2. **With decisions**,
   `{ readers: { keep: [{ id, name, template? }], drop }, flows: { keep: [{ session_index, name }] }, pitfalls: { confirm, drop }, feedback: [{ tool, observed, expected }] }`,
   the server checks every item against the rules below and applies the
   accepted ones in one transaction. The answer lists `applied` and
   `rejected: [{ item, rule, reason }]`. Anything not decided is offered again
   next time.

From the first successful `evaluate` or `flow` of a session, every object
result carries `pending_wrap_up: n` until the decisions are committed.

**The eight rules** (each rejection names its number):

1. Only what worked: `ok_n ≥ 1` and the last outcome ok.
2. A reader holding data literals is kept only as a `<PLACEHOLDER>` template,
   which may differ from the expression only inside strings.
3. Nothing touching credentials, tokens, cookies or storage; a mutation is
   never kept as a reader.
4. Names say what is returned: kebab-case, at most 40 characters, no leading
   `get`, `set`, `do`, `run` or `make`, unique per app.
5. One-offs are dropped by default (a named one may be kept).
6. Pitfalls only from the server's candidates, by id, at most 200 characters;
   never free text.
7. Nothing about the user: no name, template, flow step or feedback holding
   something typed in the session.
8. In doubt, drop: `drop` is always accepted and wins over `keep`.

The server never rewrites an expression; a kept reader stores its template
next to the original. Kept readers run with
`browser.read({ tab_id, name | id, values? })`: placeholders are filled with
escaped string values, and a missing value fails before anything runs.
`browser.evaluate({ ..., as: 'invoice-total' })` names a reader right away; it
stays pending until `wrap_up`.

`browser.feedback({ tool, observed, expected })` leaves you a local note about
a tool that misbehaved. `browser-link feedback` lists the notes, and
`browser-link feedback issue <id>` prints an issue draft and creates it with
`gh` only after you confirm.

## Recording flows by demonstration

You can show a multi-step path once in a connected tab and save it as a
replayable recipe, with no agent involved. Recording is off by default.

1. In the popup, check **Enable flow recording** (or run
   `browser-link config set flow-recording on`; the last change from either
   side wins).
2. On a connected tab, press **Record** and do the task: click, type into
   fields, use the keyboard.
3. Press **Stop**. The popup lists every captured step.
4. Name the recipe and press **Save**, or **Discard**. The server validates it
   with the same rules as `browser.flow` and stores it with the other recipes.
   A validation error is shown in the popup.

**What is captured.** A click becomes a `click` step. Typing into a field
becomes one `type` step per field when you move on, with the text replaced
by the placeholder `"<TEXT>"`: what you typed is never captured, and there is
no keystroke listener. Escape, Tab and arrow keys outside a text field become
`press` steps. A navigation caused by a step adds an editable `wait_for`
suggestion. Recording stops at 20 steps. A step whose selector is not unique
is flagged in the review list and in the recipe's description. Recording
does not apply to cdp-direct tabs, which have no popup.

**Privacy.** The recorder is injected only after you press Record on that
tab, and removed the moment recording stops (Stop, Discard, disconnect, tab
closed, idle disconnect, or the setting turned off). Turning the setting off
stops recording on every tab and discards what was captured.

How the recorder keeps a hostile page from injecting steps is described in
[security.md](security.md#flow-recording-and-hostile-pages).

**Known limitation.** Route changes made only through the History API
(`pushState`, `replaceState`) get no automatic `wait_for` suggestion; add one
by hand if the replay needs to wait for such a transition.

## The map from a terminal

`browser-link map` reads and edits the same data the tools use, with no agent
involved.

| Command                                          | What it does                                                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `browser-link map`                               | Every known app: `app_key`, origin, entry and flow counts, last seen                                                                                               |
| `browser-link map show <app>`                    | One app by `app_key` or origin: entries, flows, pitfalls, mechanisms, builds, learned targets with confidence, JS readers                                          |
| `browser-link map forget <app> --flow <name>`    | Delete one recipe; asks for `--yes` when `<app>` matches more than one origin                                                                                      |
| `browser-link map forget <app> --pitfall <key>`  | Delete one pitfall (`--mechanism <key>` for a mechanism)                                                                                                           |
| `browser-link map forget <app> --yes`            | Delete a whole app. Without `--yes` it prints what would be deleted and the command to confirm. An identifier matching several apps lists them and deletes nothing |
| `browser-link map export [<app>] [--out <file>]` | Export the map, or one app, as JSON (to stdout by default)                                                                                                         |
| `browser-link map import <file> [--replace]`     | Import an export. Merges by default; `--replace` first deletes each imported app's data                                                                            |

An unknown app lists every known `app_key` in the error.

**Import.** A merge matches apps by origin and recipes by name (a recipe's
`use_count` is never lowered), appends entries and skips exact duplicates,
keeping each entry's `verified_at` and `failed_at`. The whole file is
validated before anything is written: flow steps with `browser.flow`'s rules,
entry fields, the export version (a newer export is refused), and limits of
500 apps, 5000 entries and 1000 flows per file and 1 MiB per payload. Any
problem aborts the import with one report, in a single transaction.

**Privacy.** An export can hold UI structure and steps an agent saved. The
placeholder rule keeps domain data out, but an export is only as clean as what
was saved: review a file before sharing it.
