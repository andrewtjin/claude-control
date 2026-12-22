# claude-control

**Stop losing sessions to usage limits.** If you hold several Claude Code
subscriptions, quota you don't spend before it resets is gone for good — and the
account you're sitting in is rarely the one that's about to expire.
`claude-control` runs that arithmetic for you: it spends the budget expiring
soonest, hops accounts the moment the active one runs low, and keeps your phone
link alive across the hop.

Each person runs a **local daemon** on their own machine that manages 3–5 of their
own accounts. Phone control is optional: a **Discord bot you run yourself** (see
`docs/SELF_HOST.md`) acts as a credential-free control plane. It holds no tokens and
routes every interaction strictly by Discord user, so your credentials never leave your
machine. The bot does relay the session content your phone cards are built from
(commands, tool output, and the prompts you send), which is why it lives on a box you
control.

## Quick start

```
npm i -g @andrewtjin/cctl
cctl setup
```

That's it. `cctl setup` will walk you through accounts, hooks, and autostart. See
`docs/SETUP.md` for the full walkthrough.

If `cctl` isn't found after install, your npm global bin directory isn't on `PATH`;
run `npm prefix -g` and add the printed path (or its `bin` subfolder) to `PATH`.

### Phone control (optional)

Approvals, questions, and usage cards reach your phone through a Discord bot that you
run yourself:

1. Deploy the bot on a small VPS: see `docs/SELF_HOST.md`.
2. Point this machine at it: `cctl settings set relay wss://<your hostname>`.
3. Pair: run `cctl pair` and enter the code that `/pair` gives you in Discord.
4. Restart the daemon so it connects: `cctl daemon restart`.

Without it everything else works from your terminal; see
[Local-only](#local-only-no-discord) below.

## What it does

- **Burns the expiring budget first.** Maximize your usage by burning close resets
  first. The optimizer tracks, ranks, and plans the optimal usage across your
  accounts, holding other accounts in reserve.
- **Switches before you hit the wall.** When the active account's worst
  limit runs low, the daemon moves to the best eligible account on its own.
  No prompt, no dropped session. Or, manually switch from your phone with one
  tap.
- **The remote link survives the switch.** Changing accounts doesn't cost you the
  session or the phone connection.
- **Every limit in one view.** 5-hour, weekly, and per-model limits across all
  accounts at once, with the reset clocks that make them actionable. Run `cctl` on its own
  in a terminal for a live full-screen view: switch, rename, add or exclude accounts and refresh usage
  with single keys.
- **A record of every time you ran out.** When every account is spent, the daemon logs
  when, why each account was out, and the switches that led there, then how long it
  lasted. `cctl outages` lists them; the phone gets a card at the start and the end.
- **Approve from anywhere.** Permission prompts, questions, and "done / waiting" notices reach
  your phone; approve or deny from Discord. Send live prompts or start a fresh
  session and watch milestones stream back.
- **Reach a session that's sitting idle.** A prompt from Discord normally waits for the
  session to finish a turn — which never happens while you're away. Turn on
  `cctl channel enable` and it lands immediately instead, on a session nobody is
  watching. One consent prompt at setup, none afterwards.
- **Give a folder its own accounts.** `cctl folder include <folder> <account>` reserves
  an account to a project (and everything under it): sessions there use it first, fall back
  to the shared pool when it is out, and no other folder can spend it. `cctl folder exclude`
  keeps a folder off accounts it must not use; `cctl folders` shows every rule and who is
  live where. Memories, skills, plugins and settings stay shared, and a guard catches a
  session launched on an account the folder must not use before it runs. Background
  sessions started on the global account move onto the folder's own account between turns.
  `cctl session include <alias> <account>` gives one named session (its `/rename` title) a
  rule of its own, ahead of its folder's. Windows and Linux; see `docs/CLI.md`.
- **Take your accounts to a new machine.** `cctl export <file>` seals every account, its
  folder rules and your settings under a passphrase; `cctl import <file>` on the other machine
  adds them (`--dry-run` shows what it would do first). `--move` removes them here once the
  file is written, since a login works on one machine at a time.
- **Run one account in one terminal.** `claude --account work` (through the shell wrapper)
  runs Claude Code on `work` in that terminal only, without switching any other session.
  Where `work` is already live in the global slot, the slot of the rule this launch runs
  under, or that of a folder or named session it is reserved to, it runs there and follows
  that slot's switches. Live in any other folder's or named session's slot, it is refused
  until that slot switches away. Live in none, it gets a slot of its own, and while it
  runs `work` is out of every pool; when the terminal exits (and any
  Claude Code it started on that account), its refreshed login returns and `work` rejoins
  the pool. Windows and Linux; not yet macOS;
  see "Parallel sessions" in `docs/CLI.md`.

## Local-only (no Discord)

This is what a fresh install gives you, with everything in your terminal: `cctl usage`
and `cctl timeline` show every limit and which account to burn, `cctl switch` hops
accounts manually, and `cctl daemon run` gives you the same before-the-wall automatic
switching by default. No Discord anywhere, and the daemon dials nothing. Add phone
control later with the steps under [Phone control](#phone-control-optional).

## Platform

**Windows and Linux (including WSL2) today.** Vault encryption is per-platform: DPAPI
on Windows, an owner-only key file on Linux. The macOS Keychain path is written and
unit-tested but has never run on a Mac, so macOS is not a supported platform yet.
See `docs/PLATFORM.md` for the details and `cctl doctor` for a live report on your
machine.

## Docs

- `docs/SETUP.md` — full `cctl setup` walkthrough, every step and unhappy path.
- `docs/CLI.md` — complete command reference, plus building from source.
- `docs/ARCHITECTURE.md` — system shape, package boundaries, trust model.
- `docs/PLATFORM.md` — per-platform caveats (vault encryption, autostart) and the
  Node version floor.
- `docs/SELF_HOST.md` — run the control-plane bot that phone control needs.
- `docs/VERIFICATION.md` — what's unit-proven vs. what needs on-machine confirmation.

## License

MIT — see [LICENSE](./LICENSE).
