# Changelog

## [1.4.83](https://github.com/jobshimo/browser-link/compare/v1.4.82...v1.4.83) (2026-12-15)

### Fixes

- Multi-agent mode works again on Linux with Node 24 and Node 26: the second and later sessions were refused, because those versions show up there as `MainThread` and `node-MainThread` instead of `node`.
- `browser-link stop` and the take-over of an older server recognise a browser-link server again in the same case.

## [1.4.82](https://github.com/jobshimo/browser-link/compare/v1.4.81...v1.4.82) (2026-12-08)

### Fixes

- The server's log lines escape control characters in values received from the extension, so such a value can no longer add or alter a log line.

## [1.4.81](https://github.com/jobshimo/browser-link/compare/v1.4.80...v1.4.81) (2026-12-08)

### Dependencies

- Updated `ws`, the development dependencies and the GitHub Actions used by CI.

## [1.4.80](https://github.com/jobshimo/browser-link/compare/v1.4.79...v1.4.80) (2026-12-08)

### Documentation

- The README is shorter and the reference material now lives in `docs/`.
- Contributors: a local privacy and security audit is required before a push (`AGENTS.md`).

## [1.4.79](https://github.com/jobshimo/browser-link/releases/tag/v1.4.79) (2026-12-07)

### Changes

- Maintenance release. No behaviour change.
