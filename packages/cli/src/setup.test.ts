import { describe, it, expect, vi } from 'vitest';
import type { StoredAccount } from '@claude-control/switch-engine';
import { diffCctlDropIn, renderCctlDropInPlan } from './managedSettings.js';
import {
  connectWithTimeout,
  isSkip,
  isYes,
  normalizePairingCode,
  renderSetupSummary,
  runSetup,
  type ConnectHandle,
  type PairResult,
  type SetupDeps,
  type SetWizardTimer,
  type WizardIo,
} from './setup.js';

/** The drop-in path and the plan text the real composition root hands the wizard. Rendered by
 *  the production renderer rather than typed out here, so a test that asserts the wizard SHOWS
 *  the file is asserting the actual file and not a stand-in that could quietly stop matching. */
const CHANNEL_DROP_IN_PATH =
  'C:/Program Files/ClaudeCode/managed-settings.d/claude-control-channels.json';
const CHANNEL_PLAN = renderCctlDropInPlan(CHANNEL_DROP_IN_PATH, diffCctlDropIn({ present: false }));

// The wizard's dependency methods are declared with a plain function type in the fakes below
// (`() => Promise.resolve(...)`) rather than `async` bodies, because this repo's `require-await`
// lint rule forbids an `async` function with no `await` — the same reason the daemon's own test
// fakes (e.g. controlPlaneClient.test.ts's IdentityStore) return `Promise.resolve(...)`.

// --- pure helpers ----------------------------------------------------------------------------

describe('normalizePairingCode', () => {
  it('strips whitespace and dashes and lower-cases', () => {
    expect(normalizePairingCode('  AB-CD 12 ')).toBe('abcd12');
    expect(normalizePairingCode('abcd12')).toBe('abcd12');
    expect(normalizePairingCode('A B-c-D')).toBe('abcd');
  });

  it('collapses to empty for an all-whitespace answer', () => {
    expect(normalizePairingCode('   ')).toBe('');
  });
});

describe('isYes / isSkip', () => {
  it('treats only explicit yes as affirmative (default No)', () => {
    expect(isYes('y')).toBe(true);
    expect(isYes('  YES ')).toBe(true);
    expect(isYes('')).toBe(false);
    expect(isYes('n')).toBe(false);
    expect(isYes('sure')).toBe(false);
  });

  it('recognizes s / skip', () => {
    expect(isSkip('s')).toBe(true);
    expect(isSkip(' SKIP ')).toBe(true);
    expect(isSkip('')).toBe(false);
    expect(isSkip('abcd')).toBe(false);
  });
});

// --- connectWithTimeout ----------------------------------------------------------------------

