import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeActivityDb, getActivityDb } from '../activity/db.js';
import { recordFlowSteps } from '../activity/flow-steps.js';
import { countInRange, record } from '../activity/queries.js';
import { EpisodeTracker } from '../activity/episodes.js';
import type { StepRecord } from '../generated/core/index.js';
import { localDayToUtc, parseDuration, runActivityCommand } from './activity.js';
import type { ActivityInput } from '../activity/types.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'browser-link-activity-cli-'));
  process.env.BROWSER_LINK_DATA_DIR = dataDir;
});

afterEach(() => {
  closeActivityDb();
  delete process.env.BROWSER_LINK_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

function row(over: Partial<ActivityInput> = {}): ActivityInput {
  return {
    tool: 'browser.click',
    tabId: 'tab_1',
    transport: 'extension',
    url: 'https://example.com/a',
    title: 'A',
    agent: 'claude-code',
    agentPid: 1,
    selector: '#go',
    payload: null,
    outcome: 'ok',
    error: null,
    durationMs: 10,
    flowId: null,
    ...over,
  };
}

/**
 * The storage/display contract, pinned.
 *
 * The DB stores UTC. Everything the operator types is their LOCAL calendar day
 * and everything they read is their LOCAL time. These tests exist because the
 * CLI and the extension window originally disagreed about that — the same
 * `--to 2026-07-31` selected different rows in each — and a mismatch like that
 * is invisible until it silently spares or deletes a day of history.
 */
describe('local-day → UTC boundary', () => {
  test('start and end of a local day bracket that whole day', () => {
    const start = localDayToUtc('2026-07-31', 'start');
    const end = localDayToUtc('2026-07-31', 'end');
    expect(new Date(start).getTime()).toBeLessThan(new Date(end).getTime());
    // Exactly one day minus the final millisecond.
    expect(new Date(end).getTime() - new Date(start).getTime()).toBe(86_400_000 - 1);
  });

  test('the boundaries are the LOCAL day, not the UTC one', () => {
    const start = new Date(localDayToUtc('2026-07-31', 'start'));
    // Whatever the host offset is, midnight local on the 31st is what was asked
    // for — and a naive `${day}T00:00:00.000Z` would only agree at UTC+0.
    expect(start.getFullYear()).toBe(2026);
    expect(start.getMonth()).toBe(6);
    expect(start.getDate()).toBe(31);
    expect(start.getHours()).toBe(0);
    expect(start.getMinutes()).toBe(0);
  });

  test('an end-of-day bound includes an action recorded during that day', () => {
    const stored = record(row());
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
      today.getDate(),
    ).padStart(2, '0')}`;
    // The row was written moments ago, so "everything up to the end of today,
    // local" must include it. With a UTC-anchored bound this is the assertion
    // that fails for anyone west of Greenwich late in the day.
    expect(countInRange({ to: localDayToUtc(day, 'end') })).toBe(1);
    expect(stored).not.toBeNull();
  });
});

describe('runActivityCommand', () => {
  test('an empty trail says so rather than printing a bare table', () => {
    expect(runActivityCommand([])).toContain('No activity recorded yet.');
  });

  test('lists recorded actions newest first', () => {
    record(row({ selector: '#first' }));
    record(row({ selector: '#second' }));
    const out = runActivityCommand([]);
    expect(out.indexOf('#second')).toBeLessThan(out.indexOf('#first'));
  });

  test('--failed narrows to errors', () => {
    record(row({ selector: '#ok' }));
    record(row({ selector: '#bad', outcome: 'error', error: 'boom' }));
    const out = runActivityCommand(['--failed']);
    expect(out).toContain('#bad');
    expect(out).not.toContain('#ok');
  });

  test('stats reports rows and a size', () => {
    record(row());
    const out = runActivityCommand(['stats']);
    expect(out).toContain('Actions stored');
    expect(out).toContain('Size on disk');
  });

  test('clear over a range counts first and refuses without --yes', () => {
    record(row());
    const out = runActivityCommand(['clear', '--to', '2999-01-01']);
    expect(out).toContain('permanently delete');
    expect(out).toContain('--yes');
    // Nothing was deleted by the refusal.
    expect(countInRange({})).toBe(1);
  });

  test('clear over a range with --yes deletes', () => {
    record(row());
    expect(runActivityCommand(['clear', '--to', '2999-01-01', '--yes'])).toContain('Removed');
    expect(countInRange({})).toBe(0);
  });

  test('wiping everything still demands --yes', () => {
    record(row());
    expect(runActivityCommand(['clear'])).toContain('--yes');
    expect(countInRange({})).toBe(1);
  });

  test('help is available in both languages', () => {
    expect(runActivityCommand(['help'])).toContain('browser-link activity');
    expect(runActivityCommand(['help'], 'es')).toContain('Acciones recientes');
  });
});

describe('parseDuration', () => {
  test.each([
    ['30m', 1_800_000],
    ['12h', 43_200_000],
    ['7d', 604_800_000],
  ])('%s', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  test.each(['', '7', 'd', '0d', '-3d', '7w', '03/04'])('rejects %s', (input) => {
    expect(parseDuration(input)).toBeNull();
  });
});

describe('activity report', () => {
  function seedReport(): void {
    record(row({ selector: '.done', tool: 'browser.wait_for', flag: 'unmatched', agentId: 's-1' }));
    record(
      row({
        tool: 'browser.evaluate',
        selector: null,
        outcome: 'error',
        error: "Tool 'browser.evaluate' timed out after 30000ms",
        flag: 'timeout',
        agentId: 's-1',
      }),
    );
    record(row({ agent: 'opencode', agentId: 's-2' }));
  }

  test('prints the friction report in English', () => {
    seedReport();
    expect(runActivityCommand(['report'])).toBe(
      [
        'Friction report: 3 actions, 1 errors, 1 timeouts, 1 evaluate calls',
        '',
        'Flags',
        '  timeout             1',
        '  unmatched           1',
        '',
        'Errors by tool',
        '  browser.evaluate    1',
        '',
        'Top failing targets',
        '  TARGET                          TOOL                      COUNT   LAST FLAG',
        '  .done                           browser.wait_for          1       unmatched',
        '',
        'Sessions',
        '  SESSION                               AGENT           ACTIONS   ERRORS   FLAGS',
        '  s-2                                   opencode        1         0        —',
        '  s-1                                   claude-code     2         1        timeout 1, unmatched 1',
        '',
        'Cost and map usage',
        '  result bytes            0 B',
        '  evaluate share          33%',
        '  list_tabs calls         0',
        '  map.recall calls        0',
        '  readers run             0',
      ].join('\n'),
    );
  });

  test('prints the friction report in Spanish', () => {
    seedReport();
    expect(runActivityCommand(['report'], 'es')).toBe(
      [
        'Informe de fricción: 3 acciones, 1 errores, 1 timeouts, 1 llamadas a evaluate',
        '',
        'Señales',
        '  timeout             1',
        '  unmatched           1',
        '',
        'Errores por herramienta',
        '  browser.evaluate    1',
        '',
        'Objetivos que más fallan',
        '  OBJETIVO                        HERRAMIENTA               VECES   ÚLTIMA SEÑAL',
        '  .done                           browser.wait_for          1       unmatched',
        '',
        'Sesiones',
        '  SESIÓN                                AGENTE          ACCIONES  ERRORES  SEÑALES',
        '  s-2                                   opencode        1         0        —',
        '  s-1                                   claude-code     2         1        timeout 1, unmatched 1',
        '',
        'Coste y uso del mapa',
        '  bytes de resultados     0 B',
        '  cuota de evaluate       33%',
        '  llamadas a list_tabs    0',
        '  llamadas a map.recall   0',
        '  lectores ejecutados     0',
      ].join('\n'),
    );
  });

  test('prints result bytes by tool and the map counters, in both languages', () => {
    record(row({ tool: 'browser.evaluate', selector: null, resultBytes: 3000 }));
    record(row({ tool: 'browser.map.recall', tabId: null, selector: null, resultBytes: 200 }));
    record(row({ tool: 'browser.list_tabs', tabId: null, selector: null, resultBytes: 100 }));
    record(row({ tool: 'browser.read', selector: null, resultBytes: 50 }));
    const en = runActivityCommand(['report']).split('\n');
    expect(en.slice(en.indexOf('Cost and map usage'))).toEqual([
      'Cost and map usage',
      '  result bytes            3.3 KB',
      '  evaluate share          25%',
      '  list_tabs calls         1',
      '  map.recall calls        1',
      '  readers run             1',
      '',
      'Result bytes by tool',
      '  browser.evaluate        2.9 KB',
      '  browser.map.recall      200 B',
      '  browser.list_tabs       100 B',
      '  browser.read            50 B',
    ]);
    const es = runActivityCommand(['report'], 'es').split('\n');
    expect(es.slice(es.indexOf('Bytes de resultados por herramienta'))).toEqual([
      'Bytes de resultados por herramienta',
      '  browser.evaluate        2.9 KB',
      '  browser.map.recall      200 B',
      '  browser.list_tabs       100 B',
      '  browser.read            50 B',
    ]);
  });

  test('--agent narrows to one session id', () => {
    seedReport();
    const out = runActivityCommand(['report', '--agent', 's-2']);
    expect(out).toContain('Friction report: 1 actions, 0 errors');
    expect(out).not.toContain('s-1');
  });

  test('--since accepts a duration and an ISO date', () => {
    seedReport();
    expect(runActivityCommand(['report', '--since', '1h'])).toContain('3 actions');
    expect(runActivityCommand(['report', '--since', '2999-01-01T00:00:00Z'])).toContain(
      'No activity recorded yet.',
    );
  });

  test('an unreadable --since is refused, not ignored', () => {
    expect(runActivityCommand(['report', '--since', 'yesterday'])).toContain(
      'Could not read "yesterday"',
    );
  });

  test('an empty trail says so', () => {
    expect(runActivityCommand(['report'])).toContain('No activity recorded yet.');
  });

  test('help documents the report in both languages', () => {
    expect(runActivityCommand(['help'])).toContain('browser-link activity report');
    expect(runActivityCommand(['help'], 'es')).toContain('browser-link activity report');
  });
});

describe('flow step outcomes (measurement)', () => {
  const step = (seq: number, over: Partial<StepRecord> = {}): StepRecord => ({
    seq,
    step: seq,
    iteration: null,
    inner: null,
    kind: 'click',
    outcome: 'ok',
    stopped_by: null,
    error_class: null,
    duration_ms: 10 + seq,
    ...over,
  });

  function seedFlow(): void {
    record(row({ tool: 'browser.flow', selector: null, flowId: 'flow_1', agentId: 's-1' }));
    recordFlowSteps('flow_1', {
      v: 1,
      steps: [
        step(0, { kind: 'repeat' }),
        step(1, {
          iteration: 0,
          inner: 1,
          kind: 'wait_for',
          outcome: 'error',
          error_class: 'timeout',
        }),
        step(2, { kind: 'press', outcome: 'not-run', stopped_by: 'cancelled', duration_ms: null }),
      ],
      steps_dropped: 7,
    });
  }

  test('activity --flow <id> --steps lists the step records in order', () => {
    seedFlow();
    expect(runActivityCommand(['--flow', 'flow_1', '--steps'])).toBe(
      [
        'SEQ   STEP  ITER  INNER   KIND       OUTCOME   DETAIL            MS      CAND  VIA   SHARE',
        '0     0     —     —       repeat     ok        —                 10      —     —     —',
        '1     1     0     1       wait_for   error     timeout           11      —     —     —',
        '2     2     —     —       press      not-run   cancelled         —       —     —     —',
        '',
        'flow_1: 3 step records, 7 ok steps not kept.',
      ].join('\n'),
    );
    expect(runActivityCommand(['--flow', 'flow_1', '--steps'], 'es')).toContain(
      'flow_1: 3 registros de pasos, 7 pasos ok no guardados.',
    );
  });

  test('--steps needs --flow, and an unknown flow says it has no records', () => {
    expect(runActivityCommand(['--steps'])).toBe('--steps needs --flow <id>.');
    expect(runActivityCommand(['--flow', 'nope', '--steps'])).toBe(
      'No step records for flow nope.',
    );
  });

  test('the report adds a flow steps section only when steps were recorded', () => {
    seedFlow();
    const en = runActivityCommand(['report']).split('\n');
    expect(en.slice(en.indexOf('Flow steps'))).toEqual([
      'Flow steps',
      '  flows measured          1',
      '  step records            3',
      '  ok / error / not run    1 / 1 / 1',
      '  ok steps not kept       7',
      '',
      'Step errors by class',
      '  timeout             1',
    ]);
    const es = runActivityCommand(['report'], 'es').split('\n');
    expect(es).toContain('Pasos de flows');
    expect(es).toContain('Errores de pasos por clase');
  });

  test('find steps show their resolution, and the report adds a find resolution section', () => {
    const resolution = (
      candidates: number,
      via: boolean | null,
      share: 'whole' | 'most' | 'part' | 'fragment' | null,
      considered?: number,
    ) => ({
      by: 'text' as const,
      candidates,
      ...(considered === undefined ? {} : { considered }),
      exact: false,
      via_descendant: via,
      needle_share: share,
    });
    record(row({ tool: 'browser.flow', selector: null, flowId: 'flow_2', agentId: 's-1' }));
    recordFlowSteps('flow_2', {
      v: 1,
      steps: [
        step(0, { kind: 'find', resolution: resolution(1, true, 'fragment', 3) }),
        step(1, {
          kind: 'find',
          outcome: 'error',
          error_class: 'multiple-matches',
          resolution: resolution(4, null, null),
        }),
      ],
    });
    record({
      ...row({ tool: 'browser.find', selector: null }),
      resolution: resolution(0, null, null),
    });
    record({
      ...row({ tool: 'browser.find', selector: null }),
      resolution: resolution(1, false, 'whole', 2),
    });

    expect(runActivityCommand(['--flow', 'flow_2', '--steps']).split('\n').slice(1, 3)).toEqual([
      '0     0     —     —       find       ok        —                 10      1     yes   fragment',
      '1     1     —     —       find       error     multiple-matches  11      4     —     —',
    ]);
    const en = runActivityCommand(['report']).split('\n');
    expect(en.slice(en.indexOf('Find resolution'))).toEqual([
      'Find resolution',
      '  text finds measured     4',
      '  none / one / several    1 / 2 / 1',
      '  one match via a child   1',
      '',
      'One match picked among several',
      '  2 matches           1',
      '  3 matches           1',
      '',
      'One match by needle share',
      '  whole               1',
      '  fragment            1',
    ]);
    const es = runActivityCommand(['report'], 'es');
    expect(es).toContain('Resolución de find');
    expect(es).toContain('  3 coincidencias     1');
    expect(runActivityCommand(['--flow', 'flow_2', '--steps'], 'es')).toContain('sí');
  });

  test('help documents --steps in both languages', () => {
    expect(runActivityCommand(['help'])).toContain('--steps');
    expect(runActivityCommand(['help'], 'es')).toContain('--steps');
  });
});

describe('existing subcommands keep their output', () => {
  test('list renders the same columns, ignoring flag and agent id', () => {
    record(row({ selector: '#a', flag: 'unsettled', agentId: 's-1' }));
    const out = runActivityCommand([]);
    expect(out.split('\n')[0]).toMatch(/^WHEN\s+AGENT\s+TOOL\s+TARGET\s+RESULT$/);
    expect(out).toContain('#a');
    expect(out).toContain('ok 10ms');
    expect(out).not.toContain('unsettled');
    expect(out).toContain('Showing 1 of 1 recorded actions.');
  });

  test('csv export keeps exactly the previous columns', () => {
    record(row({ flag: 'timeout', agentId: 's-1', resultBytes: 42 }));
    const out = join(dataDir, 'out.csv');
    runActivityCommand(['export', '--format', 'csv', '--out', out]);
    expect(readFileSync(out, 'utf8').split('\n')[0]).toBe(
      'id,at,tool,tabId,transport,url,title,agent,agentPid,selector,payload,outcome,error,durationMs,flowId',
    );
  });
});

/* Every `clear` form compacts the file after deleting, or says it did not. */
describe('clear compacts the database file', () => {
  const OLD_AT = '2000-01-01T00:00:00.000Z';

  function seedOld(selector = '#secret-selector-text'): void {
    record(row({ selector }));
    getActivityDb().prepare('UPDATE activity SET at = ?').run(OLD_AT);
  }

  test.each([
    ['--older-than', ['clear', '--older-than', '1d']],
    ['--from/--to with --yes', ['clear', '--from', '1999-01-01', '--to', '2999-01-01', '--yes']],
    ['bare clear --yes', ['clear', '--yes']],
  ])('%s deletes, compacts once, and keeps its output', (_label, argv) => {
    seedOld();
    const compact = vi.fn();
    expect(runActivityCommand(argv, 'en', { compact })).toBe('Removed 1 actions from the trail.');
    expect(compact).toHaveBeenCalledOnce();
    expect(countInRange({})).toBe(0);
  });

  test.each([
    ['--older-than', ['clear', '--older-than', '1d']],
    ['--from/--to with --yes', ['clear', '--from', '1999-01-01', '--to', '1999-01-02', '--yes']],
    ['bare clear --yes', ['clear', '--yes']],
  ])('%s compacts even when nothing matched', (_label, argv) => {
    const compact = vi.fn();
    expect(runActivityCommand(argv, 'en', { compact })).toBe('Nothing to remove.');
    expect(compact).toHaveBeenCalledOnce();
  });

  test('a refusal without --yes deletes nothing and compacts nothing', () => {
    seedOld();
    const compact = vi.fn();
    runActivityCommand(['clear'], 'en', { compact });
    runActivityCommand(['clear', '--to', '2999-01-01'], 'en', { compact });
    expect(compact).not.toHaveBeenCalled();
    expect(countInRange({})).toBe(1);
  });

  test.each([
    ['en', ['clear', '--yes'], 'old text may remain'],
    ['es', ['clear', '--yes'], 'puede quedar texto viejo'],
    ['en', ['clear', '--older-than', '1d'], 'old text may remain'],
    ['en', ['clear', '--to', '2999-01-01', '--yes'], 'old text may remain'],
  ] as const)(
    'a compaction that throws (%s, %j) fails with the rows-deleted message',
    (language, argv, phrase) => {
      seedOld();
      const compact = () => {
        throw new Error('database is locked');
      };
      let message = '';
      try {
        runActivityCommand([...argv], language, { compact });
      } catch (error) {
        message = (error as Error).message;
      }
      // The top-level handler of cli.ts prints a thrown message on stderr and
      // exits 1.
      expect(message).toContain(phrase);
      expect(message).toContain('database is locked');
      expect(countInRange({})).toBe(0);
    },
  );

  test('the failure message says what to do', () => {
    seedOld();
    expect(() =>
      runActivityCommand(['clear', '--yes'], 'en', {
        compact: () => {
          throw new Error('busy');
        },
      }),
    ).toThrow(/Close the running server.*run the command again/);
  });

  test('after a successful clear the deleted text is not in the file bytes', () => {
    const needle = 'NEEDLE-4f9a1c-should-not-survive';
    seedOld(`#${needle}`);
    const db = getActivityDb();
    db.pragma('wal_checkpoint(TRUNCATE)');
    const files = () => ['activity.db', 'activity.db-wal'].map((f) => join(dataDir, f));
    const bytes = () =>
      files()
        .filter((f) => existsSync(f))
        .map((f) => readFileSync(f).toString('latin1'))
        .join('');
    expect(bytes()).toContain(needle);
    runActivityCommand(['clear', '--yes']);
    expect(bytes()).not.toContain(needle);
  });
});

