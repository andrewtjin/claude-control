// Construction of the switch engine for CLI use, plus tiny shared helpers.
//
// The CLI runs one-shot commands against the same vault the daemon uses, so it builds a
// SwitchEngine on the real default paths. `createLogger` builds the engine's tiny Logger
// interface on top of pino; the CLI keeps it quiet by default (warn+) and leaves the stream it
// renders to up to the caller (see `buildEngine`).

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createLogger, type LogSink } from '@claude-control/shared-protocol';
import { readHeartbeat, sessionIdentities, type HeartbeatReading } from '@claude-control/daemon';
import {
  LOCK_STALE_MS,
  SwitchEngine,
  defaultPaths,
  sanitizeTerminalText,
  type BindEnforceMode,
  type LockOptions,
  type Logger,
  type Paths,
} from '@claude-control/switch-engine';
import { detectPalette, type Palette } from './ansi.js';
import {
  olderDaemonReason,
  olderDaemonScopeReason,
  olderInstallReason,
  type InstallLookup,
} from './folderRulesSupport.js';
import { defaultInstallLookup } from './installLookup.js';
import {
  daemonConfigPath,
  daemonHeartbeatPath,
  daemonSettingsPath,
  readSettingsReport,
  type SettingsReport,
} from './settings.js';

export interface PairCheckDeps {
  lookup: InstallLookup;
  report: () => Promise<SettingsReport | undefined>;
  heartbeat: () => Promise<HeartbeatReading>;
}

// An older install first: when the running daemon is that install's, restarting it brings it back.
export async function formingPairBlocker(
  deps: PairCheckDeps = {
    lookup: defaultInstallLookup(),
    report: () => readSettingsReport(daemonSettingsPath()),
    heartbeat: () => readHeartbeat(daemonHeartbeatPath()),
  },
): Promise<string | undefined> {
  const install = olderInstallReason(deps.lookup, 'organizations');
  if (install !== undefined) return sanitizeTerminalText(install);
  const [report, heartbeat] = await Promise.all([deps.report(), deps.heartbeat()]);
  return (
    olderDaemonReason(report, heartbeat) ??
    olderDaemonScopeReason('organizations', report, heartbeat)
  );
}

/** The daemon's sqlite database — a sibling of the vault under the claude-control data dir.
 *  The CLI reads it (e.g. `cctl usage`) without needing the daemon process to be running.
 *  Ensures the parent directory exists so opening a not-yet-created db does not fail (sqlite
 *  cannot create a file under a missing directory). */
export function daemonDbPath(paths: Paths = defaultPaths()): string {
  const dir = dirname(paths.vaultDir);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'daemon.db');
}

/**
 * Where the engine renders its diagnostics — a decision that belongs to the caller, because the
 * two composition roots that build engines want opposite answers and neither can be defaulted
 * into the other's.
 *
 * A one-shot command (the default, STDERR) owns its stdout: the accounts table, the `--json`
 * document, whatever the caller is piping into `jq` or a script. The engine can emit a warn line
 * at any point during a plain read (a metadata repair that could not complete, for instance); on
 * stdout it lands in the middle of that output and corrupts it for every non-human consumer,
 * while being no more visible to the operator than it is on stderr.
 *
 * `cctl daemon run` has no output of its own — everything it writes is log — so it passes the
 * SAME sink its own logger renders to (see daemonRun.ts's `DAEMON_LOG_SINK`). Both loggers in
 * that process must land in one place or `cctl daemon run > daemon.log` captures only half the
 * daemon's log and quietly leaves the rest on the terminal.
 *
 * Nothing is silenced either way: the level is unchanged, CCTL_LOG_FILE still receives the same
 * lines, and CCTL_LOG_LEVEL still turns more of them on.
 *
 * `env` defaults to the real `process.env`; `cctl daemon run` overrides just CCTL_LOG_FILE on
 * it (its resolved default-or-explicit log path) so this engine's logger writes to the SAME
 * file its own logger does, without disturbing every other env-driven knob this reads.
 */
/** Resolve the effective folder-binding enforcement mode the engine should bake into any guard
 *  snapshot it writes (bind/unbind/refreshSnapshot). Precedence matches the daemon's own settings
 *  resolution — env over the persisted config.json (`env.CCTL_BIND_ENFORCE`) over the 'block'
 *  default — so the snapshot the guard reads reflects what `cctl settings set CCTL_BIND_ENFORCE`
 *  persisted, even for sessions launched without the env var set. Read synchronously (a tiny JSON
 *  file) because buildEngine is synchronous; a missing/corrupt file just falls through to default. */
export function resolveBindEnforce(env: NodeJS.ProcessEnv = process.env): BindEnforceMode {
  const valid = (v: unknown): BindEnforceMode | undefined =>
    v === 'block' || v === 'warn' || v === 'off' ? v : undefined;
  const fromEnv = valid(env.CCTL_BIND_ENFORCE);
  if (fromEnv) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(daemonConfigPath(), 'utf8')) as unknown;
    if (parsed !== null && typeof parsed === 'object' && 'env' in parsed) {
      const envBlock = (parsed as { env?: unknown }).env;
      if (envBlock !== null && typeof envBlock === 'object') {
        const fromFile = valid((envBlock as Record<string, unknown>).CCTL_BIND_ENFORCE);
        if (fromFile) return fromFile;
      }
    }
  } catch {
    // No config, unreadable, or not JSON — the 'block' default is correct.
  }
  return 'block';
}