describe('connectWithTimeout', () => {
  const noTimer: SetWizardTimer = () => ({ clear: () => {} });

  it('resolves ok when connect() succeeds first, and does not close', async () => {
    const close = vi.fn();
    const handle: ConnectHandle = { connect: () => Promise.resolve(), close };
    const result = await connectWithTimeout(handle, 15_000, noTimer);
    expect(result).toEqual({ ok: true });
    expect(close).not.toHaveBeenCalled();
  });

  it('reports timeout and closes the (still-reconnecting) handle when the deadline fires first', async () => {
    // connect() never settles — exactly the unreachable-relay case the deadline exists for.
    let fire: (() => void) | undefined;
    const setTimer: SetWizardTimer = (fn) => {
      fire = fn;
      return { clear: () => (fire = undefined) };
    };
    const close = vi.fn();
    const handle: ConnectHandle = { connect: () => new Promise<void>(() => {}), close };
    const promise = connectWithTimeout(handle, 15_000, setTimer);
    expect(fire).toBeDefined();
    fire?.();
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('timeout');
      expect(result.detail).toContain('15s');
    }
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('reports rejected (and closes) on a terminal connect() rejection', async () => {
    const close = vi.fn();
    const handle: ConnectHandle = {
      connect: () => Promise.reject(new Error('hello rejected')),
      close,
    };
    const result = await connectWithTimeout(handle, 15_000, noTimer);
    expect(result).toEqual({ ok: false, reason: 'rejected', detail: 'hello rejected' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('ignores a late timeout after a success already won the race', async () => {
    let fire: (() => void) | undefined;
    const setTimer: SetWizardTimer = (fn) => {
      fire = fn;
      return { clear: () => {} };
    };
    const close = vi.fn();
    const result = await connectWithTimeout(
      { connect: () => Promise.resolve(), close },
      15_000,
      setTimer,
    );
    expect(result).toEqual({ ok: true });
    fire?.(); // the timer firing after the fact must not flip the result or close the handle
    expect(close).not.toHaveBeenCalled();
  });
});

// --- renderSetupSummary ----------------------------------------------------------------------

describe('renderSetupSummary', () => {
  const base = {
    accounts: [{ label: 'work', active: true }],
    hooksInstalled: true,
    hooksProfilePath: 'C:/home/.claude/settings.json',
    relayUrl: 'ws://127.0.0.1:8765',
    autostart: 'registered' as const,
    daemonAlive: true,
    paired: true,
  };

  it('marks a fully-configured setup with ok lines', () => {
    const out = renderSetupSummary(base);
    expect(out).toContain('[ok] accounts: work (active)');
    expect(out).toContain('[ok] hooks: installed in C:/home/.claude/settings.json');
    expect(out).toContain('[ok] daemon: running');
    expect(out).toContain('[ok] discord: paired');
    expect(out).toContain('relay: ws://127.0.0.1:8765');
  });

  it('flags every not-yet-done part with a [--] line', () => {
    const out = renderSetupSummary({
      ...base,
      accounts: [],
      hooksInstalled: false,
      daemonAlive: false,
      autostart: 'unregistered',
      paired: false,
    });
    expect(out).toContain('[--] accounts: none captured yet');
    expect(out).toContain('[--] hooks: not yet');
    expect(out).toContain('[--] daemon: no autostart registered');
    expect(out).toContain('[--] discord: local-only');
  });

  it('warns about a running daemon with no autostart registered', () => {
    // Shown as [ok] before: the daemon was up, but nothing would bring it back after a stop.
    const out = renderSetupSummary({ ...base, autostart: 'unregistered' });
    expect(out).toContain('[--] daemon: running, but no autostart registered');
    expect(out).toContain('cctl daemon install');
    expect(out).not.toContain('[ok] daemon');
  });

  it('never points at cctl daemon install on a platform without autostart', () => {
    const stopped = renderSetupSummary({ ...base, autostart: 'unsupported', daemonAlive: false });
    expect(stopped).toContain('[--] daemon: not running — start it: cctl daemon supervise');
    expect(stopped).not.toContain('cctl daemon install');
    // A hand-started daemon is running, but the reader should know it will not come back alone.
    const running = renderSetupSummary({ ...base, autostart: 'unsupported' });
    expect(running).toContain('[ok] daemon: running (started by hand — no autostart');
    expect(running).not.toContain('cctl daemon install');
  });

  it('adds the first-poll note only on the success screen and only when paired', () => {
    expect(renderSetupSummary(base, undefined, { firstPollNote: true })).toContain(
      'reach your phone within ~1 minute',
    );
    expect(
      renderSetupSummary({ ...base, paired: false }, undefined, { firstPollNote: true }),
    ).not.toContain('reach your phone');
    expect(renderSetupSummary(base)).not.toContain('reach your phone');
  });

  it('reads as local-only when no relay is configured, even with a stored pairing', () => {
    const out = renderSetupSummary({ ...base, relayUrl: undefined }, undefined, {
      firstPollNote: true,
    });
    expect(out).toContain('[--] discord: local-only (no relay configured');
    expect(out).toContain('docs/SELF_HOST.md');
    expect(out).not.toContain('discord: paired');
    expect(out).not.toContain('relay:');
    expect(out).not.toContain('reach your phone');
  });
});

// --- runSetup orchestration ------------------------------------------------------------------

function account(label: string): StoredAccount {
  return { id: `id-${label}`, label, quarantined: false, createdAtMs: 0, updatedAtMs: 0 };
}

/** A scripted terminal: answers are consumed in order; every write and prompt is captured. */
function makeIo(answers: string[] = [], isInteractive = true) {
  const writes: string[] = [];
  let i = 0;
  const io: WizardIo = {
    write: (t) => void writes.push(t),
    ask: (prompt) => {
      writes.push(`?${prompt}`);
      return Promise.resolve(answers[i++] ?? '');
    },
    isInteractive,
    // PLAIN palette keeps assertions on literal text, not ANSI.
    palette: {
      bold: (t) => t,
      dim: (t) => t,
      red: (t) => t,
      green: (t) => t,
      yellow: (t) => t,
      blue: (t) => t,
      magenta: (t) => t,
      cyan: (t) => t,
      orange: (t) => t,
    },
  };
  return { io, writes, text: () => writes.join('') };
}

/** Deps whose state (accounts) mutates as the wizard captures — overridable per test. */
function makeDeps(io: WizardIo, overrides: Partial<SetupDeps> = {}): SetupDeps {
  const accounts: StoredAccount[] = [];
  const base: SetupDeps = {
    io,
    runDoctor: () => Promise.resolve([{ name: 'node', ok: true, detail: 'v24' }]),
    isLoggedIn: () => Promise.resolve(true),
    listAccounts: () => Promise.resolve([...accounts]),
    captureCurrentLogin: (label) => {
      const a = account(label);
      accounts.push(a);
      return Promise.resolve(a);
    },
    addFreshAccount: (label) => {
      accounts.push(account(label));
      return Promise.resolve();
    },
    hooksInstalled: () => Promise.resolve(false),
    hooksProfilePath: 'C:/home/.claude/settings.json',
    channelEnabled: () =>
      Promise.resolve({
        effective: true,
        detail: 'idle-session prompts enabled',
        path: CHANNEL_DROP_IN_PATH,
        plan: CHANNEL_PLAN,
      }),
    enableChannel: () => Promise.resolve({ outcome: 'written', detail: 'written' }),
    relayUrl: 'ws://127.0.0.1:8765',
    probeRelay: () => Promise.resolve({ reachable: true, detail: 'relay healthy' }),
    isPaired: () => Promise.resolve(false),
    pair: () => Promise.resolve({ ok: true }),
    autostartState: () => Promise.resolve('unregistered'),
    autostartNoun: 'logon task',
    installAutostart: () => Promise.resolve({ task: 'created', started: true }),
    // Not running until the wizard's last step starts it.
    verifyDaemon: (options) => Promise.resolve(options?.wait !== false),
  };
  return { ...base, ...overrides };
}

describe('runSetup', () => {
  it('refuses up front on a non-interactive terminal', async () => {
    const { io, text } = makeIo([], false);
    const outcome = await runSetup(makeDeps(io));
    expect(outcome).toBe('not-interactive');
    expect(text()).toContain('error: cctl setup is interactive');
    // It must not have started walking steps.
    expect(text()).not.toContain('[1/7]');
  });

  it('prints a one-line Already set up summary when complete, without walking', async () => {
    const { io, text } = makeIo();
    const outcome = await runSetup(
      makeDeps(io, {
        listAccounts: () => Promise.resolve([account('work')]),
        hooksInstalled: () => Promise.resolve(true),
        autostartState: () => Promise.resolve('registered'),
        isPaired: () => Promise.resolve(true),
      }),
    );
    expect(outcome).toBe('already-set-up');
    expect(text()).toContain('Already set up.');
    expect(text()).toContain('cctl setup --reconfigure');
    expect(text()).not.toContain('[1/7]');
  });

  it('reads as local-only on re-entry when no relay is configured, even with a stored pairing', async () => {
    const { io, text } = makeIo();
    await runSetup(
      makeDeps(io, {
        relayUrl: undefined,
        listAccounts: () => Promise.resolve([account('work')]),
        hooksInstalled: () => Promise.resolve(true),
        autostartState: () => Promise.resolve('registered'),
        isPaired: () => Promise.resolve(true),
      }),
    );
    expect(text()).toContain('autostart on, local-only.');
  });

  it('--reconfigure walks the full wizard even when complete', async () => {
    // accounts present ⇒ capture is skipped; add-more = No; already paired ⇒ pairing skipped.
    const { io, text } = makeIo(['n']);
    const outcome = await runSetup(
      makeDeps(io, {
        listAccounts: () => Promise.resolve([account('work')]),
        hooksInstalled: () => Promise.resolve(true),
        autostartState: () => Promise.resolve('registered'),
        isPaired: () => Promise.resolve(true),
      }),
      { reconfigure: true },
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('[1/8]');
    expect(text()).toContain('[8/8]');
    expect(text()).toContain('Already paired');
  });

  // The idle-session channel step. It is the only step that asks for administrator rights, so
  // it must never act without an explicit yes, and declining must read as a choice.
  const channelOff = {
    channelEnabled: () =>
      Promise.resolve({
        effective: false,
        detail: 'not enabled',
        path: CHANNEL_DROP_IN_PATH,
        plan: CHANNEL_PLAN,
      }),
  };

  it('does not ask about idle-session prompts when they are already enabled', async () => {
    // Only two answers scripted: a third question would exhaust them and hang the wizard.
    const { io, text } = makeIo(['', 'n', 'AB-CD 12']);
    await runSetup(makeDeps(io));
    expect(text()).toContain('Already enabled');
    expect(text()).not.toContain('Enable prompts to idle sessions?');
  });

  it('enables idle-session prompts on an explicit yes', async () => {
    let asked = 0;
    const { io, text } = makeIo(['', 'n', 'y', 'AB-CD 12']);
    await runSetup(
      makeDeps(io, {
        ...channelOff,
        enableChannel: () => {
          asked += 1;
          return Promise.resolve({ outcome: 'written', detail: 'written: policy file' });
        },
      }),
    );
    expect(asked).toBe(1);
    expect(text()).toContain('written: policy file');
  });

  it('never writes machine policy without an explicit yes', async () => {
    let asked = 0;
    const { io, text } = makeIo(['', 'n', '', 'AB-CD 12']);
    await runSetup(
      makeDeps(io, {
        ...channelOff,
        enableChannel: () => {
          asked += 1;
          return Promise.resolve({ outcome: 'written', detail: 'should not happen' });
        },
      }),
    );
    expect(asked).toBe(0);
    expect(text()).toContain('cctl channel enable');
  });

  it('shows the whole policy file, not just its path, before asking for administrator rights', async () => {
    const { io, text } = makeIo(['', 'n', '', 'AB-CD 12']);
    await runSetup(makeDeps(io, channelOff));
    const shown = text();
    // The same text `cctl channel enable` prints: where the file goes, and the plugin refs it
    // approves. Naming the path alone would be asking for consent to something unread.
    expect(shown).toContain(CHANNEL_DROP_IN_PATH);
    expect(shown).toContain('allowedChannelPlugins');
    for (const ref of diffCctlDropIn({ present: false }).addedPlugins) {
      expect(shown).toContain(ref.plugin);
      expect(shown).toContain(ref.marketplace);
    }
    // ...and it comes BEFORE the question, not after the operator has already answered.
    expect(shown.indexOf('allowedChannelPlugins')).toBeLessThan(
      shown.indexOf('Enable prompts to idle sessions?'),
    );
  });

  it('reports declined consent as a choice, and setup still completes', async () => {
    const { io, text } = makeIo(['', 'n', 'y', 'AB-CD 12']);
    const outcome = await runSetup(
      makeDeps(io, {
        ...channelOff,
        enableChannel: () => Promise.resolve({ outcome: 'declined', detail: 'declined' }),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('Consent declined');
    expect(text()).toContain('Setup complete.');
  });

  it('tells the operator what to run by hand where cctl does not escalate', async () => {
    const { io, text } = makeIo(['', 'n', 'y', 'AB-CD 12']);
    await runSetup(
      makeDeps(io, {
        ...channelOff,
        enableChannel: () =>
          Promise.resolve({ outcome: 'unsupported', detail: 'Run: sudo tee /etc/claude-code/...' }),
      }),
    );
    expect(text()).toContain('sudo tee');
  });

  it('runs the full happy path first-run and reports completed', async () => {
    // label=default (Enter), add-more=No, pair with a code.
    const { io, text } = makeIo(['', 'n', 'AB-CD 12']);
    const paired: string[] = [];
    const outcome = await runSetup(
      makeDeps(io, {
        pair: (c) => {
          paired.push(c);
          return Promise.resolve({ ok: true });
        },
      }),
    );
    expect(outcome).toBe('completed');
    const out = text();
    // Every step announced, in order.
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(out).toContain(`[${n}/8]`);
    expect(out).toContain('Captured default');
    // The pairing code reached the pair() dep already normalized.
    expect(paired).toEqual(['abcd12']);
    expect(out).toContain('Paired.');
    expect(out).toContain('Setup complete.');
    // Hooks are deferred to daemon start, not written by the wizard.
    expect(out).toContain('when the daemon starts');
    // The daemon started after the pairing, so it connects on its own.
    expect(out).toContain('reach your phone');
    expect(out).not.toContain('cctl daemon restart');
  });

  it('says to restart a daemon that was already running when it paired', async () => {
    const { io, text } = makeIo(['', 'n', 'abcd12']);
    await runSetup(makeDeps(io, { verifyDaemon: () => Promise.resolve(true) }));
    const out = text();
    expect(out).toContain('Paired.');
    expect(out).toContain('cctl daemon restart');
    // Nothing reaches the phone until that restart, so the wizard must not promise it.
    expect(out).not.toContain('reach your phone');
  });

  it('pauses (does not exit) until a login appears, then captures', async () => {
    let logins = 0;
    // First check false (pause), second true. answers: [Enter to re-check, label, add-more No, skip].
    const { io, text } = makeIo(['', 'personal', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, { isLoggedIn: () => Promise.resolve(++logins > 1) }),
    );
    expect(outcome).toBe('completed');
    const out = text();
    expect(out).toContain('No Claude login found');
    expect(out).toContain('Press Enter to re-check');
    expect(out).toContain('Captured personal');
  });

  it('skips capture when accounts already exist', async () => {
    const { io, text } = makeIo(['n', 's']);
    const outcome = await runSetup(
      makeDeps(io, { listAccounts: () => Promise.resolve([account('work')]) }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('Leaving them as-is');
    expect(text()).not.toContain('Captured');
  });

  it('treats [s]kip at pairing as a valid local-only setup', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    let pairCalls = 0;
    const outcome = await runSetup(
      makeDeps(io, {
        pair: () => {
          pairCalls++;
          return Promise.resolve({ ok: true });
        },
      }),
    );
    expect(outcome).toBe('completed');
    expect(pairCalls).toBe(0);
    expect(text()).toContain('local-only');
    expect(text()).toContain('[--] discord: local-only');
  });

  it('with no relay configured, finishes local-only without probing or asking for a code', async () => {
    // label=default (Enter), add-more=No. No third answer: pairing must not prompt.
    const { io, text, writes } = makeIo(['', 'n']);
    const called: string[] = [];
    const outcome = await runSetup(
      makeDeps(io, {
        relayUrl: undefined,
        isPaired: () => Promise.resolve(true),
        probeRelay: () => {
          called.push('probe');
          return Promise.resolve({ reachable: true, detail: 'relay healthy' });
        },
        pair: () => {
          called.push('pair');
          return Promise.resolve({ ok: true });
        },
      }),
    );
    expect(outcome).toBe('completed');
    expect(called).toEqual([]);
    expect(writes.filter((w) => w.startsWith('?Pairing code'))).toEqual([]);
    const out = text();
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) expect(out).toContain(`[${n}/8]`);
    expect(out).toContain('docs/SELF_HOST.md');
    expect(out).toContain('[--] discord: local-only (no relay configured');
  });

  it('offers no bot install link: the bot to add is whichever one the relay runs', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    await runSetup(makeDeps(io));
    expect(text()).not.toContain('discord.com/oauth2');
  });

  it('re-prompts with an actionable message on a pairing timeout, then succeeds', async () => {
    const results: PairResult[] = [
      { ok: false, reason: 'timeout', detail: 'no response within 15s' },
      { ok: true },
    ];
    const { io, text } = makeIo(['', 'n', 'code1', 'code2']);
    let call = 0;
    const outcome = await runSetup(makeDeps(io, { pair: () => Promise.resolve(results[call++]!) }));
    expect(outcome).toBe('completed');
    const out = text();
    expect(out).toContain("Couldn't reach the relay");
    expect(out).toContain('--relay');
    expect(out).toContain('Paired.');
    expect(call).toBe(2);
  });

  it('explains a rejected code and lets the user skip', async () => {
    const { io, text } = makeIo(['', 'n', 'stalecode', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        pair: () => Promise.resolve({ ok: false, reason: 'rejected', detail: 'unknown code' }),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('refused that code');
    expect(text()).toContain('local-only');
  });

  it('surfaces an unreachable relay in step 5 without aborting', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        probeRelay: () => Promise.resolve({ reachable: false, detail: 'no response from health' }),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('no response from health');
    expect(text()).toContain('setup can still finish');
  });

  it('reports when the daemon did not come up but still completes', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        verifyDaemon: () => Promise.resolve(false),
        installAutostart: () =>
          Promise.resolve({ task: 'created', started: false, detail: 'already running' }),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('has not reported in yet');
    expect(text()).toContain('will start at your next logon');
  });

  it('completes with a warning and the retry path when task registration itself fails', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        installAutostart: () =>
          Promise.reject(new Error('Register-ScheduledTask : Access is denied.')),
        autostartState: () => Promise.resolve('unregistered'),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('Could not register the logon task');
    expect(text()).toContain('Access is denied');
    expect(text()).toContain('cctl daemon install');
    // The failure never claims success elsewhere: no "Registered the logon task" line.
    expect(text()).not.toContain('Registered the logon task');
  });

  it("prints a backend's notes under the registration line, in the host's own noun", async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        autostartNoun: 'systemd user service',
        installAutostart: () =>
          Promise.resolve({
            task: 'created',
            started: true,
            notes: ['could not enable linger (refused); the service starts at your next login'],
          }),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain(
      'Registered the systemd user service so the daemon starts automatically.',
    );
    expect(text()).toContain('Note: could not enable linger (refused)');
  });

  // --- a platform with no autostart backend (Linux, WSL2 included) ---------------------------
  // The wizard used to hand this platform to the Windows Scheduled Task path, which died with
  // `spawnSync powershell.exe ENOENT` at step 7. Now the step is a statement of fact plus the
  // manual start, and nothing autostart-related is ever attempted.

  it('skips autostart with the manual-start note when the platform has no backend', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    let installs = 0;
    const verifyCalls: ({ wait?: boolean } | undefined)[] = [];
    const outcome = await runSetup(
      makeDeps(io, {
        autostartState: () => Promise.resolve('unsupported'),
        installAutostart: () => {
          installs += 1;
          return Promise.resolve({ task: 'created', started: true });
        },
        verifyDaemon: (options) => {
          verifyCalls.push(options);
          return Promise.resolve(false);
        },
      }),
    );
    expect(outcome).toBe('completed');
    expect(installs).toBe(0);
    const out = text();
    expect(out).toContain('[8/8]');
    expect(out).toContain('Autostart is not available on this platform');
    expect(out).toContain('cctl daemon supervise');
    // Nothing was kicked, so the round-trip check reads once instead of waiting for it.
    expect(verifyCalls).toEqual([{ wait: false }]);
    expect(out).toContain('Daemon is not running — start it with `cctl daemon supervise`');
    expect(out).not.toContain('has not reported in yet');
    expect(out).not.toContain('Could not register');
    expect(out).not.toContain('cctl daemon install');
    // The summary carries the same fact rather than an install prompt.
    expect(out).toContain('[--] daemon: not running — start it: cctl daemon supervise');
  });

  it('reports a hand-started daemon as up on a platform without autostart', async () => {
    const { io, text } = makeIo(['', 'n', 's']);
    const outcome = await runSetup(
      makeDeps(io, {
        autostartState: () => Promise.resolve('unsupported'),
        verifyDaemon: () => Promise.resolve(true),
      }),
    );
    expect(outcome).toBe('completed');
    expect(text()).toContain('Daemon is up.');
    expect(text()).toContain('[ok] daemon: running (started by hand');
  });

  it('counts an unsupported autostart as complete for the already-set-up gate', async () => {
    // Nothing the user could do would change it, so it must not keep the wizard re-walking.
    const { io, text } = makeIo();
    const outcome = await runSetup(
      makeDeps(io, {
        listAccounts: () => Promise.resolve([account('work')]),
        hooksInstalled: () => Promise.resolve(true),
        autostartState: () => Promise.resolve('unsupported'),
        isPaired: () => Promise.resolve(true),
      }),
    );
    expect(outcome).toBe('already-set-up');
    expect(text()).toContain('Already set up.');
    expect(text()).toContain('no autostart on this platform');
    expect(text()).not.toContain('autostart on,');
  });
});
