# @andrewtjin/cctl

**Stop losing sessions to Claude Code usage limits.** If you hold several
subscriptions, quota you don't spend before it resets is gone for good, and the
account you're sitting in is rarely the one about to expire. `cctl` spends the
budget expiring soonest, hops accounts before the active one hits its wall, and
keeps your phone link alive across the hop.

## Quick start

```bash
npm i -g @andrewtjin/cctl
cctl setup
```

`cctl setup` runs a guided first-run wizard: it checks your environment, captures
your current Claude login, installs the usage-tracking hooks, and registers a logon
task so the daemon starts automatically (a Windows logon task — registered from inside
WSL too — a macOS LaunchAgent, or a Linux systemd user unit; see `docs/PLATFORM.md`).

### Phone control (optional)

Approvals, questions, and notifications reach your phone through a Discord bot that
you run yourself. Deploy it (see the
[self-host guide](https://github.com/andrewtjin/claude-control/blob/main/docs/SELF_HOST.md)), then:

```bash
cctl settings set relay wss://<your hostname>
cctl pair               # enter the code that /pair gives you in Discord
cctl daemon restart     # the daemon connects when it starts
```

## What it does

- **Burns the expiring budget first.** Weekly quota is the only scarcity that
  truly evaporates. A 5-hour window resets and hands the same capacity back. One
  line tells you which account to use now, and why.
- **Switches before you hit the wall.** When the active account runs low, the
  daemon moves to an account with real headroom on its own. Or, manually switch
  from your phone.
- **Approve from anywhere.** Permission prompts and "done / waiting" notices
  reach Discord; approve or deny from there.
- **Answer Claude's questions from your phone.** When a session asks you to
  choose, the Discord card carries a select menu per question, multi-select and a
  free-text "Other…" included. Your answers land back in the running session.

Your credentials never leave your machine: the daemon holds them locally, and the
bot is a credential-free control plane that persists no session content. It does
relay the commands, tool output, and prompts your phone cards are built from, which
is why you run it on a box you control.

## Local-only (no Discord)

Discord is optional, and off until you set a relay: everything works from the CLI
alone (usage, burn advice, manual and automatic switching).

## Platform

**Windows and Linux (including WSL2) v0.5.2.** macOS is at a very early stage:
the Keychain vault and switch paths ship and are unit-tested, but they have not
been exercised on real Mac hardware, so treat macOS as experimental rather than
supported.

## Docs

See the [project README](https://github.com/andrewtjin/claude-control#readme) for
the full command reference, the architecture, and the self-host path.

## About this package

This package is a single-file bundle of the `cctl` CLI, built from the
[claude-control](https://github.com/andrewtjin/claude-control) monorepo
(`packages/cli`). It has no source of its own.

Installing it also pulls in `@anthropic-ai/claude-agent-sdk` and, through it, the
Claude Code binary for your platform (~250MB). That binary is what a remote
session actually runs. Installing with `--omit=optional` skips it, and `/run`
will fail with "Native CLI binary for \<platform>-\<arch> not found. Reinstall
@anthropic-ai/claude-agent-sdk without --omit=optional, or set
options.pathToClaudeCodeExecutable." while every other command still works;
`cctl doctor`'s `session-runtime` check reports the same gap in its own words:
"no Claude Code binary found — install \<package> (a `--omit=optional` install
skips it; reinstall cctl without that flag)".

## License

MIT. See [LICENSE](./LICENSE).
