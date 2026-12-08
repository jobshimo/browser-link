# Contributing to browser-link

Bug reports and proposals are welcome as
[issues](https://github.com/jobshimo/browser-link/issues). Open an issue
before a pull request, so the change can be discussed first. Pull requests
are reviewed at the maintainer's discretion.

Everything in this repository is public, including comments, test data,
commit messages and pull request text. Read [AGENTS.md](AGENTS.md) before you
write anything: it lists what must never be committed and what to use
instead, for people and coding agents alike.

## Contents

- [Repository layout](#repository-layout)
- [Development setup](#development-setup)
- [Scripts](#scripts)
- [Tests](#tests)
- [End-to-end and differential checks](#end-to-end-and-differential-checks)
- [Releases](#releases)

## Repository layout

```
browser-link/
├── .github/workflows/   # CI, CodeQL, version gate, Dependabot version bump
├── packages/
│   ├── core/            # shared logic (actions, flows, policies), bundled into the server
│   ├── e2e/             # end-to-end suite and differential runner
│   ├── extension/       # Manifest V3 Chrome extension, bundled into the npm package
│   ├── server/          # MCP server and CLI, published as @jobshimo/browser-link
│   └── shared/          # workspace-internal shared code
├── scripts/             # content guard, version gate, release, e2e diff, core sync
├── docs/                # user documentation
├── AGENTS.md            # content rules for this public repository
└── README.md
```

The published package cannot depend on the private workspace packages, so
the server compiles a committed copy of `core` and `shared` under
`packages/server/src/generated/`. `node scripts/sync-core.mjs` writes it (the
server's build runs it), and the server's tests fail when the copy is out of
date (`--check`). Never edit the generated files by hand.

## Development setup

Requires Node.js 22.22.2 or later and pnpm. The pnpm version is pinned in
`package.json` (`packageManager`); `corepack` picks it up.

```bash
git clone https://github.com/jobshimo/browser-link.git
cd browser-link
corepack enable
pnpm install
pnpm run build
```

`pnpm run dev` binds the same port (`127.0.0.1:17529`) as the server your MCP
client starts, and two processes cannot hold it at once. Close the client (or
run `browser-link stop`) before `pnpm run dev`, and reopen it when you are
done. `pnpm run build` does not touch the port.

## Scripts

| Script                     | What it does                                             |
| -------------------------- | -------------------------------------------------------- |
| `pnpm run build`           | Build every package                                      |
| `pnpm run build:server`    | Build only the server (`packages/server/dist/`)          |
| `pnpm run build:extension` | Build only the extension (`packages/extension/dist/`)    |
| `pnpm run dev`             | Run the server in watch mode                             |
| `pnpm run try`             | Run the console from source                              |
| `pnpm run typecheck`       | Type-check every package                                 |
| `pnpm run lint`            | Run ESLint                                               |
| `pnpm run format:check`    | Check formatting with Prettier (`format` to fix)         |
| `pnpm run test`            | Run every package's tests and the script tests           |
| `pnpm run test:e2e`        | Run the end-to-end suite (needs a built tree and Chrome) |
| `pnpm run guard`           | Run the content guard (see [AGENTS.md](AGENTS.md))       |
| `pnpm run inspect`         | Open the MCP Inspector on the local server               |
| `pnpm run generate:icons`  | Regenerate the extension icons                           |
| `pnpm run clean`           | Remove every `dist/` folder                              |

Before you push, run `pnpm run format:check`, `pnpm run lint`,
`pnpm run typecheck`, `pnpm run test` and `pnpm run guard`.

## Tests

Each package has its own Vitest suite: the server's runs under Node, the
extension's under `jsdom` (the popup, the service worker and the in-page code
are tested by evaluating the exact scripts that ship). Scope to one package
with `pnpm --filter @jobshimo/browser-link run test` or
`pnpm --filter @browser-link/extension run test`.

Some figures in the documentation are pinned by tests: the tool counts in
both READMEs are compared with the tool catalogue, so adding or removing a
tool means updating them in the same change.

## End-to-end and differential checks

**Every tool has an end-to-end case.** Each tool in the server's catalogue has
a case in the e2e suite, or an exemption with its reason. `pnpm run test`
fails when a new tool has neither, so add the case with the tool. The e2e run
fails when a mapped tool was not called under its case name.

**Chrome versions.** The minimum is Chrome 118 (the extension's manifest
declares it). CI runs the e2e suite on Linux against Chrome for Testing 118,
which blocks the npm publish, and against the runner's stable Chrome, which
reports without blocking. The same run also covers the cdp-direct transport
with a second headless Chrome.

**The differential check** guards refactors. It builds the pull request's
merge base and the pull request, records every tool call of the e2e suite
with both builds, normalises ids, timings, paths, ports and image payloads,
and requires the two records to be equal. It runs on pull requests that touch
the extension, `packages/core`, the server's CDP or protocol code, or the
extension build, and always adds a self-diff (two runs of the same build), so
a value that changes between runs fails. Recorded arguments are compared as
sent, so a changed default is a difference. Locally: `pnpm run build`, then
`node scripts/e2e-diff.mjs origin/main` (or `--self-diff-only`).

**A pull request that changes behaviour** follows its own flow:

1. Keep it apart from refactors: one pull request for the behaviour change.
2. Add the `behavior-change` label. The check re-runs when the label changes.
3. Add a line starting `Expected difference:` to the description, naming the
   tool, the field, and the old and new values. A labelled pull request
   without it fails, and so does one whose title starts with `refactor:` or
   `refactor(core)`: a refactor never carries the label.
4. If the e2e sees the change, add a line such as
   `Expected labels: browser.canvas_screenshot.cdp, browser.drag.cdp` listing
   every call label that differs (letters, digits, `.`, `_`, `-`). An entry of
   three or more dot-separated parts also covers the labels under it. Any
   differing label outside the list fails the check. Cases the pull request
   adds for the new behaviour are recorded on the base build without being
   asserted.
5. The description is read when the check runs: to change the list, push or
   toggle the label; editing the description alone re-runs nothing.

Without the label, any difference fails the check.

## Releases

Every merge into `main` is a release. Every pull request must bump the
version, and all versioned files (root, server and extension
`package.json`, the extension's `manifest.json`, shared) must carry the same
number; the `Version Gate` check blocks a pull request that does not.

The maintainer prepares a release with `pnpm run release -- <patch|minor|major|x.y.z>`,
which bumps every version, updates the lockfile, writes the changelog entry
from conventional commits and opens a release pull request. On merge, CI tags
the version, creates the GitHub release and publishes the package to npm
through trusted publishing, with no stored token.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org).
