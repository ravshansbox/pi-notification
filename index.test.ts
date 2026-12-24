import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

type Ctx = { mode: string; isIdle: () => boolean };
type Handler = (event: unknown, ctx: Ctx) => unknown;

function settle(
  env: Record<string, string | undefined>,
  event = 'agent_settled',
  mode = 'tui',
  idle = false,
  payload: Record<string, unknown> = {},
): string {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, h: Handler) => {
      handlers.set(event, h);
    },
  } as unknown as ExtensionAPI;
  extension(pi);

  const original = { TMUX: process.env['TMUX'] };
  const write = process.stdout.write;
  let output = '';
  process.stdout.write = ((chunk: string) => {
    output += chunk;
    return true;
  }) as typeof process.stdout.write;
  if (env['TMUX'] === undefined) delete process.env['TMUX'];
  else process.env['TMUX'] = env['TMUX'];
  try {
    handlers.get(event)?.({ type: event, ...payload }, { mode, isIdle: () => idle });
  } finally {
    process.stdout.write = write;
    if (original.TMUX === undefined) delete process.env['TMUX'];
    else process.env['TMUX'] = original.TMUX;
  }
  return output;
}

test('sends an OSC 777 notification when the agent settles', () => {
  assert.equal(settle({}), '\x1b]777;notify;Pi;Ready\x07');
});

test('wraps the notification for tmux passthrough', () => {
  assert.equal(
    settle({ TMUX: '/tmp/tmux-501/default,1,0' }),
    '\x1bPtmux;\x1b\x1b]777;notify;Pi;Ready\x07\x1b\\',
  );
});

test('does not notify without a UI', () => {
  for (const mode of ['print', 'json']) {
    assert.equal(settle({}, 'agent_settled', mode), '', mode);
  }
});

test('sends an OSC 777 notification when a UI prompt starts', () => {
  assert.equal(settle({}, 'ui_prompt_start'), '\x1b]777;notify;Pi;Ready\x07');
});

test('does not notify in RPC mode', () => {
  assert.equal(settle({}, 'agent_settled', 'rpc'), '');
});

test('does not notify when the user aborts the run', () => {
  assert.equal(settle({}, 'agent_settled', 'tui', false, { aborted: true }), '');
});

test('does not notify when a UI prompt starts while the agent is idle', () => {
  assert.equal(settle({}, 'ui_prompt_start', 'tui', true), '');
});

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a user in another tmux window with the README tmux config receives the notification when the agent settles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-notification-'));
  const socket = join(directory, 'socket');
  const trigger = join(directory, 'trigger');
  const config = join(directory, 'tmux.conf');
  const agent = join(directory, 'agent.mjs');
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  writeFileSync(config, /```tmux\n([\s\S]*?)```/.exec(readme)![1]!);
  writeFileSync(
    agent,
    `import { existsSync } from 'node:fs';
import extension from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
const handlers = new Map();
extension({ on: (name, handler) => handlers.set(name, handler) });
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(trigger)})) return;
  clearInterval(timer);
  handlers.get('agent_settled')({ aborted: false }, { mode: 'tui', isIdle: () => true });
  process.stdout.write('agent-settled');
  setInterval(() => {}, 1000);
}, 10);
`,
  );
  const environment: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color' };
  delete environment['TMUX'];
  const tmux = (...argumentList: string[]) =>
    execFileSync('tmux', ['-S', socket, ...argumentList], { env: environment, encoding: 'utf8' });
  let output = '';
  try {
    const agentPane = tmux(
      '-f',
      config,
      'new-session',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-s',
      'work',
      `${process.execPath} ${agent}`,
    ).trim();
    const client = spawn(
      'python3',
      ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', 'tmux', '-S', socket, 'attach'],
      { env: environment, stdio: ['pipe', 'pipe', 'inherit'] },
    );
    client.stdout.on('data', (chunk) => (output += chunk.toString('latin1')));
    await waitFor(() => tmux('list-clients').trim() !== '');
    tmux('new-window', '-t', 'work', 'cat');
    writeFileSync(trigger, '');
    await waitFor(() => tmux('capture-pane', '-p', '-t', agentPane).includes('agent-settled'));
    tmux('send-keys', '-t', 'work', 'sentinel', 'Enter');
    await waitFor(() => output.includes('sentinel'));
    assert.ok(
      output.includes('\x1b]777;notify;Pi;Ready\x07'),
      'the terminal did not receive the OSC 777 notification',
    );
  } finally {
    tmux('kill-server');
    rmSync(directory, { recursive: true, force: true });
  }
});
