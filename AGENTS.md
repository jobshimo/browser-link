# Contributing rules (people and coding agents)

This repository is public. Everything committed here, including comments,
test data, commit messages and pull request text, is readable by anyone.

Rules in short:

- Content: [never commit private data](#never-commit), [use neutral examples](#use-instead); [the content guard](#content-guard) is only a floor.
- Audit: [after every piece of work, before every push](#privacy-audit-after-every-piece-of-work-before-every-push), an independent auditor must pass on it.
- Branches: [work goes to `staging`, never to `beta` or `main`](#branches).

## Never commit

- Private or work-related data of any contributor.
- Real app, site, customer, person or device names.
- Real hostnames or IP addresses, home directory paths, tokens, credentials.
- Data captured from real pages, logs, screenshots, experiment or lab output,
  session notes.
- References to who decided something, or to internal planning labels.

## Use instead

- `example.com` and `*.test` hosts; addresses from 192.0.2.0/24,
  198.51.100.0/24 or 203.0.113.0/24; 127.0.0.1 for loopback.
- Invented, neutral names and a placeholder such as `<user>` in paths.
- Comments that say what the code does and why.

## Content guard

`node scripts/content-guard.mjs` (also `pnpm run guard`) checks every tracked
file for private IP addresses, home paths, e-mail addresses outside reserved
example domains, process notes, capture and database files (.har, .sqlite, .db) and
lab-output paths. It runs in CI and fails the build on any finding; run it
before you push. `--json` prints the findings as JSON.

A line containing `content-guard: allow <rule-id>` (in any comment syntax) is
not reported for that rule. Use it only where a test genuinely needs the
literal, such as input that exercises URL parsing.

The check is a floor, not the rule: a pass does not make the content safe. The
author is responsible for everything they commit.

## Privacy audit: after every piece of work, before every push

1. A piece of work is not finished, and must not be reported as done, until the
   independent privacy auditor has passed on its commits.
2. Nothing is pushed and no pull request is opened without that pass on the
   exact tree being pushed. A new commit needs a new audit.
3. The author never audits their own change and never records the receipt.
4. To run it: in Claude Code, use the `privacy-auditor` agent; in any other
   tool, start a fresh, separate agent session with
   `.claude/agents/privacy-auditor.md` as its instructions. On a pass it records
   a receipt for the committed tree (`scripts/privacy-audit.mjs`).
5. In Claude Code, two hooks in `.claude/settings.json` enforce it: the stop
   hook asks for the audit when the work ends with unaudited commits, and the
   push guard blocks a `git push` for a tree without a receipt.
6. The audit is local, before publishing. CI is not where personal data gets
   caught: by then it is already public.

## Branches

All work is branched from `staging` (the default branch) and goes back to it
in a pull request with base `staging`, with no version bump and no changelog
edit. `beta` only accepts the promotion from `staging`, and `main` only the
promotion from `beta`; any other pull request to them fails the
`Promotion source` check. Never push to `staging`, `beta` or `main`
directly. The release steps are in [CONTRIBUTING.md](CONTRIBUTING.md#releases).
