// The bench's agent: the Claude Code CLI in print mode, given the task
// sentence and only the browser-link tools of the run's isolated server.
// The flags and environment that keep everything else out are built here,
// as plain data, so tests can pin them; BENCH.md says why each one is there.
import { spawn } from 'node:child_process';
import { isolationProblems, parseStream, SERVER_NAME, transcriptMetrics } from './metrics.mjs';

/** The fixed protocol around every task sentence. The last line is what
 * metrics.mjs parseClaim reads; nothing here hints at how to do the task. */
export function taskPrompt(goal) {
  return [
    'A browser tab is already open on the website for this task. Use the browser tools to do it.',
    '',
    `Task: ${goal}`,
    '',
    'When you have finished, end your final message with exactly one line: "RESULT: DONE" if the task is done, or "RESULT: NOT DONE" if it is not.',
  ].join('\n');
}

/** Environment keys the MCP server needs to start on each platform. */
const PASS_THROUGH = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR'];

/**
 * The `--mcp-config` document: one stdio server, the built CLI under test,
 * with the run's isolated ports, data dir and HOME (`isolated`, the keys of
 * lib.mjs isolatedServerEnv) and only the platform keys of PASS_THROUGH from
 * `base`, so no other secret of the caller's environment lands in the file.
 */
export function mcpConfig({ nodePath, serverCli, isolated }, base = process.env) {
  const env = {};
  for (const k of PASS_THROUGH) if (typeof base[k] === 'string') env[k] = base[k];
  return {
    mcpServers: {
      [SERVER_NAME]: {
        type: 'stdio',
        command: nodePath,
        args: [serverCli],
        env: { ...env, ...isolated },
      },
    },
  };
}

/** The argv after the `claude` binary for one run. */
export function claudeArgs({ prompt, model, mcpConfigPath, maxBudgetUsd, bare = false }) {
  const args = [
    '-p',
    prompt,
    '--model',
    model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfigPath,
    '--tools',
    '',
    '--allowedTools',
    `mcp__${SERVER_NAME}`,
    '--permission-mode',
    'dontAsk',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--no-chrome',
  ];
  if (bare) args.push('--bare');
  if (maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(maxBudgetUsd));
  return args;
}

/**
 * What every session pays before any action (BENCH.md "Session payload"):
 * the number of tools and the UTF-8 bytes of the tools/list payload over all
 * its pages, and of the server instructions. Bytes only: no token count.
 */
export async function mcpPayloadSizes(client) {
  const tools = [];
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...(page.tools ?? []));
    cursor = page.nextCursor;
  } while (cursor);
  const instructions = client.getInstructions?.() ?? '';
  return {
    tools_count: tools.length,
    tools_bytes: Buffer.byteLength(JSON.stringify(tools), 'utf8'),
    instructions_bytes: Buffer.byteLength(String(instructions), 'utf8'),
    tokens: null,
  };
}

/** The variables added to the caller's environment for the claude process. */
export const CLAUDE_ENV = Object.freeze({
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  ENABLE_TOOL_SEARCH: 'false',
});

/**
 * Run claude once and parse its stream as it arrives. Kills it at once when
 * the `system/init` event shows a leak (a tool outside browser-link, another
 * MCP server, a hook), and after `timeoutMs`. Resolves with the metrics,
 * the isolation problems, the exit code and whether it timed out; the raw
 * transcript is never kept.
 */
export function runClaude({ bin, args, cwd, env, timeoutMs, spawnFn = spawn, navCommits }) {
  return new Promise((resolveRun) => {
    const child = spawnFn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buffer = '';
    const events = [];
    // When the harness read each event (Date.now, the nav watch's clock).
    const times = [];
    let stderrTail = '';
    let timedOut = false;
    let leak = null;
    const kill = () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const take = (text) => {
      const { events: got } = parseStream(text);
      for (const e of got) {
        events.push(e);
        times.push(Date.now());
        if (
          !leak &&
          e?.type === 'system' &&
          (e.subtype === 'init' || /hook/i.test(String(e.subtype)))
        ) {
          const problems = isolationProblems(transcriptMetrics(events).isolation);
          if (problems.length) {
            leak = problems;
            kill();
          }
        }
      }
    };
    child.stdout.on('data', (d) => {
      buffer += String(d);
      const cut = buffer.lastIndexOf('\n');
      if (cut >= 0) {
        take(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 1);
      }
    });
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + String(d)).slice(-2000);
    });
    let finished = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      take(buffer);
      const metrics = transcriptMetrics(events, { times, commits: navCommits?.() });
      resolveRun({
        exitCode: code,
        timedOut,
        metrics,
        isolation: leak ?? isolationProblems(metrics.isolation),
        stderrTail,
      });
    };
    child.on('error', (e) => {
      stderrTail += String(e?.message ?? e);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
