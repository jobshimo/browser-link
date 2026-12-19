// The harness's own hands on the bench tab, over raw CDP (lib.mjs Cdp): open
// the task's start page before the agent runs, and drive the `oracle` of each
// task in `--dry-run`. It never goes through browser-link, so a dry run checks
// the fixtures and the judges, not the product.
import { evaluateUntil, jsLiteral } from '../lib.mjs';

/** Attach to the browser's first page target with Page events on; returns its session id. */
export async function attachFirstPage(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) throw new Error('the bench Chrome has no page target');
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: page.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, sessionId);
  return { sessionId, targetId: page.targetId };
}

/**
 * Watch the tab's top-level navigations on a CDP session of the harness's
 * own (BENCH.md "Navigation timing"): the time of every `Page.frameNavigated`
 * of a frame without a parent, on `now` (the harness clock). Only times are
 * kept, never URLs. `stop()` stops listening and detaches.
 */
export async function startNavWatch(cdp, targetId, { now = Date.now } = {}) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const commits = [];
  const onMessage = (ev) => {
    let m;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (m.method !== 'Page.frameNavigated' || m.sessionId !== sessionId) return;
    if (m.params?.frame?.parentId) return;
    commits.push(now());
  };
  cdp.ws.addEventListener('message', onMessage);
  await cdp.send('Page.enable', {}, sessionId);
  return {
    commits,
    async stop() {
      cdp.ws.removeEventListener('message', onMessage);
      try {
        await cdp.send('Target.detachFromTarget', { sessionId });
      } catch {
        // the browser is already gone
      }
    },
  };
}

/** Navigate the session's page to `url` and wait for its load to complete. */
export async function openPage(cdp, sessionId, url, timeoutMs = 15_000) {
  await cdp.send('Page.navigate', { url }, sessionId);
  await evaluateUntil(
    cdp,
    `location.href === ${jsLiteral(url)} && document.readyState === 'complete'`,
    sessionId,
    timeoutMs,
  );
}

/** A driver for one task's oracle: DOM steps evaluated in the page, and the
 * answer the next JavaScript dialogs get (`answerDialogs`). */
export function pageDriver(cdp, sessionId) {
  let answer = { accept: true };
  const onMessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.method === 'Page.javascriptDialogOpening' && m.sessionId === sessionId) {
      void cdp.send('Page.handleJavaScriptDialog', answer, sessionId).catch(() => {});
    }
  };
  cdp.ws.addEventListener('message', onMessage);
  const d = {
    answerDialogs(a) {
      answer = a;
    },
    eval: (expression) => cdp.evaluate(expression, sessionId),
    until: (expression, timeoutMs = 5_000) =>
      evaluateUntil(
        cdp,
        `(() => { try { return ${expression}; } catch { return false; } })()`,
        sessionId,
        timeoutMs,
      ),
    async click(selector) {
      await d.until(`!!document.querySelector(${jsLiteral(selector)})`);
      await d.eval(`document.querySelector(${jsLiteral(selector)}).click()`);
    },
    /** Click as a user gesture (Runtime.evaluate userGesture), so a window.open in the handler is allowed. */
    async gestureClick(selector) {
      await d.until(`!!document.querySelector(${jsLiteral(selector)})`);
      const r = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `document.querySelector(${jsLiteral(selector)}).click()`,
          userGesture: true,
          awaitPromise: true,
        },
        sessionId,
      );
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    },
    /** A driver on the page target whose URL contains `urlPart` (a tab the page
     * opened), once it exists; `close()` disposes it and detaches its session. */
    async openedTab(urlPart, timeoutMs = 5_000) {
      const t0 = Date.now();
      for (;;) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const t = targetInfos.find((x) => x.type === 'page' && x.url.includes(urlPart));
        if (t) {
          const attached = await cdp.send('Target.attachToTarget', {
            targetId: t.targetId,
            flatten: true,
          });
          const sub = pageDriver(cdp, attached.sessionId);
          sub.close = async () => {
            sub.dispose();
            await cdp
              .send('Target.detachFromTarget', { sessionId: attached.sessionId })
              .catch(() => {});
          };
          return sub;
        }
        if (Date.now() - t0 > timeoutMs) throw new Error(`no tab opened on ${urlPart}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    /** Set a field or select the way a user's edit ends: the value, then input and change. */
    async setValue(selector, value) {
      await d.until(`!!document.querySelector(${jsLiteral(selector)})`);
      await d.eval(`(() => {
        const el = document.querySelector(${jsLiteral(selector)});
        const proto = el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${jsLiteral(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    },
    /** Focus a field and insert text the way a keyboard does (Input.insertText). */
    async insertText(selector, text) {
      await d.eval(`document.querySelector(${jsLiteral(selector)}).focus()`);
      await cdp.send('Input.insertText', { text }, sessionId);
    },
    dispose() {
      cdp.ws.removeEventListener('message', onMessage);
    },
  };
  return d;
}