// Episodes on the CLI: `--episode <id>`
// filters the list, and the report adds an episodes section.
describe('episodes on the CLI', () => {
  const T0 = 1_700_000_000_000;
  function seedEpisodes(): string[] {
    const tracker = new EpisodeTracker();
    const at = (agentId: string, startedAt: number, extra: object = {}) =>
      record(
        {
          ...row({ selector: `#${agentId}-${startedAt}`, agentId }),
          episode: {
            agentId,
            pid: agentId === 'primary' ? 1 : 2,
            binary: 'node',
            startedAt,
            endedAt: startedAt + 10,
            ...extra,
          },
        },
        undefined,
        tracker,
      );
    at('primary', T0, { task: 'checkout' });
    at('primary', T0 + 1000, { endsEpisode: true });
    at('primary', T0 + 2000);
    at('s-1', T0, { task: 'one' });
    at('s-1', T0 + 1000, { task: 'two' });
    return (
      getActivityDb().prepare('SELECT episode_id FROM episodes ORDER BY rowid').all() as {
        episode_id: string;
      }[]
    ).map((e) => e.episode_id);
  }

  test('activity --episode <id> lists only that episode', () => {
    const [first] = seedEpisodes();
    const out = runActivityCommand(['--episode', first!]);
    expect(out).toContain('#primary-1700000000000');
    expect(out).toContain('#primary-1700000001000');
    expect(out).not.toContain('#primary-1700000002000');
    expect(out).toContain('Showing 2 of 2 recorded actions.');
  });

  test('the report adds an episodes section only when episodes were recorded', () => {
    expect(runActivityCommand(['report'])).not.toContain('Episodes');
    seedEpisodes();
    const en = runActivityCommand(['report']).split('\n');
    expect(en.slice(en.indexOf('Episodes'))).toEqual([
      'Episodes',
      '  episodes                4',
      '  wrap-up/idle/retask     1 / 0 / 1',
      '  still open              2',
      '  with a task             3',
      '',
      'Episodes by session',
      '  primary             2',
      '  s-1                 2',
    ]);
    const es = runActivityCommand(['report'], 'es');
    expect(es).toContain('Episodios');
    expect(runActivityCommand(['report', '--agent', 's-1'])).toContain(
      '  episodes                2',
    );
  });

  test('help documents --episode in both languages', () => {
    expect(runActivityCommand(['help'])).toContain('--episode <id>');
    expect(runActivityCommand(['help'], 'es')).toContain('--episode <id>');
  });
});

