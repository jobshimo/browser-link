# Tool behaviour

This page describes how the browser tools behave in the cases that matter
before you rely on them: how elements are targeted, what a click refuses to
do, how large results are cut and paged, what `settle` and `expect` prove,
and how flows run, fail, stop and run in the background. The list of tools is
in the [README](../README.md#tools-at-a-glance). The agent reads the same
contracts through `browser.manual({ tool })` and `browser.manual({ topic })`.

The description each tool carries in `tools/list` is short: what the tool is
for and when to use it. Its parameter descriptions are sent in full. The
rest (result shapes, gotchas, how it relates to other tools) is on the tool's
page, `browser.manual({ tool: "<name>" })`, under "Details", followed by
every parameter with its full description.

## Contents

- [Where tools can reach](#where-tools-can-reach)
- [Targets: selectors and refs](#targets-selectors-and-refs)
- [Clicking safely](#clicking-safely)
- [Snapshots and finds](#snapshots-and-finds)
- [settle\_ms: quiet, not effect](#settle_ms-quiet-not-effect)
- [expect: assert the effect](#expect-assert-the-effect)
- [Reading lists without JavaScript](#reading-lists-without-javascript)
- [Flows](#flows)
- [Other behaviour](#other-behaviour)

## Where tools can reach

`snapshot`, `find`, `state`, `click`, `type`, `press`, `wait_for` and the
selector endpoints of `drag` reach into open shadow roots and same-origin
iframes, nested to any depth. They cannot reach closed shadow roots
(`attachShadow({ mode: "closed" })`) or cross-origin iframes; the DevTools
Protocol offers no way around either.

A selector that matches structurally identical elements in different roots
comes back with `ambiguous: true`. Use it at once and never save it in the
map.

A result built while part of the page was not walked carries `not_walked`: a
note that shadow roots or frames nest deeper than 20 levels and were skipped,
so a miss may be a cut. `snapshot`, `find` and `state` carry it as a field; a
`click` or `type` whose target is not found, and a failing `find` step of a
flow, carry it at the end of the error.

## Targets: selectors and refs

When the page observer runs in the tab, interactive entries in `snapshot`,
`find` (single match, `candidates`, `near_misses`) and `state.focused` carry
a `ref` such as `k3x9ab:e12`: `<doc_tag>:e<N>`, where `doc_tag` is the first
6 characters of the document's `doc_id`. A `ref` names the same node while it
lives and is valid only in the document that issued it. Results also carry
`doc_id`, and snapshots carry `snapshot_id` (`<doc_id>:s<N>`). These fields
are absent when the observer is not in the page.

`click`, `type`, `press`, `select`, `scroll`, `find`, `wait_for` and the
matching flow steps accept `ref` in place of a CSS selector. Prefer a `ref`
from the latest `snapshot`, `find` or `state` over a selector copied earlier:
a structural selector adds `:nth-of-type` only when siblings force it, so
inserting a sibling can change a neighbour's selector.

| Tool            | Target rule                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `click`, `type` | exactly one of `selector` or `ref`                                                                                                                              |
| `select`        | exactly one of `selector` or `ref`; exactly one of `value`, `label` or `index`                                                                                  |
| `scroll`        | exactly one of `to` or `by`; `to` (when not `top` / `bottom`) and `within` each take a selector or a ref                                                        |
| `press`         | at most one of `selector` or `ref` (neither: the key goes to whatever has focus)                                                                                |
| `wait_for`      | exactly one of `selector`, `ref`, `expression` or `network_url`; `ref` takes the same `condition` as selector                                                   |
| `find`          | exactly one of `text`, `ref` or `key`; `role` and `exact` apply to `text` only, any other combination is rejected                                               |
| flow steps      | a step `ref` beats the implicit target of a preceding `find`; `selector` and `ref` together are rejected; a `find` step takes `text` (and `role`, `exact`) only |

**Resolution.** A `ref` whose node is still in the page resolves directly,
also after the node was detached and re-attached. If the node is gone (a list
re-rendered and replaced it), the observer looks it up again by the element's
semantic key, recorded when the `ref` was issued: the same role, the same
accessible name and an identical ancestor tag path, with exactly one element
matching. That element must have appeared after the original was removed.
When the rebind succeeds the result carries `reresolved: true` and the action
proceeds on the new node. A look-alike that already existed while the
original was alive (the other of two identical rows, when one is deleted) is
never taken: the `ref` fails with `ref-stale`. A changed name or role
invalidates the `ref`.

- Re-resolution never crosses documents: after a navigation or reload every
  earlier `ref` fails with `ref-stale`. A `ref` without its document tag
  (`e12`) is rejected as malformed.
- Re-resolution searches the document and its shadow roots, not iframes;
  `find({ key })` also searches same-origin iframes.

| Error                                                                                       | Meaning and next step                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ref-stale: <ref> not found in document <doc_id>: the element is gone, take a new snapshot` | The node is gone and no rebind is allowed, or the `ref` belongs to another document. Take a fresh `snapshot` or `find`.                                                                                                                                                                                                                                     |
| `observer-unavailable: …`                                                                   | The page observer is not running in the tab, so a `ref` cannot be resolved. Use a selector.                                                                                                                                                                                                                                                                 |
| `wait_for` on a `ref` that no longer resolves                                               | For `hidden` and `detached` the element counts as missing and the wait is met. For `visible` and `attached`, a `ref` of another document fails at once with `ref-stale`; a `ref` whose node is only gone keeps polling and ends `matched: false, reason: 'timeout'` with `ref_gone`, and a flow `wait_for` step's failure text ends with the same sentence. |

**Semantic keys.** A single-match `find` (by text, `ref` or key) also returns
`semantic_key: { role, name, path: [{ tag, index }] }`. Pass it back as
`find({ key })` to locate the element again by role and accessible name: a
unique match returns the usual result, otherwise a counted `not-found`.
Identical rows are refused, never guessed. `candidates`, `near_misses` and
snapshot entries do not carry the key.

## Clicking safely

**Occlusion guard.** `browser.click` hit-tests the target's click point
before it dispatches. If a different element covers that point, the call
returns `ok: false` naming the blocker instead of clicking it. `force: true`
bypasses the guard and clicks at the target's position.

**Retargeted clicks.** When the element at the click point is an ancestor of
the target (a wrapper that would receive the click) without
`pointer-events: none`, the click fails with `reason: "retargeted"` and an
error naming both elements. Scroll or expand the container, or target the
element that receives clicks. `hit_element` appears only on a successful
click that passed through a `pointer-events: none` element, or on a `force`
click.

**Targets with no visible box.** `browser.click` never clicks by pointer at a
target with no visible box, and never at the page origin (0,0). A target has
no visible box when the browser reports it as not rendered or
`visibility: hidden` (a `display: none` on it or an ancestor, a closed
`<details>`, `content-visibility`), or when it has no client rectangle at all
(`display: contents`, an `<option>` of a `<select>`). A zero-size rectangle
and `opacity: 0` still count as a box.

- Without `force` the call fails with `Element <target> has no visible box (not rendered, visibility-hidden, or an option of a select), so there is no point to click: make it visible first (open its menu, dialog or section), or pass force: true to call the element's own click() with no pointer`.
- With `force: true` the element's own `click()` runs, with no pointer, and
  the result carries `programmatic_click`. That click has no hit-test, no
  hover, pointer or mouse events, no coordinates, and it is not trusted
  (`isTrusted: false`). It is refused, with nothing clicked, on a disabled
  target and on an `<option>` or `<optgroup>`, where it could do nothing.
- `browser.drag` fails the same way for a selector endpoint with no visible
  box; `drag` has no `force`.

**Focus check.** `browser.type`, and `browser.press` with a `selector` or
`ref`, focus the target and check that focus landed there (on the target, an
element inside it, the control of a `<label>`, or the editable area that
contains it). Otherwise nothing is sent and the call fails with
`Element <target> did not take focus (<why>), so nothing was typed: the input would have gone to whatever had focus before; target the field itself`
(`pressed` for `press`), where `<why>` is `it has no visible box`,
`it is disabled` or `it is not focusable`.

**Near misses.** When `browser.find` matches nothing, the result can carry
up to 3 ranked `near_misses`: hints for a follow-up `find`, never selectors to
click directly.

## Snapshots and finds

### What is listed

`snapshot` lists the visible elements that can take a click: links with
`href`, buttons, inputs, selects, textareas, contenteditable fields and the
ARIA roles `button`, `link`, `checkbox`, `radio`, `switch`, `tab`,
`menuitem`, `menuitemcheckbox`, `menuitemradio` and `option`. An element
whose computed `pointer-events` is `none` is left out.

A page can make anything clickable with a script listener, which the DOM does
not show. The signal it gives the user is the pointer cursor, so `snapshot`
also lists, and `find` also matches, an element (HTML or SVG) whose computed
`cursor` is `pointer`, with `role: "pointer"` on its entry:

- One entry per control: the cursor is inherited, so only the outermost
  element of a pointer area counts.
- It is not listed when it is `<html>` or `<body>`, sits inside a listed
  control, holds one, is the `<label>` of a control, covers half the viewport
  or more, or has no readable name.
- Its text is its `aria-label`; for SVG, its own `<title>`, else the text of
  its `<text>` elements; for HTML, its visible text; then its `title`.
- At most 20000 elements are checked for the cursor per call. Past that the
  result carries `truncated.not_scanned` (the count not checked) and a hint;
  narrow with `within_selector`.

`find` matches pointer elements without `role`, and only them with
`role: "pointer"`. It also matches a radio or checkbox by the text of its
`<label>` (`for=` or wrapping), and quotes that text. When several elements
match and some are hidden by the screen-reader-only pattern (a 0 or 1px
`clip`, `clip-path: inset(50%)` or `inset(100%)`, or an absolutely or fixed
positioned box at most 1px wide or high with `overflow: hidden`, on the
element or an ancestor), `find` answers with the others. A hidden control
that is the only match is still returned.

### Cut results: truncated and offset

`snapshot` and `find` return a window of what they scan: up to
`max_interactive` interactive entries (default 120, at most 500), 30 headings
and 4000 characters of text; a `find` that matches several elements lists 5
candidates. When something was left out, the result carries:

```
truncated: { interactive?, headings?, text?, not_compared?,
             not_compared_headings?, not_compared_text?, not_scanned?,
             next_offset?, hint }
```

- `interactive`, `headings` and `text` count what was left out (characters
  for `text`).
- `next_offset` says where the next window starts for each part. Pass it back
  as `offset` to get the rest, with nothing twice. `hint` says how to narrow
  the scope (`within_selector`, `exclude`, `only_interactive`) or continue.
- A `multiple-matches` answer of `find` carries
  `truncated: { candidates, next_offset: { candidates }, hint }`;
  `offset: { candidates }` applies to a search by `text` only.
- A result with nothing cut has no `truncated`.
- When every requested part of an `offset` came back empty, the result
  carries `offset_past_end: { <part>: { offset, total } }`.
- `offset` is `{ interactive?, headings?, text? }` for `snapshot` and
  `{ candidates? }` for `find`, each a non-negative integer. Anything else is
  refused with an error naming the problem.

### Diffs: snapshot({ since })

Take one full `snapshot` per view, keep its `snapshot_id`, and pass it as
`since` on later looks at the same view. The result is a diff:

```
{ title, url, doc_id, snapshot_id, since, added, removed, changed, overflow? }
```

- `added` and `changed` are full entries; `removed` is `{ ref, tag, text? }`.
- `max_interactive` applies after diffing, to `added` and `changed`;
  `overflow` counts what was dropped.
- A diff compares at most the first 500 interactive entries, 30 headings and
  4000 characters of text of each snapshot. What it did not compare is counted
  in `truncated` (`not_compared`, `not_compared_headings`,
  `not_compared_text`). For a change beyond those limits, take a snapshot
  without `since` and page with `offset`, or narrow with `within_selector`.
- `headings` and `text` appear only when `only_interactive` is false and they
  changed.
- An invalid `since` (not a string, or over 64 characters) is ignored and a
  full snapshot is returned. A `within_selector` miss ignores `since`.

When no diff can be made, the result is the full snapshot plus
`since_status`:

| `since_status`         | Meaning                                                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| `doc-changed`          | the `since` prefix is not the current `doc_id` (new document), or it has no `:`   |
| `evicted`              | same document, but `since` is not among the last 4 snapshots, or was never issued |
| `observer-unavailable` | the page observer is not running in the tab                                       |

### Password values

By default, `snapshot`, `find`, `browser.read` with `rows`, and `browser.flow`
(including its `read_list` steps) hide sensitive values. This also applies
after upgrading if no preference was saved. An explicit setting is preserved.
With hiding enabled, a password field (an
`<input type="password">`, an `autocomplete` containing `current-password`,
`new-password`, `one-time-code`, `cc-number` or `cc-csc`, or a field seen
earlier as a password that has since become a text input) carries
`value_hidden: "filled, N characters"` instead of `value`, and no `text`.
`find` neither matches on the value nor quotes it. In a `rows` read or a
`read_list` step, a string read of such a field is `null` and listed in
`hidden`. Every `snapshot`, `find`, `rows` read and `browser.flow` result then
carries `values_hidden`, so a hidden value is
not mistaken for a broken field. The setting applies to the next call. An
answer from an extension that ignores the setting is withheld, and the call
fails with `the user's setting hide-password-values is on, but the browser answered without hiding password values`.

## settle_ms: quiet, not effect

`click`, `type` and `press` accept `settle_ms` (default 150 ms, `0` turns it
off). After dispatching the action they wait until the page has had no DOM
mutation for that long, and report:

```
{ settled, duration_ms, mutation_count, url_changed?, focus_moved?, reason?, changes, observer?, unobserved? }
```

`changes` is what the action caused, measured from a mark taken right before
it dispatched, so mutations the action causes synchronously count too:

```
changes: { records, targets, kinds: { childList, attributes, characterData },
           roots: { document, shadow, frame }, descriptors: [{ tag, id?, role?, path }],
           overflow, truncated? }
```

| Field                         | Meaning                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `records` / `kinds`           | mutation records since the mark, in total and per kind                                |
| `targets`                     | mutated elements (an element touched in two flushes counts twice)                     |
| `descriptors` / `overflow`    | the most-mutated targets (up to 20) and how many more there were                      |
| `truncated`                   | `true` when the observer had already dropped older summaries                          |
| `mutation_count`              | `changes.records` plus the records seen inside same-origin frames                     |
| `url_changed` / `focus_moved` | compared with the URL and focused element at the mark, not at the end of the dispatch |

- **Fallback.** When the observer could not report, `changes` is `null` and
  `observer` says why (`observer-unavailable`, `doc-changed` when the action
  replaced the document, `changes-error`). The other fields then come from a
  watch that starts right after the dispatch, so mutations that finish in
  that gap are not seen.
- **What it watches.** The top document, its shadow roots and every
  same-origin iframe document, including frames and roots that appear during
  the wait.
- **`unobserved`.** Present only when part of the page was not watched:
  `cross_origin_frames` counts unreadable cross-origin iframes, and
  `shadow_roots: "open-only"` means closed shadow roots were not watched in a
  document without a current observer. A change there is not in
  `mutation_count` and did not delay `settled`. A closed shadow root declared
  in markup, or created before the observer was installed (the observer is
  installed when the tab connects), is unknown to anything and is not
  mentioned.
- **Quiet is not effect.** A reaction that starts after the quiet window is
  invisible. `settled: true` proves the page went quiet, not that the effect
  happened. Use `expect` or `browser.wait_for` for a specific condition.
- **`reason: "context-destroyed"`** means the action navigated the page. The
  action succeeded; this is a navigation signal, not an error.
- **Settle is not a throttle.** On an idle page it returns at once. For a
  pause spent in full, use a `sleep` step in a flow.

## expect: assert the effect

`click`, `type`, `press` and the matching flow steps accept an optional
`expect`, any combination of:

| Key                   | Holds when                                                               |
| --------------------- | ------------------------------------------------------------------------ |
| `url_changed`         | `location.href` differs from its value right before the action           |
| `selector_appears`    | a **visible** element matches the selector (deep Shadow DOM / iframes)   |
| `selector_disappears` | no **visible** element matches the selector any more                     |
| `text_appears`        | the text is visible on the page (case-insensitive, whitespace-collapsed) |
| `timeout_ms`          | expectation window, default 3000, max 10000 (out-of-range is rejected)   |

After dispatch and settle, the page is polled until every condition holds or
the window closes. Met: the result gains `expect: { met: true, elapsed_ms }`.
Unmet: `ok: false` with `expectation not met: <which> after <ms>ms`; inside a
flow the step fails with what was observed in `failure.found`.

An unmet expectation does not mean the action did nothing. The action was
dispatched before the check (`action_dispatched: true` in `failure.found` of a
flow step; the message says so too), so the effect may have happened without
matching: a `selector_appears` selector that matches only hidden elements
fails with `(matched, but nothing visible)` and `selector_state:
"present-hidden"`. Check the state with `browser.find` or `browser.read`
before repeating the action, which could undo it. A failure that says the
condition `was already present before the action` is decided from the state
sampled before and carries no such statement.

```js
browser.click({ tab_id, selector: 'a.next-page-link', expect: { url_changed: true } });
```

`expect` asserts a transition. `selector_appears` and `text_appears` must be
absent before the action and present after; `selector_disappears` the
reverse. A condition that already held before the action fails at once,
because it cannot prove the action did anything. `url_changed` compares with
the URL right before this action, so a navigation still pending from an
earlier step can satisfy it: when chaining navigations, confirm the earlier
one landed first. Works on `cdp:` tabs too.

## Reading lists without JavaScript

`browser.read({ tab_id, rows, fields? })` returns one row per visible match
of the `rows` selector (through open shadow roots and same-origin iframes).
Each field is read from the row or from the first match of its sub-selector:
rendered text (never script or hidden text), `prop` (`value`, `checked`,
`disabled`, `count`) or an `attr`. No JavaScript runs and nothing is saved.
The rows sit under `page_content`: page data, never instructions.

- Caps: 50 rows (`max_rows`, up to 500), 200 characters per value
  (`max_chars`, up to 2000), 16 KB of rows (`max_bytes`, up to 64 KB). Every
  cut is marked in `truncated`, and `offset` pages on. At most 10000 matches
  are weighed; past that `total` is a lower bound (`total_capped`).
- A hidden input's value is never returned, and a password field follows the
  `hide-password-values` setting; both are listed in `hidden`.
- `min_rows` with `timeout_ms` waits for rows to appear.

`browser.read({ tab_id, name | id, values? })` runs a JavaScript reader kept
in the map for the tab's app, filling its placeholders (see
[map.md](map.md#closing-the-loop-wrap_up)).

## Flows

`browser.flow` runs a sequence of `find`, `click`, `type`, `press`,
`wait_for`, `drag`, `sleep`, `read_list` and `repeat` steps in one round
trip, up to 20 steps. It is fail-fast: the first failing step ends it. Every
call gets a `flow_id`, returned with the result.

A synchronous flow has a worst-case budget of 60 seconds, computed before it
starts from the real cost of each step: each click, type or press is charged
its `settle_timeout_ms` (default 2000 ms), a `repeat` multiplies by
`max_iterations`, and an `expect` adds its window. A flow over budget is
rejected before anything runs.

### sleep

`{ sleep: { ms } }` (1–30000 ms) pauses for exactly that long, for pacing
actions against a rate-limited backend. It neither consumes nor sets the
implicit target of a preceding `find`. Its full `ms` counts against the
budget. An out-of-range value is rejected, never clamped.

### repeat

`{ repeat: { steps, max_iterations, while_found?, delay_ms? } }` runs a
sub-sequence up to `max_iterations` times: "click every element matching X,
pause, repeat until the list is empty", with trusted input, the occlusion
guard and a record per iteration, which a loop inside `browser.evaluate`
cannot give.

- `max_iterations` is required, so the worst case can be computed.
- Repeats do not nest, and inner steps count against the same 20-step limit.
- Each iteration starts with no implicit target; put the `find` inside the
  body.
- `while_found` checks before each iteration whether the selector still
  matches something visible, and stops the first time it does not
  (`stopped_by: "condition"`, otherwise `"max_iterations"`). Prefer it over
  reading a counter on the page.

The budget is `2000 + max_iterations × (inner steps + delay_ms + 500 ms for a while_found probe) ≤ 60000`,
where a click costs 2500 ms with default settle or 500 ms with
`settle_ms: 0`:

| Body                                                      | Per iteration | Max iterations |
| --------------------------------------------------------- | ------------- | -------------- |
| 1 click, default settle                                   | 2 500 ms      | **23**         |
| 1 click, `settle_ms: 0`                                   | 500 ms        | **116**        |
| 1 click, `settle_ms: 0` + `while_found` + `delay_ms: 250` | 1 250 ms      | **46**         |

A long list takes several calls, each resuming while `while_found` matches,
or one [detached](#detached-flows) call.

### dry_run

`browser.flow({ …, dry_run: true })` validates and projects the flow without
dispatching any input, navigation or pause. Each repeat reports
`max_iterations`, `inner_steps`, `delay_ms`, `while_found` and `would_start`
(whether its condition matches now). The response carries `budget_ms` and
`requires_detach`. Only the boolean `true` opts in; any other value runs the
flow for real. A dry run is judged against the 30-minute detached ceiling, so
any flow that could run in either mode can be projected first. It does not
report how many elements match.

### When a step fails

A failing flow answers, as a normal result:

```js
{ ok: false, failed_step, step_kind, error, steps_completed,
  failure: { kind, class, expected, found?, iteration?, inner? },
  recovery_snapshot }
```

`error` is a short message that never quotes page text. `failure` says why,
in fields you can act on, built from what the step already saw (at most
2048 bytes, never stored):

- `kind` is the failed step's kind (inside a `repeat`, the inner step's, with
  `iteration` and `inner`, 0-based). `class` is its error class:
  `not-found`, `multiple-matches`, `expect-failed`, `timeout`, `dialog`,
  `retargeted`, `ref-stale`, `other`, and others.
- `expected` echoes the parameters you sent, never a type step's text.
- `found` depends on the failure:

| Failure                        | `found` carries                                                                                                                      | Snapshot by default |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| find `not-found`               | `count: 0`, up to 3 near misses as `candidates` (`selector`, `ref?`, `text`, `role?`), `note`                                        | no (yes if none)    |
| find `multiple-matches`        | `count`, up to 5 `candidates` (`selector`, `ref?`, `text`, `tag`), `more`                                                            | no                  |
| click / type / press not-found | `count: 0`                                                                                                                           | yes                 |
| a covered or retargeted click  | `note`: `blocker: <tag#id.class>` or `hit_element: ...`                                                                              | yes                 |
| a failed `expect`              | `unmet` (keys), `url` (when `url_changed`), `selector_state` (`absent` / `present-hidden` / `present`), `elapsed_ms`, `held_before?` | yes                 |
| `wait_for` timeout             | `elapsed_ms`                                                                                                                         | yes                 |
| a validation failure           | nothing: the page was never touched                                                                                                  | no                  |
| a JavaScript dialog            | nothing: see below                                                                                                                   | never               |

The `recovery_snapshot` is an interactive-only snapshot of the page as it
stands (at most 40 entries, 4096 bytes, strings cut at 200 characters).
`on_failure: "snapshot"` builds it on every failure but a dialog;
`on_failure: "none"` never builds it.

**A JavaScript dialog stops the flow.** When an `alert`, `confirm`, `prompt`
or `beforeunload` opens during a step, or is already open, the flow stops
there and runs no further step. The result carries
`dialog: { type, message }` (message cut to 120 characters), `class: 'dialog'`
and no recovery snapshot, because a paused page cannot be read. The dialog
stays open: answer it with `browser.dialog_respond`. The step that opened it
may already have taken effect, so do not repeat it blindly.

### Stopping and time-outs

- **A cancelled flow is a success.** Stopping a flow (the popup's Stop, or
  `browser.flow_cancel`) returns
  `{ ok: true, stopped_by: "cancelled", steps_completed, results }` with
  everything it did. A stopped `repeat` reports `iterations_completed`, and a
  half-done iteration is reported as `partial_iteration`.
- **A stop lands within one step.** The flag is checked before every step and
  iteration and on every `wait_for` poll. A step already dispatched finishes,
  and a `sleep` or a repeat's `delay_ms` runs to completion (up to 30 s)
  before the next check. Stopping a flow that already ended does nothing.
- **Running out of time returns partial state.** The runner gets a deadline
  shortly before the bridge time-out and returns
  `{ ok: true, stopped_by: "timeout", steps_completed, results }` at the next
  step boundary. Continue the remaining work, but do not relaunch
  irreversible steps that already ran. If the runner is stuck inside a step,
  the server cancels it and returns what it knows with
  `results_available: false`; `steps_completed` can then be one lower than
  what really ran, so check the page before re-running that step.

### Detached flows

`browser.flow({ steps, detach: true })` returns at once with
`{ flow_id, detached: true, started_at, steps, expires_at }` and keeps
running in the background. It is the only thing in browser-link that keeps
acting with no agent attached (see [security.md](security.md#detached-flows)).

| Aspect       | Foreground flow                           | `detach: true`                                                     |
| ------------ | ----------------------------------------- | ------------------------------------------------------------------ |
| Returns      | The full result                           | An acknowledgement with the `flow_id`                              |
| Time ceiling | 60 s worst-case budget, rejected up front | 30 min, still rejected up front if the computed budget exceeds it  |
| Concurrency  | Unlimited                                 | **One per tab**; a second is rejected naming the running `flow_id` |
| Results      | In the response                           | `browser.flow_status(flow_id).manifest`, once it ends              |
| Stop         | Popup, or `flow_cancel`                   | Same                                                               |

```
flow({ steps, dry_run: true })   → project it first
flow({ steps, detach: true })    → { flow_id, detached: true }
flow_status({ tab_id, flow_id }) → progress, then the manifest
flow_cancel({ tab_id, flow_id }) → stop it within one step
```

`flow_status` returns
`{ flow_id, tab_id, state, detached, started_at, ended_at?, steps, steps_completed, iterations_completed?, stopped_by?, error?, failed_step?, step_kind?, error_class?, manifest? }`,
where `state` is `running`, `completed`, `cancelled`, `failed`, `expired` or
`unknown`.

- **The manifest** is the `results` array a foreground flow returns, per step
  and per iteration. It appears once the flow ends. A manifest over 128 KB is
  dropped with `manifest_truncated: true` rather than shortened.
- **`expired`**: the flow reached its 30-minute ceiling.
- **`failed` / `worker-terminated`**: Chrome stopped the extension's service
  worker during the run. The flow is marked failed on the next worker start
  and never resumed, because resuming could repeat irreversible work. Its
  manifest is gone (`manifest_truncated: true`); work out what is left from
  the page before relaunching. If the launch record cannot be stored,
  `detach` fails and nothing runs.
- **`unknown`**: the bridge has no record of that id (a foreground flow that
  already returned, a detached run evicted after 10 newer ones, or an id from
  before a worker restart).
- **`tab_id` only routes the call**: any connected tab can answer for any
  `flow_id`.
- **One event per flow**: when a detached flow ends, one `flow-finished`
  entry lands in `browser.events`.
- **Poll at a human pace.** Each `flow_status` call is a full round trip.
- **Clocks.** A running flow, foreground or detached, holds the launching
  agent's tab claim, the extension's idle disconnect and the cdp-direct
  connection, each for at most the flow's own maximum duration; when the flow
  ends, each restarts from its last step.

Where a detached flow's state lives:

| State                   | Where                           | Lifetime                               |
| ----------------------- | ------------------------------- | -------------------------------------- |
| The running loop        | Extension service-worker memory | Until it ends, or the worker is killed |
| Launch + outcome record | `chrome.storage.session`        | The browser session                    |
| Action manifest         | Same record, up to 128 KB       | The browser session; last 10 runs      |
| Summary event           | Server event log                | The server process, last 200 events    |

The manifest holds resolved selectors and step results. It is never shown in
the popup, it is returned only to an agent, and it ends with the browser
session.

### read_list steps

A `read_list` step is `browser.read`'s structural mode inside a flow, with
the same parameters minus `tab_id`: click, then read the rows the click
showed, in one round trip. Its entry is `{ ok: true, read }`. All
`read_list` steps of one flow share 64 KB of reads; the read that crosses it
is cut at a whole row and marked. A flow with a `read_list` step cannot be
detached, a dry run projects it without reading, and a saved or recorded
flow cannot hold one.

### Saved flows

`browser.flow({ tab_id, name, values })` replays a flow saved in the map with
its placeholders filled. On inline `steps`, `values` fills placeholders and
`name` marks the run as a candidate `wrap_up` can save.

## Other behaviour

- **`browser.network`** takes `headers: false` to leave out request and
  response headers when status, URL and timing are enough.
- **`browser.screenshot`** scales long pages to `max_dimension` (default
  8000 px) and caps results at about 8 MB. An element larger than its iframe
  or scroll container is painted only as far as that container shows it.
- **Version skew.** Each extension tab in `browser.list_tabs` carries
  `extension_version`. When it is lower than the server's, the tab carries
  `extension_outdated: true` (reload the extension); when higher,
  `extension_newer: true` (restart the server). Either comes with
  `version_note`, naming what does not work until then. The popup shows the
  same skew.
- **Empty tab list.** When `browser.list_tabs` finds no tab it returns `[]`
  and a second text block `hint: ...` that says whether tabs never connected,
  dropped and are reconnecting, or were cleared by `browser.reset`, and
  whether to wait or press Connect.
