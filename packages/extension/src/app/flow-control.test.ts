// The extension's FlowControl: the launch
// over the flow registry and history, the refusal of an unpersisted detached
// launch, the retirement of a finished flow, and the status read.
import {
  createFlowHistory,
  createFlowRegistry,
  createManualClock,
  createMemoryDetachedFlowStore,
  createMemoryFlowHistoryStore,
  MEASURE_KEY,
  type BridgeEventPayload,
  type FlowDialog,
  type FlowLaunch,
  type MeasureCarrier,
  type ToolDeps,
} from '@browser-link/core';
import { describe, expect, it } from 'vitest';
import { createExtensionFlowControl, LAUNCH_NOT_PERSISTED } from './flow-control.js';

function harness(
  title: Promise<string | undefined> = Promise.resolve('Shop'),
  openDialog?: () => FlowDialog | undefined,
) {
  const clock = createManualClock(1_000);
  const registry = createFlowRegistry(clock);
  const detached = createMemoryDetachedFlowStore();
  const emitted: BridgeEventPayload[] = [];
  const history = createFlowHistory({
    history: createMemoryFlowHistoryStore(),
    detached,
    clock,
    events: {
      emit: (_tabId, event) => {
        emitted.push(event);
        return true;
      },
    },
    onRecordLost: () => undefined,
  });
  const ended: [number, number][] = [];
  const flows = createExtensionFlowControl({
    tabId: 7,
    registry,
    history,
    clock,
    tabTitle: () => title,
    stepDeps: () => ({}) as ToolDeps,
    waitDeps: () => ({}) as ToolDeps,
    driver: () => {
      throw new Error('unused');
    },
    flowEnded: (tabId, endedAt) => {
      ended.push([tabId, endedAt]);
    },
    ...(openDialog === undefined ? {} : { openDialog }),
  });
  return { clock, registry, detached, history, flows, ended, emitted };
}

const launched = (value: FlowLaunch | { refused: string }): FlowLaunch => {
  if ('refused' in value) throw new Error(value.refused);
  return value;
};

