// GENERATED from packages/core/src/session/page-driver.ts. Do not edit.
/**
 * The CDP implementation of the `PageDriver` port, built once
 * per `CdpSession` and shared by both transports: the extension builds one
 * per connected tab, cdp-direct one per connection. It owns the page
 * observer's host state (`ObserverMirror`) for that session: install,
 * binding messages, action mark, changes read, teardown.
 *
 * Every CDP command, its params and its order are the ones the two
 * transports sent before the shared driver (`background.ts` and `cdp/transport.ts`
 * `evaluateInTab`, `evaluateObserverJs`, `takeObserverMark`,
 * `settleWithChanges`, `installObserver`, `handleObserverMessage`,
 * `dispatchKeyEvent`), and the same holds for the pointer
 * (`dispatchMouseEvents`), the keyboard's `insertText` (the
 * `Input.insertText` of `performType`), the drag input and the CDP event wait
 * (`background.ts` `waitForCdpEvent` and the `Input.*` drag commands of
 * `performDrag`), the navigator, the screen capture and the response bodies
 * (the `Page.navigate`, `Page.getLayoutMetrics`, `Page.captureScreenshot` and
 * `Network.getResponseBody` of `navigate`, `screenshot` and `network_body`)
 * and the dialog input (the `Page.handleJavaScriptDialog` of
 * `dialog_respond`). What differs per transport stays outside: the install warning text, the
 * bridge events the extension reports for a top-document message, whether
 * `Runtime.enable` is sent here, and whether dialogs are watched
 * (`PageDriverDeps.dialogs`).
 */
import { buildFrameWatchReadJs, buildFrameWatchStartJs } from '../inpage/builders.js';
import {
  OBSERVER_BINDING,
  buildObserverChangesJs,
  buildObserverInstallJs,
  buildObserverMarkJs,
  buildObserverTeardownJs,
} from '../inpage/observer.js';
import type { CdpSession } from '../ports/cdp-session.js';
import type { Clock } from '../ports/clock.js';
import type {
  CdpEvents,
  DialogInput,
  DragInput,
  Keyboard,
  Navigator,
  PageDriver,
  Pointer,
  ResponseBodies,
  ScreenCapture,
} from '../ports/page-driver.js';
import type { PageInfo } from '../ports/page-info.js';
import type {
  LayoutMetrics,
  MouseEventParams,
  ObserverFailure,
  ObserverMarkResult,
  ResponseBody,
  SettleParams,
  SettleReport,
} from '../ports/values.js';
import { buildKeyEventSequence, type KeyDefinition } from '../support/keymap.js';
import {
  TOP_DOCUMENT_PROBE_JS,
  applyObserverMessage,
  createObserverMirror,
  isTopDocumentMessage,
  mergeSettleChanges,
  parseObserverMessage,
  readObserverMark,
  type ObserverMessageOutcome,
  type ObserverMirror,
} from '../support/observer-host.js';
import { settleSafely } from '../support/settle.js';

/** Ceiling for one observer plumbing evaluation: a page frozen by a native
 * dialog never answers `Runtime.evaluate`, and teardown must still be able
 * to finish. */
export const OBSERVER_EVAL_TIMEOUT_MS = 2_000;

/** What `Page.getNavigationHistory` answers, typed to the fields read. */
interface NavigationHistory {
  currentIndex: number;
  entries: { id: number }[];
}

/** The error of a back / forward with no entry to move to. */
function noHistoryEntryMessage(action: 'back' | 'forward'): string {
  return action === 'back'
    ? 'cannot go back: this tab has no earlier history entry, so nothing was navigated'
    : 'cannot go forward: this tab has no later history entry, so nothing was navigated';
}

