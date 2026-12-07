# Contributing rules (people and coding agents)

This repository is public. Everything committed here, including comments,
test data, commit messages and pull request text, is readable by anyone.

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
