# Downloads

A plain click on a Download button can open Chrome's native "Save as" dialog
(when "Ask where to save each file" is on), and nothing in the page or the
DevTools Protocol can press it, so an agent would be stuck.
`browser.download` saves the file without that dialog, into a folder only you
choose, and never erases Chrome's own copy unless the saved file is certainly
the same one. This page explains the two modes, what the result says, what
happens to Chrome's copy, the settings and the limits.

## Contents

- [Two modes](#two-modes)
- [The result](#the-result)
- [Which download a click capture takes](#which-download-a-click-capture-takes)
- [Chrome's own copy](#chromes-own-copy)
- [Settings](#settings)
- [Mark-of-the-Web on Windows](#mark-of-the-web-on-windows)
- [Limits](#limits)

## Two modes

- `browser.download({ tab_id, selector })` clicks the element and catches the
  download Chrome starts at the point where Chrome decides the file name,
  before it would prompt. The extension holds the download there, so Chrome
  neither prompts nor completes it. The server then fetches the same URL in
  the page and writes the file.
- `browser.download({ tab_id, url })` fetches an `http(s)`, `blob:` or
  `data:` URL in the page, with the page's cookies. This is the only mode on
  cdp-direct tabs.

Chrome offers an extension no way to save without asking: it refuses the
download-behaviour commands to `chrome.debugger` clients, and
`chrome.downloads.download({ saveAs: false })` still prompts when "Ask where
to save" is on. Fetching the file again in the page avoids both.

## The result

```
{ ok, state: "complete" | "interrupted" | "timeout", path, filename, bytes, mime, url, error?, chrome_download?, mark_of_the_web? }
```

Time-outs and failures still report what is known (URL, MIME type, bytes so
far). `browser.events` records `download-started` and `download-finished`.

The file is written under a temporary name (`.browser-link-<random>.part`)
and linked to its final name when complete, so a failed write leaves no file
under that name. An existing file is never overwritten: the new one gets a
suffix such as `report (1).csv`. Where hard links are not supported (FAT,
exFAT, some network shares) the file is copied instead, which is not atomic.

## Which download a click capture takes

Chrome's download list does not say which tab started a download, so the
capture takes a download only when the clicked tab's own debugger session
reported it during the wait with the same URL, no extension started it,
and no other download with that URL appeared. Any other download is left
alone: not held, paused, cancelled or erased.

When a download appeared but could not be tied to the tab with certainty, the
call answers `ok: false`, `state: "interrupted"`, an `error` starting "the
capture failed" and `chrome_download: "left_in_chrome"`; nothing is saved.
Pass the file's link as `url` instead. When nothing appeared, the state is
`timeout`.

**Nothing is erased on a doubt.** Before the file is saved, the second fetch
is compared with what Chrome reported: exact size, MIME type (when Chrome
knew it) and final URL. When anything differs (a server answering 200 with an
HTML error page, a one-time link that now redirects to a login page, other
bytes), or Chrome reported no size, nothing is saved and Chrome's download is
left untouched: `ok: false`, `state: "interrupted"`,
`chrome_download: "left_in_chrome"`, with every difference in `error`. Take
Chrome's own copy from `chrome://downloads`. A download made by a POST fails
this comparison when fetched again with GET; a capture that reports another
method than GET is never fetched again.

## Chrome's own copy

In selector mode, the extension holds Chrome's download until the server
says whether the file was saved:

| `chrome_download` | What you see in Chrome                                                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `removed`         | Nothing: the file is saved, and Chrome's copy was cancelled and erased from its list.                                                                      |
| `cancelled`       | The file is saved; Chrome's list still shows the download as cancelled, because the erase failed.                                                          |
| `left_in_chrome`  | The download carries on as if browser-link had not been there; Chrome may ask where to save it. If the file was saved too, you have two copies.            |
| `unknown`         | What became of Chrome's copy is not known (see below). A saved file then carries `chrome_download_note`: there may be a second copy in Chrome's downloads. |

`left_in_chrome` is the answer when the fetch or the write failed, when the
download could not be attributed, and when a second download with the same
URL appeared while the first was held. `unknown` appears when the server's
answer to the extension was lost, or when the extension no longer held the
download. The extension releases a held download untouched when its hold
expires (the call's `timeout_ms` plus 30 seconds). When a save fails, the
error ends with what happened to Chrome's copy.

## Settings

Only you choose where files go. An agent's `filename` must be a plain file
name (no separators, no `..`).

```bash
browser-link config get downloads.dir                         # default: <data folder>/downloads
browser-link config set downloads.dir /home/<user>/downloads  # absolute paths only
browser-link config set downloads.dir default
```

**Size cap.** Files over 25 MiB are refused by default. The ceiling is 64 MiB,
because the file crosses the extension socket base64-encoded in one message.
A file over the cap comes back `interrupted` with the cap named in `error`.

```bash
browser-link config set downloads.max-mb 50    # 1-64, or default
```

**Executable files are refused.** A file whose name ends in a type that runs
or installs when opened (`.exe`, `.msi`, `.bat`, `.cmd`, `.com`, `.ps1`,
`.lnk`, `.scr`, `.js`, `.vbs`, `.hta`, `.jar`, `.reg`, `.msix`, `.sh`, `.dmg`
and similar, in any case, judged by the last extension so `invoice.pdf.exe`
counts) is not written: the call ends `ok: false` and `error` names the
setting. Only you can allow them, from the console:

```bash
browser-link config set downloads.allow-executables on    # off refuses them again
```

All three settings apply to the next download, with no restart. The Admin
window shows them read-only.

## Mark-of-the-Web on Windows

Every file saved on Windows gets the same `Zone.Identifier` stream Chrome
writes on its own downloads (`ZoneId=3`, the Internet zone, with
`ReferrerUrl` and `HostUrl` when they are `http(s)` URLs), so SmartScreen and
Office Protected View treat it as coming from the web. The result says
`mark_of_the_web: "written"`. Where the stream cannot be written (FAT or exFAT
drives, some network shares) the file is kept and the result says
`mark_of_the_web: "failed"` with the reason in `mark_of_the_web_error`. Other
systems get no such field.

## Limits

- A download produced by a one-time POST form or a single-use token cannot be
  fetched again; it comes back `interrupted` and Chrome keeps its own copy.
- A `blob:` URL the page revoked right after the click is gone.
- Selector mode never guesses. A download the tab cannot report is never
  attributed, so the call fails and Chrome keeps it: one that opens in a new
  tab or window, one started by a cross-origin iframe or a service worker,
  and the same URL downloaded twice during the wait. Pass the link as `url`
  for those.
- Only one `browser.download` can wait at a time.
- On cdp-direct tabs only `url` mode works.
- An extension and a server of different versions behave differently for
  selector mode; keep them on the same version (`browser.list_tabs` and the
  popup report a skew).
