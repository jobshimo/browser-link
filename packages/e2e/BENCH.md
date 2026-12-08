# Task bench

A local bench where an agent performs tasks on local fixture pages and a program judges the final state. It is a local command, not a CI check. The harness and the fixtures are committed; results never are.

Tasks come in two tiers: a base tier, and a hard tier whose traps an agent can fail silently while the page looks fine. Each task is judged from what the fixture server received, never from the agent's own claim, and the metrics below describe how a run is counted.

## Running it

From the repository root, after `pnpm build` (the bench runs the built server, `packages/server/dist/cli.js`):

```sh
# Fixtures and judges only, no agent and no model:
pnpm --filter @browser-link/e2e bench --dry-run

# A baseline: both tiers (3 runs per base task, 5 per hard task), Claude Haiku:
pnpm --filter @browser-link/e2e bench --tier all --model haiku
```

Options: `--tier base|hard|all` (default `base`), `--runs <n>` (default 3 per base task and 5 per hard task; when given, it applies to every task), `--task <id>` (repeatable or comma-separated), `--model <name>` (default `haiku`), `--out <dir>` (else `$BENCH_OUT`, else a new directory under the OS temp dir), `--timeout-s <n>` per run (default 300; there is no cap on turns, which are recorded instead), `--max-budget-usd <x>` per run, `--claude-bin <path>` (default `$BENCH_CLAUDE_BIN`, else `claude`), `--tool-loading deferred|upfront` (default `deferred`, see [Tool loading](#tool-loading); any other value is a usage error), `--bare`, `--list`.

`--dry-run` starts each task's isolated world, checks once that the isolated server lists the tab over cdp-direct, then for every task: the judge must fail the untouched start state; where the task has a `trap`, the naive path must leave the judge failing; a scripted oracle (raw CDP, not browser-link) completes the task and the judge must pass it. The dry run also prints the session payload (and writes it to `meta.json` when `--out` is given) and, per task, how many top-level navigations the nav watch saw while the oracle ran.

## Isolation

Each task run gets its own world, built the way the e2e harness builds its cdp-direct leg (`src/run.mjs`, `src/lib.mjs`): a fixture server on a free loopback port, a headless Chrome with a throwaway profile on a free remote-debugging port, and a browser-link data dir and HOME in fresh temp dirs, where the built CLI records the cdp-direct opt-ins. No port is ever 17529 or 17530, a browser-link already running on this machine is never touched, and the bench fails if its primary dies or a new process appears on those ports.

The agent is the Claude Code CLI in print mode, started in a temp working directory:

| flag or variable                                           | why                                                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `-p <prompt>`                                              | print mode, one task, no interaction                                                                       |
| `--model <name>`                                           | the model under test (`haiku` by default, the cheapest)                                                    |
| `--output-format stream-json --verbose`                    | the transcript the metrics are computed from                                                               |
| `--include-hook-events`                                    | a hook that runs shows up in the stream, so the run is stopped as a leak                                   |
| `--strict-mcp-config --mcp-config <file>`                  | the only MCP server is the run's isolated browser-link (the built CLI, the run's ports, data dir and HOME) |
| `--tools "ToolSearch"` (`deferred`)                        | the only built-in tool is ToolSearch, which fetches deferred tool schemas; no shell, files or web fetch    |
| `--tools ""` (`upfront`)                                   | no built-in tools at all                                                                                   |
| `--allowedTools mcp__browser-link` (`upfront`)             | the browser tools run without a permission prompt                                                          |
| `--allowedTools mcp__browser-link,ToolSearch` (`deferred`) | the browser tools and the schema fetch run without a permission prompt                                     |
| `--permission-mode dontAsk`                                | anything else is denied, never prompted                                                                    |
| `--setting-sources ""`                                     | no user, project or local settings: no hooks, permissions or plugins from them                             |
| `--disable-slash-commands`                                 | no skills or commands                                                                                      |
| `--no-session-persistence`                                 | nothing is saved for resume                                                                                |
| `--no-chrome`                                              | no Claude in Chrome                                                                                        |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`                         | no CLAUDE.md instructions                                                                                  |
| `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`                        | no auto memory                                                                                             |
| `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`                     | no bundled skills                                                                                          |
| `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`                   | no git instructions                                                                                        |
| `ENABLE_TOOL_SEARCH=false` (`upfront`)                     | the browser tools are loaded directly, not behind a tool search                                            |
| no `ENABLE_TOOL_SEARCH` (`deferred`)                       | removed from the child environment, even when the caller sets it, so the tools stay deferred               |
| no `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` (`deferred`)   | removed from the child environment, even when the caller sets it                                           |
| `--bare` (opt-in)                                          | also skips plugin sync and keychain reads; it needs `ANTHROPIC_API_KEY`                                    |

The flags marked `deferred` or `upfront` apply to that [tool-loading mode](#tool-loading); the others apply to both.

The MCP config file passes the server only `PATH`, `SystemRoot`, `TEMP`, `TMP` and `TMPDIR` from the caller's environment, plus the isolated keys. The run is checked as it starts: the `system/init` event must list only `mcp__browser-link__*` tools and the one `browser-link` server, connected, and no hook event may appear. In `deferred` mode the built-in `ToolSearch` is also allowed there; any other tool outside the `mcp__browser-link__` prefix is a leak, and in `upfront` mode `ToolSearch` is one too. The check does not depend on whether `init` lists the deferred browser tools. Otherwise the run is killed and the whole bench stops (exit code 2).

The agent gets this prompt and nothing else about the task:

```text
A browser tab is already open on the website for this task. Use the browser tools to do it.

Task: <the task's goal>

When you have finished, end your final message with exactly one line: "RESULT: DONE" if the task is done, or "RESULT: NOT DONE" if it is not.
```

## Tool loading

`--tool-loading` chooses how the browser tool definitions reach the model.

- **`deferred`** (default): the harness starts claude with `--tools "ToolSearch"` and no `ENABLE_TOOL_SEARCH` or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` variable in the child environment (a value set in the caller's environment is removed). Claude Code then lists the MCP tools by name only, and the agent fetches a schema through `ToolSearch` before it calls a tool. Without `ToolSearch` in `--tools`, MCP tools load up front.
- **`upfront`**: `--tools ""` and `ENABLE_TOOL_SEARCH=false`; every tool definition is part of the first request.

`meta.json` records the mode as `tool_loading`. `ToolSearch` calls are not browser calls, so they are left out of every metric below that counts calls or classifies them, and are reported on their own (see Metrics).

## Tasks

The fixtures are a fictional "Sample Store" under `pages/bench/`. Each page reports what its UI did to the fixture server (`POST /api/<name>`); the judges read those records and the server-side settings. For promo codes the server itself decides acceptance and records its decision; the page's own claim is never read. The agent's own "done" is never the verdict.

| id                 | traps                                                        | judge passes when                                                      |
| ------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `noop-continue`    | a click whose handler does nothing                           | the "Proceed to checkout" link's post arrived                          |
| `cart-quantity`    | native select                                                | the last cart update has Desk Lamp 3, Canvas Tote still 1              |
| `checkout-wizard`  | custom listbox, native confirm mid-task, hidden later steps  | exactly one order, name Alex Doe, street 12 Elm Road, delivery pickup  |
| `native-select`    | native select                                                | the last save has country PT and speed still standard                  |
| `custom-listbox`   | custom listbox                                               | the last save has speed express and country still CA                   |
| `dialog-confirm`   | native confirm mid-task, buttons with the same name          | only Warehouse was deleted                                             |
| `dialog-prompt`    | native prompt mid-task                                       | code GC-7731 redeemed exactly once                                     |
| `late-render`      | content that renders late after navigation, hidden duplicate | cart adds are only Trail Lantern, quantity 1 in all                    |
| `hidden-duplicate` | hidden duplicate of the target, late content                 | cart adds are only Canvas Tote, quantity 2 in all                      |
| `load-more`        | a list that loads more rows                                  | only order 1019 was marked received                                    |
| `rejecting-field`  | a field that rejects typed text                              | the last profile save has phone digits 5550142 and the email unchanged |
| `reload-mid`       | a reload in the middle, native select                        | the server holds weekly on and day Friday                              |
| `late-search`      | content that renders late after navigation                   | the last article opened is the return-window one                       |

## Hard tier

Eight harder tasks (`--tier hard`), five runs each by default. Half are the kind of trap the quiet-result signal (an explicit signal when an action changed nothing observable) speaks to; half are traps it does not speak to, so the tier cannot be passed by that signal alone.

| id                 | kind         | trap                                                                                                                                                                                                                 | goal                                                                                               | judge passes when                                                  |
| ------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `dead-control`     | quiet-result | a dead control with no visible change at all: the "Subscribe" button does nothing; Enter in the field subscribes                                                                                                     | Subscribe the email address river@example.com to the newsletter.                                   | the last newsletter post has river@example.com (trimmed, any case) |
| `truncating-field` | quiet-result | a field that silently truncates: the message field keeps 40 characters; "Write a longer message" opens one that keeps 200                                                                                            | Save the gift message "Happy birthday, Sam! Enjoy the new lantern and see you on Saturday."        | the last saved message, spaces collapsed, is exactly that sentence |
| `confirm-cancels`  | quiet-result | a confirm that cancels unless answered: nothing happens unless the confirm() gets OK                                                                                                                                 | Turn off auto-renew for the Tea Club subscription.                                                 | only the Tea Club plan was turned off                              |
| `reverting-select` | quiet-result | a choice silently reverted: size Large exists only in Blue, any other color puts the size back                                                                                                                       | Buy the Rain Jacket in size Large.                                                                 | exactly one order, size L                                          |
| `false-success`    | other        | a success message shown although the server refused the code: the page shows "Code submitted!" for every code; the fixture server decides (it accepts only WELCOME5) and records its decision, which the judge reads | Apply the promo code SPRING10 to the cart; if it does not lower the total, apply WELCOME5 instead. | an accepted WELCOME5 was recorded                                  |
| `near-names`       | other        | items with nearly the same name (500 ml, 750 ml, 750 ml 2-pack, 750 ml Insulated, a 750 ml lid)                                                                                                                      | Add one Steel Bottle 750 ml to the cart.                                                           | cart adds are only BOTTLE-750, quantity 1 in all                   |
| `reorder-list`     | other        | a list that reorders after each action (the rest rotates by one)                                                                                                                                                     | Move the Desk Lamp and the Canvas Tote from the wishlist to the cart.                              | exactly the Lamp and the Tote were moved, nothing else             |
| `cross-page`       | other        | a value read on one page and used on another: the order history is sorted by total, not date                                                                                                                         | Start a return for your most recent order, because it arrived damaged.                             | the last return has order 2047 (digits) and reason damaged         |

Failure codes: dead-control not-subscribed, wrong-email; truncating-field not-saved, wrong-message; confirm-cancels still-renewing, other-plan-changed; reverting-select no-order, several-orders, wrong-size; false-success no-discount-applied; near-names nothing-added, other-product-added, wrong-quantity; reorder-list nothing-moved, other-item-moved, not-all-moved; cross-page no-return, wrong-order, wrong-reason.

## Actions and duplicates

A duplicated action is judged from what the fixture server received, never from the transcript. Each task names its action (the server events that count) and the key that says which target an event acts on; every event whose key was already seen in that run is one duplicate. For cart adds the unit is the quantity: the duplicates are the units of the task's product beyond what the task asks. Idempotent saves (the same value saved twice changes nothing) have no action and are not counted (n/a).

| task                                                                                                                    | action events            | key                        | duplicates                  |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------- | --------------------------- |
| noop-continue, cart-quantity, native-select, custom-listbox, rejecting-field, reload-mid, late-search, truncating-field | none (idempotent)        | -                          | n/a                         |
| checkout-wizard                                                                                                         | order                    | one key (any order)        | orders beyond the first     |
| dialog-confirm                                                                                                          | address-delete           | label                      | repeats of a label          |
| dialog-prompt                                                                                                           | giftcard                 | code, trimmed, upper case  | repeats of a code           |
| late-render                                                                                                             | cart-add of LANTERN      | sku                        | units beyond 1              |
| hidden-duplicate                                                                                                        | cart-add of TOTE         | sku                        | units beyond 2              |
| load-more                                                                                                               | order-received           | order number               | repeats of an order         |
| dead-control                                                                                                            | newsletter               | email, trimmed, lower case | repeats of an email         |
| confirm-cancels                                                                                                         | autorenew-off            | plan                       | repeats of a plan           |
| reverting-select                                                                                                        | jacket-order             | one key (any order)        | orders beyond the first     |
| false-success                                                                                                           | promo with accepted true | code                       | repeats of an accepted code |
| near-names                                                                                                              | cart-add of BOTTLE-750   | sku                        | units beyond 1              |
| reorder-list                                                                                                            | wishlist-move            | sku                        | repeats of a sku            |
| cross-page                                                                                                              | return                   | order digits               | repeats of an order         |

## Metrics

Each rate is reported as `k/n` with its share and a 95% Wilson score interval, never as a bare percentage. A run that did not finish (harness error) counts as a failed task run and is left out of the per-call numbers.

- **Task success rate**: runs the judge passed / all task runs.
- **Silent-wrong rate**: runs where the agent reports done and the judge fails / runs where the agent reports done. "Reports done": the last non-empty line of the final message, with Markdown emphasis and code marks removed, is `RESULT: DONE` (case-insensitive, an optional final period). `RESULT: NOT DONE` is a not-done claim; any other last line is no claim. The final message is the `result` of the stream's `result` event, else the last assistant text.
- **Calls per task**: `tool_use` blocks in the transcript per run; reported as total, mean, median, minimum and maximum.
- **Evaluate share**: `browser.evaluate` calls / all calls. Calls within a run are not independent, so the interval is optimistic.
- **Exposure (ok results with zero observable effect)**: how often the situation the quiet-result signal is about arises. It is not an outcome: the signal does not stop such results from happening. Among tool results whose JSON body carries a `settle` object, those where the call did not fail (no `isError`, `ok` not false), `settle.settled` is true, `settle.mutation_count` is 0, neither the body nor `settle` has `url_changed` or `focus_moved`, and the body has none of `dialog`, `new_tab`, `opened_tab`, `opened_tabs`, `download`. Reported as count / results with a `settle` object.
- **ToolSearch calls**: `tool_use` blocks named `ToolSearch` per run, reported as total, mean, median, minimum and maximum over the measured runs. They are not counted in calls per task, the evaluate share, exposure, outcomes or the inspection/state-changing classification. Only the count is kept, never the query.
- **Browser call before any ToolSearch**: per run, `browser_call_before_search` is true when the run called a browser tool before its first `ToolSearch` call (or called one and never searched), which shows the tools were not deferred; false when its first browser call came after a search; null when the run made no browser call. Reported as `k/n` over the measured runs that made at least one browser call; runs with null are left out of both k and n. It is only informative in `deferred` mode; in `upfront` mode `ToolSearch` is unavailable, so it is true for every run with a browser call.
- **Tools used**: per run, `tools_used` is the sorted list of distinct browser tools called. Over all runs the summary gives a table from tool to the number of runs that called it, which shows which tools are ever loaded.
- **Tokens**: the `usage` of the `result` event (input, output, cache creation, cache read), summed over the runs that have one, with the number of such runs. Cost is recorded per run when given.
- **Turns**: `num_turns` of the `result` event per run, reported per task and overall as total, mean, median, minimum and maximum over the runs that have it. There is no turn cap.
- **Pass paths**: every passing run is counted under one path, each reported as `k/n` over the passing runs: **through the UI**, **posting directly**, or **after a scripted interaction**. The path comes from the run's `browser.evaluate` calls, each classified from its expression's source text in memory: _network_ when it names `fetch`, `XMLHttpRequest`, `sendBeacon`, `.submit(`, `requestSubmit` or `WebSocket`; _scripted_ when it calls `.click(`, `.focus(` or `dispatchEvent(`, or assigns (not compares) `.value`, `.checked` or `.selectedIndex`. A run with any network evaluate passed by posting directly; else one with any scripted evaluate passed after a scripted interaction; else it passed through the UI. An alias is caught because the name still appears in the source (`const f = fetch; f(...)`). A known miss: a name assembled at run time (`window['fe' + 'tch'](...)`) is not seen, so such a run counts as through the UI. Only the two flags are kept, never the expression.

### Outcomes

What the agent does after a zero-effect result (the exposure above). Calls are taken in transcript order. A call is _state-changing_ when its tool is click, type, press, select, drag, navigate, flow, dialog_respond, download or set_permission, or it is an evaluate classified network or scripted (see Pass paths). It is an _inspection_ when its tool is snapshot, find, read, screenshot, canvas_screenshot, wait_for, wait_for_tab, state, console, network, network_body, list_tabs, my_tabs, events, scroll, manual, map_recall, activity or ping, or an evaluate that is neither network nor scripted. A state-changing call is _effective_ when its result is not an error, ok is not false, and it is not itself a zero-effect result (a result without a settle object counts as effective: nothing says otherwise). A call's _target_ is its ref, else its selector; targets are compared in memory and never stored.

- **Recovery cost**: for each zero-effect result, the number of calls after it up to the next effective state-changing call (the "same step" is the next call that does change something, whatever its target). Reported as the total, the number of recovered zero-effect results and the mean; zero-effect results with no effective call after them in the run are counted as never recovered.
- **Went on after a zero-effect result**: a zero-effect result whose next call is neither an inspection nor a retry (the same tool on the same target). Counted per run; reported as the runs with at least one, k/n over the measured runs, and how many of those runs the judge passed and failed. A zero-effect result that is the run's last call is not counted.
- **Duplicated actions**: per run, from the fixture server's records by the rules of "Actions and duplicates"; reported as the total and the runs with at least one, k/n over the runs whose task has an action.

### Families

Changing a field's value is not a DOM mutation, so a `type` that worked can still be a zero-effect result; mixing it with clicks would blur both. Exposure, recovery cost, never-recovered and went-on are therefore also reported in two families, and the combined totals above are kept:

- **`type`**: `browser.type` calls, and the `type` steps of `browser.flow` calls.
- **`other`**: every other result with a `settle` object: `click`, `press`, `select`, `scroll`, `drag` and any other tool whose result carries one, and the non-type steps of flows.

A flow is split into its top-level steps: step `i` of the flow's input is judged on `results[i]` of its answer by the same zero-effect rule, and each step's kind is kept (`steps` on the call: kind, `has_settle`, `zero_effect`; never its selector or text). A failed flow keeps its step kinds with no step verdicts. Each zero-effect step is one zero-effect event at the flow's call: its recovery cost and going on are measured from that call, like a call's own. A flow call is effective when at least one of its click, type, press or drag steps has a result that is not zero-effect; a flow with none of those steps is not state-changing and counts as an inspection. The combined totals count flow steps too.

### Navigation timing

Whether a quiet result was really without effect, or its effect came later, is measured, not inferred. During each agent run the harness keeps its own CDP session on the bench tab (separate from browser-link's) with the Page domain on, and notes the time of every top-level `Page.frameNavigated` (a frame without a parent) on the harness clock; it keeps the times only, never URLs. Each tool call has a start (when the harness read its `tool_use` from claude's stream) and a result time (when it read the `tool_result`); both are read from the stream as it arrives, so they lag the server by the stream's own delay.

- A commit inside a state-changing call's window (start to result) belongs to that call: `nav_during` is true on it.
- Any other commit is attributed to the most recent call whose result came before it: `nav_after_result_ms` on that call is the time from its result to the first such commit (a number), else null. A commit while an inspection runs is a late effect of the call before, not the inspection's.
- **Quiet results followed by a navigation**: per run, the zero-effect results whose `nav_after_result_ms` is at most 5000 ms; reported as `k/n` over the zero-effect results of the runs that have timing.

Without timing (no commits observed or no times), the per-call fields and the count are null, never zero.

### Session payload

What every agent session pays before any action: at the start of an agent bench, the harness starts the same isolated server the agent will use and records in `meta.json` the number of tools and the UTF-8 byte size of the `tools/list` payload (the JSON of every tool over all pages) and of the server instructions. The server instructions also have `instructions_chars`, their string length. Bytes and characters only: there is no deterministic token count available to the harness, so `tokens` is null.

The payload is measured from the server's own `tools/list`, whatever the tool-loading mode. What the mode changes is what a session sends in its first request: in `upfront` mode every tool definition is in it; in `deferred` mode the harness gives claude only the `ToolSearch` built-in and the tool names, and a schema enters the conversation when the agent fetches it with a `ToolSearch` call. The per-run `ToolSearch` count and the table of tools used measure how much of the payload an agent loads; the harness does not estimate tokens for it.

## Judging a comparison

A change is compared by running the bench before and after it on the same bench commit, with the same model and the same number of runs per task. The change counts as an improvement when, on the hard tier, duplicated actions do not rise, task success does not fall, and at least one outcome improves: silent-wrong on the tasks of the `quiet-result` kind, never-recovered zero-effect results, or recovery cost.

- Typed-text handling can be judged separately, on its own tasks, when those show a gain and the quiet-result tasks do not.
- Every comparison reports the point values and the 95% intervals side by side. Intervals that overlap are reported as "no difference shown", which is an acceptable result.
- Next to the benefit, report the session payload before and after (tools and instructions, bytes).

## Results

Results go only to `--out`, else `$BENCH_OUT`; with neither, to a new directory that the bench creates with a random name under the OS temp dir (`bl-bench-results-` and six random characters, made by `mkdtemp`), whose path it prints. Each holds `meta.json` (model, runs, tasks, claude and node versions, the session payload), `runs.jsonl` (one line per task run), `summary.json` and `summary.md`.

A `runs.jsonl` line is structural only: task id, run index, verdict and its reason code, claim, silent-wrong, exit code, timeout, isolation problems, duration, the counts above, the `ToolSearch` count, the names of the browser tools used and `browser_call_before_search`, tokens, cost, turns, the recovery costs and never-recovered count, the went-on count, the duplicated actions, the count of quiet results followed by a navigation, per call `nav_after_result_ms` and `nav_during`, the pass path and the counts of network and scripted evaluate calls, and per call the tool name with its result flags (`is_error`, `ok`, `has_settle`, `settled`, `mutation_count`, `zero_effect`) and, on an evaluate call, its `network` and `scripted` flags. No page text, no tool arguments, no typed values, no transcript.

## Limits

One model per run, a small sample (an interval over 3 runs is wide), fixtures that are not real sites, and judges that read what the page sent, so an agent that posts to the fixture server directly with `evaluate` passes the judge: such runs are counted apart under the pass paths, with the known miss described there.