// The report's reading numbers.
describe('reading numbers in the report', () => {
  const T0 = 1_700_000_000_000;
  function seedReading(): void {
    const tracker = new EpisodeTracker();
    let n = 0;
    const at = (tool: string, over: Partial<ActivityInput> = {}) => {
      n += 1;
      record(
        {
          ...row({ tool, selector: null, agentId: 's-1', ...over }),
          episode: { agentId: 's-1', pid: 2, binary: 'node', startedAt: T0 + n, endedAt: T0 + n },
        },
        undefined,
        tracker,
      );
    };
    at('browser.flow'); // followed by an evaluate
    at('browser.evaluate');
    at('browser.flow'); // followed by a structural read
    at('browser.read', { selector: 'li.item' });
    at('browser.read'); // a stored reader
    at('browser.evaluate');
  }

  test('prints the post-flow share with its denominator, adoption and the per-episode share', () => {
    seedReading();
    const en = runActivityCommand(['report']).split('\n');
    const start = en.indexOf('Reading and flows');
    expect(en.slice(start, start + 7)).toEqual([
      'Reading and flows',
      '  evaluate after a flow   50% (1 of 2)',
      '  structural reads        1',
      '  stored reader runs      1',
      '  flows with read_list    0',
      '  episodes with evaluate  1 / 1',
      '',
    ]);
    expect(en[start + 7]).toBe('Evaluate share per episode (most first)');
    expect(en[start + 8]).toMatch(/^ {2}ep_[0-9a-f-]{36} +2 of 6 \(33%\)$/);
    // The existing line keeps its meaning: every browser.read call.
    expect(en).toContain('  readers run             2');
  });

  test('says n/a, not 0%, when no flow was followed, and prints in Spanish', () => {
    const tracker = new EpisodeTracker();
    record(
      {
        ...row({ selector: null, agentId: 's-1' }),
        episode: { agentId: 's-1', pid: 2, binary: 'node', startedAt: T0, endedAt: T0 },
      },
      undefined,
      tracker,
    );
    expect(runActivityCommand(['report'])).toContain('  evaluate after a flow   n/a (0 of 0)');
    const es = runActivityCommand(['report'], 'es');
    expect(es).toContain('Lectura y flows');
    expect(es).toContain('n/d (0 de 0)');
  });

  test('a trail with no episode, structural read or read_list flow prints no reading section (stored readers alone do not add it)', () => {
    record(row({ tool: 'browser.read', selector: null, agentId: 's-1' }));
    expect(runActivityCommand(['report'])).not.toContain('Reading and flows');
  });
});

