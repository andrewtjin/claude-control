// `cctl setup` — the guided first-run wizard.
//
// This file is the wizard's ORCHESTRATION: step order, the honest copy, idempotent re-entry
// driven by real on-disk state (never a progress file that can drift), the pause-not-exit
// behavior when no one is logged in, the input normalization for pairing codes, and the
// wizard-owned timeout around pairing (because `ControlPlaneClient.connect()` reconnects
// forever and never rejects on an unreachable relay). Every side-effecting subsystem is behind
// the injected `SetupDeps` interface, so this logic is unit-tested against fakes while the
// production assembly (real engine, real hooks, real Scheduled Task, real relay socket) lives
// in program.ts and is exercised on-machine — the same composition-root split daemonRun.ts uses.

import type { StoredAccount } from '@claude-control/switch-engine';
import { renderDoctor, summarize, type DoctorCheck, type RelayProbe } from './doctor.js';
import { PLAIN_PALETTE, sanitizeForTerminal, type Palette } from './ansi.js';
import { MANUAL_START_HINT, type AutostartResult, type AutostartState } from './autostart.js';
import { SELF_HOST_GUIDE } from '@claude-control/daemon';

// ---------------------------------------------------------------------------
// The wizard's IO surface
// ---------------------------------------------------------------------------

/** Terminal IO the wizard talks through. `ask` prints its own prompt and resolves with the
 *  user's raw line (empty string on a bare Enter). Injected so tests drive the wizard with a
 *  scripted set of answers and capture everything it wrote. */
export interface WizardIo {
  write(text: string): void;
  ask(prompt: string): Promise<string>;
  /** True only for a real interactive terminal (both stdin and stdout are TTYs). */
  isInteractive: boolean;
  palette: Palette;
}

// ---------------------------------------------------------------------------
// Subsystem seam
// ---------------------------------------------------------------------------

/** Outcome of a single pairing attempt. `connect()` never rejects on an unreachable relay, so
 *  `'timeout'` is a first-class result here (the wizard's own deadline fired), distinct from
 *  `'rejected'` (the relay actively refused the code) and `'error'` (anything else). */
export type PairResult =
  { ok: true } | { ok: false; reason: 'timeout' | 'rejected' | 'error'; detail: string };

/**
 * Everything the wizard needs from the outside world. Each member is either a pure-ish reader
 * of real on-disk state (for idempotent re-entry) or an action; the wizard never touches the
 * filesystem, network, or child processes directly.
 */
export interface SetupDeps {
  io: WizardIo;

  /** The environment checks rendered in step 1. */
  runDoctor(): Promise<DoctorCheck[]>;

  /** Whether a live Claude login exists right now (drives the pause-and-retry in step 2). */
  isLoggedIn(): Promise<boolean>;

  /** Accounts already in the vault — the idempotency signal for capture. */
  listAccounts(): Promise<StoredAccount[]>;
  /** Capture the currently logged-in account under `label`. */
  captureCurrentLogin(label: string): Promise<StoredAccount>;
  /** The `--fresh` capture flow (throwaway login window) for additional accounts. */
  addFreshAccount(label: string): Promise<void>;

  /** Whether our managed hooks are already present in the profile's settings.json. */
  hooksInstalled(): Promise<boolean>;
  /** The settings.json the daemon installs hooks into — reported to the user. */
  hooksProfilePath: string;

  /** Whether prompts from the phone can already reach a session sitting idle at its prompt.
   *  `plan` is the rendered file the wizard shows before asking — the same text `cctl channel
   *  enable` prints, so the two paths cannot drift into showing different things. */
  channelEnabled(): Promise<{ effective: boolean; detail: string; path: string; plan: string }>;
  /** Approve cctl as a Claude Code channel. Needs administrator rights once, so the wizard asks
   *  first and treats `'declined'` as a choice rather than a failure. */
  enableChannel(): Promise<{
    outcome: 'written' | 'unchanged' | 'declined' | 'unsupported';
    detail: string;
  }>;

  // Undefined = no relay configured: the wizard sets up local-only.
  relayUrl: string | undefined;
  /** Probe the relay's health endpoint. */
  probeRelay(url: string): Promise<RelayProbe>;

  /** Whether a daemon identity is already persisted and decrypts (already paired). */
  isPaired(): Promise<boolean>;
  /** Attempt pairing with an already-normalized code. MUST resolve within its own timeout. */
  pair(code: string): Promise<PairResult>;

