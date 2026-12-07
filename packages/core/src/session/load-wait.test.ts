import { describe, expect, test } from 'vitest';
import { createManualClock, createMemoryPageInfo, definePageInfoContract } from '../index.js';
import type { CdpEvents } from '../ports/page-driver.js';
import {
  armHistoryWait,
  armLoadWait,
  tabLoadSignal,
  type LoadSignal,
  type TabUpdateSource,
} from './load-wait.js';

type Handler = (tabId: number, info: { status?: string }) => void;

function fakeSource(): TabUpdateSource & { emit: Handler; count: () => number } {
  const handlers = new Set<Handler>();
  return {
    add: (h) => void handlers.add(h),
    remove: (h) => void handlers.delete(h),
    emit: (id, info) => handlers.forEach((h) => h(id, info)),
    count: () => handlers.size,
  };
}

describe('armLoadWait on a tab load signal (extension)', () => {
  test('a page that completes before Page.navigate answers still resolves the wait', async () => {
    const source = fakeSource();
    // Armed first, as navigate does ...
    const wait = armLoadWait(tabLoadSignal(7, source), createManualClock(), 200);
    // ... then the page finishes loading while Page.navigate is in flight ...
    source.emit(7, { status: 'loading' });
    source.emit(7, { status: 'complete' });
    // ... and only afterwards does the caller await it.
    await expect(wait.done).resolves.toBeUndefined();
    expect(source.count()).toBe(0);
  });

  test('another tab completing does not resolve it; the timeout still reports', async () => {
    const source = fakeSource();
    const clock = createManualClock();
    const wait = armLoadWait(tabLoadSignal(7, source), clock, 30);
    source.emit(8, { status: 'complete' });
    await clock.advance(30);
    await expect(wait.done).rejects.toThrow('navigation timed out');
    expect(source.count()).toBe(0);
  });

  test('cancel releases the listener when the navigation itself failed', () => {
    const source = fakeSource();
    const wait = armLoadWait(tabLoadSignal(7, source), createManualClock(), 200);
    expect(source.count()).toBe(1);
    wait.cancel();
    expect(source.count()).toBe(0);
  });
});

describe('armLoadWait on an event signal (cdp-direct)', () => {
  function eventSignal(): { signal: LoadSignal; fire: () => void; count: () => number } {
    const listeners = new Set<() => void>();
    return {
      signal: (loaded) => {
        listeners.add(loaded);
        return () => listeners.delete(loaded);
      },
      fire: () => [...listeners].forEach((l) => l()),
      count: () => listeners.size,
    };
  }

  test('a second load event after the first is ignored', async () => {
    const events = eventSignal();
    const wait = armLoadWait(events.signal, createManualClock(), 200);
    events.fire();
    events.fire();
    await expect(wait.done).resolves.toBeUndefined();
    expect(events.count()).toBe(0);
  });

  test('after cancel neither a load nor the timeout settles it', async () => {
    const events = eventSignal();
    const clock = createManualClock();
    const wait = armLoadWait(events.signal, clock, 30);
    let settled = false;
    wait.done.then(
      () => (settled = true),
      () => (settled = true),
    );
    wait.cancel();
    events.fire();
    await clock.advance(100);
    expect(settled).toBe(false);
    expect(events.count()).toBe(0);
  });
});

describe('PageInfo contract over armLoadWait', () => {
  // A PageInfo whose load wait is the core one, like both adapters.
  for (const c of definePageInfoContract(() => {
    const clock = createManualClock();
    const source = fakeSource();
    const memory = createMemoryPageInfo({ url: 'https://t.test/', title: 'T' }, clock);
    return {
      page: {
        info: () => memory.info(),
        armLoadWait: (ms) => armLoadWait(tabLoadSignal(1, source), clock, ms),
      },
      expected: { url: 'https://t.test/', title: 'T' },
      completeLoad: () => source.emit(1, { status: 'complete' }),
      elapse: (ms) => clock.advance(ms),
    };
  })) {
    test(c.name, () => c.run());
  }
});

