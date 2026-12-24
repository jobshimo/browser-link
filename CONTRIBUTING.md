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

- [Branches and pull requests](#branches-and-pull-requests)
- [Repository layout](#repository-layout)
- [Development setup](#development-setup)
- [Scripts](#scripts)
- [Tests](#tests)
- [End-to-end and differential checks](#end-to-end-and-differential-checks)
- [Releases](#releases)

## Branches and pull requests

| Branch    | Role                                       | Accepts pull requests from        |
| --------- | ------------------------------------------ | --------------------------------- |
| `staging` | integration, the default branch; all work  | any branch or fork                |
| `beta`    | pre-release, experimental                  | `staging` of this repository only |
| `main`    | published; every merge is a stable release | `beta` of this repository only    |

- Urgent fixes take the same path: `staging`, then `beta`, then `main`.
- Promotions are merged with a merge commit, never squash or rebase, so what
  reaches `main` is what was on `beta`.
- Publishing (tag, GitHub Release, npm) happens only on `main`. A beta is
  experimental; users of the stable release are not affected by it.
- Nobody pushes to `staging`, `beta` or `main` directly; none of them is
  force pushed, deleted or recreated.

To contribute:

1. Fork the repository and create a branch from `staging`.
2. Open the pull request against `staging` (the default base). Do not bump the
   version and do not edit the changelog: that happens once per release.
3. The checks are the CI matrix (`ubuntu-latest` and `windows-latest` on
   Node 22, Ubuntu on Node 24 and 26), the two e2e legs, the e2e
   differential and CodeQL.

A pull request opened against `beta` or `main` fails the `Promotion source`
check, which names the branch to target. Retarget it: press **Edit** next to
the title, change the base branch, and save. Closing keywords such as
`Fixes #12` close the issue when the pull request is merged into `staging`,
before the fix is released.

### Actions policy for the `Promotion source` check

The `Promotion source` workflow runs on `pull_request_target`, so that the
definition that runs comes from the default branch and not from the pull
request (the reasons are in the header of
`.github/workflows/promotion-source.yml`). GitHub blocks
`pull_request_target` by default in public repositories unless an Actions
policy allows it, so without a policy the check does not run. `beta` and
`main` require that check in branch protection, so no promotion could merge.

The allowance is a repository setting, not a file in the tree: an Actions
policy named "Allow pull_request_target for the promotion source check only"
(enforcement `active`) that applies only to the workflow path
`.github/workflows/promotion-source.yml` and allows only the
`pull_request_target` event. To check it, run
`gh api repos/<owner>/<repo>/actions/policies`. To recreate it, open
Settings, then Actions, then Policies, or run:

```sh
gh api -X POST repos/<owner>/<repo>/actions/policies --input - <<'EOF'
{
  "name": "Allow pull_request_target for the promotion source check only",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/promotion-source.yml"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": { "allowed_events": ["pull_request_target"] }
    }
  ]
}
EOF
```

## Repository layout

```
browser-link/
├── .github/workflows/   # CI, CodeQL, version gate, source check
├── packages/
│   ├── core/            # shared logic (actions, flows, policies), bundled into the server
│   ├── e2e/             # end-to-end suite and differential runner
│   ├── extension/       # Manifest V3 Chrome extension, bundled into the npm package
│   ├── server/          # MCP server and CLI, published as @jobshimo/browser-link
│   └── shared/          # workspace-internal shared code
├── scripts/             # content guard, version gate, source check, release, e2e diff, core sync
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
`node scripts/e2e-diff.mjs origin/staging` (or `--self-diff-only`).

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

A release is one version bump and one changelog section, made in `staging`
before the promotion to `beta`, so the beta and the stable release carry the
same version. Other pull requests do not bump the version. The steps, in
order, each promotion merged with a **merge commit**:

1. **Prepare.** On an up-to-date `staging`, run
   `pnpm run release -- <patch|minor|major|x.y.z>`. It bumps every versioned
   file (root, server and extension `package.json`, the extension's
   `manifest.json`, shared), updates the lockfile, writes the changelog section
   from conventional commits and opens a pull request to `staging`. Merging
   it publishes nothing.
2. **Beta.** Open a pull request from `staging` to `beta` and merge it.
3. **Stable.** Open a pull request from `beta` to `main` and merge it. Its
   `Version Gate` check requires the versions to be aligned and greater than
   `main`'s, and a `## [x.y.z](<compare-url>) (YYYY-MM-DD)` changelog section
   with content. The merge runs CI on `main`; its `release` job tags the
   version, creates the GitHub release and publishes the package to npm
   through trusted publishing, with no stored token.
4. **Sync.** Open a pull request from `main` to `staging` and merge it, so
   `staging` contains the release merge commit; the next promotion carries it
   to `beta`. With "require branches to be up to date" set on `main`, the
   next stable release cannot be merged until that has happened.

The e2e differential compares each promotion with its target, so one that
carries behaviour changes needs the `behavior-change` label and the
`Expected difference:` and `Expected labels:` lines covering them.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org).