// The wrap_up section (map learning loop design, step 0): step 1 against
// step 2 calls, items applied and rejected, and rejections by curation rule,
// from the structural columns of the `browser.wrap_up` rows. CLI only.
describe('wrap_up in the report (learning loop, step 0)', () => {
  type WrapUp = { step: 1 | 2; applied: number | null; rejected: Record<number, number> | null };
  function wrapUp(wrap: WrapUp | undefined, over: Partial<ActivityInput> = {}): void {
    record({
      ...row({ tool: 'browser.wrap_up', selector: null, tabId: null, url: null, title: null }),
      agentId: 's-1',
      ...over,
      ...(wrap === undefined ? {} : { wrapUp: wrap }),
    } as ActivityInput);
  }

  function seedWrapUps(): void {
    wrapUp({ step: 1, applied: null, rejected: null });
    wrapUp({ step: 2, applied: 2, rejected: { 1: 2, 4: 1 } });
    wrapUp({ step: 1, applied: null, rejected: null });
    wrapUp({ step: 2, applied: 1, rejected: { 4: 1, 7: 1 } });
    wrapUp({ step: 2, applied: 0, rejected: {} }, { agentId: 's-2' });
  }

  test('prints step 1 and step 2 calls, applied and rejected items, and rejections by rule', () => {
    seedWrapUps();
    const en = runActivityCommand(['report']).split('\n');
    expect(en.slice(en.indexOf('Wrap-up'))).toEqual([
      'Wrap-up',
      '  step 1 / step 2 calls   2 / 3',
      '  items applied           3',
      '  items rejected          5',
      '',
      'Rejections by rule',
      '  rule 1              2',
      '  rule 4              2',
      '  rule 7              1',
    ]);
    const es = runActivityCommand(['report'], 'es');
    expect(es).toContain('Rechazos por regla');
    expect(es).toContain('  regla 4             2');
  });

  test('--agent narrows the wrap_up section to one session', () => {
    seedWrapUps();
    const en = runActivityCommand(['report', '--agent', 's-2']).split('\n');
    expect(en.slice(en.indexOf('Wrap-up'))).toEqual([
      'Wrap-up',
      '  step 1 / step 2 calls   0 / 1',
      '  items applied           0',
      '  items rejected          0',
    ]);
  });

  test('a trail without structural wrap_up rows prints exactly what it printed before', () => {
    // Rows from before the columns existed (and every other tool) add no
    // section: the report is byte-for-byte the previous one.
    record(row({ selector: '.done', tool: 'browser.wait_for', flag: 'unmatched', agentId: 's-1' }));
    wrapUp(undefined);
    const report = runActivityCommand(['report']);
    expect(report).not.toContain('Wrap-up');
    expect(report).not.toContain('Rejections by rule');
    expect(report.split('\n').slice(-6)).toEqual([
      'Cost and map usage',
      '  result bytes            0 B',
      '  evaluate share          0%',
      '  list_tabs calls         0',
      '  map.recall calls        0',
      '  readers run             0',
    ]);
  });
});