interface EvaluateResponse<T> {
  result: { value: T };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

export interface InstallOptions {
  /** cdp-direct enables `Runtime` here (for `Runtime.bindingCalled`); the
   * extension enabled it with the other domains on connect. */
  enableRuntime: boolean;
  /** A `doc_start`, `nav` or `doc_info` message the top document sent,
   * after the mirror applied it. */
  onTopDocument?: (outcome: ObserverMessageOutcome) => void | Promise<void>;
}

export type InstallResult = { ok: true } | { ok: false; error: string };

/** A `PageDriver` plus the observer lifecycle its transport drives. */
export interface PageDriverHandle extends PageDriver {
  /** The host mirror of the page observer (`installed` false until install succeeds). */
  readonly observer: ObserverMirror;
  /** The dialog watch it was built with (`PageDriverDeps.dialogs`). */
  readonly dialogs?: DialogWatch;
  /** Install the page observer: the binding, then the observer as a
   * new-document script that also runs now. Never throws; on failure the
   * observer stays uninstalled and actions report `observer-unavailable`. */
  install(options: InstallOptions): Promise<InstallResult>;
  /** Best-effort removal before the session closes. The in-page teardown
   * runs only when `tearDownPage()` says so at that point. Never throws. */
  uninstall(tearDownPage: () => boolean): Promise<void>;
  /** Resolves once every observer message received so far has been checked
   * against the top document and, when it is one, applied and handed to
   * `onTopDocument`. A message waits for its top-document probe, so without
   * this a caller that read the page identity right after a load could see
   * the previous document's, or none. Never rejects. */
  topDocumentSettled(): Promise<void>;
}

/** The transport's view of JavaScript dialogs. Read-only and outside
 * `ports/`: the extension's watch reads its tab's
 * `TabSession` pending dialog (`session/tab-session.ts`
 * `sessionDialogWatch`); cdp-direct's is the `PendingDialog` its dial feeds
 * (`session/dialog-intake.ts`). Both are `PendingDialog` state. */
export interface DialogWatch {
  isOpen(): boolean;
}

/** One console message a tab captured (`Runtime.consoleAPICalled`,
 * `Log.entryAdded`). */
export interface ConsoleEntry {
  timestamp: number;
  level: string;
  text: string;
  source: 'console' | 'log';
  url?: string;
  line?: number;
}

/** One request a tab captured (the `Network.*` events). */
export interface NetworkEntry {
  request_id: string;
  url: string;
  method: string;
  resource_type?: string;
  status?: number;
  status_text?: string;
  mime_type?: string;
  request_headers?: Record<string, string>;
  response_headers?: Record<string, string>;
  request_post_data?: string;
  encoded_data_length?: number;
  started_at: number;
  finished_at?: number;
  failed?: string;
}

/** The transport's view of the console messages and requests its tab has
 * captured. Read-only and outside `ports/`: the
 * extension's watch reads its tab's `TabSession` console and network
 * buffers (`session/tab-session.ts` `sessionCaptureWatch`), which are a
 * `CaptureBuffers` (`session/capture-intake.ts`); cdp-direct's is the
 * `CaptureBuffers` its dial feeds. */
export interface CaptureWatch {
  /** The URLs of the captured requests that have finished, oldest first. */
  finishedUrls(): Iterable<string>;
  /** The captured console messages, oldest first. */
  consoleEntries(): readonly ConsoleEntry[];
  /** The captured requests, in the order they were first seen. */
  networkEntries(): readonly NetworkEntry[];
}

export interface PageDriverDeps {
  session: CdpSession;
  page: PageInfo;
  clock: Clock;
  /** Given by the extension, absent on cdp-direct (which does not track
   * dialogs); it decides how mouse events are dispatched, see
   * `dispatchMouseEvents` and `dispatchWatchedMove`. */
  dialogs?: DialogWatch;
}

/** What the driver-level mouse operations use: the input port, the time,
 * and the dialog watch when the transport has one. */
export interface MouseDeps {
  pointer: Pointer;
  clock: Clock;
  dialogs?: DialogWatch;
}

/** How often a mouse dispatch looks at the dialog watch while it waits. */
const DIALOG_POLL_MS = 50;

/** Whether a JavaScript dialog is open now; false without a dialog watch. */
export function dialogOpen({ dialogs }: { dialogs?: DialogWatch }): boolean {
  return dialogs?.isOpen() ?? false;
}

/**
 * Dispatch mouse events in order; rejects when one fails. With a dialog
 * watch (the extension, `background.ts` `dispatchMouseEvents` before the shared driver), each event races the watch, polled on `clock`: a dialog pauses the
 * page and the event that opened it is answered only once it closes, so
 * `dialog: true` answers at once and nothing after it is sent; the answer
 * is otherwise whether a dialog is open after them. Without one (a driver
 * built with no watch), the events are awaited in turn and `dialog` is false.
 */
export async function dispatchMouseEvents(
  { pointer, clock, dialogs }: MouseDeps,
  events: readonly MouseEventParams[],
): Promise<{ dialog: boolean }> {
  if (!dialogs) {
    for (const event of events) await pointer.mouse(event);
    return { dialog: false };
  }
  for (const event of events) {
    const sent = pointer.mouse(event);
    // Answered late (after the dialog is closed) or never: nobody waits then.
    sent.catch(() => undefined);
    const stop = { done: false };
    const opened = new Promise<'dialog'>((resolve) => {
      const tick = (): void => {
        if (stop.done) return;
        if (dialogs.isOpen()) resolve('dialog');
        else clock.after(DIALOG_POLL_MS, tick);
      };
      tick();
    });
    try {
      const outcome = await Promise.race([sent.then(() => 'sent' as const), opened]);
      if (outcome === 'dialog') return { dialog: true };
    } finally {
      stop.done = true;
    }
  }
  return { dialog: dialogs.isOpen() };
}

/**
 * The move of a click whose landing is watched, within `budgetMs`. With a
 * dialog watch, as `dispatchMouseEvents` (the watch bounds the dispatch, the
 * budget is not applied, a failure rejects). Without one (a driver built
 * with no watch; cdp-direct's earlier path, whose `moveOntoTarget` set
 * the budget left as the command's own timeout before the shared driver), the dispatch races the budget on `clock`: a failed or late one
 * is `unanswered`.
 */
export async function dispatchWatchedMove(
  deps: MouseDeps,
  event: MouseEventParams,
  budgetMs: number,
): Promise<{ dialog: boolean } | 'unanswered'> {
  if (deps.dialogs) return dispatchMouseEvents(deps, [event]);
  let cancel: () => void = () => undefined;
  const late = new Promise<'late'>((resolve) => {
    cancel = deps.clock.after(budgetMs, () => {
      resolve('late');
    });
  });
  try {
    const sent = await Promise.race([deps.pointer.mouse(event), late]);
    return sent === 'late' ? 'unanswered' : { dialog: false };
  } catch {
    return 'unanswered';
  } finally {
    cancel();
  }
}

/** The changes-read failure `mergeSettleChanges` turns into `observer: reason`. */
function failure(reason: ObserverFailure): { ok: false; reason: ObserverFailure } {
  return { ok: false, reason };
}

/** Why a mark answer that is not a usable mark gives no changes: what
 * `mergeSettleChanges` reported for that answer before the shared driver. */
function markFailure(answer: unknown): ObserverFailure {
  if (answer === null || answer === undefined) return 'observer-unavailable';
  const { ok, reason } = answer as { ok?: unknown; reason?: unknown };
  if (ok === false && (reason === 'observer-unavailable' || reason === 'doc-changed')) {
    return reason;
  }
  return 'changes-error';
}

export function createPageDriver({
  session,
  page,
  clock,
  dialogs,
}: PageDriverDeps): PageDriverHandle {
  const observer = createObserverMirror();
  let scriptId: string | undefined;
  /** The binding messages still being handled (`topDocumentSettled`). */
  const inFlight = new Set<Promise<void>>();

  /** Race a CDP call against `OBSERVER_EVAL_TIMEOUT_MS`; rejects on timeout. */
  const withObserverTimeout = <T>(work: Promise<T>): Promise<T> => {
    let cancel: () => void = () => {};
    const timeout = new Promise<never>((_resolve, reject) => {
      cancel = clock.after(OBSERVER_EVAL_TIMEOUT_MS, () => {
        reject(new Error(`observer evaluation timed out after ${OBSERVER_EVAL_TIMEOUT_MS}ms`));
      });
    });
    return Promise.race([work, timeout]).finally(() => {
      cancel();
    });
  };

  const unwrap = <T>(response: EvaluateResponse<T>): T => {
    if (response.exceptionDetails) {
      const ex = response.exceptionDetails;
      throw new Error(ex.exception?.description ?? ex.text ?? 'Evaluation failed');
    }
    return response.result.value;
  };

  const evaluate = async <T = unknown>(expression: string): Promise<T> =>
    unwrap(
      await session.send<EvaluateResponse<T>>('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      }),
    );

  /** `Runtime.evaluate` for observer plumbing (mark, changes, probes,
   * teardown): no `userGesture` (these reads must never hand the page
   * transient user activation it did not earn), bounded by the timeout. */
  const evaluateObserverJs = async (expression: string): Promise<unknown> =>
    unwrap(
      await withObserverTimeout(
        session.send<EvaluateResponse<unknown>>('Runtime.evaluate', {
          expression,
          returnByValue: true,
        }),
      ),
    );

  /** Arm the frame watch with the action mark (`buildFrameWatchStartJs`):
   * changes an action makes inside same-origin frames before the settle
   * wait starts. Never throws. */
  const startFrameWatch = async (): Promise<void> => {
    try {
      await evaluate(buildFrameWatchStartJs());
    } catch {
      // nothing armed, nothing counted
    }
  };

  /** Read and stop the frame watch right before the settle wait starts: the
   * records it saw, 0 when there is none. Never throws. */
  const readFrameWatch = async (): Promise<number> => {
    try {
      const read = await evaluate<{ ok: boolean; records?: unknown }>(buildFrameWatchReadJs());
      return read.ok && typeof read.records === 'number' && read.records > 0 ? read.records : 0;
    } catch {
      return 0;
    }
  };

  /** One binding message: summaries only update the mirror; `doc_start`,
   * `nav` and `doc_info` are first checked against the top document (the
   * install script also runs in same-process child frames, and the binding
   * is page-visible), then applied and handed to `onTopDocument`. */
  const handleObserverMessage = async (
    payload: string,
    onTopDocument: InstallOptions['onTopDocument'],
  ): Promise<void> => {
    const message = parseObserverMessage(payload);
    if (!message) return;
    if (message.type === 'summary') {
      applyObserverMessage(observer, message);
      return;
    }
    let probe: unknown;
    try {
      probe = await evaluateObserverJs(TOP_DOCUMENT_PROBE_JS);
    } catch {
      return;
    }
    if (!isTopDocumentMessage(probe, message.doc_id)) return;
    const outcome = applyObserverMessage(observer, message);
    await onTopDocument?.(outcome);
  };

  const keyboard: Keyboard = {
    key: async (event) => {
      await session.send('Input.dispatchKeyEvent', event);
    },
    insertText: async (text) => {
      await session.send('Input.insertText', { text });
    },
  };

  const drag: DragInput = {
    interceptDrags: async (enabled) => {
      await session.send('Input.setInterceptDrags', { enabled });
    },
    dragEvent: async (event) => {
      await session.send('Input.dispatchDragEvent', event);
    },
  };

  const events: CdpEvents = {
    waitFor: (method, timeoutMs) =>
      new Promise<unknown>((resolve) => {
        let settled = false;
        const unsubscribe = session.onEvent((name, params) => {
          if (settled || name !== method) return;
          settled = true;
          cancelTimer();
          unsubscribe();
          resolve(params ?? null);
        });
        const cancelTimer = clock.after(timeoutMs, () => {
          if (settled) return;
          settled = true;
          unsubscribe();
          resolve(null);
        });
      }),
    on: (method, listener) =>
      session.onEvent((name, params) => {
        if (name === method) listener(params ?? null);
      }),
  };

  const navigator: Navigator = {
    navigate: async (url) => {
      await session.send('Page.navigate', { url });
    },
    topFrameId: async () =>
      (await session.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree')).frameTree
        .frame.id,
    history: async (action) => {
      if (action === 'reload') {
        await session.send('Page.reload');
        return;
      }
      const { currentIndex, entries } = await session.send<NavigationHistory>(
        'Page.getNavigationHistory',
      );
      const index = currentIndex + (action === 'back' ? -1 : 1);
      if (index < 0 || index >= entries.length) throw new Error(noHistoryEntryMessage(action));
      await session.send('Page.navigateToHistoryEntry', { entryId: entries[index].id });
    },
  };

  const dialog: DialogInput = {
    respond: async (accept, promptText) => {
      const params: Record<string, unknown> = { accept };
      if (promptText !== undefined) params.promptText = promptText;
      await session.send('Page.handleJavaScriptDialog', params);
    },
  };

  const screen: ScreenCapture = {
    layoutMetrics: () => session.send<LayoutMetrics>('Page.getLayoutMetrics'),
    capture: async (params) =>
      (await session.send<{ data: string }>('Page.captureScreenshot', params)).data,
  };

  const responses: ResponseBodies = {
    body: async (requestId) => {
      const { body, base64Encoded } = await session.send<ResponseBody>('Network.getResponseBody', {
        requestId,
      });
      return { body, base64Encoded };
    },
  };

  return {
    observer,
    page,
    keyboard,
    dialogs,
    pointer: {
      mouse: async (event) => {
        await session.send('Input.dispatchMouseEvent', event);
      },
    },
    drag,
    events,
    navigator,
    dialog,
    screen,
    responses,
    evaluator: { evaluate },
    settler: {
      async mark(settle: SettleParams | null): Promise<ObserverMarkResult> {
        if (!settle) return { kind: 'none' };
        await startFrameWatch();
        if (!observer.installed) return { kind: 'unavailable', reason: 'observer-unavailable' };
        let answer: unknown;
        try {
          answer = await evaluateObserverJs(buildObserverMarkJs());
        } catch {
          return { kind: 'unavailable', reason: 'observer-unavailable' };
        }
        const mark = readObserverMark(answer);
        return mark
          ? { kind: 'marked', mark }
          : { kind: 'unavailable', reason: markFailure(answer) };
      },

      async settle(
        settle: SettleParams | null,
        mark: ObserverMarkResult,
      ): Promise<SettleReport | undefined> {
        const early = settle ? await readFrameWatch() : 0;
        const settleResult = await settleSafely((expression) => evaluate(expression), settle);
        if (!settleResult) return undefined;
        if (early > 0) {
          // Frame records seen before the wait, added the way the wait
          // reports its own (`frame_mutation_count`, already in `mutation_count`).
          const before =
            typeof settleResult.frame_mutation_count === 'number'
              ? settleResult.frame_mutation_count
              : 0;
          settleResult.frame_mutation_count = before + early;
          if (typeof settleResult.mutation_count === 'number') settleResult.mutation_count += early;
        }
        let changes: unknown;
        if (mark.kind === 'marked') {
          try {
            changes = await evaluateObserverJs(
              buildObserverChangesJs(mark.mark.mark, mark.mark.doc_id),
            );
          } catch {
            // Typically the action navigated and destroyed the context.
            changes = failure('doc-changed');
          }
        } else {
          changes = failure(mark.kind === 'none' ? 'observer-unavailable' : mark.reason);
        }
        return mergeSettleChanges(settleResult, changes) ?? undefined;
      },
    },

    async install({ enableRuntime, onTopDocument }: InstallOptions): Promise<InstallResult> {
      session.onEvent((method, params) => {
        if (method !== 'Runtime.bindingCalled') return;
        const p = (params ?? {}) as { name?: unknown; payload?: unknown };
        if (p.name !== OBSERVER_BINDING) return;
        // Tracked from the moment it arrives, so a caller that runs after
        // a later event (Page.loadEventFired) already finds it in flight.
        const handled = handleObserverMessage(
          typeof p.payload === 'string' ? p.payload : '',
          onTopDocument,
        ).catch(() => undefined);
        inFlight.add(handled);
        void handled.finally(() => inFlight.delete(handled));
      });
      try {
        if (enableRuntime) await session.send('Runtime.enable');
        await session.send('Runtime.addBinding', { name: OBSERVER_BINDING });
        const added = await session.send<{ identifier?: unknown } | undefined>(
          'Page.addScriptToEvaluateOnNewDocument',
          { source: buildObserverInstallJs(), runImmediately: true },
        );
        // No identifier means the script was not registered: the observer is not installed.
        if (typeof added?.identifier !== 'string' || added.identifier === '') {
          throw new Error('Page.addScriptToEvaluateOnNewDocument returned no identifier');
        }
        scriptId = added.identifier;
        observer.installed = true;
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async uninstall(tearDownPage: () => boolean): Promise<void> {
      if (!observer.installed) return;
      observer.installed = false;
      if (scriptId !== undefined) {
        try {
          await withObserverTimeout(
            session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }),
          );
        } catch {
          // Best effort: the page may already be gone.
        }
        scriptId = undefined;
      }
      if (!tearDownPage()) return;
      try {
        await evaluateObserverJs(buildObserverTeardownJs());
      } catch {
        // Best effort: the page may already be gone.
      }
    },

    async topDocumentSettled(): Promise<void> {
      // Each handler is bounded by its probe's OBSERVER_EVAL_TIMEOUT_MS.
      await Promise.all([...inFlight]);
    },
  };
}

/** Dispatch the `Input.dispatchKeyEvent` sequence of one resolved key
 * (`buildKeyEventSequence`), in order. The only path that produces
 * `isTrusted: true` keyboard events: runtimes such as WebAssembly UI toolkits discard
 * synthetic KeyboardEvents dispatched by `browser.evaluate`. */
export async function pressKey(
  keyboard: Keyboard,
  def: KeyDefinition,
  modifiers: number,
): Promise<void> {
  for (const event of buildKeyEventSequence(def, modifiers)) {
    await keyboard.key(event);
  }
}
