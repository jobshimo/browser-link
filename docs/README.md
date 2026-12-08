# browser-link documentation

Reference pages for browser-link. Start with the
[project README](../README.md) for what it is and how to install it.

- [Tool behaviour](tools.md): targets and refs, click safety, cut results and
  diffs, `settle_ms`, `expect`, flows, detached flows.
- [Persistent UI map](map.md): what is saved and learned, confidence,
  `wrap_up` curation, recording flows, the `browser-link map` commands.
- [Command line](cli.md): every command and option, client registration,
  `doctor`, `stop`, environment variables.
- [Configuration](configuration.md): settings, languages, the Admin window,
  agent instructions, permissions and presets, multi-agent mode, updates,
  idle time-outs.
- [Downloads](downloads.md): how `browser.download` saves files without a
  dialog, and its settings and limits.
- [Activity trail](activity-trail.md): the record of every agent action,
  reports, purging, sensitive fields.
- [cdp-direct mode](cdp-direct.md): the optional transport without the
  extension.
- [Security model](security.md): connection checks, strict mode, stop
  controls, detached flows, reconnection, recorder defences.
- [Upgrading from an older version](upgrading.md): what changes for versions earlier than 1.0.

The agent reads the same contracts at run time through `browser.manual`.