export function buildEngine(
  paths: Paths = defaultPaths(),
  logSink: LogSink = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
  // The folder-binding guard's enforcement mode, stamped into the snapshot the engine writes on
  // every group mutation and on `refreshSnapshot`. A one-shot CLI caller may pass a plain mode (or
  // omit it and take the resolved default); the long-lived daemon passes a RESOLVER so each
  // snapshot write re-reads the operator's current setting, and a live `cctl settings set
  // bind-enforce <mode>` is not reverted by a daemon-side rewrite.
  bindEnforce?: BindEnforceMode | (() => BindEnforceMode),
  // Commands wait out a queue on the credential lock; the daemon passes {} to keep the default.
  lockOptions: LockOptions = { timeoutMs: LOCK_STALE_MS },
): SwitchEngine {
  const adapter: Logger = createLogger({ defaultLevel: 'warn', sink: logSink, env });
  // The switch-cadence guard defaults to 60s; operators can tune (or 0-disable) it via env.
  const intervalEnv = Number(process.env.CCTL_SWITCH_MIN_INTERVAL_MS);
  // The same adapter reaches the OAuth retry loop, which is otherwise the one part of a token
  // refresh that can spend seconds without saying anything: a 529 storm against the token
  // endpoint would surface only as the eventual failure message. At the default `warn` level
  // these lines stay quiet; CCTL_LOG_LEVEL=info is what turns the incident on.
  const options: ConstructorParameters<typeof SwitchEngine>[0] = {
    paths,
    logger: adapter,
    lockOptions,
    pairBlocker: () => formingPairBlocker(),
    // The enforcement mode baked into any guard snapshot this engine writes (see resolveBindEnforce).
    bindEnforce: resolveBindEnforce(env),
    // How the running-session scan learns a session's title and recorded folder: its transcript,
    // via the daemon's session catalog (a resumed session's session file carries no title).
    sessionIdentity: sessionIdentities,
    refreshDeps: {
      overload: {
        // The status-page probe an overloaded (529) token endpoint triggers, passed explicitly
        // like the daemon passes it: the module's contract is that every outbound call it can
        // make was handed to it, and a call reached through a global instead is one no test can
        // intercept and no composition root can point somewhere else.
        statusFetch: (url, init) => globalThis.fetch(url, init),
        logger: adapter,
      },
    },
  };
  if (Number.isFinite(intervalEnv) && intervalEnv >= 0) {
    options.minSwitchIntervalMs = intervalEnv;
  }
  // Refresh-below-this-lifetime window (default 5 min). Setting it huge forces a refresh on
  // the next activate — how oauth.ts's live refresh path (docs/VERIFICATION.md §2) is exercised.
  const skewEnv = Number(process.env.CCTL_REFRESH_SKEW_MS);
  if (Number.isFinite(skewEnv) && skewEnv >= 0) {
    options.refreshSkewMs = skewEnv;
  }
  if (bindEnforce !== undefined) {
    options.bindEnforce = bindEnforce;
  }
  return new SwitchEngine(options);
}

/** The CLI's "stop here, with this message" signal. Its message is the whole error — already
 *  phrased for a human — so the entry point prints that and never a stack. */
export class CliFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliFailure';
  }
}

/** Paint one error line for a terminal: the whole line red, with the trailing newline kept
 *  outside the color so the reset lands before the cursor moves. The identity palette leaves
 *  it untouched, which is what a piped or redirected stderr gets. */
export function paintErrorLine(line: string, palette: Palette): string {
  const newline = line.endsWith('\n') ? '\n' : '';
  return palette.red(line.slice(0, line.length - newline.length)) + newline;
}

/**
 * End the current command with an error line and a non-zero exit — the single failure path for
 * command actions.
 *
 * It THROWS rather than calling `process.exit`, and that is load-bearing. A command that failed
 * mid-network still has sockets closing when it gives up; exiting on top of them asks libuv to
 * finish closing a handle whose loop is already gone, which it refuses with an assertion — so a
 * caller checking for exit code 1 intermittently gets a crash code instead. The entry point
 * catches this, prints the line, and sets `process.exitCode`, letting the loop drain on its own.
 *
 * The `never` return that callers narrow on is preserved by the throw. One behavior does change:
 * `finally` blocks on the way out now RUN, where `process.exit` skipped them — which is what the
 * flows holding token-bearing temporary directories wanted in the first place.
 */
export function fail(message: string): never {
  throw new CliFailure(message);
}

/** Report a fatal error and ask for a non-zero exit without tearing the loop down. Split out of
 *  the entry point so the exit path is testable; the race it exists to avoid is not. Red on a
 *  terminal, judged by stderr's own TTY-ness rather than stdout's: `cctl x 2>err.log` must
 *  stay plain while `cctl x | less` still shows its error in color. */
export function reportFatal(
  err: unknown,
  sink: { write(text: string): unknown } = process.stderr,
): void {
  // A message can echo operator- or file-supplied text (an account ref, a session alias or id, a
  // folder), so what a terminal would interpret is stripped here, at the one sink — line by line, so
  // a line break a message means to carry survives.
  const message = (err instanceof Error ? err.message : String(err))
    .split('\n')
    .map((part) => sanitizeTerminalText(part))
    .join('\n');
  const line = `error: ${message}\n`;
  sink.write(paintErrorLine(line, detectPalette(process.stderr)));
  process.exitCode = 1;
}
