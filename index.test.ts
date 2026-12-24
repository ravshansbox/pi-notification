import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

type Ctx = { mode: string; isIdle: () => boolean };
type Handler = (event: unknown, ctx: Ctx) => unknown;

function settle(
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

  const original = process.env['TMUX'];
  const write = process.stdout.write;
  let output = '';
  process.stdout.write = ((chunk: string) => {
    output += chunk;
    return true;
  }) as typeof process.stdout.write;
  delete process.env['TMUX'];
  try {
    handlers.get(event)?.({ type: event, ...payload }, { mode, isIdle: () => idle });
  } finally {
    process.stdout.write = write;
    if (original !== undefined) process.env['TMUX'] = original;
  }
  return output;
}

test('sends an OSC 777 notification when the agent settles', () => {
  assert.equal(settle(), '\x1b]777;notify;Pi;Ready\x07');
});

test('does not notify without a UI', () => {
  for (const mode of ['print', 'json']) {
    assert.equal(settle('agent_settled', mode), '', mode);
  }
});

test('sends an OSC 777 notification when a UI prompt starts', () => {
  assert.equal(settle('ui_prompt_start'), '\x1b]777;notify;Pi;Ready\x07');
});

test('does not notify in RPC mode', () => {
  assert.equal(settle('agent_settled', 'rpc'), '');
});

test('does not notify when the user aborts the run', () => {
  assert.equal(settle('agent_settled', 'tui', false, { aborted: true }), '');
});

test('does not notify when a UI prompt starts while the agent is idle', () => {
  assert.equal(settle('ui_prompt_start', 'tui', true), '');
});

async function waitFor(condition: () => boolean, message = 'timed out') {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const notification = '\x1b]777;notify;Pi;Ready\x07';
const notReceived = 'the terminal did not receive the OSC 777 notification';

type Tmux = (...argumentList: string[]) => string;

async function withTmux(
  scenario: (session: {
    tmux: Tmux;
    attach: (...flags: string[]) => Promise<() => string>;
    settleAgent: () => Promise<void>;
  }) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-notification-'));
  const socket = join(directory, 'socket');
  const trigger = join(directory, 'trigger');
  const agent = join(directory, 'agent.mjs');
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
  const tmux: Tmux = (...argumentList) =>
    execFileSync('tmux', ['-S', socket, ...argumentList], { env: environment, encoding: 'utf8' });
  const clientCount = () => tmux('list-clients').split('\n').filter(Boolean).length;
  try {
    const agentPane = tmux(
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-s',
      'work',
      `${process.execPath} ${agent}`,
    ).trim();
    const attach = async (...flags: string[]) => {
      const expectedCount = clientCount() + 1;
      let output = '';
      const client = spawn(
        'python3',
        ['-c', 'import pty,sys; pty.spawn(sys.argv[1:])', 'tmux', '-S', socket, ...flags, 'attach'],
        { env: environment, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      client.stdout.on('data', (chunk) => (output += chunk.toString('latin1')));
      await waitFor(() => clientCount() === expectedCount);
      return () => output;
    };
    const settleAgent = async () => {
      writeFileSync(trigger, '');
      await waitFor(() => tmux('capture-pane', '-p', '-t', agentPane).includes('agent-settled'));
    };
    await scenario({ tmux, attach, settleAgent });
  } finally {
    tmux('kill-server');
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a user in another tmux window receives the notification when the agent settles', async () => {
  await withTmux(async ({ tmux, attach, settleAgent }) => {
    const terminal = await attach();
    tmux('new-window', '-t', 'work', 'cat');
    await settleAgent();
    await waitFor(() => terminal().includes(notification), notReceived);
  });
});

test('a user in another tmux session receives the notification when the agent settles', async () => {
  await withTmux(async ({ tmux, attach, settleAgent }) => {
    const terminal = await attach();
    tmux('new-session', '-d', '-s', 'other', 'cat');
    tmux('switch-client', '-t', 'other');
    await settleAgent();
    await waitFor(() => terminal().includes(notification), notReceived);
  });
});

test('a tmux control mode client receives no raw notification bytes when the agent settles', async () => {
  await withTmux(async ({ tmux, attach, settleAgent }) => {
    const controlClient = await attach('-C');
    const terminal = await attach();
    await settleAgent();
    await waitFor(() => terminal().includes(notification), notReceived);
    tmux('rename-window', '-t', 'work', 'sentinel');
    await waitFor(() => controlClient().includes('sentinel'));
    assert.ok(
      !controlClient().includes(notification),
      'the control mode client received the raw OSC 777 notification',
    );
  });
});

function settleWithFakeTmux(script: (directory: string) => string) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-notification-'));
  try {
    const fakeTmux = join(directory, 'tmux');
    writeFileSync(fakeTmux, `#!/bin/sh\n${script(directory)}\n`);
    chmodSync(fakeTmux, 0o755);
    const terminal = join(directory, 'terminal');
    writeFileSync(terminal, '');
    const agent = `import extension from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
const handlers = new Map();
extension({ on: (name, handler) => handlers.set(name, handler) });
handlers.get('agent_settled')({ aborted: false }, { mode: 'tui', isIdle: () => true });
`;
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', agent], {
      env: { ...process.env, PATH: `${directory}:${process.env['PATH']}`, TMUX: 'fake' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    return { status, stderr, received: readFileSync(terminal, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a user receives the notification when the agent settles and another tmux client terminal cannot be opened', () => {
  const { status, received } = settleWithFakeTmux(
    (directory) => `printf '%s\\n' '${directory}/missing' '${directory}/terminal'`,
  );
  assert.equal(status, 0);
  assert.equal(received, notification);
});

test('a user receives the notification when the agent settles and another tmux client terminal would block', () => {
  const { status, received } = settleWithFakeTmux((directory) => {
    execFileSync('mkfifo', [join(directory, 'stalled')]);
    return `printf '%s\\n' '${directory}/stalled' '${directory}/terminal'`;
  });
  assert.equal(status, 0);
  assert.equal(received, notification);
});

test('a user sees no error on the terminal when tmux fails as the agent settles', () => {
  const { status, stderr } = settleWithFakeTmux(() => "echo 'no server running' >&2\nexit 1");
  assert.equal(status, 0);
  assert.equal(stderr, '');
});