  /** Whether autostart is registered — or 'unsupported' on a platform with no backend, which
   *  the wizard treats as done (nothing to register) and never calls `installAutostart` for. */
  autostartState(): Promise<AutostartState>;
  /** What this host calls its autostart mechanism ("logon task", "LaunchAgent", "systemd user
   *  service") — the word the step's lines use. Any value when the state is 'unsupported'. */
  autostartNoun: string;
  /** Register/update autostart and start the daemon now (best-effort). */
  installAutostart(): Promise<AutostartResult>;
  /** Whether the daemon is now actually up (heartbeat alive) — the round-trip check. `wait`
   *  (default true) polls briefly so a just-kicked daemon has time to report in; false reads
   *  once, for when nothing was kicked. */
  verifyDaemon(options?: { wait?: boolean }): Promise<boolean>;
}

export interface SetupOptions {
  /** Force the full walk even when everything is already set up. */
  reconfigure?: boolean;
}

/** What the wizard ended up doing — program.ts maps a non-success outcome to a non-zero exit. */
export type SetupOutcome = 'completed' | 'already-set-up' | 'not-interactive';

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested directly)
// ---------------------------------------------------------------------------

/** Normalize a pasted pairing code: drop surrounding/internal whitespace and dashes and
 *  lower-case it, so "AB-CD 12" and "abcd12" pair identically. Pure. */
export function normalizePairingCode(raw: string): string {
  return raw.replace(/[\s-]+/g, '').toLowerCase();
}

/** Whether a prompt answer is an affirmative (default is always No, so only an explicit yes
 *  counts). Pure. */
export function isYes(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return a === 'y' || a === 'yes';
}

/** Whether the user asked to skip pairing. Recognized before code normalization so a lone
 *  `s`/`skip` is never mistaken for a (very short) code. Pure. */
export function isSkip(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return a === 's' || a === 'skip';
}

// ---------------------------------------------------------------------------
// Wizard-owned pairing timeout
// ---------------------------------------------------------------------------

/** A cancelable timer, injected so the timeout is tested without real time passing. */
export interface WizardTimer {
  clear(): void;
}
export type SetWizardTimer = (fn: () => void, ms: number) => WizardTimer;

const realTimer: SetWizardTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return { clear: () => clearTimeout(handle) };
};

/** The connect surface the timeout wraps: `connect()` resolves once the connection is fully
 *  live (pairing adopted + hello ok) and rejects only on a terminal refusal; it may also never
 *  settle at all on an unreachable relay (it reconnects forever). `close()` stops it. */
export interface ConnectHandle {
  connect(): Promise<void>;
  close(): void;
}

/** How long the wizard waits for pairing before giving up on its own — `connect()` will not,
 *  so this deadline is the only thing that turns an unreachable relay into an actionable error
 *  instead of a silent hang. */
export const PAIRING_TIMEOUT_MS = 15_000;

/**
 * Race `handle.connect()` against a deadline. On success → `{ ok: true }`. On the deadline
 * firing first → `close()` the (still-reconnecting) handle and report `'timeout'`. On a
 * terminal rejection → `close()` and report `'rejected'`. Whichever happens first wins and the
 * loser is neutralized, so there is no dangling connection or late state change.
 */
