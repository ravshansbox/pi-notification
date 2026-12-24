import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync, writeSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Ctx = { mode: string; isIdle: () => boolean };

function osc777(title: string, body: string): string {
  return `\x1b]777;notify;${title};${body}\x07`;
}

function tmuxClientTerminals(): string[] {
  const format = '#{?client_control_mode,,#{client_tty}}';
  try {
    return execFileSync('tmux', ['list-clients', '-F', format], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeToTerminal(terminal: string, sequence: string): void {
  const { O_WRONLY, O_NOCTTY, O_NONBLOCK } = constants;
  try {
    const descriptor = openSync(terminal, O_WRONLY | O_NOCTTY | O_NONBLOCK);
    try {
      writeSync(descriptor, sequence);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return;
  }
}

export default function (pi: ExtensionAPI) {
  const notify = (_event: unknown, ctx: Ctx) => {
    if (ctx.mode !== 'tui') return;
    const sequence = osc777('Pi', 'Ready');
    if (!process.env['TMUX']) {
      process.stdout.write(sequence);
      return;
    }
    for (const terminal of tmuxClientTerminals()) writeToTerminal(terminal, sequence);
  };
  pi.on('agent_settled', (event, ctx) => {
    if (event.aborted) return;
    notify(event, ctx);
  });
  pi.on('ui_prompt_start', (event, ctx) => {
    if (ctx.isIdle()) return;
    notify(event, ctx);
  });
}