describe('armLoadWait when the signal fires during subscribe', () => {
  /** A manual clock that counts the timers still armed. */
  function countingClock(): { clock: ReturnType<typeof createManualClock>; live: () => number } {
    const inner = createManualClock();
    let live = 0;
    const clock = {
      ...inner,
      after: (ms: number, fn: () => void) => {
        live += 1;
        const cancel = inner.after(ms, () => {
          live -= 1;
          fn();
        });
        let cancelled = false;
        return () => {
          if (!cancelled) live -= 1;
          cancelled = true;
          cancel();
        };
      },
    };
    return { clock, live: () => live };
  }

  function syncSignal(): { signal: LoadSignal; unsubscribed: () => number } {
    let unsubscribed = 0;
    return {
      signal: (loaded) => {
        loaded();
        return () => {
          unsubscribed += 1;
        };
      },
      unsubscribed: () => unsubscribed,
    };
  }

  test('resolves, leaves no timer armed and unsubscribes', async () => {
    const { clock, live } = countingClock();
    const sync = syncSignal();
    const wait = armLoadWait(sync.signal, clock, 50);
    await expect(wait.done).resolves.toBeUndefined();
    expect(live()).toBe(0);
    expect(sync.unsubscribed()).toBe(1);
    await clock.advance(100);
    await expect(wait.done).resolves.toBeUndefined();
  });

  test('cancel after the synchronous resolve is a no-op that leaves nothing armed', async () => {
    const { clock, live } = countingClock();
    const sync = syncSignal();
    const wait = armLoadWait(sync.signal, clock, 50);
    wait.cancel();
    await expect(wait.done).resolves.toBeUndefined();
    expect(live()).toBe(0);
    expect(sync.unsubscribed()).toBeGreaterThanOrEqual(1);
  });
});

describe('armHistoryWait', () => {
  const TOP = 'TOP';

  /** CdpEvents over a listener set; `count` is how many listeners it holds. */
  function fakeEvents() {
    const listeners = new Set<{ method: string; listener: (params: unknown) => void }>();
    const events: CdpEvents = {
      waitFor: () => Promise.reject(new Error('armHistoryWait must not use waitFor')),
      on: (method, listener) => {
        const entry = { method, listener };
        listeners.add(entry);
        return () => {
          listeners.delete(entry);
        };
      },
    };
    return {
      events,
      emit: (method: string, params: unknown) => {
        for (const l of [...listeners]) if (l.method === method) l.listener(params);
      },
      count: () => listeners.size,
    };
  }

  /** A load wait the test settles by hand. */
  function manualLoad() {
    let resolve: () => void = () => {};
    let reject: (err: Error) => void = () => {};
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => {});
    const load = { done, cancelled: false, cancel: () => void (load.cancelled = true) };
    return { load, resolve, reject };
  }

  /** Whether `p` settled after the microtasks queued so far ran. */
  async function settled(p: Promise<unknown>): Promise<boolean> {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return done;
  }

  test('a cross-document move resolves on the load event and stops listening at once', async () => {
    const { events, count } = fakeEvents();
    const { load, resolve } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    expect(count()).toBe(2);
    resolve();
    await expect(wait.done).resolves.toBeUndefined();
    expect(count()).toBe(0);
  });

  test('the top document restored from the back/forward cache resolves without a load event', async () => {
    const { events, emit, count } = fakeEvents();
    const { load } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    emit('Page.frameNavigated', { type: 'BackForwardCacheRestore', frame: { id: TOP } });
    await expect(wait.done).resolves.toBeUndefined();
    // The load wait is released (its timer cleared) once the move landed another way.
    expect(load.cancelled).toBe(true);
    expect(count()).toBe(0);
  });

  test('a sub-frame restore or a plain top-frame commit does not resolve it', async () => {
    const { events, emit, count } = fakeEvents();
    const { load, resolve } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    emit('Page.frameNavigated', {
      type: 'BackForwardCacheRestore',
      frame: { id: 'SUB', parentId: TOP },
    });
    emit('Page.frameNavigated', { type: 'Navigation', frame: { id: TOP } });
    expect(await settled(wait.done)).toBe(false);
    expect(load.cancelled).toBe(false);
    resolve();
    await expect(wait.done).resolves.toBeUndefined();
    expect(count()).toBe(0);
  });

  test('a top-frame move within the same document (pushState, #hash) resolves without a load event', async () => {
    const { events, emit, count } = fakeEvents();
    const { load } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    emit('Page.navigatedWithinDocument', { frameId: TOP, url: 'https://t.test/#x' });
    await expect(wait.done).resolves.toBeUndefined();
    expect(load.cancelled).toBe(true);
    expect(count()).toBe(0);
  });

  test('an iframe moving within its document does not resolve it', async () => {
    const { events, emit } = fakeEvents();
    const { load } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    emit('Page.navigatedWithinDocument', { frameId: 'IFRAME', url: 'https://t.test/f#y' });
    expect(await settled(wait.done)).toBe(false);
    expect(load.cancelled).toBe(false);
  });

  test('nothing landing: the load wait timeout still reports, and it stops listening at once', async () => {
    const { events, count } = fakeEvents();
    const { load, reject } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    reject(new Error('navigation timed out'));
    await expect(wait.done).rejects.toThrow('navigation timed out');
    expect(count()).toBe(0);
  });

  test('cancel (a move that failed, such as no entry) releases the load wait and every listener at once', () => {
    const { events, count } = fakeEvents();
    const { load } = manualLoad();
    const wait = armHistoryWait(load, events, TOP);
    wait.cancel();
    expect(load.cancelled).toBe(true);
    expect(count()).toBe(0);
  });
});