export async function connectWithTimeout(
  handle: ConnectHandle,
  timeoutMs: number = PAIRING_TIMEOUT_MS,
  setTimer: SetWizardTimer = realTimer,
): Promise<PairResult> {
  return new Promise<PairResult>((resolve) => {
    let settled = false;
    const timer = setTimer(() => {
      if (settled) return;
      settled = true;
      handle.close();
      resolve({
        ok: false,
        reason: 'timeout',
        detail: `no response within ${Math.round(timeoutMs / 1000)}s`,
      });
    }, timeoutMs);
    // Both outcomes are handled here, so this never surfaces as an unhandled rejection; `void`
    // marks it as deliberately not awaited (the surrounding Promise is what the caller awaits).
    void handle.connect().then(
      () => {
        if (settled) return;
        settled = true;
        timer.clear();
        resolve({ ok: true });
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        timer.clear();
        handle.close();
        resolve({ ok: false, reason: 'rejected', detail: (err as Error).message });
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Status summary (shared by the wizard's success screen, `cctl status`, bare `cctl`)
// ---------------------------------------------------------------------------

export interface SetupSummary {
  accounts: { label: string; active: boolean }[];
  /** Each parallel session (`cctl claude --account`): what it is in use by now, and whether any of
   *  its processes runs. Absent when there is none. */
  parallelSessions?: { label: string; inUse: string; running: boolean }[];
  hooksInstalled: boolean;
  hooksProfilePath: string;
  relayUrl: string | undefined;
  autostart: AutostartState;
  daemonAlive: boolean;
  paired: boolean;
}

/** Render the at-a-glance summary. `firstPollNote` adds the "numbers reach your phone within
 *  ~1 minute" line the success screen ends on. Pure — every value is gathered by the caller. */
export function renderSetupSummary(
  s: SetupSummary,
  palette: Palette = PLAIN_PALETTE,
  opts: { firstPollNote?: boolean } = {},
): string {
  const ok = (t: string) => `${palette.green('[ok]')} ${t}`;
  const warn = (t: string) => `${palette.yellow('[--]')} ${t}`;

  const accountsLine =
    s.accounts.length === 0
      ? warn('accounts: none captured yet')
      : ok(
          `accounts: ${s.accounts
            .map((a) => (a.active ? `${palette.bold(a.label)} (active)` : a.label))
            .join(', ')}`,
        );

  const hooksLine = s.hooksInstalled
    ? ok(`hooks: installed in ${s.hooksProfilePath}`)
    : warn(`hooks: not yet in ${s.hooksProfilePath} (installed when the daemon starts)`);

  // On a platform with no autostart backend, `cctl daemon install` would only restate that and
  // exit, so the line hands over the manual start instead.
  // A running daemon with no autostart is a warning, not an ok: it stays down silently after
  // the first reboot or stopped supervisor, and nothing else on a local-only box says so.
  const daemonLine = s.daemonAlive
    ? s.autostart === 'unsupported'
      ? ok('daemon: running (started by hand — no autostart on this platform)')
      : s.autostart === 'unregistered'
        ? warn(
            'daemon: running, but no autostart registered — it stays down after a reboot ' +
              'or stop (run: cctl daemon install)',
          )
        : ok('daemon: running')
    : s.autostart === 'registered'
      ? warn('daemon: not running yet — starts at logon (or: cctl daemon install)')
      : s.autostart === 'unsupported'
        ? warn(
            'daemon: not running — start it: cctl daemon supervise (no autostart on this platform)',
          )
        : warn('daemon: no autostart registered — run: cctl daemon install');

  const pairingLine =
    s.relayUrl === undefined
      ? warn(`discord: local-only (no relay configured; to add Discord see ${SELF_HOST_GUIDE})`)
      : s.paired
        ? ok('discord: paired')
        : warn('discord: local-only (not paired) — pair later: cctl setup --reconfigure');

  // An account a parallel session holds is out of the pool until that session ends; say so beside
  // the accounts, since no switch reaches it meanwhile. One whose processes all exited is a warning:
  // it still holds the account until a check ends it.
  const sessions = s.parallelSessions ?? [];
  const sessionText = sessions
    .map((p) =>
      p.running
        ? `${sanitizeForTerminal(p.label)} (in use by ${sanitizeForTerminal(p.inUse)})`
        : `${sanitizeForTerminal(p.label)} (${sanitizeForTerminal(p.inUse)})`,
    )
    .join(', ');
  const sessionsLine =
    sessions.length === 0
      ? []
      : [
          sessions.every((p) => p.running)
            ? ok(`parallel sessions: ${sessionText}`)
            : warn(`parallel sessions: ${sessionText}`),
        ];

  const lines = [
    accountsLine,
    ...sessionsLine,
    hooksLine,
    ...(s.relayUrl === undefined ? [] : [`${palette.dim('relay:')} ${s.relayUrl}`]),
    daemonLine,
    pairingLine,
  ];
  if (opts.firstPollNote && s.paired && s.relayUrl !== undefined) {
    lines.push('');
    lines.push(
      palette.dim(
        'Your usage numbers reach your phone within ~1 minute (the daemon polls once a minute).',
      ),
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The wizard
// ---------------------------------------------------------------------------

const TOTAL_STEPS = 8;

/** Run the guided setup. Returns an outcome; all user-facing text goes through `deps.io`. */
export async function runSetup(deps: SetupDeps, options: SetupOptions = {}): Promise<SetupOutcome> {
  const { io } = deps;
  const p = io.palette;

  // TTY refusal up front: the wizard asks questions, so a pipe/CI/redirected run can only hang
  // or answer nothing. Refuse with one honest line rather than half-run.
  if (!io.isInteractive) {
    io.write(
      'error: cctl setup is interactive and needs a terminal. ' +
        'Run it directly in a console (not through a pipe, redirect, or CI).\n',
    );
    return 'not-interactive';
  }

  const step = (n: number, title: string): void =>
    io.write(`\n${p.bold(`[${n}/${TOTAL_STEPS}]`)} ${title}\n`);

  // Idempotent re-entry: read the REAL on-disk state and, if setup is already complete, print a
  // one-line summary and stop — unless --reconfigure forces the full walk. "Complete" is
  // accounts + hooks + autostart; pairing is optional (skip = a valid local-only setup), so it
  // never blocks this gate. Autostart that this platform cannot have counts as complete too —
  // nothing the user does would change it, so it must not keep the wizard re-walking.
  const [initialAccounts, initialHooks, initialAutostart] = await Promise.all([
    deps.listAccounts(),
    deps.hooksInstalled(),
    deps.autostartState(),
  ]);
  const alreadyComplete =
    initialAccounts.length > 0 && initialHooks && initialAutostart !== 'unregistered';
  if (alreadyComplete && !options.reconfigure) {
    const paired = deps.relayUrl !== undefined && (await deps.isPaired());
    const autostartNote =
      initialAutostart === 'registered' ? 'autostart on' : 'no autostart on this platform';
    io.write(
      `${p.green('Already set up.')} ${initialAccounts.length} account(s), hooks in ` +
        `${deps.hooksProfilePath}, ${autostartNote}, ${paired ? 'paired' : 'local-only'}.\n`,
    );
    io.write(
      `Details: ${p.bold('cctl status')}   ·   reconfigure: ${p.bold('cctl setup --reconfigure')}\n`,
    );
    return 'already-set-up';
  }

  io.write(`${p.bold('cctl setup')} — one-time setup: accounts, hooks, and the daemon.\n`);
  io.write('Every step is safe to re-run; you can stop with Ctrl+C and resume later.\n');

  // ---- [1/7] environment ----
  step(1, 'Checking your environment');
  const checks = await deps.runDoctor();
  io.write(renderDoctor(checks, p) + '\n');
  const { failed } = summarize(checks);
  if (failed > 0) {
    io.write(
      p.yellow(
        `${failed} check(s) need attention above — setup will continue, but fix them if a later step fails.\n`,
      ),
    );
  }

  // ---- [2/7] capture the current account ----
  step(2, 'Your current Claude account');
  let accounts = initialAccounts;
  if (accounts.length > 0) {
    io.write(
      `Already have ${accounts.length} account(s): ${accounts.map((a) => a.label).join(', ')}. Leaving them as-is.\n`,
    );
  } else {
    // Not logged in is a PAUSE, not an exit: the account IS the point of this step, so loop
    // until a login appears rather than bailing.
    while (!(await deps.isLoggedIn())) {
      io.write(
        'No Claude login found. In another window run `claude` and `/login`, then come back.\n',
      );
      await io.ask('Press Enter to re-check (Ctrl+C to stop): ');
    }
    const label = (await io.ask('Label for this account [default]: ')).trim() || 'default';
    const account = await deps.captureCurrentLogin(label);
    io.write(`${p.green('Captured')} ${account.label}. Your live login was not changed.\n`);
    accounts = await deps.listAccounts();
  }

  // ---- [3/7] optional additional accounts ----
  step(3, 'Add more accounts (optional)');
  io.write(
    'Add another account by logging into it in a throwaway window (your live login is untouched).\n',
  );
  for (;;) {
    const answer = await io.ask('Add another account now? [y/N]: ');
    if (!isYes(answer)) break;
    const label = (await io.ask('Label for the new account: ')).trim();
    if (!label) {
      io.write('A label is required — skipping this one.\n');
      continue;
    }
    await deps.addFreshAccount(label);
    accounts = await deps.listAccounts();
  }

  // ---- [4/8] hooks ----
  step(4, 'Usage hooks');
  if (await deps.hooksInstalled()) {
    io.write(`${p.green('Already installed')} in ${deps.hooksProfilePath}.\n`);
  } else {
    // The hook command carries the daemon's loopback port, which is only known once the daemon
    // binds it — so the daemon installs (and self-heals) hooks on every start rather than the
    // wizard writing a soon-stale entry here. The last step brings the daemon up; the summary
    // confirms.
    io.write(
      `Hooks will be installed into ${deps.hooksProfilePath} when the daemon starts (step ${TOTAL_STEPS}).\n`,
    );
  }

  // ---- [5/8] idle-session prompts ----
  //
  // Opt-in, and asked plainly, because this is the one step that needs administrator rights and
  // the one whose absence is otherwise invisible: without it a prompt from the phone waits for a
  // turn boundary that never comes while nobody is at the keyboard.
  step(5, 'Prompts to idle sessions');
  const channel = await deps.channelEnabled();
  if (channel.effective) {
    io.write(`${p.green('Already enabled')} — ${channel.detail}\n`);
  } else {
    io.write(
      'Without this, a prompt you send from Discord waits until the session finishes a turn or\n' +
        'you type in it — which never happens while you are away, the case phone control is for.\n' +
        'Enabling it writes one file that Claude Code reads as administrator policy:\n\n',
    );
    // Shown in full, not merely named. A file the operator cannot override is never written
    // without showing it first, and this step asks for exactly the administrator rights
    // `cctl channel enable` asks for — so it owes the reader exactly what that command shows.
    io.write(channel.plan);
    io.write(`${p.dim('You will see one Windows consent prompt now, and none afterwards.')}\n`);
    if (isYes(await io.ask('Enable prompts to idle sessions? [y/N]: '))) {
      const result = await deps.enableChannel();
      switch (result.outcome) {
        case 'written':
        case 'unchanged':
          io.write(`${p.green('[ok]')} ${result.detail}\n`);
          break;
        case 'declined':
          io.write(
            `${p.yellow('[--]')} Consent declined; nothing was written. ` +
              'Run `cctl channel enable` whenever you want it.\n',
          );
          break;
        case 'unsupported':
          io.write(`${p.yellow('[--]')} ${result.detail}\n`);
          break;
      }
    } else {
      io.write(p.dim('Skipped. `cctl channel enable` turns it on later.\n'));
    }
  }

  // ---- [6/8] relay ----
  step(6, 'Relay');
  const { relayUrl } = deps;
  if (relayUrl === undefined) {
    io.write(
      'No relay configured: this is a local-only setup, with everything in your terminal.\n',
    );
    io.write(
      p.dim(
        `Discord control needs a bot you run yourself (see ${SELF_HOST_GUIDE}). Once it is up: ` +
          '`cctl settings set relay <url>`, `cctl pair`, then `cctl daemon restart`.\n',
      ),
    );
  } else {
    io.write(`Relay URL: ${p.bold(relayUrl)}\n`);
    io.write(p.dim('Change it with `cctl settings set relay <url>`.\n'));
    const probe = await deps.probeRelay(relayUrl);
    io.write(
      (probe.reachable ? `${p.green('[ok]')} ` : `${p.yellow('[--]')} `) +
        probe.detail +
        (probe.reachable ? '' : ' — setup can still finish; pairing below may fail.') +
        '\n',
    );
  }

  // ---- [7/8] pairing ----
  step(7, 'Pair with Discord');
  let paired = await deps.isPaired();
  let daemonPredatesPairing = false;
  if (relayUrl === undefined) {
    io.write(p.dim('Skipped: there is no relay to pair with.\n'));
  } else if (paired) {
    io.write(
      `${p.green('Already paired.')} Re-pair anytime: \`cctl pair\`, then \`cctl daemon restart\`.\n`,
    );
  } else {
    io.write(
      'In your Discord server (or a DM with the bot), run `/pair` to get a one-time code.\n',
    );
    io.write(`Enter it below, or type ${p.bold('s')} to skip and set up local-only.\n`);
    for (;;) {
      const raw = await io.ask('Pairing code (or `s` to skip): ');
      if (isSkip(raw)) {
        io.write(
          p.dim('Skipped — local-only setup. Pair anytime later: `cctl setup --reconfigure`.\n'),
        );
        break;
      }
      const code = normalizePairingCode(raw);
      if (!code) {
        io.write('That looked empty. Enter the code from `/pair`, or `s` to skip.\n');
        continue;
      }
      const result = await deps.pair(code);
      if (result.ok) {
        io.write(`${p.green('Paired.')} This machine is now bound to the bot.\n`);
        paired = true;
        // A running daemon read its pairing at start and stays local-only until restarted.
        daemonPredatesPairing = await deps.verifyDaemon({ wait: false });
        break;
      }
      // Actionable, reason-specific guidance; the loop lets the user retry or skip.
      if (result.reason === 'timeout') {
        io.write(
          p.yellow(
            `Couldn't reach the relay (${result.detail}). Check a firewall/proxy, or override ` +
              'with `--relay <url>`. Try again, or `s` to skip.\n',
          ),
        );
      } else if (result.reason === 'rejected') {
        io.write(
          p.yellow(
            `The relay refused that code (${result.detail}). Codes are one-time and expire — ` +
              'run `/pair` again for a fresh one. Try again, or `s` to skip.\n',
          ),
        );
      } else {
        io.write(p.yellow(`Pairing failed (${result.detail}). Try again, or \`s\` to skip.\n`));
      }
    }
  }

  // ---- [8/8] autostart + daemon, then round-trip verify ----
  step(8, 'Autostart and start the daemon');
  let daemonAlive: boolean;
  if (initialAutostart === 'unsupported') {
    // A platform fact, not a failure: nothing to register and nothing to retry, so say how the
    // daemon runs here and check ONCE whether one is already up — no daemon was kicked, so
    // waiting for one to report in would only stall on a heartbeat that cannot come.
    io.write(p.yellow(`Autostart is not available on this platform — ${MANUAL_START_HINT}.\n`));
    daemonAlive = await deps.verifyDaemon({ wait: false });
    io.write(
      daemonAlive
        ? `${p.green('Daemon is up.')}\n`
        : p.yellow('Daemon is not running — start it with `cctl daemon supervise`.\n'),
    );
  } else {
    // A failed registration must not kill the wizard at its final step — everything before it
    // (accounts, hooks, pairing) is already done, and the daemon runs fine without autostart.
    // Degrade to a warning with the retry path; the summary below reports the task honestly.
    let autostart: AutostartResult | undefined;
    try {
      autostart = await deps.installAutostart();
    } catch (err) {
      io.write(
        p.yellow(
          `Could not register the ${deps.autostartNoun}: ${(err as Error).message}\n` +
            'The daemon still runs manually (`cctl daemon run` or `cctl daemon supervise`); ' +
            'retry autostart later with `cctl daemon install`.\n',
        ),
      );
    }
    if (autostart) {
      const taskVerb = {
        created: 'Registered',
        updated: 'Updated',
        unchanged: 'Already registered',
      }[autostart.task];
      io.write(`${taskVerb} the ${deps.autostartNoun} so the daemon starts automatically.\n`);
      // A backend's non-fatal remarks (a refused linger, say) are the user's to weigh.
      for (const note of autostart.notes ?? []) io.write(p.yellow(`Note: ${note}\n`));
      if (!autostart.started) {
        io.write(
          p.yellow(
            `Could not start it right now${autostart.detail ? ` (${autostart.detail})` : ''}; ` +
              'it will start at your next logon.\n',
          ),
        );
      }
    }
    daemonAlive = await deps.verifyDaemon();
    io.write(
      daemonAlive
        ? `${p.green('Daemon is up.')}\n`
        : p.yellow('Daemon has not reported in yet — give it a moment, then run `cctl status`.\n'),
    );
  }

  if (daemonPredatesPairing) {
    io.write(
      p.yellow(
        'It was running before you paired, so it connects after a restart: `cctl daemon restart`.\n',
      ),
    );
  }

  // ---- success summary ----
  const finalHooks = await deps.hooksInstalled();
  const finalAutostart = await deps.autostartState();
  io.write('\n' + p.bold('Setup complete.') + '\n');
  io.write(
    renderSetupSummary(
      {
        accounts: accounts.map((a) => ({ label: a.label, active: false })),
        hooksInstalled: finalHooks,
        hooksProfilePath: deps.hooksProfilePath,
        relayUrl: deps.relayUrl,
        autostart: finalAutostart,
        daemonAlive,
        paired,
      },
      p,
      { firstPollNote: !daemonPredatesPairing },
    ) + '\n',
  );
  io.write(
    `\nNext: ${p.bold('cctl status')} · ${p.bold('cctl usage')} · ${p.bold('cctl timeline')} · ${p.bold('cctl accounts list')}\n`,
  );
  return 'completed';
}