describe('extension FlowControl', () => {
  it('registers a foreground run with its deadline and the tab title', async () => {
    const h = harness();
    const run = launched(
      await h.flows.start({ flowId: 'f1', steps: 2, detached: false, deadlineAt: 5_000 }),
    );
    await Promise.resolve();
    await Promise.resolve();
    const entry = h.registry.get('f1')!;
    expect(entry).toMatchObject({ tabId: 7, steps: 2, detached: false, title: 'Shop' });
    expect(entry.expiresAt).toBeUndefined();
    expect(run.startedAt).toBe(1_000);
    expect(run.expiresAt).toBeUndefined();
    expect(h.flows.detachedOnTab()).toBeUndefined();
    run.onProgress?.({ step: 2, steps: 2 });
    expect(h.registry.get('f1')!.progress).toEqual({ step: 2, steps: 2 });
    expect(await h.flows.status('f1')).toMatchObject({ flow_id: 'f1', state: 'running' });
  });

  it('mints a flow_ id when the server sent none, and a title failure is ignored', async () => {
    const h = harness(Promise.reject(new Error('No tab with id: 7')));
    launched(
      await h.flows.start({ flowId: undefined, steps: 1, detached: false, deadlineAt: undefined }),
    );
    const [running] = h.registry.listRunning(1_000);
    expect(running.flowId).toMatch(/^flow_[0-9a-f-]{36}$/);
  });

  it('a detached launch persists its record first, expires after the ceiling, and is the tab detached flow', async () => {
    const h = harness();
    const run = launched(
      await h.flows.start({ flowId: 'd1', steps: 3, detached: true, deadlineAt: undefined }),
    );
    expect(run.expiresAt).toBe(1_000 + 30 * 60_000);
    expect(h.flows.detachedOnTab()).toBe('d1');
    expect((await h.detached.list()).map((r) => r.flowId)).toEqual(['d1']);
    expect(run.shouldCancel()).toBe(false);
    h.registry.cancel('d1');
    expect(run.shouldCancel()).toBe(true);
  });

  it('refuses a detached launch whose record will not store, and unregisters it', async () => {
    const h = harness();
    h.detached.refuse = () => true;
    expect(
      await h.flows.start({ flowId: 'd2', steps: 1, detached: true, deadlineAt: undefined }),
    ).toEqual({ refused: LAUNCH_NOT_PERSISTED });
    expect(h.registry.get('d2')).toBeUndefined();
  });

  it('finish retires the run, restarts the idle window from its end and records it once', async () => {
    const h = harness();
    const run = launched(
      await h.flows.start({ flowId: 'f3', steps: 1, detached: false, deadlineAt: undefined }),
    );
    await h.clock.advance(250);
    run.finish(null);
    run.finish(null);
    expect(h.registry.get('f3')).toBeUndefined();
    expect(h.ended).toEqual([[7, 1_250]]);
  });

  it('a detached run finished with a carrier sends it on its flow-finished event, never in flow_status', async () => {
    const h = harness();
    const carrier: MeasureCarrier = {
      v: 1,
      steps: [
        {
          seq: 0,
          step: 0,
          iteration: null,
          inner: null,
          kind: 'click',
          outcome: 'error',
          stopped_by: null,
          error_class: 'not-found',
          duration_ms: 3,
        },
      ],
    };
    const run = launched(
      await h.flows.start({ flowId: 'd9', steps: 1, detached: true, deadlineAt: undefined }),
    );
    run.finish({ ok: true, steps_completed: 1, results: [{ ok: true }] }, carrier);
    expect(h.emitted.map((e) => [e.eventKind, e.data[MEASURE_KEY]])).toEqual([
      ['flow-finished', carrier],
    ]);
    const status = await h.flows.status('d9');
    expect(status).toMatchObject({ flow_id: 'd9', state: 'completed' });
    expect(status).not.toHaveProperty('measure');
    expect(status).not.toHaveProperty(MEASURE_KEY);
    expect((await h.detached.list())[0].measure).toEqual(carrier);
  });

  it("a run's steps read the tab's pending dialog, so a dialog stops the flow", () => {
    let dialog: FlowDialog | undefined;
    const h = harness(Promise.resolve('Shop'), () => dialog);
    const steps = h.flows.steps({ hidePasswordValues: false });
    expect(steps.openDialog?.()).toBeUndefined();
    dialog = { type: 'confirm', message: 'Sure?' };
    expect(steps.openDialog?.()).toEqual({ type: 'confirm', message: 'Sure?' });
    // Without a dialog source the steps carry none, as before.
    expect(harness().flows.steps({ hidePasswordValues: false })).not.toHaveProperty('openDialog');
  });

  it('a read_list step reads through the tab evaluator with the hide setting', async () => {
    const expressions: string[] = [];
    const rows = { total: 0, returned: 0, offset: 0, page_content: { rows: [] } };
    const h = harness();
    const flows = createExtensionFlowControl({
      tabId: 7,
      registry: h.registry,
      history: h.history,
      clock: h.clock,
      tabTitle: () => Promise.resolve('Shop'),
      stepDeps: () => ({}) as ToolDeps,
      waitDeps: () => ({}) as ToolDeps,
      driver: () =>
        ({
          evaluator: {
            evaluate: (expression: string) => {
              expressions.push(expression);
              return Promise.resolve(rows);
            },
          },
        }) as never,
      flowEnded: () => undefined,
    });
    const hidden = flows.steps({ hidePasswordValues: true });
    expect(await hidden.performReadList?.({ rows: 'li' })).toEqual({ ok: true, result: rows });
    expect(expressions[0]).toContain('"rows":"li"');
    expect(expressions[0]).toContain('"hideValues":true');
    await flows.steps({ hidePasswordValues: false }).performReadList?.({ rows: 'li' });
    expect(expressions[1]).not.toContain('"hideValues":true');
    // The flow's stop flag ends a min_rows wait at its next poll.
    const waiting = flows
      .steps({ hidePasswordValues: false, stopWaiting: () => true })
      .performReadList?.({ rows: 'li', min_rows: 5, timeout_ms: 30_000 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await h.clock.advance(100);
    expect(await waiting).toEqual({
      ok: false,
      error: 'cancelled',
      errorClass: 'other',
      cancelled: true,
    });
    expect(expressions).toHaveLength(3);
  });

  it('an id neither the registry nor the records know is unknown', async () => {
    const h = harness();
    expect(await h.flows.status('nope')).toEqual({
      flow_id: 'nope',
      state: 'unknown',
      detached: false,
    });
  });
});
