# pi-notification

OSC 777 terminal notification extension for pi.

## Install

```bash
pi install npm:@ravshansbox/pi-notification
```

Add `-l` to install it in project settings.

## Usage

Pi loads the extension from `./index.ts` and sends an OSC 777 desktop notification (`Pi: Ready`) in interactive mode when the agent has finished without being aborted or an extension prompt, such as a question, is waiting for input while the agent is running.

OSC 777 works in terminals such as Ghostty, WezTerm, iTerm2 and rxvt-unicode.

Inside tmux, the sequence is wrapped for passthrough. Enable it in your tmux config:

```tmux
set -g allow-passthrough all
```

`all` lets programs in any pane, including hidden ones, send passthrough sequences to your terminal. With `on`, you only get notifications while the pi pane is visible, so you miss them from another window or session.

## Development

The tests need `tmux` and `python3`.

```bash
pnpm install
pnpm run check
```

## Releases

A push to `main` that passes the release checks creates a release, even for docs or CI changes. Features and breaking changes keep their usual version bumps; other changes get a patch release. Rapid pushes can be combined into one release.
