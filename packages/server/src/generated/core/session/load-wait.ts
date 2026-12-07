// GENERATED from packages/core/src/session/load-wait.ts. Do not edit.
/**
 * A load wait that is armed BEFORE the navigation is sent (the 1.3.4 fix),
 * behind both transports' `PageInfo.armLoadWait`.
 *
 * A fast page can report load complete before `Page.navigate` resolves; a
 * listener added only after that call never sees it and the tool waits out
 * its whole timeout. `cancel` releases the listener and timer when the
 * navigation itself fails; after it, `done` never settles.
 */
import type { Clock } from '../ports/clock.js';
import type { CdpEvents } from '../ports/page-driver.js';
import type { LoadWait } from '../ports/values.js';

/** How long `navigate` waits for the load, on both transports. */
export const NAVIGATE_LOAD_TIMEOUT_MS = 20_000;

/** Subscribe `loaded` to the page's load-complete signal; returns the
 * unsubscribe function. */
export type LoadSignal = (loaded: () => void) => () => void;

export function armLoadWait(signal: LoadSignal, clock: Clock, timeoutMs: number): LoadWait {
  let release: () => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    let settled = false as boolean; // widened: the signal may set it during subscribe
    const unsubscribe = signal(() => {
      if (settled) return;
      settled = true;
      release();
      resolve();
    });
    if (settled) {
      // The signal fired during subscribe: `release` was still the placeholder,
      // so unsubscribe here and never arm the timer.
      unsubscribe();
      return;
    }
    const cancelTimer = clock.after(timeoutMs, () => {
      if (settled) return;
      settled = true;
      release();
      reject(new Error('navigation timed out'));
    });
    release = () => {
      cancelTimer();
      unsubscribe();
    };
  });
  // `done` is awaited only after Page.navigate answers; keep an early timeout
  // from surfacing as an unhandled rejection in between.
  done.catch(() => {});
  return {
    done,
    cancel: () => {
      release();
    },
  };
}

/**
 * The wait of a back / forward, armed before the move is
 * sent: `load` (the navigate's load wait), or whichever comes first of the
 * two ways such a move lands in the TOP frame without a load event. Chrome
 * restoring the top document from its back/forward cache reports
 * `Page.frameNavigated` of type `BackForwardCacheRestore` for a frame with
 * no `parentId`; a move within the top document (an entry added by
 * pushState or a #hash) reports `Page.navigatedWithinDocument` with the top
 * frame's id (`topFrameId`, read before the move). The same events from an
 * iframe say nothing about the top document and are ignored. Not for a
 * reload: a reloaded page that calls replaceState while it boots reports a
 * same-document move before its load.
 *
 * Every exit (load, either landing, the load wait's timeout, `cancel`)
 * removes both listeners at once; landing another way cancels `load`,
 * which clears its timer.
 */
export function armHistoryWait(load: LoadWait, events: CdpEvents, topFrameId: string): LoadWait {
  let stop: () => void = () => {};
  const landed = new Promise<void>((resolve) => {
    const offRestore = events.on('Page.frameNavigated', (params) => {
      const { type, frame } = (params ?? {}) as {
        type?: unknown;
        frame?: { parentId?: unknown } | null;
      };
      if (type === 'BackForwardCacheRestore' && frame && frame.parentId === undefined) resolve();
    });
    const offWithin = events.on('Page.navigatedWithinDocument', (params) => {
      if ((params as { frameId?: unknown } | null)?.frameId === topFrameId) resolve();
    });
    stop = () => {
      offRestore();
      offWithin();
    };
  });
  const done = Promise.race([
    load.done,
    landed.then(() => {
      load.cancel();
    }),
  ]);
  void done.then(stop, stop);
  // Awaited only after the move was sent, as `armLoadWait`'s.
  done.catch(() => {});
  return {
    done,
    cancel: () => {
      stop();
      load.cancel();
    },
  };
}

/** Where the extension hears tab updates (`chrome.tabs.onUpdated`). */
export interface TabUpdateSource {
  add(handler: (tabId: number, info: { status?: string }) => void): void;
  remove(handler: (tabId: number, info: { status?: string }) => void): void;
}

/** The extension's load signal: the tab reports `status: 'complete'`. */
export function tabLoadSignal(tabId: number, source: TabUpdateSource): LoadSignal {
  return (loaded) => {
    const handler = (updatedId: number, info: { status?: string }): void => {
      if (updatedId === tabId && info.status === 'complete') loaded();
    };
    source.add(handler);
    return () => {
      source.remove(handler);
    };
  };
}
