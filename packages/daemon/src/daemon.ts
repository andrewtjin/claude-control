// The Daemon: composes every subsystem into the running per-user background process.
//
// This file is deliberately thin — the actual logic (parsing, polling/backoff, the security
// contract on permission resolution, outbox buffering, hook merging) lives in and is tested
// by each subsystem's own module. What's tested HERE is composition: on `start()`, recovery
// runs, the poller and hook receiver come up, the control-plane client connects, and inbound
// protocol messages are wired to the right collaborator. Every collaborator is accepted
// pre-built (dependency injection) so a lifecycle test can fake all of them.

import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type {
  ActivateOptions,
  RecoverResult,
  ActivateResult,
  ReauthResult,
  StoredAccount,
  AccountView,
  FolderRule,
  SlotId,
  SlotViolation,
  RepairResult,
  RuleLiveResult,
  SessionIdentity,
  LeaseOccupancyProbe,
  LeaseSweepOptions,
  LeaseSweepReport,
  LeaseView,
} from '@claude-control/switch-engine';
import {
  allSlots,
  isLeaseRule,
  recordedFolderFor,
  ruleIdOfSlot,
  ruleOfSlot,
  ruleSlotId,
  slotMembers,
} from '@claude-control/switch-engine';
import {
  buildAuthorizeUrl,
  generatePkce,
  generateState,
  parsePastedCode,
  resolveAccountRef,
} from '@claude-control/switch-engine';
import type {
  SessionManager,
  SessionHandle,
  SessionRecord,
  PermissionRequest,
  QuestionRequest,
  QuestionAnswer,
} from '@claude-control/session-runtime';
import {
  createAgentSdkClient as defaultCreateAgentSdkClient,
  escalateStop,
  SessionBusyError,
} from '@claude-control/session-runtime';
import type { AgentSdkClient, AutoContinuePolicy } from '@claude-control/session-runtime';
import type { SessionEvent } from '@claude-control/session-runtime';
import { type Logger, noopLogger } from '@claude-control/switch-engine';
import type {
  EnvelopeDraft,
  MessageOf,
  PayloadOf,
  TokenStatsSnapshot,
} from '@claude-control/shared-protocol';
import {
  DEFAULT_STATS_DAYS,
  MAX_STATS_DAYS,
  MIN_STATS_DAYS,
} from '@claude-control/shared-protocol';
import {
  assessFleet,
  hasUsableHeadroom,
  humanizeDuration,
  isAutoSwitchCandidate,
  planWeight,
  selectWeeklyBudget,
  type AccountUsageInput,
  type AutoSwitchPolicy,
  type FleetAvailability,
} from '@claude-control/usage-advisor';
import type { ProbeCandidate } from './accountProbe.js';
import { BackgroundMover, type BackgroundSessionHost, type MoveTarget } from './backgroundMover.js';
import { isMoveTarget } from './backgroundMove.js';
import {
  exhaustedCardBody,
  exhaustedCardTitle,
  exhaustedRecord,
  fileWallChanges,
  folderScopeKey,
  judgeScope,
  openEpisodeFrom,
  outageScopes,
  recoveredCardTitle,
  recoveredRecord,
  resumeOpenEpisodes,
  ruleRemovedRecord,
  SWITCH_CHAIN_WINDOW_MS,
  type ExhaustionLog,
  type ExhaustionRecord,
  type OpenEpisode,
  type Recovery,
  type ScopeView,
} from './exhaustionLog.js';
import { folderNameOf, globalSlotAccountIds, rulesPictureOf } from './folderSlots.js';
import { quietDropsNotice, type QuietControl, type QuietSetResult } from './quietMode.js';
import type { Store } from './store.js';
import { slotBySessionMap } from './store.js';
import {
  UsagePoller,
  toUsageSnapshotPayload,
  type AccountPollResult,
  type PollAccount,
  type RegistryFacts,
} from './usagePoller.js';
import { planUsageRepoll, type UsageRepollResult } from './usageRepoll.js';
import { readFleetHistory, RESET_LOOKBACK_MS } from './usageHistory.js';
import type { AttributionJournal } from './attributionJournal.js';
import type { TranscriptScan } from './transcriptTokens.js';
import { aggregateTokenStats } from './tokenStats.js';
import type {
  HookReceiver,
  HookReceiverChannelHandlers,
  HookReceiverCliHandlers,
  SessionCommandBase,
  SessionCommandResult,
  SessionLabelInput,
  SessionRegisterInput,
  SessionWatchInput,
  TrackedSessionView,
} from './hookReceiver.js';
import {
  CHANNEL_QUEUE_CAP,
  CHANNEL_TTL_MS,
  ChannelRegistry,
  type ChannelInjection,
  type ExpiredInjection,
} from './channelRegistry.js';
import { ControlPlaneClient } from './controlPlaneClient.js';
import { LOOP_LAG_THRESHOLD_MS, startLoopLagMonitor } from './loopLagMonitor.js';
import { DEFAULT_REAUTH_TTL_MS, PendingReauths } from './reauthFlow.js';

/** The subset of `SwitchEngine`'s public surface the daemon depends on — narrower than the
 *  concrete class so tests can fake it without building a whole real engine. The real
 *  `SwitchEngine` satisfies this structurally; no adapter needed. */
export interface SwitchEngineLike {
  recover(): Promise<RecoverResult>;
  activate(id: string, options?: ActivateOptions): Promise<ActivateResult>;
  listAccounts(): Promise<StoredAccount[]>;
  /** The account live in one slot (defaults to global — the historical single-arg contract). */
  getActiveId(slot?: SlotId): Promise<string | null>;
  // ---- folder-bound slots (optional so lifecycle-only fakes need not implement them; the real
  //      engine always provides them, and the daemon degrades to global-only when they are absent).
  /** The whole fleet — shared rows plus reserved accounts, each reserved row tagged with the ids of
   *  the rules including it. The per-slot poll needs the reserved accounts `listAccounts` omits. */
  listAllAccounts?(): Promise<AccountView[]>;
  /** Every folder rule, for its included accounts, label, folders and recorded live account. */
  listRules?(): Promise<FolderRule[]>;
  /** The reconciled live account of each slot (global + every rule). */
  liveSlots?(): Promise<Map<SlotId, string | null>>;
  /** Materialize a rule's profile and make its slot hold a working account (self-healing). */
  ensureRuleLive?(ruleId: string): Promise<RuleLiveResult>;
  /** Read-only detection of illegal slot occupancy (a)-(e); the daemon watchdog alerts on it. */
  checkSlots?(): Promise<SlotViolation[]>;
  /** Repair the (a)-(d) breaches `checkSlots` finds, under the engine lock. */
  repairSlots?(): Promise<RepairResult>;
  /** Rewrite the guard snapshot from the current registry + configured enforce mode. */
  refreshSnapshot?(): Promise<void>;
  /** Rewrite the guard snapshot only when it no longer matches the registry; resolves whether it
   *  rewrote. Lock-free when the snapshot is fresh, so it is cheap enough to run every cycle. */
  refreshSnapshotIfStale?(): Promise<boolean>;
  /** The config dir a managed spawn runs in for an account (the profile of the rule slot it is in,
   *  or undefined for the global slot) — the seam wired into the SDK client. */
  configDirForAccount?(accountId: string): Promise<string | undefined>;
  /** The config dir sessions of a slot run in: a rule's profile dir, or undefined for global. */
  configDirForSlot?(slotId: SlotId): string | undefined;
  /** The slot a session's launch-time config dir names (a rule's profile, else global). */
  slotForConfigDir?(configDir: string | null | undefined): Promise<SlotId>;
  /** The folder rule a working directory runs under, or null for one on the global slot. */
  resolveFolderRule?(cwd: string): Promise<{ ruleId: string; folder: string } | null>;
  /** The rule a session running in `folder` with custom title `title`, recorded in
   *  `recordedFolder` (default: `folder`), runs under by the precedence rule (the alias rule of that
   *  title for the recorded folder, else the folder rule of `folder`), or null = global. */
  resolveSessionRule?(
    folder: string,
    title: string | null,
    recordedFolder?: string | null,
  ): Promise<{ ruleId: string; folder: string } | null>;
  /** End the parallel sessions (`cctl claude --account`) whose processes are gone, recording any
   *  process found running on one's profile; run first in every maintenance cycle. */
  sweepLeases?(opts: LeaseSweepOptions): Promise<LeaseSweepReport>;
  /** The parallel session holding an account, if any: no managed session is placed on it. */
  leaseOf?(accountId: string): Promise<LeaseView | undefined>;
  /** Complete a phone/CLI re-login from a pasted authorization code (see reauthFlow.ts). */
  reauthenticate(
    id: string,
    params: { code: string; state: string; verifier: string },
  ): Promise<ReauthResult>;
}

/** The slice of `AutoSwitcher` the daemon calls each poll cycle — narrowed to an interface
 *  so lifecycle tests can fake it (mirroring `SwitchEngineLike`). Resolves with the account id
 *  the evaluation ACTIVATED, or `undefined` when it activated nothing; the daemon needs that
 *  distinction to tell its own hop apart from a switch somebody else made mid-cycle (see the
 *  absorb in {@link Daemon.pollCycle}). */
export interface AutoSwitcherLike {
  evaluate(
    accounts: AccountUsageInput[],
    opts?: {
      slotKey?: SlotId;
      candidateIds?: ReadonlySet<string>;
      preferredIds?: ReadonlySet<string>;
      slotLabel?: string;
    },
  ): Promise<string | undefined>;
}

/** The slice of `AccountProbe` the daemon calls each poll cycle — narrowed for the same reason
 *  as `AutoSwitcherLike`. Resolves with the accounts whose probe succeeded, which is the only
 *  thing the daemon acts on (it re-polls them at once). */
export interface AccountProbeLike {
  probeUnknown(candidates: ProbeCandidate[]): Promise<string[]>;
}

export interface DaemonOptions {
  store: Store;
  switchEngine: SwitchEngineLike;
  sessionManager: SessionManager;
  poller: UsagePoller;
  attributionJournal: AttributionJournal;
  hookReceiver: HookReceiver;
  controlPlaneClient: ControlPlaneClient;
  /** Opt-in: evaluated after every poll cycle; absent = auto-switching disabled. */
  autoSwitcher?: AutoSwitcherLike;
  /** The background workers a parallel session's profile hosts (see `LeaseOccupancyProbe`). The
   *  cycle's sweep of parallel sessions never ends one whose service still hosts some. Absent: no
   *  sweep runs (a session whose holders are gone is then ended by the CLI's own checks). */
  leaseOccupancyProbe?: LeaseOccupancyProbe;
  /** Opt-in: given the accounts whose weekly clock this cycle could not resolve, so it can
   *  eagerly activate one and make it reachable by auto-switch. Consulted ONLY when
   *  `autoSwitcher` is also present — spending quota to widen a target pool nothing is going to
   *  choose from would be a cost with no payoff. Absent = the feature is off. */
  accountProbe?: AccountProbeLike;
  /** The policy the auto-switch executor runs under. The daemon does not decide with it — the
   *  executor owns that — it only needs the parts that say what an account even LOOKS like to
   *  the policy, so the probe never spends a turn on an account the policy can already place,
   *  nor skips one it cannot (see {@link policyVisibleLimits}). Defaults to the policy the
   *  poller's plan is gated by, which is the same object the composition root hands the
   *  executor; absent everywhere = the executor's own defaults. */
  autoSwitchPolicy?: AutoSwitchPolicy;
  /** The effective-settings report resolved at startup (see cli/settings.ts). When present
   *  it is re-pushed with every poll cycle — the bot's cache is in-memory, so the repeat is what
   *  survives a bot restart — and at once whenever quiet mode changes (see {@link quiet}). */
  settingsReport?: PayloadOf<'settings.snapshot'>;
  /** Discord quiet mode, live (see quietMode.ts). Read on every managed-session event and every
   *  fleet notice, and changed by the phone's `settings.quiet.set` and the CLI's
   *  `/cli/settings/quiet`. Absent: never quiet, and a request to change it is refused. */
  quiet?: QuietControl;
  /** Real Agent SDK adapter (live boundary), overridable so tests never touch a real SDK. The
   *  optional `configDir` binds the spawned session's `CLAUDE_CONFIG_DIR` to a folder-bound group's
   *  profile dir; absent, the session runs in the shared/global config dir (the historical model).
   *  `scrubInheritedConfigDir` (global spawns only) drops an inherited `CLAUDE_CONFIG_DIR` that names
   *  a group profile, so a global session is never silently redirected onto a group's account. */
  createAgentSdkClient?: (configDir?: string, scrubInheritedConfigDir?: boolean) => AgentSdkClient;
  /** Auto-continue policy stamped onto every managed session this daemon spawns or resumes
   *  (see session-runtime's AutoContinuePolicy): transient API failures retry with backoff
   *  instead of stamping the session `failed`, and usage-limit failures PARK the session for
   *  {@link Daemon.resumeUsageStalledSessions} to kick after a phone /switch. Omitted = the
   *  feature is off (the composition root omits it when CCTL_AUTO_CONTINUE=0) and failures
   *  stay terminal, exactly as before. */
  autoContinue?: AutoContinuePolicy;
  /** Self-heal the CLI's hook config on startup. Called AFTER the hook receiver binds, with
   *  its actual loopback port, so it can (re)install the curl hooks that POST to that port.
   *  Injected — the composition root owns WHERE settings.json lives and which profile is
   *  targeted (see daemonRun.ts) — and optional so lifecycle tests and hook-less setups can
   *  omit it. Its rejection must NEVER crash startup: settings.json can be read-only or locked,
   *  and hooks are additive, not load-bearing for the daemon's own liveness. */
  installHooks?: (port: number) => Promise<void>;
  /** Publish the hook receiver's bound loopback port so a separate `cctl session` process can
   *  find this daemon (see hookEndpoint.ts). Called AFTER the receiver binds, with its actual
   *  port. Injected — the composition root owns WHERE the endpoint file lives — and optional so
   *  lifecycle tests can omit it. Failure is logged and swallowed: an unpublished endpoint means
   *  `cctl session register/label/watch` can't reach the daemon (they degrade to a clear "start
   *  the daemon" message), but nothing else the daemon does depends on it. */
  publishHookEndpoint?: (port: number) => Promise<void>;
  /** Cadence for RE-publishing the endpoint (default 60s). The file can be deleted out from
   *  under a running daemon — a stale-port forwarder's cleanup can race a restart — and a
   *  missing file makes every hook take the silent no-daemon fast path; the heartbeat bounds
   *  that outage to one interval. Injectable so tests can prove the re-publish quickly. */
  endpointRepublishMs?: number;
  /** Injectable clock (house convention: no fake timers) — what every age the daemon measures
   *  is read from, including the quarantine-notice debounce and the switch-key TTL. Defaults to
   *  `Date.now`. */
  clock?: () => number;
  /** Does this pid name a live process? The channel server records its pid on attach, and that
   *  pid is the only SYNCHRONOUS evidence the daemon has that the server still exists — poll
   *  silence takes up to two stale windows to notice, during which the operator is told their
   *  message went to a live session. Injected so tests can drive a dead server without killing a
   *  real process; defaults to the `process.kill(pid, 0)` probe used by the daemon and
   *  credential locks. */
  isProcessAlive?: (pid: number) => boolean;
  /** Minimum gap between repeat quarantine-notice pushes for the SAME account, so an account
   *  whose refresh flaps in and out of quarantine can't spam the phone. */
  quarantineNoticeDebounceMs?: number;
  /** Minimum gap between repeat per-slot alerts of the SAME kind (a group out of quota, an
   *  invariant-kind breach), so a persistent condition alerts once per window rather than every
   *  poll cycle. Defaults to {@link DEFAULT_SLOT_ALERT_WINDOW_MS}. */
  slotAlertWindowMs?: number;
  /** Grace window for `session.stop` escalation (interrupt → THIS long → hard stop); defaults
   *  to escalateStop's own 5s. Injectable so tests can exercise the hard-stop rung with a
   *  short real-time window instead of fake timers (house convention). */
  stopGraceMs?: number;
  /** Bound on the live-session teardown inside {@link stop} (default 5s). Injectable so a
   *  test can prove a wedged handle cannot hang shutdown, without fake timers. */
  sessionStopOnShutdownMs?: number;
  /** How often to poll usage and re-sync attribution. */
  pollIntervalMs?: number;
  /** Scan local Claude Code transcripts for absolute token counts (see transcriptTokens.ts).
   *  Injected rather than called directly because the scan reads gigabytes off the disk: tests
   *  must be able to fake it, and a deployment that does not want the read can omit it, in which
   *  case the daemon pushes no `stats.snapshot` at all (`cctl stats` is unaffected — it scans
   *  in-process and needs no daemon). */
  scanTranscripts?: (sinceMs: number) => Promise<TranscriptScan>;
  /** How often that scan may re-run (default 15 min). Deliberately far slower than the poll
   *  interval: the numbers move slowly, the scan is seconds of disk IO, and `/stats` renders the
   *  last pushed snapshot rather than triggering a fresh one. */
  statsIntervalMs?: number;
  /** Where each time no account can take work is recorded (see exhaustionLog.ts). Injected —
   *  the composition root owns where the data directory is — and optional so tests that are not
   *  about it never write a file; absent = nothing is tracked. */
  exhaustionLog?: ExhaustionLog;
  /** What a Claude Code session's transcript records about it, by id: its CUSTOM title (null =
   *  unnamed) and the folder it was recorded in; null when the session is unknown. A managed spawn
   *  that RESUMES a named session, and a background session the mover considers, route by it: the
   *  alias rule of that title for the session's recorded folder outranks the folder rule, exactly as
   *  the launcher and the guard decide. Absent = both route by folder only. */
  sessionIdentityOf?: (sessionId: string) => Promise<SessionIdentity | null>;
  /** Claude Code's background service, through which a background session in a ruled folder that
   *  runs on the global slot is moved onto the folder's own slot (see backgroundMover.ts). Injected
   *  — the composition root owns how Claude Code is found and run — and optional so tests that are
   *  not about it never touch it; absent = nothing is moved. */
  backgroundSessionHost?: BackgroundSessionHost;
  /** The least time between two moves of one background session (see backgroundMover.ts). */
  backgroundMoveIntervalMs?: number;
  /** How long a moved background session may take to show up where it was resumed (see
   *  backgroundMover.ts). */
  backgroundMoveConfirmMs?: number;
  logger?: Logger;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;
/** How many poll cycles the exhaustion log may fail to read on resume before tracking goes on
 *  without it. */
const EXHAUSTION_READ_ATTEMPTS = 3;
/** A poll-cycle phase whose own synchronous run blocks the event loop this long is logged at
 *  warn. Deliberately the loop-lag monitor's own threshold: one block past it is, by that
 *  monitor's definition, a stall. The monitor can read a block as up to one tick shorter, so a
 *  phase that only just passes this may warn here without a matching stall line. */
const POLL_PHASE_BLOCK_MS = LOOP_LAG_THRESHOLD_MS;
/** A phase that only WAITED (the loop was free to serve hooks) is still worth an info line past
 *  this: a network fetch or file read this slow says something about the host. Well above an
 *  ordinary usage poll (about half a second), well below anything an operator would miss. */
const POLL_PHASE_WAIT_MS = 10_000;
/** One day, the unit every window below is counted in. */
const DAY_MS = 24 * 60 * 60_000;
/** How long a usage snapshot is kept before the poll cycle trims it. The poller appends one row
 *  per account per cycle (~1,900/day on a real machine) and nothing reads a snapshot older than
 *  the current view, so without a cutoff this table is the one thing the daemon grows without
 *  bound.
 *
 *  Sized against the longest window anything actually READS — `RESET_LOOKBACK_MS`, ten days —
 *  plus four days of margin, rather than the quarter of history it used to keep for a backfill
 *  nothing ever wrote. At the observed ~1,900 rows/day the old 90-day figure trends to ~170k rows
 *  and tens of MB of payload that no code path can reach.
 *
 *  Expressed as the read window PLUS a margin, not as a bare number of days, so the two can never
 *  drift apart in a later edit. The margin is not decoration and must not be tuned to zero:
 *  {@link Daemon.runPollCycle} trims BEFORE it reads, both against the same `clock()`, so a cutoff
 *  equal to the read window would race the read it feeds. It also absorbs clock skew and a daemon
 *  that was off over a weekend. */
const USAGE_SNAPSHOT_RETENTION_MARGIN_MS = 4 * DAY_MS;
const USAGE_SNAPSHOT_RETENTION_MS = RESET_LOOKBACK_MS + USAGE_SNAPSHOT_RETENTION_MARGIN_MS;
/** The window every pushed `stats.snapshot` covers. Reads the shared default rather than
 *  restating 7 so the phone, the terminal (`cctl stats`) and `/stats` cannot drift apart. */
const STATS_WINDOW_MS = DEFAULT_STATS_DAYS * DAY_MS;
/** Default gap between transcript scans — see `DaemonOptions.statsIntervalMs`. */
const DEFAULT_STATS_INTERVAL_MS = 15 * 60_000;
/** How long {@link Daemon.stop} waits for live session handles to tear down before closing
 *  the rest anyway. Generous for a normal `client.end()` (subprocess exit is fast), tight
 *  enough that one wedged transport cannot hold Ctrl+C hostage; a handle that misses the
 *  bound is exactly the crash shape the next start's recover() already reconciles. */
const DEFAULT_SESSION_STOP_ON_SHUTDOWN_MS = 5_000;
/** 30 minutes: re-login is a minutes-long human action on the PC, so nagging more often than
 *  ~twice an hour for the same still-broken account is pure noise. */
const DEFAULT_QUARANTINE_NOTICE_DEBOUNCE_MS = 30 * 60_000;
/** 30 minutes: a group out of quota, or an unrepaired slot invariant, is a standing condition a
 *  human acts on in minutes; re-alerting more often than ~twice an hour is noise. Same reasoning as
 *  the quarantine-notice debounce. */
const DEFAULT_SLOT_ALERT_WINDOW_MS = 30 * 60_000;

/** A managed spawn was refused because its account/slot cannot be honored (a shared account that is
 *  not the live global one, or a bound folder with no working member). Carries an operator-facing
 *  message the spawn handler relays to the phone; distinct from a generic spawn failure so the
 *  handler can answer with the refusal reason rather than a raw error string. */
class SpawnBindingError extends Error {}

/** Why a managed spawn or resume naming an account a parallel session holds is refused. */
function leasedSpawnRefusal(label: string): string {
  return (
    `account "${label}" is in use by a parallel session (a terminal, or a background session or ` +
    'Claude Code process it started); it rejoins the pool when that session ends'
  );
}

/** How often the same deferral of a parallel session's end is logged again. */
const LEASE_DEFER_LOG_MS = 60 * 60_000;

/**
 * Operator-facing body for an alert about a slot invariant `repairSlots` just corrected. The
 * violation's `detail` already names the offending account/folder (the "why it was wrong"); this
 * appends what cctl did about it (the "what changed") so the operator learns a slot's account moved
 * under them and is not left to reverse-engineer it from a silent credential swap. Kept raw — the
 * bot renderer escapes push title/body — matching the out-of-quota alert's channel posture.
 */
/** Identity of one breach across two checks in the same cycle: the same kind about the same
 *  account in the same slot or group is the same breach, whatever its detail text says. */
function slotViolationKey(v: SlotViolation): string {
  return [v.kind, v.accountId ?? '', v.slot ?? '', v.ruleId ?? '', (v.slots ?? []).join(',')].join(
    '|',
  );
}

function describeRepairedViolation(v: SlotViolation): string {
  switch (v.kind) {
    case 'reserved_live_in_global':
      // A reserved account surfaced in the shared slot; the fence moved the shared slot back to a
      // shared account.
      return `${v.detail}; cctl moved the shared slot back to a shared account.`;
    case 'outside_pool_live_in_rule':
      // An account the folder may not use surfaced in its profile; the slot was re-seated from the
      // folder's own pool.
      return `${v.detail}; cctl moved the folder slot back onto an account its rule allows.`;
    case 'rule_active_mismatch':
      // The recorded account and the profile's live identity disagreed; the record was healed.
      return `${v.detail}; cctl re-activated the folder slot's account.`;
    case 'account_in_multiple_slots':
      // One account was live in more than one slot; each slot was re-seated on its rightful account.
      return `${v.detail}; cctl re-seated each slot on its own account.`;
    case 'live_identity_mismatch':
      // A slot's token and identity named different accounts; the slot was re-seated so both agree.
      return `${v.detail}; cctl re-seated the slot so its credentials and identity name one account.`;
    case 'orphan_profile_login':
      // A dissolved binding's profile was still logged in; its login was cleared.
      return `${v.detail}; cctl cleared that login from the unused profile.`;
    default:
      // broken_profile_link is never announced as repaired (re-linking is routine sync); a future
      // repairable kind lands here with an honest generic corrective clause rather than silence.
      return `${v.detail}; cctl repaired it.`;
  }
}

/** Whether `pid` names a live process. `process.kill(pid, 0)` sends no signal — it only asks the
 *  OS whether the pid exists. ESRCH ("no such process") is the only code that means dead; every
 *  other outcome, notably EPERM (Windows raises this for a pid that exists but this process lacks
 *  rights to signal), means the process is there. Same probe as the daemon instance lock and the
 *  credential lock; kept local because a shared helper across three packages would be a
 *  dependency edge for four lines. */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * DECISION — managed sessions always run in Claude Code's 'default' permission mode.
 * `session.spawn` carries no mode field (protocol v1), and 'default' is the only mode in
 * which the SDK parks tools on `canUseTool` — which IS the remote approve/deny loop (design:
 * approve/deny buttons only for 'default'-mode sessions; every other mode gets an
 * informational card). Any auto-approving mode (acceptEdits/bypassPermissions) would silently
 * remove the human from the loop on a phone-spawned session — the opposite of what remote
 * control exists for. If a future protocol rev adds a mode to session.spawn, the payload
 * should override this constant; until then the daemon owns the policy, not the phone.
 */
const MANAGED_SESSION_PERMISSION_MODE = 'default';

/** How a phone-spawned session came to exist, echoed on its status frames so the requester
 *  can (a) match the spawn it sent (`requestId`) and (b) route the new session into the
 *  surface of the conversation it continues (`resumedFrom` — the caller's WIRE ref, never
 *  the resolved SDK anchor). Absent entirely for sessions the phone did not spawn. */
interface SpawnOrigin {
  requestId: string;
  resumedFrom?: string;
}

/** Bound on the session.stop and session.prune idempotency sets. These keys only need to
 *  survive the double/triple-tap window (seconds), so a few hundred remembered keys is
 *  generous while keeping each set trivially bounded across a long-lived daemon. */
const MAX_SEEN_STOP_KEYS = 256;

/** A thrown value reduced to one user-facing line: the message only. A stack tells the phone's
 *  reader nothing actionable, and a non-Error throw still has to render as something. */
function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Remember an idempotency key with FIFO eviction past the bound — a JS Set iterates in
 *  insertion order, so the first value is always the oldest key. The one eviction mechanic
 *  behind every idempotency set the daemon keeps; the sets themselves stay separate because
 *  each names which commands share a dedupe namespace. */
function rememberBounded(keys: Set<string>, key: string, bound: number): void {
  keys.add(key);
  if (keys.size > bound) {
    const oldest = keys.values().next().value;
    if (oldest !== undefined) keys.delete(oldest);
  }
}

/**
 * How long a `switch.command` idempotency key stays "already handled".
 *
 * The sibling dedupes key off a fresh random value per command, so remembering one until it is
 * evicted costs nothing: the same key twice can only ever be the same frame twice. A switch tapped
 * from a card is different — its key is derived from the LOGICAL action (who, what, which account)
 * so that a double-tap from two phones collapses to one command, which means tapping "switch to
 * main" again tomorrow produces the exact same key. Remembering that key forever turns the second,
 * genuinely new command into silence: dropped here, and answered by no `switch.result`, so the
 * phone shows a request that never resolves. The sender ages its own copy of the key out after
 * fifteen minutes; matching that is what keeps the two ends agreeing on which frames are replays.
 */
export const SEEN_SWITCH_KEY_TTL_MS = 15 * 60_000;

/** Remember a key WITH the moment it was seen — the same FIFO bound as {@link rememberBounded}
 *  (a Map iterates in insertion order too), for the sets that also have to forget. Re-inserted
 *  rather than updated in place so a refreshed key becomes the youngest for eviction, matching
 *  what its timestamp now claims. */
function rememberBoundedAt(
  keys: Map<string, number>,
  key: string,
  bound: number,
  nowMs: number,
): void {
  keys.delete(key);
  keys.set(key, nowMs);
  if (keys.size > bound) {
    const oldest = keys.keys().next().value;
    if (oldest !== undefined) keys.delete(oldest);
  }
}

/** Whether `key` was seen within `ttlMs` — exactly AT the boundary still counts as seen, so the
 *  two ends of a deterministic key never disagree by one millisecond. An expired entry is dropped
 *  on the way past, which is all the sweeping these maps need: a key nobody asks about again is
 *  evicted by the bound instead. */
function seenWithin(keys: Map<string, number>, key: string, nowMs: number, ttlMs: number): boolean {
  const seenAtMs = keys.get(key);
  if (seenAtMs === undefined) return false;
  if (nowMs - seenAtMs > ttlMs) {
    keys.delete(key);
    return false;
  }
  return true;
}

/** Bound on the `cctl session register|label|watch` idempotency set. Same FIFO discipline as
 *  the stop keys; a little larger because a busy user may register/label several sessions. The
 *  underlying operations are value-idempotent anyway (setting a label/watch flag to the same
 *  value twice is harmless) — the key set only exists to answer "already handled" for a genuine
 *  re-send without re-reading the switch engine for attribution. */
const MAX_SEEN_SESSION_CMD_KEYS = 512;

/** The Store `sessions.kind` value for a registered INTERACTIVE session — distinct from
 *  session-runtime's own 'managed'/'observed' kinds (the Store column is free-form text; see
 *  store.ts's decision note). These rows exist only for `cctl session status`. */
const INTERACTIVE_SESSION_KIND = 'interactive';

/** Endpoint re-publish heartbeat (see DaemonOptions.endpointRepublishMs): bounds how long a
 *  deleted endpoint file can hide a running daemon from its hooks. */
const DEFAULT_ENDPOINT_REPUBLISH_MS = 60_000;

/** A registered interactive session, as mirrored (display-only) into the Store `sessions`
 *  table's `json` column. Deliberately coarse: `state` is a single 'active' value — this commit
 *  does NOT thread live hook events into per-turn state for interactive sessions (that is the
 *  future SessionStart-auto-register work in the plan), and staleness is tolerated because the
 *  table is observability, never a recovery source (store.ts). */
interface TrackedInteractiveSession {
  id: string;
  kind: typeof INTERACTIVE_SESSION_KIND;
  state: 'active';
  /** Human label for the phone's session list. */
  label?: string;
  /** Per-session Discord-streaming opt-in. Recorded here as the control surface; enforcement
   *  (filtering the unconditional hook stream on this flag) is deliberately deferred so it
   *  cannot regress live hook cards — see the note in {@link Daemon.watchSession}. */
  watch: boolean;
  /** The account that was live when the session was registered — an attribution tag, matching
   *  the accountId semantics on managed sessions. For a session registered from a folder-bound
   *  config dir this is that slot's live member, not the global account. */
  accountId?: string;
  /** The slot the session runs in (`'global'` or `'group:<id>'`), derived from its config dir at
   *  registration. Absent reads as global. */
  slot?: string;
  registeredAtMs: number;
  updatedAtMs: number;
}

/** How long queued /say steering for an interactive session stays deliverable. Delivery only
 *  happens at a turn boundary (the session's next Stop hook), and a long turn can legitimately
 *  run tens of minutes — but guidance written for a context that is hours gone would arrive as
 *  a non sequitur, so entries past the TTL are dropped (with a card, never silently). */
const STEERING_TTL_MS = 30 * 60_000;
/** Upper bound on queued steer texts per session. Hitting it means nothing is delivering (an
 *  idle or closed window) — refusing the next /say with an honest error beats silently
 *  dropping the oldest, and it bounds what a dead session can accumulate in memory. */
const STEERING_QUEUE_CAP = 8;
/** Which queue a persisted row belongs to. Tagged rather than inferred from the session id,
 *  because only SOME of them can be restored after a restart: an interactive session is another
 *  process that outlives this daemon, while a managed session's SDK subprocess does not — see
 *  {@link Daemon.reloadPendingSteering}. */
const INTERACTIVE_STEERING_KIND = 'interactive';
const MANAGED_STEERING_KIND = 'managed';
/** A prompt currently sitting on a session's LIVE channel rather than in either turn-boundary
 *  queue. The registry holding those is pure memory, so without a row of its own a `taskkill /F`,
 *  a crash or a logoff drops every queued prompt after the phone has already been told "sent" —
 *  the very promise the other two kinds exist to keep. A restart cannot put one straight back on
 *  a channel (nothing is attached yet, and whether anything re-attaches is not knowable at
 *  startup), so these reload onto the turn-boundary queue and are promoted back the moment a
 *  channel server attaches — see {@link Daemon.promoteSteeringToChannel}. */
const CHANNEL_STEERING_KIND = 'channel';
/** Every tag a session's queued text can be stored under. Cleanup that means "this session owes
 *  nothing any more" has to name all of them: a delete scoped to one kind leaves the others in
 *  the table, and the next daemon start restores whatever it finds there — so a single forgotten
 *  kind turns a discarded prompt into guidance delivered to a later session of the same id. */
const ALL_STEERING_KINDS = [
  INTERACTIVE_STEERING_KIND,
  MANAGED_STEERING_KIND,
  CHANNEL_STEERING_KIND,
] as const;

/** How many delivered inject ids to remember per session, and for how many sessions.
 *
 *  The set exists only to recognise a delivery confirmation that races the fallback of the very
 *  prompt it confirms, so it is bounded rather than a per-session leak for the daemon's life. The
 *  per-session bound is a multiple of {@link CHANNEL_QUEUE_CAP} because that is what an
 *  unacknowledged burst costs: one channel generation can hold a full queue, and a session whose
 *  channel server is being replaced repeatedly can have several generations of ids outstanding at
 *  once — at four generations an id could be evicted before its own hand-back, which is precisely
 *  the race this set exists to win, so it keeps eight.
 *
 *  The session bound is a count of SESSIONS remembered, evicted least-recently-used (see
 *  {@link Daemon.rememberDelivered}): by insertion order the busiest session on a long-lived
 *  daemon is dropped for having been seen first, which is exactly backwards. */
const DELIVERED_INJECT_MEMORY = 8 * CHANNEL_QUEUE_CAP;
/** Exported so a test can fill the map exactly rather than hard-coding a copy of this number,
 *  which would go on passing while proving nothing the day the bound moves. */
export const DELIVERED_INJECT_SESSIONS = 64;

/** One queued/delivered steering text, held in arrival order. `rowId` is its row in the store's
 *  mirror of this queue, carried so a delivery or a drop retires exactly the row it consumed
 *  rather than re-deriving which one it was. */
interface QueuedSteering {
  text: string;
  queuedAtMs: number;
  rowId: number;
  /** Present when this text has been on a channel — it fell back off one, or it was queued while
   *  one was attached. It is the id the channel path acks with, so keeping it here is what lets a
   *  delivery confirmation arriving AFTER the fallback retire the right entry, and what lets a
   *  promotion back onto a channel stay the same prompt instead of becoming a second copy of it. */
  injectId?: string | undefined;
}

/** Outcome of resolving a label/watch/unregister ref (or a prompt.inject sessionId) against the
 *  interactive registry — see {@link Daemon.resolveInteractiveRef}. A distinct 'ambiguous'
 *  outcome (rather than just picking the first match) is the whole point: a label collision
 *  must never let the daemon guess which session the operator meant. */
type InteractiveRefResolution =
  | { outcome: 'resolved'; tracked: TrackedInteractiveSession }
  | { outcome: 'ambiguous'; matches: TrackedInteractiveSession[] }
  | { outcome: 'none' };

/**
 * What the session should be told about where an injection came from, as `meta` on the channel
 * notification.
 *
 * `prompt.inject` carries no origin field (protocol v1), so the ONLY checked evidence is the
 * envelope's `discordUserId` — stamped server-side by the bot from `interaction.user.id`, and
 * absent on a frame that did not come from Discord. A frame without it gets no `source` at all
 * rather than an assumed one: `prompt.inject` also arrives from the Slack surface, and a
 * hardcoded `source: 'discord'` would be a fabricated field on every one of those. If a later
 * protocol rev carries the surface explicitly, read it here instead of inferring.
 */
function injectOrigin(msg: MessageOf<'prompt.inject'>): Record<string, string> | undefined {
  return typeof msg.discordUserId === 'string' && msg.discordUserId.length > 0
    ? { source: 'discord' }
    : undefined;
}

/** Pure view mapper: the compact shape echoed back to the CLI on a command. */
function interactiveView(t: TrackedInteractiveSession): TrackedSessionView {
  return {
    id: t.id,
    kind: t.kind,
    state: t.state,
    watch: t.watch,
    ...(t.label !== undefined ? { label: t.label } : {}),
    ...(t.accountId !== undefined ? { accountId: t.accountId } : {}),
  };
}

/** A view for the rare replay-with-vanished-row case (see registerSession): the row is gone but
 *  the idempotency key says we already applied, so we echo a minimal honest view. */
function minimalInteractiveView(sessionId: string): TrackedSessionView {
  return { id: sessionId, kind: INTERACTIVE_SESSION_KIND, state: 'active', watch: true };
}

/** Plain `Omit` over a discriminated union collapses `type`/`payload` into the union of ALL
 *  variants' values, losing the correlation between them — the same reason shared-protocol's
 *  own `EnvelopeDraft` is built with a distributive Omit rather than the built-in one. Reused
 *  here (rather than exported from shared-protocol) since only this file needs it. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type EnvelopeDraftSansDaemonId = DistributiveOmit<EnvelopeDraft, 'daemonId'>;

/**
 * The limits the auto-switch policy can SEE, mirroring the rule its own candidate gate applies:
 * with the Fable cap opted out, a `weekly_scoped` limit is invisible to every part of that
 * decision, so an account reporting nothing else reports nothing at all to it. Read here for
 * the same reason the weekly resolution below is the policy's own function — a clock the policy
 * will not look at must not count as a clock we have.
 */
function policyVisibleLimits(
  account: AccountUsageInput,
  policy: AutoSwitchPolicy,
): AccountUsageInput['limits'] {
  return (policy.fableCapTriggers ?? true)
    ? account.limits
    : account.limits.filter((limit) => limit.kind !== 'weekly_scoped');
}

/**
 * The accounts this cycle proved it cannot place on a weekly clock — the ones auto-switch is
 * structurally unable to choose (`decideAutoSwitch` drops an unresolvable weekly reset outright).
 *
 * The weekly resolution is `selectWeeklyBudget` over the limits the POLICY can see, the same
 * pair the policy itself uses, so "the probe thinks this account is unknown" and "the policy
 * would refuse it" can never become two different judgements. It already folds in the
 * history-derived prediction, which is what separates a DORMANT account (used once, window since
 * closed, prediction stands in) from a never-used one — only the latter is worth a turn.
 *
 * Gated on a LIVE poll: a degraded cycle reports no limits either, and an account is not
 * unproven just because our read of it failed. Active, quarantined and auto-switch-excluded
 * accounts are all skipped — the live one must never be probed at all, and the other two are
 * accounts nothing should be spending quota on.
 */
function unknownDescentCandidates(
  results: AccountPollResult[],
  inputs: AccountUsageInput[],
  now: number,
  policy: AutoSwitchPolicy,
): ProbeCandidate[] {
  const polled = new Map(results.map((r) => [r.accountId, r.outcome]));
  return inputs
    .filter(
      (a) =>
        !a.active &&
        !a.quarantined &&
        a.autoSwitchExcluded !== true &&
        polled.get(a.accountId) === 'live' &&
        selectWeeklyBudget(policyVisibleLimits(a, policy), now, a.predictedResetAt)?.resetsAt ===
          undefined,
    )
    .map((a) => ({ accountId: a.accountId, label: a.label }));
}

export class Daemon {
  private readonly store: Store;
  private readonly switchEngine: SwitchEngineLike;
  private readonly sessionManager: SessionManager;
  private readonly poller: UsagePoller;
  private readonly attributionJournal: AttributionJournal;
  private readonly hookReceiver: HookReceiver;
  private readonly controlPlaneClient: ControlPlaneClient;
  private readonly autoSwitcher: AutoSwitcherLike | undefined;
  /** See {@link DaemonOptions.leaseOccupancyProbe}. */
  private readonly leaseOccupancyProbe: LeaseOccupancyProbe | undefined;
  /** When each deferred parallel session was last logged as deferred, by account and reason. */
  private readonly leaseDeferLogged = new Map<string, number>();
  /** The sweep of the parallel sessions still running, if any (see {@link maintainSlots}). */
  private leaseSweep: Promise<void> | undefined;
  private readonly accountProbe: AccountProbeLike | undefined;
  private readonly autoSwitchPolicy: AutoSwitchPolicy;
  /** Not readonly: a quiet-mode change replaces it with the report the control rewrote. */
  private settingsReport: PayloadOf<'settings.snapshot'> | undefined;
  private readonly quiet: QuietControl | undefined;
  /** Quiet mode only: the latest error line of each managed session's turn, held back instead of
   *  posted. A turn that dies of an error event or a thrown stream reports its reason as an error
   *  line and then goes `failed`; that line is the turn's outcome, so it is posted when the session
   *  fails — and dropped when the turn ends any other way (prose lines that merely mention an
   *  error are classified the same, and must stay off the phone). */
  private readonly quietHeldErrors = new Map<string, string>();
  private readonly createAgentSdkClient: (
    configDir?: string,
    scrubInheritedConfigDir?: boolean,
  ) => AgentSdkClient;
  private readonly autoContinue: AutoContinuePolicy | undefined;
  private readonly installHooks: ((port: number) => Promise<void>) | undefined;
  private readonly publishHookEndpoint: ((port: number) => Promise<void>) | undefined;
  private readonly endpointRepublishMs: number;
  private endpointRepublishTimer: ReturnType<typeof setInterval> | undefined;
  private readonly clock: () => number;
  private readonly quarantineNoticeDebounceMs: number;
  private readonly slotAlertWindowMs: number;
  private readonly stopGraceMs: number | undefined;
  private readonly sessionStopOnShutdownMs: number;
  private readonly pollIntervalMs: number;
  private readonly scanTranscripts: ((sinceMs: number) => Promise<TranscriptScan>) | undefined;
  private readonly statsIntervalMs: number;
  private readonly logger: Logger;

  /** When the last transcript scan finished; `undefined` until the first one runs, so the very
   *  first poll cycle after startup always produces a snapshot. */
  private lastStatsAtMs: number | undefined;
  /** Whether a transcript scan is running right now. Both scan paths (the throttled push and a
   *  phone-requested window) read the same gigabytes off the same disk, so exactly one may run at
   *  a time: without this, a spammed `/stats days:N` stacks full-history scans until the disk is
   *  the bottleneck for every other subsystem. The push path skips its turn; a request is answered
   *  with an explicit "already scanning" rather than being queued, because the phone is holding a
   *  deferred reply open and a fast honest answer beats an unbounded wait. */
  private statsScanInFlight = false;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  /** Tear-down for the event-loop lag watchdog started in {@link start}. */
  private stopLoopLagMonitor: (() => void) | undefined;
  /** Next `session.output.seq` to use per session — the protocol requires a monotonic
   *  per-session sequence so the phone can detect drops/reordering. */
  private readonly outputSeq = new Map<string, number>();
  /** One epoch token for THIS daemon run, stamped on every `session.output` envelope. Because
   *  {@link outputSeq} is in-memory it restarts at 0 on daemon restart; a crashed daemon never
   *  emitted a terminal `session.status`, so the bot still holds reassembly state (nextSeq past 0)
   *  for a session that a later operator prompt re-attaches under the SAME id (see
   *  {@link handlePromptInject}) and re-numbers from 0 — and would silently drop the resumed turn. A fresh epoch per run lets the bot detect the
   *  restart and reset its reassembly (with a visible marker). Stable within a run so the bot never
   *  resets spuriously mid-session. */
  private readonly outputEpoch = randomUUID();
  /** requestId → owning sessionId for permission requests that ORIGINATED from a managed
   *  session's SDK `canUseTool` (as opposed to CLI-hook-originated ones). Inbound
   *  `permission.response` routes on membership here — see {@link handlePermissionResponse}
   *  for why a registry (and not an id prefix) is the routing mechanism. Entries are swept
   *  when the owning session goes terminal (see {@link attachSessionPipes}), which bounds the
   *  map by the pending prompts of LIVE sessions. */
  private readonly managedPermissionRoutes = new Map<string, string>();
  /** requestId → owning sessionId for AskUserQuestion requests that ORIGINATED from a managed
   *  session's SDK `canUseTool` — the question analog of {@link managedPermissionRoutes}. Inbound
   *  `question.response` routes on membership here (managed leg → the session handle's gate;
   *  everything else → the held-hook receiver), for the same registry-not-id-prefix reason
   *  documented on {@link handleQuestionResponse}. Swept when the owning session goes terminal. */
  private readonly managedQuestionRoutes = new Map<string, string>();
  /** Recently seen `session.stop` idempotencyKeys, so a double-tapped/re-sent Stop never runs
   *  the escalation ladder twice. Bounded FIFO — see {@link rememberStopKey}. */
  private readonly seenStopKeys = new Set<string>();
  /** Recently seen `session.prune` idempotencyKeys, so a re-sent/replayed prune answers once
   *  instead of posting a second (empty) result. Bounded FIFO like the stop keys. */
  private readonly seenPruneKeys = new Set<string>();
  /** Recently seen `switch.command` idempotencyKeys, each with the moment it was seen. A switch
   *  is the least replay-safe command the phone can send: a frame re-delivered after the operator
   *  has moved on silently drags the live account back to the earlier target and files a second
   *  activation in the audit trail, where it reads as a hop nobody asked for. Bounded FIFO like
   *  the stop keys, and ALSO aged out — alone among the daemon's dedupes, because a switch key can
   *  be derived rather than random and so recur legitimately (see
   *  {@link SEEN_SWITCH_KEY_TTL_MS}). */
  private readonly seenSwitchKeys = new Map<string, number>();
  /** Recently seen `cctl session register|label|watch` idempotencyKeys, so a re-sent command
   *  answers "already handled" instead of re-applying. Bounded FIFO — see
   *  {@link rememberSessionCmdKey}. */
  private readonly seenSessionCmdKeys = new Set<string>();
  /** Outstanding phone-reauth login links (see reauthFlow.ts). Holds the PKCE verifiers, so
   *  in-memory only and never logged. */
  private readonly pendingReauths = new PendingReauths();
  /** Recently seen `reauth.code` idempotencyKeys. Deduped BEFORE the network because the
   *  authorization code is single-use: a genuine double-submit that both reached the exchange
   *  would make the second read a spurious "already used" as if the paste were bad. */
  private readonly seenReauthKeys = new Set<string>();
  /** Operator /say texts queued per REGISTERED INTERACTIVE session, awaiting that session's
   *  next Stop hook (see {@link queueSteering}). Mirrored into the store on every enqueue,
   *  delivery and drop, and rebuilt from it at startup: the phone is told each text "delivers
   *  when the session finishes its current turn", and a terminal session outlives this daemon,
   *  so a restart that quietly emptied this map would break that promise with no envelope to
   *  say so. The map stays authoritative while the process lives; the rows exist for the next
   *  process (see {@link reloadPendingSteering}). */
  private readonly pendingSteering = new Map<string, QueuedSteering[]>();
  /** The same, per MANAGED session, awaiting that session's next `waiting_input` (see
   *  {@link queueManagedInject}). Separate from `pendingSteering` because the two drain on
   *  different signals — a hook answer versus an in-process state change — and merging them
   *  would let one backend's boundary deliver the other's text. Mirrored to the store as well,
   *  but only so a restart can REPORT what it lost: the SDK subprocess these wait on does not
   *  survive the daemon, so there is no boundary left for them to ride. */
  private readonly pendingManagedInjects = new Map<string, QueuedSteering[]>();
  /** Channel servers currently attached to live sessions, and what is queued for each. This is
   *  the daemon's ONLY evidence that a session can take an injection while idle — never what a
   *  launch command intended, because Claude Code's startup notice has been observed reporting a
   *  channel as unconfigured in a session where that same channel then delivered normally. */
  private readonly channels: ChannelRegistry;
  /** `injectId` → the `pending_steering` row mirroring it (and whose session it is), for prompts
   *  currently on a channel. The registry is memory-only and deliberately store-free, so the
   *  daemon holds the one link between an item it handed the registry and the row that outlives
   *  this process. The session id rides along because a delivery confirmation can arrive naming an
   *  attachment that is already gone, and attributing it is what keeps the prompt from being
   *  delivered twice. Entries leave on delivery, on expiry, and on the fallback that turns the row
   *  into a turn-boundary one — anything left here names a row still waiting on a channel. */
  private readonly channelRows = new Map<string, { rowId: number; sessionId: string }>();
  /** Inject ids this daemon has a `sent` acknowledgement for, per session, bounded by
   *  {@link DELIVERED_INJECT_MEMORY}. Channel delivery is at-least-once: a confirmation can
   *  arrive after a sweep or a detach has already handed the same item back for turn-boundary
   *  delivery, and without a record of what has landed the operator's instruction is delivered to
   *  the session a second time. */
  private readonly deliveredInjects = new Map<string, Set<string>>();
  /** Sweeps attachments whose server is gone — its process first (immediate and certain), then
   *  poll silence (the fallback for a process that is alive but wedged). */
  private channelSweepTimer: ReturnType<typeof setInterval> | undefined;
  private readonly isProcessAlive: (pid: number) => boolean;
  /** Per-account quarantine bookkeeping for edge-detection + debounce; see
   *  {@link reconcileQuarantineNotices}. In-memory only, so it resets on restart — which is
   *  deliberate (an account already quarantined at startup is surfaced by the usage snapshot,
   *  not re-pushed on every restart). */
  private quarantineState = new Map<string, QuarantineNoticeState>();
  private readonly exhaustionLog: ExhaustionLog | undefined;
  /** Moves background sessions in ruled folders off the global slot; absent without a host. */
  private readonly backgroundMover: BackgroundMover | undefined;
  /** See {@link DaemonOptions.sessionIdentityOf}. */
  private readonly sessionIdentityOf:
    ((sessionId: string) => Promise<SessionIdentity | null>) | undefined;
  /** The exhaustion episodes open right now, one per scope at most (the global pool, or a folder
   *  rule's pool, where no account can take work), keyed by `scopeKey`. Read back from the log on
   *  the first cycle, so an outage that spans a daemon restart stays one episode with one pair of
   *  cards; {@link exhaustionLoaded} says whether that read happened. */
  private readonly openExhaustion = new Map<string, OpenEpisode>();
  private exhaustionLoaded = false;
  /** Consecutive failed reads of the log on resume (see {@link EXHAUSTION_READ_ATTEMPTS}). */
  private exhaustionReadFailures = 0;
  /** The write queue's flushes, chained so a shutdown's flush never runs beside a cycle's. */
  private exhaustionFlush: Promise<void> = Promise.resolve();
  /** Exhaustion entries not yet on disk, oldest first (see {@link writeExhaustion}). */
  private readonly pendingExhaustionWrites: ExhaustionRecord[] = [];
  private exhaustionWriteFailureLogged = false;
  /** The account each LIVE managed session is currently running its turns against — the value
   *  stamped on its `session.status`/`session.output` frames. Mutable because a session outlives
   *  the account it was spawned on: a usage-limit park resumed after a switch runs everything
   *  from there on against the newly-active credentials, and a frame still naming the spawn-time
   *  account tells the phone the wrong one (and mis-attributes the work in the session table).
   *  Seeded when the pipes are attached, re-stamped by the post-switch kick, dropped when the
   *  session goes terminal — so it is bounded by live sessions, like the route maps above. */
  private readonly sessionAccounts = new Map<string, string>();
  /** The slot each LIVE managed session runs in — global, or a folder-bound group's — keyed by
   *  session id. A session's slot is fixed at spawn/register time (the config dir it launched
   *  under), so this only grows on spawn/register and shrinks when the session goes terminal. It
   *  scopes the post-switch resume: a switch in one slot resumes only that slot's parked sessions,
   *  never another slot's. Absent = global (a session the daemon never mapped runs on the shared
   *  account). */
  private readonly sessionSlots = new Map<string, SlotId>();
  /** The active account as of the last poll cycle, so a switch made OUTSIDE this daemon (a local
   *  `cctl switch`, which writes the vault directly and never reaches handleSwitchCommand) is
   *  detectable at all. `undefined` until the first observation: whatever account the daemon
   *  starts on is nobody's switch. */
  private lastObservedActiveId: string | null | undefined;
  /** The last-observed live member of each GROUP slot, so a group switch made outside this daemon
   *  (a local `cctl switch <member>`) is detected and resumes only that group's parked sessions —
   *  the per-group counterpart of {@link lastObservedActiveId}. `undefined` for a slot not yet
   *  observed this run. */
  private readonly lastObservedGroupActiveId = new Map<SlotId, string | null>();
  /** Dedup clock for per-window slot alerts (a group out of quota, an invariant-kind breach),
   *  keyed by a stable alert key. An alert re-fires only once its window has elapsed, so a
   *  persistent condition does not spam the phone every poll cycle. In-memory: a restart re-alerts
   *  once, which is the right behavior for a still-broken condition. */
  private readonly slotAlertAtMs = new Map<string, number>();
  /** The folder rules whose whole pool is out right now (see {@link alertPoolsOut}): each is
   *  alerted on once when it runs out and again only after it has recovered and run out anew. */
  private readonly poolOutRules = new Set<string>();
  /** Each account's advisor input from the most recent poll cycle — what the post-switch
   *  stalled-session kick consults to answer "does the switch target have usage left?"
   *  without a blocking re-poll (see {@link resumeUsageStalledSessions}). In-memory only:
   *  an account absent here (daemon just started, or never polled) is treated as usable,
   *  the same unknown-is-not-exhausted posture `hasUsableHeadroom` takes. */
  private readonly latestAdvisorInputs = new Map<string, AccountUsageInput>();
  /** Whether a poll cycle is running right now. The interval that drives the cycle does not
   *  wait for it, and one cycle can outlast one interval (the activation probe alone is allowed
   *  two minutes), so without this a slow cycle would have the next one started on top of it:
   *  duplicate snapshot pushes to the phone, and a last-write-wins race on
   *  {@link latestAdvisorInputs} decided by whichever cycle happened to finish second. */
  private pollCycleInFlight = false;
  /** Accounts a usage refresh scheduled while a cycle was already running. When that cycle ends,
   *  any of them it did not poll (one added after it loaded the fleet) gets one more cycle; the
   *  rest it already served (see {@link runPollCycle}). */
  private readonly refreshesPending = new Set<string>();
  /** Whether the last poll cycle failed. A cycle that dies before it polls leaves no poll state,
   *  so the floor cannot hold anything back; this is what keeps a refresh from starting a cycle
   *  per request while cycles keep failing. Cleared by the next cycle that completes. */
  private lastPollCycleFailed = false;
  private started = false;

  constructor(options: DaemonOptions) {
    this.store = options.store;
    this.switchEngine = options.switchEngine;
    this.sessionManager = options.sessionManager;
    this.poller = options.poller;
    this.attributionJournal = options.attributionJournal;
    this.hookReceiver = options.hookReceiver;
    this.controlPlaneClient = options.controlPlaneClient;
    this.autoSwitcher = options.autoSwitcher;
    this.leaseOccupancyProbe = options.leaseOccupancyProbe;
    this.accountProbe = options.accountProbe;
    // Falls back to the poller's copy rather than to the defaults: the composition root hands
    // the SAME policy object to the executor and to the plan, so reading it back off the plan
    // is reading the executor's policy, not a second one that can drift from it.
    this.autoSwitchPolicy = options.autoSwitchPolicy ?? options.poller.autoSwitchPolicy ?? {};
    this.settingsReport = options.settingsReport;
    this.quiet = options.quiet;
    // The default adapter binds the config dir when one is given (a folder-bound spawn), else runs
    // in the shared config dir. The composition root's factory (makeAgentSdkClientFactory) does the
    // same; this fallback keeps a bare `new Daemon` working in tests.
    this.createAgentSdkClient =
      options.createAgentSdkClient ??
      ((configDir?: string, scrubInheritedConfigDir?: boolean) =>
        defaultCreateAgentSdkClient({
          ...(configDir !== undefined ? { configDirForAccount: () => configDir } : {}),
          ...(scrubInheritedConfigDir ? { scrubInheritedConfigDir: true } : {}),
        }));
    this.autoContinue = options.autoContinue;
    this.installHooks = options.installHooks;
    this.publishHookEndpoint = options.publishHookEndpoint;
    this.endpointRepublishMs = options.endpointRepublishMs ?? DEFAULT_ENDPOINT_REPUBLISH_MS;
    this.clock = options.clock ?? Date.now;
    this.quarantineNoticeDebounceMs =
      options.quarantineNoticeDebounceMs ?? DEFAULT_QUARANTINE_NOTICE_DEBOUNCE_MS;
    this.slotAlertWindowMs = options.slotAlertWindowMs ?? DEFAULT_SLOT_ALERT_WINDOW_MS;
    this.stopGraceMs = options.stopGraceMs;
    this.sessionStopOnShutdownMs =
      options.sessionStopOnShutdownMs ?? DEFAULT_SESSION_STOP_ON_SHUTDOWN_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.scanTranscripts = options.scanTranscripts;
    this.statsIntervalMs = options.statsIntervalMs ?? DEFAULT_STATS_INTERVAL_MS;
    this.exhaustionLog = options.exhaustionLog;
    this.logger = options.logger ?? noopLogger;
    this.isProcessAlive = options.isProcessAlive ?? pidIsAlive;
    this.sessionIdentityOf = options.sessionIdentityOf;
    const host = options.backgroundSessionHost;
    this.backgroundMover =
      host === undefined
        ? undefined
        : new BackgroundMover({
            host,
            // Resolved by the engine exactly as a launch is — the session's alias rule first, then
            // its folder's — so a session moves to the slot `cctl claude` would have started it on;
            // an engine without folder support resolves nothing.
            resolveRule: async (session) =>
              (await this.resolveSessionRuleFor(session.cwd, session.sessionId))?.ruleId ?? null,
            notify: (notice) =>
              this.sendEnvelope({
                type: 'hook.notification',
                payload: {
                  event: 'notification',
                  title: notice.title,
                  body: notice.body,
                  level: notice.level,
                  notificationType: 'session_moved',
                },
              }),
            logger: this.logger,
            ...(options.backgroundMoveIntervalMs !== undefined
              ? { minIntervalMs: options.backgroundMoveIntervalMs }
              : {}),
            ...(options.backgroundMoveConfirmMs !== undefined
              ? { confirmTimeoutMs: options.backgroundMoveConfirmMs }
              : {}),
            // No clock passed: the mover measures durations on its own monotonic clock, never on
            // this.clock (wall time, for timestamps).
          });
    // Waking the receiver's held poll on enqueue is what makes injection feel immediate rather
    // than arriving up to a poll-bound later. `pollMs` comes from the receiver rather than a
    // second copy of the default, so a tuned poll bound carries into the staleness window
    // instead of leaving the sweep detaching clients mid-hold.
    this.channels = new ChannelRegistry({
      clock: this.clock,
      pollMs: this.hookReceiver.getChannelPollMs(),
      onEnqueue: (attachId) => this.hookReceiver.wakeChannelPoll(attachId),
      onExpire: (sessionId, expired) => this.cardChannelExpiry(sessionId, expired),
    });
  }

  /**
   * Bring the daemon up: recover any interrupted switch, start the hook receiver, wire
   * inbound-message handlers, kick off periodic polling, and connect to the control plane.
   * Order matters only where a real dependency exists (recover before anything else touches
   * credentials; handlers wired before connect so no early inbound message can be dropped).
   * The control-plane connect is AWAITED last, after every local subsystem is running: on a
   * down/silent relay that await never settles, and on a terminal rejection it throws — and
   * polling (which drives auto-switching) is local work that must survive both. Anything the
   * poll cycles push while disconnected lands in the outbox and flushes on reconnect.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    // Loop-lag watchdog: any synchronous work anywhere in this process re-couples hook
    // latency (paid per tool call by every session on the machine) to that work. The warning
    // names the stall so the regression class that motivated it (sync child-process waits on
    // the poll path) can never again hide behind "hooks feel slow".
    this.stopLoopLagMonitor = startLoopLagMonitor({
      onStall: (lagMs) =>
        this.logger.warn(
          { lagMs },
          'event loop stalled - every concurrent hook request waited this long; find and async the blocking work',
        ),
    });

    const recovery = await this.switchEngine.recover();
    if (recovery.recovered) {
      this.logger.info({ recovery }, 'switch engine recovery ran on daemon startup');
    } else if (recovery.action === 'unsettled') {
      // Not fatal: writes to that slot are refused until it settles (every operation on it retries
      // it), the other slots were recovered, and the slot watchdog alerts on it (unsettled_switch).
      this.logger.warn(
        { recovery },
        'an interrupted switch could not be settled on daemon startup; its slot is not switched until it is',
      );
    }

    // Rewrite the folder-bindings guard snapshot once at startup, so it reflects the current
    // registry and the daemon's configured enforcement mode (CCTL_BIND_ENFORCE, wired into the
    // engine at construction) even after an offline registry edit. Fail-open: the guard degrades
    // to its own default when the snapshot is stale, and nothing else here depends on it.
    if (this.switchEngine.refreshSnapshot) {
      try {
        await this.switchEngine.refreshSnapshot();
      } catch (err) {
        this.logger.warn({ err }, 'could not refresh the folder-bindings snapshot on startup');
      }
    }

    // Install the CLI session-command logic BEFORE binding, so a `cctl session` request that
    // arrives the instant the port opens is served rather than 503'd. Pure delegation — the
    // registry logic lives in this class's methods; the receiver owns transport + auth.
    this.hookReceiver.setCliHandlers(this.cliHandlers());
    // Same late-binding seam for steering: the receiver answers Stop hooks, this class owns
    // WHAT is queued for them (the /say → queue → turn-boundary delivery path).
    this.hookReceiver.setSteeringSource((sessionId) => this.takePendingSteering(sessionId));
    // …and for live channels: the receiver owns the sockets and the held polls, this class owns
    // the queue and where a reply is routed.
    this.hookReceiver.setChannelHandlers(this.channelHandlers());
    // …and for an on-demand usage refresh: the receiver owns the route, this class owns the poller.
    this.hookReceiver.setUsageHandlers({ repollUsage: (ids) => this.repollUsage(ids) });
    // …and for a live quiet-mode change from `cctl settings set|unset quiet`: one path with the
    // phone's, so both re-send the settings snapshot the same way.
    this.hookReceiver.setSettingsHandlers({ setQuiet: (value) => this.setQuiet(value) });

    const hookPort = await this.hookReceiver.listen(0);

    // A dead channel server cannot tell us it died. Swept on a timer rather than lazily, because
    // the point is to fall undelivered text back to the steering queue promptly, not the next
    // time someone happens to ask.
    this.channelSweepTimer = setInterval(() => {
      this.sweepDeadChannels();
    }, this.channels.staleAfterMs);
    this.channelSweepTimer.unref();

    // Publish the bound loopback port so `cctl session register|label|watch` can find us. Like
    // hook self-heal below, this is additive and fail-open: a publish failure only degrades the
    // CLI-command surface, never the daemon's own liveness. Re-published on a heartbeat: the
    // file is this daemon's ONLY discoverability, and it can be deleted while we run (a
    // stale-port forwarder's cleanup racing a restart, an operator mistake) — without the
    // heartbeat that leaves a healthy, listening daemon no hook can find until the next start.
    if (this.publishHookEndpoint) {
      const republish = this.publishHookEndpoint;
      this.endpointRepublishTimer = setInterval(() => {
        republish(hookPort).catch((err: unknown) => {
          this.logger.warn({ err }, 'hook endpoint re-publish failed; retrying next heartbeat');
        });
      }, this.endpointRepublishMs);
      this.endpointRepublishTimer.unref();
      try {
        await this.publishHookEndpoint(hookPort);
      } catch (err) {
        this.logger.error(
          { err },
          'failed to publish hook endpoint; cctl session commands cannot reach this daemon',
        );
      }
    }

    // Self-heal the CLI's hook config so permission/stop/notification events actually reach the
    // receiver we just bound. A failure here (settings.json unwritable/locked, or invalid JSON
    // the installer refuses to clobber) is logged and swallowed: remote hooks degrade to "not
    // installed", but local Claude use and every other daemon subsystem keep working. See the
    // `installHooks` option doc for why this is fail-open.
    if (this.installHooks) {
      try {
        await this.installHooks(hookPort);
      } catch (err) {
        this.logger.error(
          { err },
          'hook self-heal failed; continuing without installed hooks (remote approve/deny degraded)',
        );
      }
    }

    this.controlPlaneClient.setHandlers({
      onSwitchCommand: (msg) => {
        this.handleSwitchCommand(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling switch.command');
        });
      },
      onReauthStart: (msg) => {
        this.handleReauthStart(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling reauth.start');
        });
      },
      onReauthCode: (msg) => {
        this.handleReauthCode(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling reauth.code');
        });
      },
      onPermissionResponse: (msg) => {
        this.handlePermissionResponse(msg);
      },
      onQuestionResponse: (msg) => {
        this.handleQuestionResponse(msg);
      },
      onPromptInject: (msg) => {
        this.handlePromptInject(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling prompt.inject');
        });
      },
      onSessionSpawn: (msg) => {
        this.handleSessionSpawn(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling session.spawn');
        });
      },
      onSessionStop: (msg) => {
        this.handleSessionStop(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling session.stop');
        });
      },
      onSessionPrune: (msg) => {
        this.handleSessionPrune(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling session.prune');
        });
      },
      onStatsRequest: (msg) => {
        this.handleStatsRequest(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling stats.request');
        });
      },
      onQuietSet: (msg) => {
        this.handleQuietSet(msg).catch((err: unknown) => {
          this.logger.error({ err }, 'error handling settings.quiet.set');
        });
      },
      // The bot holds the settings report in memory only, and `/settings` and `/quiet` read it — so
      // every new connection opens with it rather than leaving a restarted bot without it until
      // the next poll cycle. Session frames do not depend on its order: each carries the quiet
      // mode it was sent under.
      onOpen: () =>
        this.settingsReport
          ? [
              {
                type: 'settings.snapshot',
                payload: this.settingsReport,
                daemonId: this.controlPlaneClient.getIdentity()?.daemonId ?? 'unknown',
              },
            ]
          : [],
    });

    // Kicked off NOW (so identity load and the socket come up concurrently with the local
    // bring-up below) but awaited LAST — see the end of this method. The immediate no-op catch
    // only parks a rejection that lands while the awaits below are still in flight, so it can
    // never surface as an unhandled rejection; the final await still re-raises it for the
    // composition root to classify.
    const controlPlaneReady = this.controlPlaneClient.connect();
    controlPlaneReady.catch(() => {});

    // Rebuild the prompt queues a previous run left behind, and account for every one it cannot
    // rebuild. Deliberately after the connect() kickoff rather than in the constructor: this
    // SENDS — the phone has to hear what expired or was lost — and a send needs the client at
    // least dialing; anything pushed before the socket opens waits in the outbox and flushes on
    // connect. A failure here must never kill startup, for the same reason reconciliation's
    // must not: a queue that cannot be restored is a degraded feature, not a dead daemon.
    try {
      this.reloadPendingSteering();
    } catch (err) {
      this.logger.error({ err }, 'restoring queued prompts failed; continuing startup without it');
    }

    // Reconcile session records a previous daemon run left behind: stamp them 'orphaned' so
    // their persisted state is honest. Deliberately NO re-attach here — resuming a session
    // always runs a real turn (the SDK has no attach-without-prompting), so an eager pass
    // would re-run work nobody asked for on every single restart, once per idle session.
    // Orphans stay dormant until the operator actually addresses one, at which point THEIR
    // text is the resumed turn (see handlePromptInject). A failure here must NEVER kill
    // startup: an un-reconcilable registry is a degraded feature, not a dead daemon.
    try {
      await this.reconcileOrphanedSessions();
    } catch (err) {
      this.logger.error({ err }, 'session reconciliation failed; continuing startup without it');
    }

    // Run one poll cycle immediately so the phone has fresh data as soon as the daemon comes
    // up, rather than waiting a full interval; failures here must not crash startup — the
    // interval loop below will simply try again.
    this.runPollCycle().catch((err: unknown) => {
      this.logger.error({ err }, 'initial poll cycle failed');
    });
    this.pollTimer = setInterval(() => {
      this.runPollCycle().catch((err: unknown) => {
        this.logger.error({ err }, 'poll cycle failed');
      });
    }, this.pollIntervalMs);

    // Awaited dead last, and ONLY as a report to the composition root: every local surface —
    // hook receiver, session reconcile, the poll loop and with it auto-switching — is already
    // running above this line. Gating any of them behind the relay would hand a cloud outage
    // the power to silently disable local account switching, which is exactly the failure this
    // ordering exists to rule out.
    await controlPlaneReady;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.stopLoopLagMonitor?.();
    this.stopLoopLagMonitor = undefined;
    if (this.endpointRepublishTimer) clearInterval(this.endpointRepublishTimer);
    this.endpointRepublishTimer = undefined;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.channelSweepTimer) clearInterval(this.channelSweepTimer);
    this.channelSweepTimer = undefined;
    // Latch the transport BEFORE draining. The teardown below spends up to
    // `sessionStopOnShutdownMs` stopping live sessions with the receiver still listening, which
    // is ample time for a client to re-attach into a registry that will never be drained again.
    this.hookReceiver.beginClose();
    // Undelivered channel work falls back to turn-boundary steering rather than being dropped.
    // It used to be dropped because the queue it would fall to died with this process too, so
    // queuing it would only have manufactured a false "queued" record — but that queue now
    // survives the restart, which makes the fallback real: a registered terminal session is
    // still sitting at its prompt and its next turn boundary will deliver. The recovery path
    // also does the TELLING, which was the part missing outright — the phone was told "sent",
    // and a log line on a machine nobody is looking at is not an answer to that.
    for (const { attachment, recovered } of this.channels.close()) {
      this.recoverChannelInjections(attachment.sessionId, recovered);
    }
    // Live sessions FIRST, while the store/receiver they report through still work: each
    // handle.stop() ends the spawned SDK subprocess and fail-closes any parked permission
    // prompt through the runtime's own turn teardown. Without this, shutdown leaks the
    // `claude` child processes — still running under the last-activated account, invisible
    // to the next daemon run (whose recover() only stamps the registry rows 'orphaned').
    await this.stopLiveSessions();
    // A last try at exhaustion entries a failed write left queued: the next run reads the file.
    // Bounded like the session teardown above, so a write that never settles cannot hold the
    // process open.
    if (this.exhaustionLog !== undefined) {
      const bound = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.sessionStopOnShutdownMs);
        timer.unref();
      });
      await Promise.race([this.flushExhaustionWrites(this.exhaustionLog), bound]);
    }
    this.controlPlaneClient.close();
    await this.hookReceiver.close();
    this.store.close();
  }

  /** Stop every live session handle, bounded by {@link sessionStopOnShutdownMs}. Plain
   *  `handle.stop()`, deliberately NOT the interrupt-then-grace escalation ladder: shutdown
   *  is not a request to finish the turn gracefully, and a per-session grace window would
   *  hold process exit hostage. Failures are settled, never thrown — a handle whose
   *  transport is already dead is no less stopped for it — and a handle that outlives the
   *  bound is left to next start's recover(), the same as any crash. */
  private async stopLiveSessions(): Promise<void> {
    const handles = this.sessionManager
      .list()
      .map((record) => this.sessionManager.get(record.id))
      .filter((handle): handle is SessionHandle => handle !== undefined);
    if (handles.length === 0) return;
    this.logger.info({ count: handles.length }, 'stopping live sessions before shutdown');
    const bound = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.sessionStopOnShutdownMs);
      timer.unref();
    });
    await Promise.race([
      Promise.allSettled(handles.map((handle) => handle.stop())).then(() => undefined),
      bound,
    ]);
  }

  // ---- poll cycle ----

  /**
   * Time one phase of the poll cycle and warn if its own synchronous run blocked the event loop
   * past the lag threshold.
   *
   * The loop-lag monitor can only say THAT the loop stalled, never WHERE — which is why the
   * regression it was built for still took a forensic hunt to attribute, and why one multi-second
   * outlier in that same log remains unexplained. This closes that gap for the only periodic path
   * long enough to matter: every phase reports its own duration, so the next anomaly names the
   * phase in the log instead of being re-derived from cadence arithmetic after the fact.
   *
   * Three numbers per phase:
   *   - `blockedMs`: how long `run()` took to return, i.e. the phase's synchronous part, during
   *     which nothing else (no hook, no /healthz) could run. The fully synchronous phases (the
   *     SQLite writes) are all here. Only this one warns: it is the phase's own stall, never a
   *     neighbor's. Synchronous stretches AFTER the phase's first await are not counted; the
   *     loop-lag monitor still reports those, unattributed.
   *   - `elapsedMs`: the whole span, awaits included. A phase that merely waited left the loop
   *     free; warning on this buried the real stalls under thousands of slow network polls.
   *   - `loopBusyMs`: how much of the span the whole event loop was busy rather than idle
   *     (`performance.eventLoopUtilization`), whoever kept it busy. Context, not attribution.
   */
  private async timePhase<T>(phase: string, run: () => Promise<T> | T): Promise<T> {
    // Durations come from the monotonic clock, never `this.clock` (wall time, for timestamps):
    // a wall-clock correction landing mid-phase would otherwise show up as phase time.
    const startedAt = performance.now();
    const utilizationAtStart = performance.eventLoopUtilization();
    let returnedAt: number | undefined;
    try {
      const pending = run();
      returnedAt = performance.now();
      return await pending;
    } finally {
      const endedAt = performance.now();
      // A phase that threw synchronously ran entirely inside the block.
      const blockedMs = Math.round((returnedAt ?? endedAt) - startedAt);
      const elapsedMs = Math.round(endedAt - startedAt);
      const loopBusyMs = Math.round(performance.eventLoopUtilization(utilizationAtStart).active);
      const fields = { phase, elapsedMs, blockedMs, loopBusyMs };
      if (blockedMs >= POLL_PHASE_BLOCK_MS) {
        this.logger.warn(fields, 'poll cycle phase blocked the event loop');
      } else if (elapsedMs >= POLL_PHASE_WAIT_MS) {
        this.logger.info(fields, 'poll cycle phase waited long');
      } else {
        this.logger.debug(fields, 'poll cycle phase');
      }
    }
  }

  private async runPollCycle(): Promise<void> {
    // Skip rather than queue: every phase below re-reads whatever it needs (the registry, the
    // store, the endpoint), so a cycle that had to wait its turn would only publish a reading
    // the next tick is about to take anyway. Debug, not warn — one long probe is an ordinary
    // cycle, and this line exists to explain a gap in the cadence, not to report a fault.
    if (this.pollCycleInFlight) {
      this.logger.debug({}, 'poll cycle still running; skipping this tick');
      return;
    }
    this.pollCycleInFlight = true;
    let failed = true;
    try {
      await this.pollCycle();
      failed = false;
    } finally {
      this.pollCycleInFlight = false;
      this.lastPollCycleFailed = failed;
      this.followUpPendingRefreshes();
    }
  }

  /**
   * After a cycle, start one more for the refreshes that arrived while it ran, but only if it
   * left one of their accounts unpolled. Usually it polled them all (a refresh finds an account
   * due only before the cycle's poll reaches it), and a cycle that polls nothing would still
   * re-run every per-cycle side effect and spend retry budgets that are counted in cycles. Never
   * after a failed cycle, which the next one would most likely repeat (the regular tick retries),
   * and never after stop().
   */
  private followUpPendingRefreshes(): void {
    const pending = [...this.refreshesPending];
    this.refreshesPending.clear();
    if (this.lastPollCycleFailed || !this.started) return;
    if (pending.some((id) => this.poller.pollReadiness(id).due)) this.startPollCycleNow();
  }

  /** Start a poll cycle outside the interval, for a usage refresh. Not awaited: the caller is
   *  answering a request (or finishing a cycle), and the cycle reports its own failure. */
  private startPollCycleNow(): void {
    this.runPollCycle().catch((err: unknown) => {
      this.logger.error({ err }, 'requested poll cycle failed');
    });
  }

  /**
   * Refresh usage for these accounts (every stored account when `ids` is absent) as soon as the
   * poller allows, and say per account what will happen.
   *
   * Each account's floor and 429 backoff are honored, never released: an account they hold is
   * reported skipped with the time it is next due. When at least one account is due, a cycle is
   * started now rather than at the next tick, or, when one is already running, the account is
   * polled by it or by one more right after it. While cycles are failing, a due account is
   * reported as such instead, and the regular tick alone retries.
   *
   * A daemon that is stopping answers `'stopping'` and starts nothing: the receiver is still
   * serving while stop() drains sessions, and a cycle started then would run slot maintenance
   * and auto-switch during teardown and write to a store about to close. Checked again after the
   * fleet is read, since stop() can begin while that read is in flight.
   */
  private async repollUsage(ids: string[] | undefined): Promise<UsageRepollResult | 'stopping'> {
    if (!this.started) return 'stopping';
    const { accounts } = await this.loadFleet();
    if (!this.started) return 'stopping';
    const results = planUsageRepoll(
      ids,
      accounts.map((a) => a.id),
      (id) => this.poller.pollReadiness(id),
      { cyclesFailing: this.lastPollCycleFailed },
    );
    const scheduled = results.filter((r) => r.outcome === 'scheduled').map((r) => r.id);
    if (scheduled.length > 0) {
      if (this.pollCycleInFlight) for (const id of scheduled) this.refreshesPending.add(id);
      else this.startPollCycleNow();
    }
    return { ok: true, results };
  }

  /** One poll cycle's actual work — see {@link runPollCycle}, which owns the one-at-a-time
   *  guard around it. */
  private async pollCycle(): Promise<void> {
    await this.timePhase('attributionJournal.sync', () => this.attributionJournal.sync());

    // Every folder rule, read first so slot maintenance can run BEFORE the fleet is polled:
    // ensuring a rule's slot is live and repairing illegal occupancy can change who is live where,
    // and the numbers this cycle ships must reflect the repaired state, not the state it walked in on.
    const rules = await this.timePhase('listRules', () => this.loadRules());
    // The folders left with no account at all; alerted on with the ones auto-switch cannot move
    // (see alertPoolsOut), once the cycle knows both.
    const poolsOut = await this.timePhase('maintainSlots', () => this.maintainSlots(rules));

    // Load the whole fleet and every slot's live account AFTER maintenance. `accounts` is the WHOLE
    // fleet — shared rows plus reserved accounts — so the poll and the wire cover reserved
    // accounts too; `activeId` is the GLOBAL slot's live account, which is the only account the
    // wire `active` flag ever names (a group's live member is marked by `groupActive` instead).
    const { accounts, liveSlots } = await this.timePhase('loadFleet', () => this.loadFleet());
    const activeId = liveSlots.get('global') ?? null;

    const pollAccounts: PollAccount[] = accounts.map((a) => ({
      accountId: a.id,
      label: a.label,
      // Global-only: the wire `active` flag names the global slot's live account alone. A group's
      // live member is surfaced through `groupActive` (see toUsageSnapshotPayload wiring below),
      // never `active`, so nothing downstream mistakes a reserved member for a global candidate.
      active: a.id === activeId,
      quarantined: a.quarantined,
      // `?? false` rather than the raw optional: absent in the registry means "not excluded",
      // and PollAccount states the fact outright so nothing downstream has to re-decide it.
      autoSwitchExcluded: a.autoSwitchExcluded ?? false,
    }));

    // Push a guided-re-login card the moment an account newly enters quarantine. Done off the
    // authoritative registry flag (not the poll result) so it fires even if the usage poll for
    // that account degrades. Ordered before pollAll so a poll failure can't skip the alert.
    this.emitQuarantineNotices(pollAccounts);

    // Drop abandoned reauth links. Lazy expiry in take() already makes a stale link unusable;
    // this only keeps their (secret) verifiers from idling in memory for the daemon's lifetime.
    this.pendingReauths.sweep(this.clock());

    const polled = await this.timePhase('pollAll', () => this.poller.pollAll(pollAccounts));
    // Refresh the post-switch kick's per-account view first, before anything below can
    // fail: even a 'skipped' result carries the poller's last real advisorInput, so this
    // map always holds the freshest numbers the poller has (see resumeUsageStalledSessions).
    // Re-stamped from the merged inputs once those exist; this pass is what keeps the view
    // fresh even when the persist or history phase throws.
    for (const result of polled.results) {
      this.latestAdvisorInputs.set(result.accountId, result.usage.advisorInput);
    }
    // Ordered after that refresh so the headroom guard inside the kick reads this cycle's
    // numbers, not the previous one's.
    this.noticeActiveAccountChange(activeId, accounts);
    // The per-rule counterpart: an external `cctl switch` into a folder slot (or a phone /switch)
    // resumes only that slot's parked sessions.
    this.noticeGroupActiveChanges(rules, liveSlots, accounts);
    await this.timePhase('persistSnapshots', () => {
      for (const result of polled.results) {
        if (result.outcome === 'skipped') continue; // nothing new to persist
        this.store.insertUsageSnapshot({
          accountId: result.accountId,
          fetchedAtMs: result.usage.accountUsage.fetchedAtMs,
          source: result.usage.accountUsage.source,
          json: JSON.stringify(result.usage.accountUsage),
        });
      }
      // Retention runs on the same cadence as the writes that make it necessary, right after
      // them, so the table can never outgrow its cutoff by more than one cycle. A failure is
      // logged and swallowed: an untrimmed table is a disk-space problem, never a reason to skip
      // the push below (which is what the phone is actually waiting on).
      try {
        const dropped = this.store.trimUsageSnapshots(this.clock() - USAGE_SNAPSHOT_RETENTION_MS);
        if (dropped > 0) this.logger.info({ dropped }, 'trimmed expired usage snapshots');
      } catch (err) {
        this.logger.warn({ err }, 'usage snapshot retention failed; retrying next cycle');
      }
    });

    // Measure AFTER persisting, so this cycle's own readings are part of the history. The
    // daemon owns the store, so it is the only party that can make these measurements at all —
    // it makes them once here and both the phone and its own advisor consume the same numbers.
    // Weighted by plan tier, so a Max 20x account's one percent of weekly quota counts for
    // twenty times a Pro account's. The burn rate and the fleet capacity it is judged against
    // MUST use the same weights: measuring burn at 1x while pacing sizes the fleet at 20x
    // understates consumption by the plan multiplier and reports every fleet as sustainable.
    const history = await this.timePhase('readFleetHistory', () =>
      readFleetHistory(
        this.store,
        accounts.map((a) => ({ accountId: a.id, ...planWeightOf(a) })),
        this.clock(),
      ),
    );

    // The history-derived predictions ride into the advisor inputs HERE, before the plan is
    // computed — the ONE place they are merged. Without them a DORMANT account is invisible:
    // the endpoint publishes no reset once a weekly window closes, and an unresolvable weekly
    // clock disqualifies an account outright, so the accounts holding a full untouched
    // allowance are exactly the ones nothing would ever reach. Merging them for the executor
    // alone is worse than not merging at all — the plan the phone renders and the hop the
    // daemon makes would then be computed from different accounts. The policy labels a
    // predicted reset and holds it to a stricter bar (see autoswitch.ts); an account with no
    // history at all carries no prediction and is skipped as before.
    // The plan is the global slot's, so it reads only the accounts that slot may switch to.
    const snapshot = this.poller.assemble(
      polled,
      history.predictedResetByAccount,
      globalSlotAccountIds(accounts, rules, liveSlots),
    );
    // Re-stamped from the MERGED inputs, so the post-switch kick reasons about exactly what
    // the plan and the executor saw.
    for (const input of snapshot.inputs) {
      this.latestAdvisorInputs.set(input.accountId, input);
    }

    // Registry facts carry the folder-rule fields (groupId/groupLabel/groupActive on the wire) beside
    // plan/billing, so `/accounts` and `/usage` can group reserved accounts under their rule and
    // mark the account live in each folder slot.
    const registryFacts = this.buildRegistryFacts(accounts, rules, liveSlots);
    await this.timePhase('sendUsageSnapshot', () => {
      this.sendEnvelope({
        type: 'usage.snapshot',
        payload: toUsageSnapshotPayload(snapshot, history, registryFacts, this.clock()),
      });
    });

    // Piggyback the effective-settings report on the usage cadence: a tiny frame, and re-sending
    // keeps `/settings` answerable even after the bot restarts and loses its in-memory cache.
    this.sendSettingsSnapshot();

    // Auto-switch runs AFTER the snapshot ships, so the phone always sees the usage state
    // that triggered a hop before the hop's own switch.result arrives. AutoSwitcher absorbs
    // engine failures itself; this catch only guards against bugs in the evaluator so a
    // broken policy can never take down the poll loop.
    // Read into a local so the narrowing survives into the callback below (a property's does
    // not), which is also what lets the evaluation report its hop back without an `?.` swallowing
    // the value.
    const autoSwitcher = this.autoSwitcher;
    // Which account each slot holds once this cycle's hops are made; the cycle's own reading when no
    // policy runs.
    let liveAfterHops: ReadonlyMap<SlotId, string | null> = liveSlots;
    if (autoSwitcher !== undefined) {
      // One decision PER SLOT, each over its slot's effective pool: the global slot over the
      // shared pool, and each rule over its included accounts first, then the shared pool it
      // inherits. `snapshot.inputs` is the same array the plan above was computed from
      // (predictions merged); the per-slot helper slices it and overrides `active` to the slot's
      // live account so each decision reasons about its own slot alone (see runSlotAutoSwitch).
      const { stuck, live } = await this.timePhase('autoSwitch', () =>
        this.runSlotAutoSwitch(autoSwitcher, snapshot.inputs, accounts, rules, liveSlots),
      );
      liveAfterHops = live;
      for (const [ruleId, message] of stuck) {
        if (!poolsOut.has(ruleId)) poolsOut.set(ruleId, message);
      }
    }

    // Record the times no account can take work: after the snapshot ships, so the phone has the
    // numbers before the card that sums them up, and judged on the same merged inputs the plan
    // and auto-switch read. Judged on the live map AFTER this cycle's hops: one account freeing
    // while several folders are out can be taken by only one of them, and judging before the hops
    // would tell every waiting folder its usage is back, then re-open all but the one that took it
    // on the next cycle. Before the probe below, so a probe's turn never delays a card, and before
    // the pool-out alerts, which hold back their own line for a folder whose card is already out.
    // Its own catch, like auto-switch's: a bug in the bookkeeping must never take down the poll
    // loop.
    await this.timePhase('exhaustion', () =>
      this.trackExhaustion(snapshot.inputs, accounts, rules, liveAfterHops).catch(
        (err: unknown) => {
          this.logger.error({ err }, 'exhaustion tracking failed');
        },
      ),
    );

    // Background sessions in a ruled folder that run on the global slot move onto the folder's slot
    // once an included account there can take work: judged on the live map after this cycle's hops,
    // like the outages above, so a folder that just returned to its own account moves them now. Its
    // own catch: a fault in Claude Code's commands must never take down the poll loop.
    const mover = this.backgroundMover;
    if (mover !== undefined) {
      await this.timePhase('moveBackground', () =>
        mover
          .run(this.backgroundMoveTargets(rules, snapshot.inputs, accounts, liveAfterHops))
          .catch((err: unknown) => {
            this.logger.error({ err }, 'moving background sessions failed');
          }),
      );
    }

    if (autoSwitcher !== undefined) {
      // Only with a policy running, on purpose: the probe exists to widen the pool the policy
      // above chooses from, so with no policy running there is nothing to widen it for. Runs
      // AFTER the evaluation, so a cycle that already had a hop to make makes it first. It needs
      // no absorb of its own: a probe runs its turn in a throwaway config dir precisely so it
      // never activates anything (see accountProbe.ts), so it moves nothing to absorb.
      await this.timePhase('probeUnknown', () =>
        this.probeUnknownAccounts(snapshot.results, snapshot.inputs),
      );
    }
    this.alertPoolsOut(rules, poolsOut);

    // LAST in the cycle, deliberately: the transcript scan is seconds of disk IO, and everything
    // above it is either time-sensitive (auto-switch) or what the phone polls for (the usage
    // push). Its own throttle means most cycles skip it entirely. Timed like the rest, so the one
    // cycle in fifteen that carries the scan is identifiable in the log rather than looking like
    // an unexplained spike on an otherwise ordinary cycle.
    await this.timePhase('tokenStats', () => this.maybePushTokenStats(accounts));
  }

  /** Every folder rule, or `[]` when the engine predates folder support. */
  private async loadRules(): Promise<FolderRule[]> {
    return (await this.switchEngine.listRules?.()) ?? [];
  }

  /**
   * The whole fleet and every slot's live account. Uses the slot-aware engine methods when present
   * (the real engine always has them); degrades to the historical global-only shape for a fake that
   * implements only `listAccounts`/`getActiveId`, so lifecycle tests need no folder plumbing.
   */
  private async loadFleet(): Promise<{
    accounts: AccountView[];
    liveSlots: Map<SlotId, string | null>;
  }> {
    const accounts = this.switchEngine.listAllAccounts
      ? await this.switchEngine.listAllAccounts()
      : await this.switchEngine.listAccounts();
    const liveSlots = this.switchEngine.liveSlots
      ? await this.switchEngine.liveSlots()
      : new Map<SlotId, string | null>([['global', await this.switchEngine.getActiveId()]]);
    return { accounts, liveSlots };
  }

  /**
   * One full sweep of the parallel sessions (see the engine's `sweepLeases`), logging what it ended,
   * which processes it found running on a session's profile, and each deferral at most once an hour.
   * No phone alert: a terminal closing is no news. A failure is a warning, never a failed cycle.
   */
  private async sweepParallelSessions(): Promise<void> {
    const sweep = this.switchEngine.sweepLeases?.bind(this.switchEngine);
    if (sweep === undefined || this.leaseOccupancyProbe === undefined) return;
    try {
      const report = await sweep({ mode: 'full', probe: this.leaseOccupancyProbe });
      // The engine's own lines for these are debug detail; the daemon log is where an operator
      // looks for why an account came back to the pool, or why it is still held.
      for (const e of report.ended) {
        this.logger.info(
          { accountId: e.accountId, adoptedRotation: e.adoptedRotation },
          `ended the parallel session of ${e.label}: no process of it runs any more`,
        );
      }
      for (const a of report.adopted) {
        this.logger.info(
          { accountId: a.accountId, pid: a.pid },
          `parallel session of ${a.label}: process ${a.pid} still runs on its profile, so it now ` +
            `holds the session; ${a.label} stays reserved until it exits`,
        );
      }
      const now = this.clock();
      for (const d of report.deferred) {
        const key = `${d.accountId}\u0000${d.reason}`;
        const last = this.leaseDeferLogged.get(key);
        if (last !== undefined && now - last < LEASE_DEFER_LOG_MS) continue;
        this.leaseDeferLogged.set(key, now);
        this.logger.info(
          { accountId: d.accountId, reason: d.reason },
          `parallel session of ${d.label} has no running holder but was not ended yet (${d.reason})`,
        );
      }
    } catch (err) {
      this.logger.warn({ err }, 'could not check the parallel sessions');
    }
  }

  /**
   * Self-heal every rule slot and repair illegal slot occupancy, once per cycle. First a stale guard
   * snapshot is rewritten (see the body for why nothing else would). Then, for each rule:
   * `ensureRuleLive` materializes its profile and makes an available account of its pool live (a
   * no-op steady-state), and a folder left with no working account is returned, by rule id with the
   * sentence its alert says (see {@link alertPoolsOut}). Then `checkSlots` finds any invariant
   * breach and `repairSlots` fixes the (a)-(d) ones under the engine lock; whatever a repair could
   * NOT resolve (a broken profile link, an unrecognized login) raises one alert per kind per window.
   * A breach the self-heal itself clears is caught by a check taken before it, and alerted on the
   * same way as one repairSlots fixes.
   */
  private async maintainSlots(rules: FolderRule[]): Promise<Map<string, string>> {
    const poolsOut = new Map<string, string>();
    // Parallel sessions first: one whose terminals are gone (a closed window, a killed process) is
    // ended by a full check, its rotation adopted, and its account rejoins the pool. That check
    // waits on a process query a busy machine can stretch past a whole poll interval, so it is
    // started here and not waited for: nothing below, and no other phase of the cycle, may stall
    // behind it. Whatever it changes is read by the next cycle. One still running is never started
    // again, so slow sweeps cannot pile up.
    this.leaseSweep ??= this.sweepParallelSessions().finally(() => {
      this.leaseSweep = undefined;
    });
    // Every rule mutation writes the guard snapshot LAST, so a crash between the registry write and
    // the snapshot write leaves the snapshot stale while every slot is legal — nothing below would
    // notice, and the guard would keep enforcing the old binding set (fail-open for a new binding,
    // a stray block for a dissolved one) until a restart. Converge it here, once per cycle.
    const refreshSnapshotIfStale = this.switchEngine.refreshSnapshotIfStale?.bind(
      this.switchEngine,
    );
    if (refreshSnapshotIfStale) {
      try {
        if (await refreshSnapshotIfStale()) {
          this.logger.info('rewrote a stale folder-bindings snapshot');
        }
      } catch (err) {
        this.logger.warn({ err }, 'could not refresh a stale folder-bindings snapshot');
      }
    }

    const checkSlots = this.switchEngine.checkSlots?.bind(this.switchEngine);
    // Take the breach snapshot BEFORE the per-rule self-heal. ensureRuleLive re-seats a folder slot
    // from its pool over an account it finds there that may not be, as a side effect, so a check
    // taken only afterwards never sees that breach and the operator is never told the folder's
    // account changed under them.
    let beforeHeal: SlotViolation[] = [];
    if (checkSlots) {
      try {
        beforeHeal = await checkSlots();
      } catch (err) {
        this.logger.warn({ err }, 'checkSlots failed');
      }
    }

    const ensureRuleLive = this.switchEngine.ensureRuleLive?.bind(this.switchEngine);
    if (ensureRuleLive) {
      for (const rule of rules) {
        // A parallel session is seated by its own terminal and never by the self-heal; it is no
        // folder that can run out of accounts either.
        if (isLeaseRule(rule)) continue;
        try {
          const result = await ensureRuleLive(rule.id);
          if (result.noWorkingAccount) {
            // Named by folder: that is what the operator acts on, and what is waiting.
            poolsOut.set(
              rule.id,
              `${folderNameOf(rule)} has no working account — nothing in its pool is free to ` +
                'take its slot; re-login one, or wait for one to free up',
            );
          }
        } catch (err) {
          this.logger.warn({ err, ruleId: rule.id }, 'ensureRuleLive failed');
        }
      }
    }

    if (!checkSlots) return poolsOut;
    let violations: SlotViolation[];
    try {
      violations = await checkSlots();
    } catch (err) {
      this.logger.warn({ err }, 'checkSlots failed');
      return poolsOut;
    }

    // Credential breaches the self-heal already cleared: present before it, gone after. They get
    // the same alert (and the same per-kind dedup key) as a breach repairSlots fixes, so a breach
    // is announced once whichever step corrected it. A severed profile link is left out on purpose:
    // Claude Code's own temp-and-rename writes sever those links routinely and ensureGroupProfile
    // re-links them every cycle, so alerting on it would be noise, not news.
    const stillPresent = new Set(violations.map(slotViolationKey));
    for (const v of beforeHeal) {
      if (v.kind === 'broken_profile_link' || stillPresent.has(slotViolationKey(v))) continue;
      this.emitSlotAlert(`repaired:${v.kind}`, describeRepairedViolation(v));
    }
    if (violations.length === 0) return poolsOut;

    // Repair fixes (a)-(d). A repair is a SILENT correction of a credential move the operator did
    // not make — a reserved member that surfaced in the shared slot, a stranger that surfaced in a
    // profile — so it must be surfaced, not just logged: the operator has to know a slot's account
    // changed under them and why. One alert per repaired KIND per window (same channel and dedup as
    // the out-of-quota alert), naming what was moved. Surviving violations still get their own alert.
    let remaining = violations;
    const repairSlots = this.switchEngine.repairSlots?.bind(this.switchEngine);
    if (repairSlots) {
      try {
        const result = await repairSlots();
        remaining = result.remaining;
        if (result.repaired.length > 0) {
          this.logger.info(
            { repaired: result.repaired.map((v) => v.kind), actions: result.actions },
            'repaired slot invariant breaches',
          );
          for (const kind of new Set(result.repaired.map((v) => v.kind))) {
            // A severed profile link is routine sync, as above: a parallel session's profile, which
            // the self-heal skips, is re-linked here instead, and that is no news either.
            if (kind === 'broken_profile_link') continue;
            const v = result.repaired.find((x) => x.kind === kind);
            if (v === undefined) continue;
            this.emitSlotAlert(`repaired:${kind}`, describeRepairedViolation(v));
          }
        }
      } catch (err) {
        this.logger.warn({ err }, 'repairSlots failed');
      }
    }

    for (const kind of new Set(remaining.map((v) => v.kind))) {
      const v = remaining.find((x) => x.kind === kind);
      if (v === undefined) continue;
      this.emitSlotAlert(
        `violation:${kind}`,
        `cctl: slot invariant unresolved (${kind}) — ${v.detail}`,
      );
    }
    return poolsOut;
  }

  /**
   * Build the wire's registry facts for the whole fleet, carrying the folder-rule fields onto the
   * usage snapshot beside plan/billing:
   *   - `liveSlot` / `liveSlotLabel`: the slot the account is live in right now and, for a folder
   *     slot, its folders. This is what says that a SHARED account is live in a folder slot (the
   *     folder's fallback), and which of several including folders holds a reserved one;
   *   - `ruleIds`: every rule including a reserved account (several folders may share one);
   *   - `groupId` / `groupLabel` / `groupActive`, kept for older phones: one of the rules including a
   *     reserved account — the one whose slot it is live in, else the first — its label, and whether
   *     it is live in that slot. A shared account carries none of them, as before.
   */
  private buildRegistryFacts(
    accounts: AccountView[],
    rules: FolderRule[],
    liveSlots: Map<SlotId, string | null>,
  ): RegistryFacts[] {
    const ruleById = new Map(rules.map((r) => [r.id, r]));
    return accounts.map((a): RegistryFacts => {
      const { ruleIds, ...row } = a;
      const liveSlot = [...liveSlots].find(([, live]) => live === a.id)?.[0];
      const liveRule = liveSlot === undefined ? undefined : ruleOfSlot(liveSlot, rules);
      const live = {
        ...(liveSlot !== undefined ? { liveSlot } : {}),
        ...(liveRule !== undefined ? { liveSlotLabel: folderNameOf(liveRule) } : {}),
      };
      if (ruleIds === undefined || ruleIds.length === 0) return { ...row, ...live };
      const ruleId = ruleIds.find((id) => liveSlots.get(ruleSlotId(id)) === a.id) ?? ruleIds[0]!;
      const groupRule = ruleById.get(ruleId);
      // An older phone shows this beside the label: "work (parallel session)".
      const groupLabel =
        groupRule !== undefined && isLeaseRule(groupRule) ? 'parallel session' : groupRule?.label;
      return {
        ...row,
        ...live,
        ruleIds: [...ruleIds],
        groupId: ruleId,
        ...(groupLabel !== undefined ? { groupLabel } : {}),
        groupActive: liveSlots.get(ruleSlotId(ruleId)) === a.id,
      };
    });
  }

  /**
   * Run the auto-switch executor ONCE PER SLOT, each over its slot's EFFECTIVE pool (the engine's
   * `slotMembers`): the global slot over the shared pool, and each rule over its included accounts
   * first, then the shared accounts it inherits (minus its excludes). The one snapshot `inputs`
   * array is sliced per slot, with `active` overridden to the slot's live account and the exclusion
   * flag to the pool's own word on it (an included account is always a target in its folder, an
   * inherited one honors the global exclusion), so each decision reasons about its own slot alone.
   *
   * A rule's included accounts are its PREFERRED tier (see `decideAutoSwitch`): it rotates among
   * them, falls back to the inherited ones only when none can take over, and returns as soon as one
   * can. The candidate id set restricts every hop's TARGETS to accounts no other slot holds — read
   * from a copy of the live map that each hop updates, so two slots never reach for the same free
   * account in one cycle. The global slot decides first: under contention it keeps the last shared
   * account, and a folder in fallback with nothing free waits. A per-slot cooldown key keeps one
   * slot's hop from spending another's cooldown, and a hop is absorbed by id (like the global one
   * always was) so the next cycle's change-notice does not read the daemon's own hop as an
   * external switch.
   *
   * Resolves with the folder rules that cannot move off a live account that is out of usage, each
   * with the sentence its alert says (see {@link alertPoolsOut}), and the live map with this
   * cycle's hops applied, which the outage bookkeeping judges on.
   */
  private async runSlotAutoSwitch(
    autoSwitcher: AutoSwitcherLike,
    inputs: AccountUsageInput[],
    accounts: AccountView[],
    rules: FolderRule[],
    liveSlots: Map<SlotId, string | null>,
  ): Promise<{ stuck: Map<string, string>; live: Map<SlotId, string | null> }> {
    const inputById = new Map(inputs.map((i) => [i.accountId, i]));
    const picture = rulesPictureOf(accounts, rules);
    const live = new Map(liveSlots);
    /** Whether an account is live in a slot other than `slot` — never a target there. */
    const liveElsewhere = (slot: SlotId, accountId: string): boolean =>
      [...live].some(([other, id]) => other !== slot && id === accountId);
    const stuck = new Map<string, string>();

    for (const slot of allSlots(rules)) {
      const rule = ruleOfSlot(slot, rules);
      // A parallel session runs the one account its terminal chose: never evaluated, never stuck
      // (at a usage limit it stops as any session does), and its hop record is never kept.
      if (rule !== undefined && isLeaseRule(rule)) continue;
      const liveId = live.get(slot) ?? null;
      const slotInputs: AccountUsageInput[] = [];
      for (const entry of slotMembers(slot, picture)) {
        const input = inputById.get(entry.account.id);
        if (input === undefined) continue;
        slotInputs.push({
          ...input,
          active: input.accountId === liveId,
          autoSwitchExcluded: !entry.autoTarget,
        });
      }
      // A live account outside the pool (a dead login the pool leaves out) is still the one a hop
      // leaves, so the decision needs it as the active account.
      const liveInput = liveId === null ? undefined : inputById.get(liveId);
      if (liveInput !== undefined && !slotInputs.some((i) => i.accountId === liveId)) {
        slotInputs.push({ ...liveInput, active: true });
      }
      const candidateIds = new Set(
        slotInputs.map((i) => i.accountId).filter((id) => !liveElsewhere(slot, id)),
      );

      if (rule !== undefined) {
        const message = this.stuckMessage(rule, slotInputs, candidateIds);
        if (message !== undefined) stuck.set(rule.id, message);
      }

      // A folder hop's phone notice names the folder(s) so it reads as a folder rotation, not a
      // global switch.
      const hop = await autoSwitcher
        .evaluate(slotInputs, {
          slotKey: slot,
          candidateIds,
          ...(rule !== undefined
            ? { preferredIds: new Set(rule.include), slotLabel: folderNameOf(rule) }
            : {}),
        })
        .catch((err: unknown) => {
          this.logger.error({ err, slot }, 'auto-switch evaluation failed');
          return undefined;
        });
      if (hop === undefined) continue;
      live.set(slot, hop);
      if (rule === undefined) this.lastObservedActiveId = hop;
      else this.lastObservedGroupActiveId.set(slot, hop);
    }
    return { stuck, live };
  }

  /**
   * The folders whose background sessions should move onto their own slot right now, by rule id:
   * each rule that includes accounts and whose slot holds one of them that can take work, by this
   * cycle's numbers (see {@link isMoveTarget}, which `cctl claude` judges by too).
   */
  private backgroundMoveTargets(
    rules: FolderRule[],
    inputs: AccountUsageInput[],
    accounts: AccountView[],
    live: ReadonlyMap<SlotId, string | null>,
  ): Map<string, MoveTarget> {
    const now = this.clock();
    const targets = new Map<string, MoveTarget>();
    for (const rule of rules) {
      // Nothing is moved onto a parallel session: its slot belongs to one terminal.
      if (isLeaseRule(rule)) continue;
      const slot = ruleSlotId(rule.id);
      const liveId = live.get(slot) ?? null;
      const input = inputs.find((i) => i.accountId === liveId);
      if (!isMoveTarget(rule.include, liveId, input, now)) continue;
      const configDir = this.switchEngine.configDirForSlot?.(slot);
      if (configDir === undefined) continue;
      targets.set(rule.id, {
        ruleId: rule.id,
        folder: folderNameOf(rule),
        configDir,
        accountLabel: accounts.find((a) => a.id === liveId)?.label ?? liveId,
      });
    }
    return targets;
  }

  /**
   * The alert sentence for a folder whose live account is out of usage while nothing else in its
   * pool can take over — every included account spent and every inherited one spent, excluded or
   * live in another slot — or `undefined` while a hop is still possible (auto-switch makes it) or
   * the live account has usage left.
   */
  private stuckMessage(
    rule: FolderRule,
    slotInputs: AccountUsageInput[],
    candidateIds: ReadonlySet<string>,
  ): string | undefined {
    const now = this.clock();
    const live = slotInputs.find((i) => i.active);
    if (live === undefined) return undefined;
    const judged = assessFleet([live], now).accounts[0]!;
    if (judged.usable) return undefined;
    // An account auto-switch would actually hop to means the slot is not stuck. This must be the
    // EXACT complement of the executor's hop predicate — the same policy, the same candidate gate,
    // the same targets — so the alert never suppresses on an account the executor refuses (excluded
    // from auto-switch, live in another slot, no resolvable weekly reset, too little session
    // headroom, or stale near the wall). `isAutoSwitchCandidate` already rejects the active account.
    const canHop = slotInputs.some(
      (i) => candidateIds.has(i.accountId) && isAutoSwitchCandidate(i, now, this.autoSwitchPolicy),
    );
    if (canHop) return undefined;
    // The account is back when the LAST wall holding it resets, whichever it is: the weekly reset
    // alone would tell a folder stopped by its 5-hour window that it waits days.
    const resetText =
      judged.backAt !== undefined
        ? `until it resets in ${humanizeDuration(judged.backAt - now)}`
        : 'until it resets';
    // Named by folder, not the rule label: the folder is what the operator acts on.
    return (
      `${folderNameOf(rule)} account ${live.label} is out of quota ${resetText}, and nothing else ` +
      'in its pool is free to take over; it waits for an account to free up or reset'
    );
  }

  /**
   * Alert once per episode on each folder whose whole pool is out: its slot has no working account
   * (see {@link maintainSlots}), or its live account is out of usage and nothing in its pool is free
   * to take over (see {@link stuckMessage}). A folder is alerted on when it runs out and again only
   * once it has recovered and run out anew, however long it stays out; a daemon restart alerts once
   * more on a folder still out. A folder whose outage card has already gone out (its scope in the
   * exhaustion log is open) is not alerted on twice: that card is the stronger statement of the
   * same news.
   */
  private alertPoolsOut(rules: FolderRule[], out: ReadonlyMap<string, string>): void {
    for (const ruleId of [...this.poolOutRules]) {
      if (!out.has(ruleId)) this.poolOutRules.delete(ruleId);
    }
    for (const rule of rules) {
      if (isLeaseRule(rule)) continue;
      const message = out.get(rule.id);
      if (message === undefined || this.poolOutRules.has(rule.id)) continue;
      this.poolOutRules.add(rule.id);
      if (this.openExhaustion.has(folderScopeKey(rule.id))) {
        this.logger.warn({ alert: `pool_out:${rule.id}` }, message);
        continue;
      }
      this.sendSlotAlert(`pool_out:${rule.id}`, message);
    }
  }

  /**
   * Emit a per-slot alert to the log and the phone, deduplicated to once per {@link slotAlertWindowMs}
   * per key so a persistent condition does not spam the phone every cycle.
   */
  private emitSlotAlert(key: string, message: string): void {
    const now = this.clock();
    const last = this.slotAlertAtMs.get(key);
    if (last !== undefined && now - last < this.slotAlertWindowMs) return;
    this.slotAlertAtMs.set(key, now);
    this.sendSlotAlert(key, message);
  }

  /** Send one slot alert to the log and the phone. The card rides the same `hook.notification`
   *  channel the daemon already uses for operator-facing alerts. */
  private sendSlotAlert(key: string, message: string): void {
    this.logger.warn({ alert: key }, message);
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        title: 'Folder-bound account alert',
        body: message,
        level: 'warn',
        notificationType: 'slot_alert',
      },
    });
  }

  /**
   * Hand this cycle's unknown-descent accounts to the probe, and re-poll whatever it managed to
   * activate. The re-poll is the point of the whole exercise: the endpoint only starts reporting
   * an account's weekly window once it has been used, so without an immediate re-read the
   * account this just activated would stay invisible to auto-switch until its poll floor
   * elapsed — which is exactly the state the probe was spent to leave.
   *
   * A probe failure is already absorbed and backed off inside the probe; this catch only guards
   * against a bug in it, so a broken probe can never take down the poll loop.
   */
  private async probeUnknownAccounts(
    results: AccountPollResult[],
    inputs: AccountUsageInput[],
  ): Promise<void> {
    const probe = this.accountProbe;
    if (probe === undefined) return;
    const candidates = unknownDescentCandidates(
      results,
      inputs,
      this.clock(),
      this.autoSwitchPolicy,
    );
    if (candidates.length === 0) return;
    try {
      for (const accountId of await probe.probeUnknown(candidates)) {
        this.poller.repollNow(accountId);
      }
    } catch (err) {
      this.logger.error({ err }, 'unknown-account probe failed');
    }
  }

  /**
   * Re-scan local transcripts and push a `stats.snapshot`, at most once per
   * {@link statsIntervalMs}. Absolute token counts come from files Claude Code writes on this
   * host; the bot receives only the aggregate — it never sees a transcript, which is what keeps
   * "the bot holds zero credentials (and zero conversation text)" structural rather than polite.
   *
   * A scan failure is logged and swallowed: it means the phone keeps rendering the previous
   * snapshot (already labeled with its own window), which is strictly better than a poll loop
   * that dies over an unreadable transcript directory.
   */
  private async maybePushTokenStats(accounts: StoredAccount[]): Promise<void> {
    const scanTranscripts = this.scanTranscripts;
    if (scanTranscripts === undefined) return;
    const now = this.clock();
    if (this.lastStatsAtMs !== undefined && now - this.lastStatsAtMs < this.statsIntervalMs) return;
    // A phone-requested window is already reading these same files — skip this turn rather than
    // double the disk load. The next cycle picks it up; nothing is lost but freshness, and the
    // requested scan is about to refresh the same numbers anyway.
    if (this.statsScanInFlight) return;
    // Stamped BEFORE the await, so a scan slower than the interval cannot queue a second one
    // behind itself on the next cycle.
    this.lastStatsAtMs = now;
    this.statsScanInFlight = true;
    try {
      this.sendEnvelope({
        type: 'stats.snapshot',
        payload: await this.scanTokenStats(now - STATS_WINDOW_MS, accounts, scanTranscripts),
      });
    } catch (err) {
      this.logger.warn({ err }, 'transcript token scan failed; keeping the previous stats');
    } finally {
      this.statsScanInFlight = false;
    }
  }

  /**
   * Phone-initiated token stats over an explicitly chosen window (`/stats days:N`).
   *
   * Unlike the pushed snapshot this is a REQUEST/REPLY: the asking surface is one Discord
   * interaction holding a deferred reply open, so every path here must end in exactly one
   * `stats.result` carrying the same requestId — including the failures. Silence is the one
   * unacceptable outcome: it leaves a spinner on the phone until the interaction expires.
   *
   * The window is re-clamped here even though nothing can currently reach this handler with an
   * out-of-range value: the Envelope schema bounds `days` at decode, so a hand-crafted frame is
   * rejected before it arrives. That makes this clamp defence in depth rather than validation —
   * it costs two comparisons, and it is the last thing standing between a future loosening of
   * that schema and an unbounded scan of every transcript on the host. The daemon is the only
   * one of the three enforcement points that actually pays the IO, so it is the one that keeps
   * a redundant guard.
   */
  private async handleStatsRequest(msg: MessageOf<'stats.request'>): Promise<void> {
    const { requestId } = msg.payload;
    const scanTranscripts = this.scanTranscripts;
    if (scanTranscripts === undefined) {
      this.sendEnvelope({
        type: 'stats.result',
        payload: { requestId, ok: false, error: 'this daemon does not scan transcripts' },
      });
      return;
    }
    if (this.statsScanInFlight) {
      this.sendEnvelope({
        type: 'stats.result',
        payload: {
          requestId,
          ok: false,
          error: 'a transcript scan is already running — try again in a moment',
        },
      });
      return;
    }
    const days = Math.min(Math.max(Math.round(msg.payload.days), MIN_STATS_DAYS), MAX_STATS_DAYS);
    this.statsScanInFlight = true;
    try {
      // Accounts are fetched per request rather than captured from the poll cycle: a requested
      // scan is not tied to one, and a label that changed since the last poll should show up. The
      // WHOLE fleet is used — reserved (folder-bound) members included — so a folder-bound session's
      // turns resolve to their member's label instead of showing an unlabeled account id.
      const accounts = this.switchEngine.listAllAccounts
        ? await this.switchEngine.listAllAccounts()
        : await this.switchEngine.listAccounts();
      const snapshot = await this.scanTokenStats(
        this.clock() - days * DAY_MS,
        accounts,
        scanTranscripts,
      );
      this.logger.info({ requestId, days }, 'answered a phone-requested token stats window');
      this.sendEnvelope({ type: 'stats.result', payload: { requestId, ok: true, snapshot } });
    } catch (err) {
      this.logger.warn({ err, requestId, days }, 'requested transcript token scan failed');
      this.sendEnvelope({
        type: 'stats.result',
        payload: { requestId, ok: false, error: 'the transcript scan failed on the host' },
      });
    } finally {
      this.statsScanInFlight = false;
    }
  }

  /** Whether Discord is in quiet mode right now (see quietMode.ts). */
  private isQuiet(): boolean {
    return this.quiet?.isQuiet() ?? false;
  }

  /** Whether a session's frames go out quiet: quiet mode is on AND the bot can plan them. An older
   *  bot clamps the summary that is a quiet turn's only reply to one message, so it gets the full
   *  stream instead — frames stamped not quiet, which it would plan that way anyway. The daemon's
   *  own notices need no bot support to be left out, so they follow quiet mode alone. */
  private quietSessionFrames(): boolean {
    return this.isQuiet() && this.controlPlaneClient.botPlansQuietFrames();
  }

  /** Push the current settings report, when there is one. Shared by the poll cycle's repeat and a
   *  live quiet-mode change, so `/settings` and the bot's planner read the same report either way. */
  private sendSettingsSnapshot(): void {
    if (this.settingsReport) {
      this.sendEnvelope({ type: 'settings.snapshot', payload: this.settingsReport });
    }
  }

  /**
   * Change quiet mode on this daemon — the one path behind the phone's `/quiet` and the CLI's
   * `cctl settings set|unset quiet`. The control persists the value and rewrites the report; on a
   * change this re-sends the report at once, so the phone reflects it without waiting for the next
   * poll cycle. Never throws: a control that rejects is reported as a failed save, because the
   * caller is a person waiting on a reply.
   */
  private async setQuiet(value: boolean | undefined): Promise<QuietSetResult> {
    const control = this.quiet;
    if (control === undefined) {
      return {
        ok: false,
        quiet: false,
        reason: 'unsupported',
        message: 'this daemon cannot change quiet mode while it runs',
      };
    }
    let result: QuietSetResult;
    try {
      result = await control.set(value);
    } catch (err) {
      this.logger.warn({ err }, 'quiet mode change failed');
      return {
        ok: false,
        quiet: control.isQuiet(),
        reason: 'persist_failed',
        message: 'quiet mode could not be saved on the host; nothing changed',
      };
    }
    if (result.ok) {
      // Re-sent even when the value held: the row's source still moves (default to config, or
      // back), and the bot's /settings must read the same as `cctl settings` now.
      this.settingsReport = result.report;
      this.sendSettingsSnapshot();
      this.logger.info({ quiet: result.quiet, changed: result.changed }, 'quiet mode set');
    } else {
      this.logger.info({ reason: result.reason }, 'quiet mode change refused');
    }
    return result;
  }

  /** Phone-initiated `/quiet on|off`. A request/reply like stats.request: one Discord interaction
   *  is waiting, so every path ends in exactly one `settings.quiet.result` carrying the requestId.
   *  The snapshot (re-sent by setQuiet) goes out first, so the bot's cache is current
   *  by the time it renders the reply. */
  private async handleQuietSet(msg: MessageOf<'settings.quiet.set'>): Promise<void> {
    const { requestId, quiet } = msg.payload;
    const result = await this.setQuiet(quiet);
    this.sendEnvelope({
      type: 'settings.quiet.result',
      payload: result.ok
        ? {
            requestId,
            ok: true,
            quiet: result.quiet,
            message: result.changed
              ? `Quiet mode is now ${result.quiet ? 'on' : 'off'}.`
              : `Quiet mode was already ${result.quiet ? 'on' : 'off'}.`,
          }
        : { requestId, ok: false, quiet: result.quiet, message: result.message },
    });
  }

  /** One transcript scan turned into a wire-ready snapshot — the single place a window becomes
   *  numbers, shared by the pushed snapshot and the phone-requested one so the two can never
   *  disagree about attribution, labeling, or what a window means. Takes the already-narrowed
   *  scan function rather than re-checking `this.scanTranscripts`, so each caller keeps ownership
   *  of what "this daemon cannot scan" means for its own surface. Throws whatever the scan throws;
   *  a push swallows it, a request reports it. */
  private async scanTokenStats(
    windowStartMs: number,
    accounts: StoredAccount[],
    scanTranscripts: (sinceMs: number) => Promise<TranscriptScan>,
  ): Promise<TokenStatsSnapshot> {
    const scan = await scanTranscripts(windowStartMs);
    return aggregateTokenStats({
      scan,
      intervals: this.store.listActivationIntervals(),
      windowStartMs,
      windowEndMs: this.clock(),
      labelById: new Map(accounts.map((a) => [a.id, a.label] as const)),
      // A folder-bound session's turns join against the member live in its group's slot, not the
      // global account — so map each recorded session to its slot (spans first, then the mirror).
      slotBySession: slotBySessionMap(this.store.listSessions()),
      slotSpans: this.store.listSessionSlotSpans(),
    });
  }

  /** Emit a `hook.notification` (level 'warn') for each account that just entered quarantine,
   *  then carry the updated debounce state forward. Delegates the edge-detection + debounce to
   *  the pure {@link reconcileQuarantineNotices} so that logic is unit-testable without driving
   *  whole poll cycles. */
  private emitQuarantineNotices(accounts: PollAccount[]): void {
    const { notices, nextState } = reconcileQuarantineNotices(
      accounts.map((a) => ({ accountId: a.accountId, label: a.label, quarantined: a.quarantined })),
      this.quarantineState,
      this.clock(),
      this.quarantineNoticeDebounceMs,
    );
    this.quarantineState = nextState;
    for (const notice of notices) {
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          // Account-level, so there is no sessionId. `notificationType: 'quarantine'` is the
          // exact discriminator the (already-committed) bot keys the quarantine card off. The
          // payload has no accountId field, so the account reference (label + id) goes in the
          // title/body as human-readable text. We deliberately DO NOT emit any guided-re-login
          // command here: the bot owns the card copy (its re-login verb is a bot-side constant),
          // so competing copy from the daemon would only risk drift.
          event: 'notification',
          title: `Account quarantined: ${notice.label}`,
          body:
            `Account "${notice.label}" (${notice.accountId}) can no longer refresh its login ` +
            `(its refresh token is dead) and needs re-authentication before it can be used again.`,
          level: 'warn',
          notificationType: 'quarantine',
        },
      });
    }
  }

  /**
   * Keep the exhaustion log, one scope at a time: the global pool, and each folder rule's pool
   * (see `outageScopes`). For each, open an episode the cycle nothing in its pool can take work,
   * close it the cycle one provably can, and send the phone a card both times. When each happens
   * is decided by the pure `judgeScope` (the one judge, `judgeOutage`, per scope); this method owns
   * the IO around it. A folder episode still open when its rule is gone is closed as such: there is
   * no pool left to be out, and an episode no scope can ever end would read "ongoing" for good.
   */
  private async trackExhaustion(
    inputs: AccountUsageInput[],
    accounts: AccountView[],
    rules: FolderRule[],
    liveSlots: ReadonlyMap<SlotId, string | null>,
  ): Promise<void> {
    const log = this.exhaustionLog;
    if (log === undefined || !(await this.loadOpenExhaustion(log))) return;
    // Entries an earlier cycle could not write go first, so the file keeps their order.
    await this.flushExhaustionWrites(log);
    const now = this.clock();
    const scopes = outageScopes({ accounts, rules, liveSlots });
    const current = new Set(scopes.map((s) => s.key));
    for (const [key, open] of [...this.openExhaustion]) {
      if (!current.has(key)) await this.closeRemovedScope(log, key, open, now);
    }
    for (const scope of scopes) {
      // The Fable cap counts exactly when auto-switch counts it.
      const judged = judgeScope(
        inputs,
        scope,
        this.openExhaustion.get(scope.key),
        now,
        this.autoSwitchPolicy,
      );
      const { transition, open } = judged;
      if (transition.kind === 'start') {
        const slot = scope.scope.kind === 'global' ? 'global' : ruleSlotId(scope.scope.ruleId);
        await this.startExhaustion(
          log,
          scope,
          judged.fleet,
          accounts,
          liveSlots.get(slot) ?? null,
          now,
        );
      } else if (open !== undefined && transition.kind === 'end') {
        await this.endExhaustion(log, scope.key, open, transition.recovery, now);
      } else if (open !== undefined) {
        // Still out: file what this cycle changed about any account, so a restart judges its
        // return by what was last seen rather than by the start entry alone.
        const filed = fileWallChanges(open, now);
        this.openExhaustion.set(scope.key, filed.open);
        for (const record of filed.records) await this.writeExhaustion(log, record);
      }
    }
  }

  /** Read every scope's open episode back from the log, once per daemon run. False while the read
   *  keeps failing: judging before the log is read could announce an outage it already holds. A
   *  read that fails (the file briefly held by a scanner) is retried next cycle; only after several
   *  does tracking go on without it, at the cost of at most one repeated "out of usage" per scope. */
  private async loadOpenExhaustion(log: ExhaustionLog): Promise<boolean> {
    if (this.exhaustionLoaded) return true;
    try {
      for (const [key, open] of resumeOpenEpisodes(await log.read())) {
        this.openExhaustion.set(key, open);
      }
    } catch (err) {
      this.exhaustionReadFailures += 1;
      if (this.exhaustionReadFailures < EXHAUSTION_READ_ATTEMPTS) {
        this.logger.warn({ err, path: log.path }, 'exhaustion log unreadable; retrying next cycle');
        return false;
      }
      this.logger.warn({ err, path: log.path }, 'exhaustion log unreadable; no episode resumed');
    }
    this.exhaustionLoaded = true;
    return true;
  }

  /**
   * Open an episode: tell the phone, then file the start. The card goes first. A shutdown that
   * lands mid-cycle closes the relay client and the store under it, and of the two ways that can
   * cut the pair short, only this one heals: a start never filed is announced by the next run,
   * while one filed but never announced would be resumed in silence for good. The walk it records
   * is the scope's own slot's switches.
   */
  private async startExhaustion(
    log: ExhaustionLog,
    scope: ScopeView,
    fleet: FleetAvailability,
    accounts: ReadonlyArray<{ id: string; label: string }>,
    activeId: string | null,
    now: number,
  ): Promise<void> {
    const labelOf = (id: string): string => accounts.find((a) => a.id === id)?.label ?? id;
    const slot = scope.scope.kind === 'global' ? 'global' : ruleSlotId(scope.scope.ruleId);
    const steps = await this.attributionJournal.switchesBetween(
      now - SWITCH_CHAIN_WINDOW_MS,
      now,
      slot,
    );
    const record = exhaustedRecord({
      fleet,
      now,
      scope: scope.scope,
      active: activeId === null ? null : labelOf(activeId),
      switches: steps.map((s) => ({
        at: s.at,
        from: s.fromAccountId === null ? null : labelOf(s.fromAccountId),
        to: labelOf(s.toAccountId),
        ...(s.origin !== undefined ? { origin: s.origin } : {}),
        ...(s.reason !== undefined ? { reason: s.reason } : {}),
      })),
    });
    this.logger.warn(
      { episode: record.id, scope: scope.key, summary: record.summary },
      'no account can take work',
    );
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        title: exhaustedCardTitle(scope.scope),
        body: exhaustedCardBody(fleet, record),
        level: 'warn',
        notificationType: 'usage_exhausted',
      },
    });
    this.openExhaustion.set(scope.key, openEpisodeFrom(record));
    await this.writeExhaustion(log, record);
  }

  /** Close a scope's open episode: tell the phone, then file the end, card first for the same
   *  reason as a start (an end never filed is announced again by the next run; one never
   *  announced is lost). */
  private async endExhaustion(
    log: ExhaustionLog,
    key: string,
    open: OpenEpisode,
    recovery: Recovery,
    now: number,
  ): Promise<void> {
    const record = recoveredRecord(open.record, recovery, now);
    this.logger.info({ episode: record.id, scope: key, summary: record.summary }, 'usage is back');
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        title: recoveredCardTitle(record),
        body: record.summary,
        level: 'success',
        notificationType: 'usage_restored',
      },
    });
    this.openExhaustion.delete(key);
    await this.writeExhaustion(log, record);
  }

  /** Close a folder's open episode whose rule is gone, card first like every end. Not "usage is
   *  back": nothing came back, the operator removed the rule, so the card says that, as info. */
  private async closeRemovedScope(
    log: ExhaustionLog,
    key: string,
    open: OpenEpisode,
    now: number,
  ): Promise<void> {
    const record = ruleRemovedRecord(open.record, now);
    this.logger.info(
      { episode: record.id, scope: key, summary: record.summary },
      'folder rule removed',
    );
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        title: recoveredCardTitle(record),
        body: record.summary,
        level: 'info',
        notificationType: 'usage_restored',
      },
    });
    this.openExhaustion.delete(key);
    await this.writeExhaustion(log, record);
  }

  /**
   * Queue one exhaustion entry and write whatever is queued. A write that fails (the file held
   * by a scanner, a full disk) stays queued and is retried every cycle and on shutdown, so a
   * transient failure costs a delay, not an entry: a missing end would make the next daemon run
   * resume the episode and announce its end a second time, and a missing start would make it
   * announce the outage twice. The card has gone out before this, because the phone hearing about
   * the outage now matters more than the file; only a disk that stays unwritable until a restart
   * can still cost a repeated card.
   */
  private async writeExhaustion(log: ExhaustionLog, record: ExhaustionRecord): Promise<void> {
    this.pendingExhaustionWrites.push(record);
    await this.flushExhaustionWrites(log);
  }

  /** Write the queued exhaustion entries. Flushes run one after another, never side by side: a
   *  shutdown arriving while a cycle is mid-write would otherwise append the same entry twice. */
  private flushExhaustionWrites(log: ExhaustionLog): Promise<void> {
    const run = this.exhaustionFlush.then(() => this.flushExhaustionQueue(log));
    this.exhaustionFlush = run.catch(() => {});
    return run;
  }

  /** Write the queued exhaustion entries in order, stopping at the first that fails. Each failure
   *  is logged once at error WITH the entry, so daemon.log holds it even if the file never does;
   *  retries of the same entry log quietly. */
  private async flushExhaustionQueue(log: ExhaustionLog): Promise<void> {
    const queue = this.pendingExhaustionWrites;
    // Flushes never overlap (see flushExhaustionWrites), so the head is still the entry written.
    for (let next = queue[0]; next !== undefined; next = queue[0]) {
      try {
        await log.append(next);
        queue.shift();
        this.exhaustionWriteFailureLogged = false;
      } catch (err) {
        if (!this.exhaustionWriteFailureLogged) {
          this.exhaustionWriteFailureLogged = true;
          this.logger.error(
            { err, path: log.path, record: next },
            'could not write the exhaustion log; retrying every cycle',
          );
        } else {
          this.logger.debug({ err, path: log.path }, 'exhaustion log still not writable');
        }
        return;
      }
    }
  }

  // ---- inbound handlers ----

  private async handleSwitchCommand(msg: MessageOf<'switch.command'>): Promise<void> {
    const { requestId, targetAccountId, idempotencyKey } = msg.payload;
    // Check-then-remember synchronously, before the first await, exactly as the sibling
    // handlers do: two copies of the same frame arriving back to back must not both reach
    // activate(). Silent (log only) like session.stop — the phone already had its
    // switch.result from the frame that was applied, and a second one for the same key would
    // report a switch that did not happen this time.
    const nowMs = this.clock();
    if (seenWithin(this.seenSwitchKeys, idempotencyKey, nowMs, SEEN_SWITCH_KEY_TTL_MS)) {
      this.logger.info({ requestId, idempotencyKey }, 'duplicate switch.command ignored');
      return;
    }
    // Burned up front, on the attempt rather than on success: a failed switch already answers
    // the phone with an explicit ok:false it can act on, and a replayed frame silently
    // retrying an activation is the outcome this guard exists to prevent.
    rememberBoundedAt(this.seenSwitchKeys, idempotencyKey, MAX_SEEN_STOP_KEYS, nowMs);
    // The target's slot, resolved once for the absorb, the resume scope, and the failure
    // envelope's "who is live now". A reserved account switches the slot of the rule including it;
    // a shared account switches the global slot.
    let targetSlot: SlotId = 'global';
    try {
      // Phone-side commands carry whatever the user typed — an id or a label. Resolve it against
      // the WHOLE fleet (shared plus reserved members) so `/switch <member>` reaches a folder-bound
      // account and activate() routes it to its group slot; anything else works exactly as before.
      const fleet: AccountView[] = this.switchEngine.listAllAccounts
        ? await this.switchEngine.listAllAccounts()
        : await this.switchEngine.listAccounts();
      const resolved = resolveAccountRef(fleet, targetAccountId);
      if (!resolved.ok) throw new Error(resolved.message);
      const asserted = await this.switchSlotFor(fleet.find((a) => a.id === resolved.account.id));
      if (asserted !== undefined) targetSlot = asserted;
      // Phone-initiated: stamped 'phone' so the audit trail (and activation_intervals) can tell
      // this apart from the CLI's own 'manual' /switch and from a policy-driven 'auto' hop. The slot
      // resolved above is asserted: if a rule change moved the account between that read and the
      // switch, the engine refuses rather than switching a slot the operator was not told about. An
      // account several rules include, live in none of them, has no slot to assert; the engine then
      // refuses it as ambiguous rather than pick a folder for the operator.
      const result = await this.switchEngine.activate(resolved.account.id, {
        origin: 'phone',
        ...(asserted !== undefined ? { slot: asserted } : {}),
      });
      // Named by LABEL, which is how the operator addressed the account and how the auto-switch
      // card already reports one. A `/switch spare` answered with "switched to 6f2a-…" tells the
      // user something they did not ask about, in the one vocabulary they never use — and the
      // account id is not even a value they can act on from the phone. The id remains the
      // fallback for a record carrying no label, where it is the only name there is.
      const switchedTo =
        resolved.account.label !== '' ? resolved.account.label : result.activeAccountId;
      // The engine reports only what it mechanically did (see switch-engine's own docs):
      // whether a running interactive session picks up rewritten live credentials is a
      // separate, per-platform empirical fact this daemon does not currently verify — so a
      // successful write is reported as the file-level hot-apply it actually performed.
      this.sendEnvelope({
        type: 'switch.result',
        payload: {
          requestId,
          ok: result.ok,
          // Read off the SAME fact as `ok`, never hardcoded beside it: `activate()` resolves
          // only on success today, but a payload that says "hot applied" next to `ok: false`
          // is a lie the phone would render, and the two fields drifting apart is not a
          // failure mode worth leaving available.
          outcome: result.ok ? 'hot_applied' : 'failed',
          activeAccountId: result.activeAccountId,
          message: `switched to ${switchedTo}`,
        },
      });
      // AFTER the result ships, so the phone reads the switch confirmation before any
      // resumed session's output starts flowing. Phone-initiated switches only: the
      // operator asked for this account NOW, which is exactly the moment to un-park work
      // that stalled on the previous account's usage limit (auto-switch deliberately does
      // not kick — resuming paused work unattended is a bigger policy step than hopping).
      if (result.ok) {
        // Recorded as seen BEFORE the kick, so the poll cycle's own change detection (which
        // exists for switches that never come through here — see noticeActiveAccountChange /
        // noticeGroupActiveChanges) reads this hop as already handled rather than kicking twice.
        // A group switch records against the group slot; a global one against the global slot.
        if (targetSlot === 'global') this.lastObservedActiveId = resolved.account.id;
        else this.lastObservedGroupActiveId.set(targetSlot, resolved.account.id);
        // Scoped to the switched slot: a group switch resumes only that group's parked sessions.
        this.resumeUsageStalledSessions(resolved.account.id, resolved.account.label, targetSlot);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Report the live account of the SLOT the target belongs to, not always the global one, so a
      // failed group switch names the group's current live member.
      const activeAccountId =
        (await this.switchEngine.getActiveId(targetSlot).catch(() => null)) ?? targetAccountId;
      this.sendEnvelope({
        type: 'switch.result',
        payload: {
          requestId,
          ok: false,
          outcome: 'failed',
          activeAccountId,
          message: `switch to ${targetAccountId} failed`,
          error: message,
        },
      });
    }
  }

  /**
   * `reauth.start` — mint a PKCE login link for a stored account and send it to the phone.
   *
   * The verifier stays in {@link pendingReauths} (process memory) and never enters the
   * envelope: that is what makes relaying the pasted code through a third-party relay safe.
   * Nothing is logged but the account and the expiry — never the URL (it carries the
   * challenge and state) and never the verifier.
   */
  private async handleReauthStart(msg: MessageOf<'reauth.start'>): Promise<void> {
    const { requestId, accountRef } = msg.payload;
    try {
      // Same id-or-label resolution as `/switch`, so a ref that works there works here — including
      // reserved (folder-bound) members, which live in the group registry and are absent from the
      // shared-only account list. The engine's reauth then heals whichever slot the account is live
      // in. Falls back to the shared list only for an engine that predates folder support.
      const fleet = this.switchEngine.listAllAccounts
        ? await this.switchEngine.listAllAccounts()
        : await this.switchEngine.listAccounts();
      const resolved = resolveAccountRef(fleet, accountRef);
      if (!resolved.ok) throw new Error(resolved.message);

      const { verifier, challenge } = generatePkce();
      const state = generateState();
      const url = buildAuthorizeUrl({ challenge, state });
      const expiresAtMs = this.clock() + DEFAULT_REAUTH_TTL_MS;
      // Replaces any link already outstanding for this account (see PendingReauths.start).
      this.pendingReauths.start(requestId, {
        accountId: resolved.account.id,
        label: resolved.account.label,
        verifier,
        state,
        url,
        expiresAtMs,
      });
      this.logger.info(
        { accountId: resolved.account.id, requestId, expiresAtMs },
        'reauth link minted',
      );
      this.sendEnvelope({
        type: 'reauth.link',
        payload: {
          requestId,
          ok: true,
          accountId: resolved.account.id,
          label: resolved.account.label,
          url,
          expiresAt: expiresAtMs,
          message: `log in as ${resolved.account.label}, then paste the code it shows you`,
        },
      });
    } catch (err) {
      this.sendEnvelope({
        type: 'reauth.link',
        payload: {
          requestId,
          ok: false,
          message: `could not start re-auth for "${accountRef}"`,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  /**
   * `reauth.code` — complete a pending re-login with the code the user pasted.
   *
   * Two asymmetries carry the correctness of this handler:
   *
   *  1. LOCAL failures (garbled paste, state mismatch) happen before the network, so the
   *     single-use code is NOT spent — the pending flow is restored and the user can just
   *     re-paste. Anything that reached the exchange consumes the flow: retrying a burned code
   *     is futile, so the honest answer is "run /reauth again".
   *  2. When the reauthed account is the ACTIVE one, the vault fix alone leaves the live
   *     credential files holding the dead token, so a heal (`activate` on the same account —
   *     cadence-exempt) follows. A heal failure NEVER demotes the result: the vault write is
   *     durable and real, and the reply says so while naming the follow-up `/switch`.
   */
  private async handleReauthCode(msg: MessageOf<'reauth.code'>): Promise<void> {
    const { requestId, code, idempotencyKey } = msg.payload;
    // Synchronous check-then-remember, before any await — see seenReauthKeys.
    if (this.seenReauthKeys.has(idempotencyKey)) {
      this.logger.info({ requestId }, 'duplicate reauth.code ignored');
      return;
    }
    rememberBounded(this.seenReauthKeys, idempotencyKey, MAX_SEEN_STOP_KEYS);

    // One-shot take: deletes synchronously, so a racing submit can never exchange twice.
    const lookup = this.pendingReauths.take(requestId, this.clock());
    if (lookup.kind !== 'ok') {
      this.sendEnvelope({
        type: 'reauth.result',
        payload: {
          requestId,
          ok: false,
          outcome: 'failed',
          identityVerified: false,
          message:
            lookup.kind === 'expired'
              ? 'That login link expired. Run /reauth again for a fresh one.'
              : 'No re-auth is in progress for that link (it may have completed, expired, or ' +
                'been replaced by a newer /reauth). Run /reauth again.',
          error: lookup.kind === 'expired' ? 'reauth_expired' : 'reauth_not_found',
        },
      });
      return;
    }
    const pending = lookup.entry;

    const parsed = parsePastedCode(code);
    if (!parsed || parsed.state !== pending.state) {
      // Pre-network, so the code is unspent: restore the flow (original expiry kept) and let
      // the user re-paste against the SAME link rather than redo the browser login.
      this.pendingReauths.restore(requestId, pending);
      this.sendEnvelope({
        type: 'reauth.result',
        payload: {
          requestId,
          ok: false,
          accountId: pending.accountId,
          outcome: 'failed',
          identityVerified: false,
          message: parsed
            ? 'That code belongs to a different re-auth. Copy the code from the page this ' +
              "link opened, or run /reauth again — then paste it with the same link's button."
            : 'That does not look like a complete code — paste the WHOLE string the page ' +
              'showed, including the part after the "#".',
          error: parsed ? 'reauth_state_mismatch' : 'reauth_malformed_code',
        },
      });
      return;
    }

    try {
      // The engine owns the live heal: re-authenticating the account that is live right now also
      // rewrites the live files, reported honestly as `healedLiveLogin` (same contract as
      // `cctl accounts relogin`). Nothing here activates anything — a re-login changes which
      // credentials an account HAS, never which account is live.
      const { account, healedLiveLogin, identityVerified } = await this.switchEngine.reauthenticate(
        pending.accountId,
        {
          code: parsed.code,
          state: parsed.state,
          verifier: pending.verifier,
        },
      );
      this.sendEnvelope({
        type: 'reauth.result',
        payload: {
          requestId,
          ok: true,
          accountId: account.id,
          outcome: healedLiveLogin ? 'reauthenticated_and_healed' : 'reauthenticated',
          identityVerified,
          message:
            `Re-authenticated ${account.label}; quarantine cleared.` +
            (healedLiveLogin
              ? ' This is the live account, so the fresh login is already in place.'
              : ` Use /switch ${account.label} to put it live.`) +
            (identityVerified
              ? ''
              : ' The login did not report which account was used, so the match is unverified ' +
                '— check the email on /accounts is the one you expect.'),
        },
      });
    } catch (err) {
      this.sendEnvelope({
        type: 'reauth.result',
        payload: {
          requestId,
          ok: false,
          accountId: pending.accountId,
          outcome: 'failed',
          identityVerified: false,
          // The engine's own message for an identity mismatch names the wrong account, which is
          // exactly what the user needs; anything else is a spent code — say so plainly.
          message: `Could not re-authenticate ${pending.label}: ${errorReason(err)}`,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  /**
   * Kick every managed session PARKED on a usage-limit failure back into work, after a
   * phone `/switch` landed on `accountId`. Managed sessions run their turns against the
   * globally-active credentials (each turn spawns a fresh CLI subprocess — see
   * agentSdkMapping's account-binding rationale), so the resumed turn runs on the account
   * just switched to. Guarded by "does the target have usage left": kicking sessions into
   * an account the latest poll already shows exhausted would burn a request per session
   * just to re-park them all. Unknown accounts (never polled) pass the guard — unknown is
   * not exhausted, and a wrong kick self-heals by re-parking. The kick itself is the
   * handle's own `resumeFromUsageLimitStall` (blind-fired across the registry; only parked
   * sessions react), so the daemon never has to know what prompt resumes a session.
   */
  /**
   * Notice that the ACTIVE account changed since the last poll cycle and treat it like the
   * `/switch` it is.
   *
   * A `cctl switch spare` typed on this host writes the vault directly — it never reaches
   * {@link handleSwitchCommand} — so the poll cycle is the only place the daemon can observe it
   * at all. The operator who typed it is exactly as present as the one who typed `/switch` on
   * the phone, and sessions parked on a usage limit are waiting for precisely this event; before
   * this, they waited through it. Hops this daemon made itself are absorbed BY ID in the cycle
   * that made them (see the absorb in {@link pollCycle}), so auto-switch still never resumes
   * parked work — while a switch it did not make survives to this comparison however late in the
   * cycle it landed.
   */
  private noticeActiveAccountChange(activeId: string | null, accounts: StoredAccount[]): void {
    const previous = this.lastObservedActiveId;
    this.lastObservedActiveId = activeId;
    // First observation of this run, no account at all, or nothing changed: nothing to resume.
    if (previous === undefined || activeId === null || previous === activeId) return;
    const label = accounts.find((a) => a.id === activeId)?.label;
    this.logger.info({ accountId: activeId }, 'active account changed outside this daemon');
    this.resumeUsageStalledSessions(
      activeId,
      label !== undefined && label !== '' ? label : activeId,
      'global',
    );
  }

  /**
   * The rule counterpart of {@link noticeActiveAccountChange}: notice a folder slot's live account
   * changing outside this daemon (a local `cctl switch` or a phone `/switch` that committed since the
   * last cycle) and resume ONLY that slot's parked sessions. A hop this daemon made itself is
   * absorbed by id in {@link runSlotAutoSwitch}, exactly as the global one is.
   */
  private noticeGroupActiveChanges(
    rules: FolderRule[],
    liveSlots: Map<SlotId, string | null>,
    accounts: AccountView[],
  ): void {
    for (const rule of rules) {
      // No managed session runs on a parallel session, so none is resumed into one.
      if (isLeaseRule(rule)) continue;
      const slot = ruleSlotId(rule.id);
      const live = liveSlots.get(slot) ?? null;
      const previous = this.lastObservedGroupActiveId.get(slot);
      this.lastObservedGroupActiveId.set(slot, live);
      if (previous === undefined || live === null || previous === live) continue;
      const label = accounts.find((a) => a.id === live)?.label;
      this.logger.info(
        { accountId: live, slot },
        'folder slot live account changed outside this daemon',
      );
      this.resumeUsageStalledSessions(
        live,
        label !== undefined && label !== '' ? label : live,
        slot,
      );
    }
  }

  /**
   * Kick parked sessions of ONE slot back into work after that slot's live account changed. Scoping
   * to the slot is what keeps a global switch from resuming a folder-bound group's sessions (they
   * run on a different account entirely) and vice versa: a session's slot is fixed at spawn/register
   * time (see {@link sessionSlots}), and only sessions of `slot` are candidates here.
   */
  private resumeUsageStalledSessions(accountId: string, accountLabel: string, slot: SlotId): void {
    const input = this.latestAdvisorInputs.get(accountId);
    if (input !== undefined && !hasUsableHeadroom(input, this.clock())) {
      this.logger.info(
        { accountId },
        'switch target has no usage left; stalled sessions stay parked',
      );
      return;
    }

    let kicked = 0;
    for (const record of this.sessionManager.list()) {
      // Only this slot's sessions: a session mapped to another slot runs on another account and
      // its park has nothing to do with this switch. An unmapped session is global by default.
      if ((this.sessionSlots.get(record.id) ?? 'global') !== slot) continue;
      const handle = this.sessionManager.get(record.id);
      if (handle?.resumeFromUsageLimitStall?.() !== true) continue;
      kicked++;
      // The resumed turn runs against the credentials just switched to, so from this frame on
      // the session IS this account's work — the spawn-time one it was stamped with would
      // mis-name every status and output line that follows (see {@link sessionAccounts}).
      this.sessionAccounts.set(record.id, accountId);
    }
    if (kicked === 0) return;

    this.logger.info({ accountId, kicked }, 'resumed usage-stalled sessions after switch');
    // One fleet-level card, not one per session: each resumed session's own event stream
    // already carries its "resuming from usage-limit stall" milestone as session.output.
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        title: `Resumed ${kicked} stalled session${kicked === 1 ? '' : 's'}`,
        body:
          `${kicked === 1 ? 'A session' : `${kicked} sessions`} parked on a usage limit ` +
          `resumed automatically on "${accountLabel}".`,
        level: 'success',
        notificationType: 'usage_stall_resumed',
      },
    });
  }

  /**
   * One inbound pipeline, two request origins:
   *  - CLI-hook-originated requests (an interactive `claude` run on the PC) resolve through
   *    `hookReceiver.resolvePermission` — the DB WHERE-guarded single-resolve path.
   *  - SDK-originated requests (a managed session's parked `canUseTool`) resolve through the
   *    owning `SessionHandle.resolvePermission` — the in-process permission gate that actually
   *    unblocks the tool.
   *
   * WHY a requestId REGISTRY (managedPermissionRoutes) and not an id prefix: requestIds are
   * minted by third parties (the SDK's control-request ids; the hook payload's own ids), so
   * the daemon cannot impose a namespace without REWRITING the id — and a rewritten id would
   * no longer match what the runtime/DB knows, forcing an unmangling step on every resolve and
   * re-opening exactly the forged/stale-id ambiguity the security contract exists to close.
   * The registry needs no such rewriting: membership is recorded at the only place an SDK
   * request can enter ({@link handleManagedPermissionRequest}), so an id NOT in it is by
   * construction not a managed request. Unknown ids resolve NOTHING on either leg — the
   * managed leg returns 'unknown' from the gate, the hook leg rejects on its DB guard.
   *
   * `scope` is accepted on the wire but v1 applies every decision once-only (session-scoped
   * allows are not implemented in the runtime) — the same posture the hook path has always had.
   */
  private handlePermissionResponse(msg: MessageOf<'permission.response'>): void {
    const { requestId, decision } = msg.payload;

    const owningSessionId = this.managedPermissionRoutes.get(requestId);
    if (owningSessionId !== undefined) {
      const handle = this.sessionManager.get(owningSessionId);
      if (!handle?.resolvePermission) {
        // The session died between request and response — the runtime already denied the
        // request fail-closed when its turn ended. Drop; never fall through to the hook path,
        // where "resolving" the row would record a decision nothing ever applied.
        this.logger.warn(
          { requestId, sessionId: owningSessionId },
          'permission.response for a managed request whose session is gone; dropped',
        );
        return;
      }
      const outcome = handle.resolvePermission(requestId, {
        behavior: decision,
        // The SDK requires a reason on a deny; the adapter would default one, but naming the
        // actual origin (a human on the phone) is more useful to the model than a generic.
        ...(decision === 'deny' ? { message: 'denied by remote operator' } : {}),
      });
      if (outcome === 'resolved') {
        // Mirror the applied decision onto the pending_permissions row so the audit trail
        // matches what happened. The row is bookkeeping on this leg, not the guard (the
        // runtime's gate is), so a 0-change result would only mean the row went missing.
        this.store.resolvePendingPermission(requestId, decision);
      } else {
        // 'already_handled' (double-tap) or 'unknown' (request ended with its turn): the
        // idempotency/fail-closed guard working, not a daemon error.
        this.logger.warn({ requestId, outcome }, 'managed permission.response not applied');
      }
      return;
    }

    // Hook-originated (or entirely unknown) — the pre-existing path, unchanged.
    const result = this.hookReceiver.resolvePermission(requestId, decision);
    if (!result.ok) {
      // Exactly the security contract's job: a stale/forged/duplicate response is logged and
      // dropped, never applied. This is not an error in the daemon — it's the guard working.
      this.logger.warn({ requestId, error: result.error }, 'rejected permission.response');
    }
  }

  /**
   * The question analog of {@link handlePermissionResponse}, with the same two-origin routing and
   * the same registry-not-id-prefix rationale (see that method): a `question.response` whose
   * requestId is in {@link managedQuestionRoutes} came from a managed session's SDK gate and must
   * be answered by the owning `SessionHandle.resolveQuestion` (the only place the parked tool's
   * blocking promise lives); anything else is a held-hook question resolved through
   * `hookReceiver.resolveQuestion` (the DB WHERE-guarded single-resolve path). Unknown ids answer
   * NOTHING on either leg.
   */
  private handleQuestionResponse(msg: MessageOf<'question.response'>): void {
    const { requestId, answers } = msg.payload;
    // Normalize the wire answers into the runtime's domain shape once (nullish otherText → omit),
    // used only on the managed leg; the hook leg consumes the wire shape directly.
    const domainAnswers: QuestionAnswer[] = answers.map((a) => ({
      question: a.question,
      selected: a.selected,
      ...(a.otherText != null ? { otherText: a.otherText } : {}),
    }));

    const owningSessionId = this.managedQuestionRoutes.get(requestId);
    if (owningSessionId !== undefined) {
      const handle = this.sessionManager.get(owningSessionId);
      if (!handle?.resolveQuestion) {
        // The session died between request and response — the runtime already denied the parked
        // question fail-closed when its turn ended. Drop; never fall through to the hook path,
        // where "resolving" the row would record an answer nothing ever applied.
        this.logger.warn(
          { requestId, sessionId: owningSessionId },
          'question.response for a managed request whose session is gone; dropped',
        );
        return;
      }
      const outcome = handle.resolveQuestion(requestId, domainAnswers);
      if (outcome === 'resolved') {
        // Mark the audit row answered so it matches what the gate applied. The row is bookkeeping
        // on this leg, not the guard (the runtime's gate is), so a 0-change result would only
        // mean the row went missing.
        this.store.resolvePendingQuestion(requestId, this.clock());
      } else {
        // 'already_handled' (double-tap) or 'unknown' (question ended with its turn): the
        // idempotency/fail-closed guard working, not a daemon error.
        this.logger.warn({ requestId, outcome }, 'managed question.response not applied');
      }
      return;
    }

    // Hook-originated (or entirely unknown) — the held-hook resolve, whose own contract rejects a
    // stale/duplicate/expired/unanswered response and injects the answers as updatedInput.
    const result = this.hookReceiver.resolveQuestion(requestId, answers);
    if (!result.ok) {
      this.logger.warn({ requestId, error: result.error }, 'rejected question.response');
    }
  }

  private async handlePromptInject(msg: MessageOf<'prompt.inject'>): Promise<void> {
    const { sessionId, text } = msg.payload;
    const handle = this.sessionManager.get(sessionId);
    if (handle) {
      try {
        await handle.send(text);
      } catch (err) {
        // Busy is a "not yet", not a failure: the session is mid-turn and will take this text as
        // soon as it finishes. Refusing here made the same action succeed or fail purely on
        // timing — a reply typed while the session was thinking bounced, the identical reply a
        // moment later landed — and made the two backends disagree, since a terminal session has
        // always queued rather than refused. Queue it and deliver at the turn boundary.
        if (err instanceof SessionBusyError) {
          this.queueManagedInject(msg, sessionId);
          return;
        }
        // Every other refusal is terminal for this text (the session wound down under us), and
        // the sender has to hear it: this rejection used to die in the dispatcher's generic
        // catch — a silent drop the sender reads as "the session ignored me".
        this.logger.warn({ sessionId, err }, 'prompt.inject rejected by live session handle');
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'inject_failed',
            message:
              `prompt.inject: session '${sessionId}' did not accept the message ` +
              `(${err instanceof Error ? err.message : String(err)})`,
            relatesTo: msg.id,
          },
        });
      }
      return;
    }

    // A REGISTERED terminal session has no direct input channel (the daemon cannot type into
    // another process's terminal), but it does have a turn boundary: queue the text and
    // deliver it as the session's next Stop-hook answer. See queueSteering. The ref may be the
    // real id or a registered label — resolveInteractiveRef covers both, same as label/watch/
    // unregister.
    const resolution = this.resolveInteractiveRef(sessionId);

    // …unless a channel server is attached, which is the whole point of the channel: it is the
    // only path that reaches a session sitting IDLE at its prompt, where no hook is in flight
    // for the steering queue to answer. An exact session id wins outright, mirroring
    // resolveInteractiveRef's own precedence; otherwise a resolved label may name one.
    const channelTarget =
      this.liveChannelTarget(sessionId) ??
      (resolution.outcome === 'resolved'
        ? this.liveChannelTarget(resolution.tracked.id)
        : undefined);
    if (channelTarget !== undefined && this.injectViaChannel(msg, channelTarget)) return;

    if (resolution.outcome === 'resolved') {
      this.queueSteering(msg, resolution.tracked);
      return;
    }
    if (resolution.outcome === 'ambiguous') {
      // Mirrors answerPromptInjectRefusal's shape: every refusal ANSWERS the phone, since the
      // bot already acked the /say optimistically when the relay accepted the frame.
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'ambiguous_label',
          message: this.ambiguousLabelMessage(sessionId, resolution.matches),
          relatesTo: msg.id,
        },
      });
      return;
    }

    // No live handle — the session may be an orphan from a previous daemon run. Re-attach it
    // NOW, with the operator's text as the resumed turn's prompt: resuming always runs a real
    // turn (the SDK has no attach-without-prompting), so re-attach happens only at the moment
    // the operator actually addresses the session, never as a startup side effect. Gated to
    // 'orphaned' managed records. Every refusal ANSWERS the phone (an error envelope, same as
    // stop's unknown-session path): the bot acks a /say as soon as the relay accepts the
    // frame, so a silent drop here would leave the operator believing text reached a session
    // that never heard it.
    const record = this.sessionManager.list().find((r) => r.id === sessionId);
    if (
      record === undefined ||
      record.kind !== 'managed' ||
      record.state !== 'orphaned' ||
      this.sessionManager.resumeOrphan === undefined
    ) {
      this.logger.warn({ sessionId }, 'prompt.inject for unknown/inactive session');
      this.answerPromptInjectRefusal(msg, record);
      return;
    }
    // A re-attach inherits the record's working directory, and directories do not outlive
    // everything that made them (a worktree gets removed, a branch folder is cleaned up). The
    // SDK child then never produces its first event and the session sits at `starting` forever,
    // so the same refusal a spawn gives a bad `cwd` has to apply here — while there is still a
    // request to answer it against.
    if (record.cwd !== undefined) {
      const problem = await describeBadDirectory(record.cwd);
      if (problem !== undefined) {
        this.logger.warn({ sessionId, cwd: record.cwd }, 'resume refused: bad working directory');
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'resume_failed',
            message:
              `prompt.inject: session '${sessionId}' cannot be re-attached because its working ` +
              `directory ${problem} (${record.cwd})`,
            relatesTo: msg.id,
          },
        });
        return;
      }
    }
    // An account a parallel session holds runs in that terminal only: checked before the config dir
    // is resolved, which refuses it too, so its refusal cannot fall through to a global resume.
    if (record.accountId !== undefined && this.switchEngine.leaseOf !== undefined) {
      const lease = await this.switchEngine.leaseOf(record.accountId).catch(() => undefined);
      if (lease !== undefined) {
        this.logger.warn({ sessionId }, 'resume refused: its account runs a parallel session');
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'resume_failed',
            message: leasedSpawnRefusal(lease.label),
            relatesTo: msg.id,
          },
        });
        return;
      }
    }
    // Set once the resumed handle's pipes are attached: from then on the session reports itself,
    // so a later failure (its first registry write) must not also reach the phone as an error.
    let attached = false;
    try {
      // Re-attach on the SAME slot the session ran on: bind its account's config dir (a group
      // profile for a reserved member, else the shared config dir) so a resumed folder-bound
      // session keeps reading its group's credentials.
      const configDir =
        record.accountId !== undefined && this.switchEngine.configDirForAccount !== undefined
          ? await this.switchEngine.configDirForAccount(record.accountId).catch(() => undefined)
          : undefined;
      // Resolved before the resume: the pipes attach the moment the handle exists, and every
      // frame they forward carries the slot.
      const slot =
        configDir !== undefined && this.switchEngine.slotForConfigDir !== undefined
          ? await this.switchEngine.slotForConfigDir(configDir)
          : undefined;
      await this.sessionManager.resumeOrphan(sessionId, {
        client: this.createAgentSdkClient(configDir),
        prompt: text,
        permissionMode: MANAGED_SESSION_PERMISSION_MODE,
        ...(this.autoContinue !== undefined ? { autoContinue: this.autoContinue } : {}),
        // Attached before the resumed turn can run: a turn that fails at once reaches the phone
        // with the error that explains it, not as a bare failed state.
        onStart: (resumed) => {
          if (slot !== undefined) this.sessionSlots.set(resumed.id, slot);
          const onEvent = this.attachSessionPipes(resumed, record.accountId);
          attached = true;
          // The runtime only emits on a change, so without this frame the phone keeps the
          // crashed run's last state (usually waiting_input) until the first SDK event, and a
          // stop in that window would read as waiting_input -> done with no outcome line.
          onEvent({ kind: 'status', state: resumed.getState() });
        },
      });
      this.logger.info({ sessionId }, 'orphaned session re-attached for an operator prompt');
    } catch (err) {
      // The session is live and on the phone; the manager's next state-changing write retries
      // the registry, so this is only worth a log line.
      if (attached) {
        this.logger.warn({ sessionId, err }, 're-attached session failed its first registry write');
        return;
      }
      // Un-resumable (e.g. no persisted resumeId): logged, the record stays 'orphaned' on
      // disk, and the phone is told — degraded but honest, never a crashed dispatch loop.
      this.logger.warn({ sessionId, err }, 'orphaned session could not be re-attached');
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'resume_failed',
          message:
            `prompt.inject: session '${sessionId}' could not be re-attached ` +
            `(${err instanceof Error ? err.message : String(err)})`,
          relatesTo: msg.id,
        },
      });
    }
  }

  /**
   * Tell the phone WHY its /say went nowhere. The message is cause-specific because the
   * generic "unknown session" reads as a typo when the id is plainly visible in the phone's
   * own session list. (A registered terminal session never lands here — its /say queues for
   * turn-boundary delivery instead; see {@link queueSteering}.)
   */
  private answerPromptInjectRefusal(
    msg: MessageOf<'prompt.inject'>,
    record: SessionRecord | undefined,
  ): void {
    const { sessionId } = msg.payload;
    // Two distinct CODES, not just two message strings: "ended" is actionable (the sender can
    // resume via session.spawn + resumeSessionId) while "unknown" is not, and a program on the
    // other end must not have to parse prose to tell them apart.
    const ended = record !== undefined && (record.state === 'done' || record.state === 'failed');
    this.sendEnvelope({
      type: 'error',
      payload: {
        code: ended ? 'session_ended' : 'unknown_session',
        message: ended
          ? `prompt.inject: session '${sessionId}' already ended`
          : `prompt.inject: no live session '${sessionId}' in this daemon`,
        relatesTo: msg.id,
      },
    });
  }

  /**
   * Queue a /say for a REGISTERED INTERACTIVE session and confirm the queueing to the phone.
   * The daemon only hears from a terminal session through its hooks (a one-way stream), so
   * delivery rides one of two supported reverse channels, whichever the session hits first:
   * its next Stop hook, answered with the CLI's documented `{"decision": "block", "reason": …}`
   * (continues the turn with the text as guidance), or its next UserPromptSubmit hook —
   * fired the moment the user types locally, which can happen while the session is otherwise
   * idle — answered with `hookSpecificOutput.additionalContext` ({@link takePendingSteering}
   * is the delivery side for both). A bounded queue + TTL still keep a closed window (one that
   * hits NEITHER channel) from accumulating stale guidance forever.
   *
   * Keyed on `tracked.id`, NEVER on `msg.payload.sessionId`: the caller may have addressed this
   * session by its registered label, but the hook that eventually asks for the queue
   * (takePendingSteering) always carries the session's real id — queuing under the label would
   * make delivery unreachable.
   */
  /** Hold text a managed session was too busy to take, for delivery at its next turn boundary.
   *
   *  The mirror of {@link queueSteering} for the other backend, sharing its cap and its refusal
   *  behaviour: a full queue means nothing is draining, and an honest refusal beats silently
   *  dropping the oldest. It needs no TTL sweep of its own — a managed session is in this
   *  daemon's memory, so its queue dies with it (see {@link dropManagedInjects}), which is the
   *  case the interactive TTL exists to cover. */
  private queueManagedInject(msg: MessageOf<'prompt.inject'>, sessionId: string): void {
    const queue = this.pendingManagedInjects.get(sessionId) ?? [];
    if (queue.length >= STEERING_QUEUE_CAP) {
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'steer_queue_full',
          message:
            `prompt.inject: ${queue.length} messages are already queued for '${sessionId}' and ` +
            `none have delivered — the session has not finished a turn since. Queued text ` +
            `delivers when it next goes idle.`,
          relatesTo: msg.id,
        },
      });
      return;
    }
    const queuedAtMs = this.clock();
    const rowId = this.store.insertPendingSteering({
      sessionId,
      kind: MANAGED_STEERING_KIND,
      text: msg.payload.text,
      queuedAtMs,
    });
    queue.push({ text: msg.payload.text, queuedAtMs, rowId });
    this.pendingManagedInjects.set(sessionId, queue);
    this.logger.info(
      { sessionId, queued: queue.length },
      'prompt.inject queued behind an in-flight turn',
    );
  }

  /** Deliver whatever queued up while a managed session was mid-turn, now that it is idle.
   *
   *  One text per boundary, deliberately: sending the next starts a new turn, so the session is
   *  busy again the instant this returns and a second send would hit the very guard this queue
   *  exists to absorb. The rest ride the boundary after it. */
  private drainManagedInjects(sessionId: string): void {
    const queue = this.pendingManagedInjects.get(sessionId);
    if (queue === undefined || queue.length === 0) return;
    const handle = this.sessionManager.get(sessionId);
    if (!handle) {
      // The session went away between queueing and this boundary; nothing can deliver.
      this.dropManagedInjects(sessionId);
      return;
    }
    // Idle is not the same as READY. A session parked on a usage limit reports exactly the
    // `waiting_input` a finished turn does, but sending into it spends a request on the account
    // that just ran out, ends the park, and re-forms it around this text — so the prompt the
    // post-switch kick was holding is lost and the operator's /switch resumes the wrong thing.
    // The queue keeps waiting: the kick's own turn boundary is the one that drains it.
    if (handle.isParkedOnUsageLimit?.() === true) {
      this.logger.info(
        { sessionId, queued: queue.length },
        'holding queued prompt.inject: the session is parked on a usage limit',
      );
      return;
    }
    const next = queue.shift();
    if (queue.length === 0) this.pendingManagedInjects.delete(sessionId);
    if (next === undefined) return;
    // Retired the moment it leaves the queue, not once the send resolves: the send below is
    // fire-and-forget, and a row still sitting here at the next startup would read as text that
    // never delivered and be reported as lost.
    this.store.deletePendingSteering(next.rowId);
    handle.send(next.text).catch((err: unknown) => {
      this.logger.warn({ sessionId, err }, 'queued prompt.inject rejected at the turn boundary');
    });
  }

  /** Forget a dead or stopping session's queued text. Nothing can deliver it once the handle is
   *  gone, and a queue that outlives its session is just a leak wearing a promise. */
  private dropManagedInjects(sessionId: string): void {
    const dropped = this.pendingManagedInjects.get(sessionId)?.length ?? 0;
    if (dropped === 0) return;
    this.pendingManagedInjects.delete(sessionId);
    this.store.deletePendingSteeringForSession(sessionId, MANAGED_STEERING_KIND);
    this.logger.warn({ sessionId, dropped }, 'dropped queued prompt.inject for an ending session');
  }

  private queueSteering(msg: MessageOf<'prompt.inject'>, tracked: TrackedInteractiveSession): void {
    const { text } = msg.payload;
    const sessionId = tracked.id;
    const queue = this.pendingSteering.get(sessionId) ?? [];
    if (queue.length >= STEERING_QUEUE_CAP) {
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'steer_queue_full',
          message:
            `prompt.inject: ${queue.length} messages are already queued for '${sessionId}' and ` +
            `none have delivered — the session looks idle or closed. Queued text delivers when ` +
            `it next finishes a turn; \`cctl session unregister\` discards the queue.`,
          relatesTo: msg.id,
        },
      });
      return;
    }
    const queuedAtMs = this.clock();
    const rowId = this.store.insertPendingSteering({
      sessionId,
      kind: INTERACTIVE_STEERING_KIND,
      text,
      queuedAtMs,
    });
    queue.push({ text, queuedAtMs, rowId });
    this.pendingSteering.set(sessionId, queue);
    const excerpt = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        sessionId,
        title: `Queued for ${tracked.label ?? 'terminal session'}`,
        body:
          `"${excerpt}" — delivers when the session finishes its current turn or you next type in it` +
          `${queue.length > 1 ? ` (${queue.length} queued)` : ''}.`,
        level: 'info',
        notificationType: 'steering_queued',
      },
    });
    this.logger.info({ sessionId, queued: queue.length }, 'steering queued for terminal session');
  }

  /**
   * The session id to inject into, but only if the channel attached to it is provably still
   * there. Returns undefined when nothing is attached OR when the attached server's process is
   * gone, in which case the attachment is retired NOW and its work fallen back — the sweep would
   * otherwise take up to two staleness windows to reach the same conclusion, and for all of that
   * time `enqueue` would keep succeeding into a queue nobody will ever poll.
   *
   * A pid check cannot prove a channel is HEALTHY (a live process can still be wedged, which is
   * what poll silence is for). It proves the negative, immediately, and that is the case where
   * the operator is currently told something untrue.
   */
  private liveChannelTarget(sessionId: string): string | undefined {
    const attachment = this.channels.attachmentFor(sessionId);
    if (attachment === undefined) return undefined;
    if (this.isProcessAlive(attachment.pid)) return sessionId;
    const recovered = this.channels.detach(attachment.attachId);
    this.logger.warn(
      { sessionId, pid: attachment.pid, event: 'channel_dead_pid' },
      'channel: server process is gone; detaching without waiting for the stale sweep',
    );
    this.recoverChannelInjections(sessionId, recovered);
    return undefined;
  }

  /**
   * Retire channel attachments whose server is gone, falling their undelivered work back. Two
   * signals, deliberately in this order: a vanished PROCESS is certain and costs one syscall,
   * while poll silence is the only thing that catches a process that is alive but wedged — and
   * it cannot fire sooner than the staleness window.
   */
  private sweepDeadChannels(): void {
    for (const attachment of this.channels.list()) {
      if (this.isProcessAlive(attachment.pid)) continue;
      const recovered = this.channels.detach(attachment.attachId);
      this.logger.warn(
        { sessionId: attachment.sessionId, pid: attachment.pid, count: recovered.length },
        'channel: server process is gone',
      );
      this.recoverChannelInjections(attachment.sessionId, recovered);
    }
    for (const { attachment, recovered } of this.channels.sweepStale()) {
      this.logger.warn(
        { sessionId: attachment.sessionId, count: recovered.length },
        'channel: server stopped polling; treating it as gone',
      );
      this.recoverChannelInjections(attachment.sessionId, recovered);
    }
  }

  /**
   * Hand text to a session's live channel server, which delivers it even while the session sits
   * idle at its prompt. Returns false when the channel refuses, so the caller can fall back to
   * the turn-boundary queue rather than losing the message.
   *
   * The card claims only what has actually happened: the text is on the daemon's queue for that
   * session's channel. Nothing has taken it yet, and even once something does, a channel
   * notification is fire-and-forget — if the session did not really load our channel, or policy
   * blocks it, the event is dropped with no error returned to us. The one thing the daemon must
   * never do is render an unverifiable write as a confirmed delivery.
   */
  private injectViaChannel(msg: MessageOf<'prompt.inject'>, sessionId: string): boolean {
    const { text } = msg.payload;
    const result = this.channels.enqueue(sessionId, text, injectOrigin(msg));
    if (!result.ok) {
      if (result.reason === 'queue_full') {
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'channel_queue_full',
            message:
              `prompt.inject: ${CHANNEL_QUEUE_CAP} messages are already awaiting delivery on ` +
              `'${sessionId}'s channel and none have been acknowledged — the session may be ` +
              `stalled on a permission prompt.`,
            relatesTo: msg.id,
          },
        });
        return true;
      }
      return false;
    }
    // Durable from the same instant the operator is told "sent". The registry above is pure
    // memory, so without this row a kill, a crash or a logoff between here and the channel
    // server's next poll drops the prompt with nothing anywhere to say it existed — and "sent"
    // is the last word the phone would ever get on it.
    const rowId = this.store.insertPendingSteering({
      sessionId,
      kind: CHANNEL_STEERING_KIND,
      text,
      queuedAtMs: result.queuedAtMs,
      injectId: result.injectId,
    });
    this.channelRows.set(result.injectId, { rowId, sessionId });
    const excerpt = text.length > 120 ? `${text.slice(0, 120)}…` : text;
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        sessionId,
        title: 'Sent to live session',
        body:
          `"${excerpt}" — queued on the session's live channel. Its server collects it on the ` +
          `next poll, normally at once; nothing has confirmed the session displayed it.`,
        level: 'info',
        notificationType: 'channel_sent',
      },
    });
    this.logger.info(
      { sessionId, event: 'channel_inject' },
      'channel: injection queued for a live session',
    );
    return true;
  }

  /**
   * Fall recovered injections back onto the turn-boundary queue.
   *
   * A channel server can die between being handed an injection and writing it. Those items come
   * back here rather than disappearing: the session is still alive, so its next turn boundary is
   * a worse but real delivery path. Only reachable for a session that is also registered — an
   * unregistered one has no steering queue, and the operator is told so.
   *
   * Every outcome is reported, because the operator's last word on each of these messages was
   * "sent": the fallback itself is a downgrade from "immediately" to "at the next turn boundary",
   * and anything the steering cap cannot take is a real loss. Each item keeps its ORIGINAL queue
   * time — re-stamping it here would hand a message that already spent 29 minutes on the channel
   * a fresh 30-minute TTL, so it could land an hour after it was written, which is exactly what
   * the TTL exists to prevent.
   */
  private recoverChannelInjections(sessionId: string, items: ChannelInjection[]): void {
    if (items.length === 0) return;
    // Anything the session has already been confirmed to receive is NOT undelivered work. A
    // `sent` acknowledgement can arrive after the sweep or detach that handed the item back —
    // same prompt, same inject id — and falling it back anyway delivers the operator's
    // instruction to the session a second time at its next turn boundary.
    const undelivered = items.filter((item) => {
      if (!this.wasDelivered(sessionId, item.injectId)) return true;
      this.retireChannelRow(item.injectId);
      return false;
    });
    if (undelivered.length === 0) return;
    const tracked = this.readInteractiveSession(sessionId);
    if (tracked === undefined) {
      // Nothing here can deliver, and nothing later will either, so the durable rows go with the
      // report: leaving them would have the next daemon start restore text this one has just
      // told the operator was lost.
      for (const item of undelivered) this.retireChannelRow(item.injectId);
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'channel_detached',
          message:
            `${undelivered.length} message(s) for session '${sessionId}' were never delivered: its ` +
            `channel closed and the session is not registered, so there is no turn-boundary ` +
            `queue to fall back to. Re-send once it is running again.`,
        },
      });
      this.logger.warn(
        { sessionId, count: undelivered.length },
        'channel: undelivered injections dropped; session not registered',
      );
      return;
    }
    const queue = this.pendingSteering.get(sessionId) ?? [];
    const accepted = undelivered.slice(0, Math.max(0, STEERING_QUEUE_CAP - queue.length));
    const droppedItems = undelivered.slice(accepted.length);
    const dropped = droppedItems.length;
    for (const item of accepted) {
      // MOVED, not re-inserted: the prompt already has a row (it got one the moment the operator
      // was told "sent"), and inserting a second one would have a restart restore the same text
      // twice while the first row never retires. The move also keeps the inject id, which is what
      // lets a delivery confirmation arriving later still find this entry — and what lets a
      // replacement channel server take the prompt back as the same prompt.
      const existing = this.channelRows.get(item.injectId);
      const rowId =
        existing?.rowId ??
        this.store.insertPendingSteering({
          sessionId,
          kind: INTERACTIVE_STEERING_KIND,
          text: item.text,
          queuedAtMs: item.queuedAtMs,
          injectId: item.injectId,
        });
      if (existing !== undefined) {
        this.channelRows.delete(item.injectId);
        this.store.movePendingSteering(existing.rowId, INTERACTIVE_STEERING_KIND, item.injectId);
      }
      queue.push({
        text: item.text,
        queuedAtMs: item.queuedAtMs,
        rowId,
        injectId: item.injectId,
      });
    }
    // Whatever the steering cap refused is lost for real, so its rows go too.
    for (const item of droppedItems) this.retireChannelRow(item.injectId);
    this.pendingSteering.set(sessionId, queue);
    if (accepted.length > 0) {
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          event: 'notification',
          sessionId,
          title: `Channel closed for ${tracked.label ?? 'terminal session'}`,
          body:
            `${accepted.length === 1 ? 'Your message is' : `${accepted.length} messages are`} ` +
            `no longer arriving immediately — the session's channel went away, so ` +
            `${accepted.length === 1 ? 'it now delivers' : 'they now deliver'} when the session ` +
            `finishes its current turn or you next type in it.`,
          level: 'warn',
          notificationType: 'channel_fell_back',
        },
      });
    }
    // The steering queue refuses at its cap rather than shedding (see queueSteering), and that
    // contract does not get to bend just because these messages arrived by another route. What
    // it cannot take is genuinely lost, so it is named as lost rather than folded into a count
    // of what "fell back".
    if (dropped > 0) {
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'steer_queue_full',
          message:
            `${dropped} of ${undelivered.length} message(s) recovered from session '${sessionId}'s ` +
            `closed channel could NOT be queued: its turn-boundary queue is already full at ` +
            `${STEERING_QUEUE_CAP} and nothing is delivering. Those ${dropped} (the most recent) ` +
            `were dropped — re-send them once the session catches up.`,
        },
      });
    }
    this.logger.warn(
      { sessionId, recovered: accepted.length, dropped },
      'channel: undelivered injections fell back to turn-boundary steering',
    );
  }

  /**
   * Card the operator about injections the channel queue expired.
   *
   * The registry drops them (30-minute-old guidance delivered into whatever the session is doing
   * now is worse than nothing) but it is transport-free, so it cannot say so. `takePendingSteering`
   * sends exactly this card for the identical situation on the steering path; the two must not
   * disagree about whether an expiry is worth telling the operator.
   *
   * The body separates the two expiries the registry reports, because only one of them is a
   * statement about what the session did NOT receive. A prompt that aged out in the queue was
   * never collected by anything. A prompt that aged out IN FLIGHT was handed to a channel server
   * that never confirmed writing it: the session may have received it, and the only honest thing
   * this card can say about it is that cctl has stopped waiting. Folding the second into the
   * first would tell the operator a message did not arrive when it may well have — the same
   * overstatement in the other direction as rendering an unverifiable write as a delivery.
   */
  private cardChannelExpiry(sessionId: string, expired: ExpiredInjection[]): void {
    // Expired means gone, so the durable rows go with them. A row that outlived its expiry would
    // be restored by the next daemon start as text still waiting to deliver — text this daemon
    // has just told the operator was dropped.
    for (const item of expired) this.retireChannelRow(item.injectId);
    const handedOut = expired.filter((item) => item.handedOut).length;
    const uncollected = expired.length - handedOut;
    const minutes = CHANNEL_TTL_MS / 60_000;
    const clauses: string[] = [];
    if (uncollected > 0) {
      clauses.push(
        `${uncollected} message${uncollected === 1 ? '' : 's'} sent to this session's live ` +
          `channel aged past ${minutes} minutes before its channel server collected ` +
          `${uncollected === 1 ? 'it' : 'them'} — dropped, not delivered.`,
      );
    }
    if (handedOut > 0) {
      clauses.push(
        `${handedOut}${uncollected > 0 ? ' other' : ''} message${handedOut === 1 ? ' was' : 's were'} ` +
          `handed to the channel server but never confirmed, and aged past the same ${minutes} ` +
          `minutes — the session may have received ` +
          `${handedOut === 1 ? 'it' : 'them'}; nothing is waiting to deliver ` +
          `${handedOut === 1 ? 'it' : 'them'} now.`,
      );
    }
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        sessionId,
        title: 'Channel message expired',
        body: clauses.join(' '),
        level: 'warn',
        notificationType: 'channel_expired',
      },
    });
    this.logger.warn(
      { sessionId, count: expired.length, handedOut },
      'channel: queued injections expired',
    );
  }

  /**
   * Put a freshly-attached session's queued prompts back on its channel.
   *
   * The counterpart to {@link recoverChannelInjections}, and the reason that fallback is not a
   * one-way trip. Everything that retires a channel — a clean detach, a dead pid, the stale
   * sweep, this daemon's own shutdown — moves undelivered prompts onto the turn-boundary queue,
   * where they wait for a boundary an IDLE session never reaches. A replacement channel server
   * attaching for the same session is exactly the moment those prompts could be delivered at
   * once, so that is when they come back. Without this the operator's prompt waits forever behind
   * a card that said "Sent to live session", and every later prompt overtakes it.
   *
   * EVERYTHING queued for the session is promoted, not only what fell off a channel. A plain
   * `/say` that arrived in the second between the session starting and its channel server
   * finishing its identity resolution is in exactly the same position — queued against a boundary
   * that may never come, when a live channel is now available — and it is indistinguishable from
   * the fallback case to the person waiting on it. Promoting is never a downgrade: the channel is
   * the faster of the two paths, and anything it cannot take stays where it is.
   *
   * Deliberately NOT carded. The operator has already been told these deliver at a turn boundary;
   * promotion only makes them arrive sooner, and this project's card discipline is about never
   * OVERSTATING delivery. A third card per message would be noise about good news.
   */
  private promoteSteeringToChannel(sessionId: string): void {
    const queue = this.pendingSteering.get(sessionId);
    if (queue === undefined || queue.length === 0) return;
    // Mint an id for anything that has never been on a channel: the channel path acks by inject
    // id, so an item without one could be delivered but never confirmed, and would then be
    // recovered and delivered again.
    const candidates = queue.map((entry) => ({
      entry,
      injection: {
        injectId: entry.injectId ?? randomUUID(),
        text: entry.text,
        queuedAtMs: entry.queuedAtMs,
      } satisfies ChannelInjection,
    }));
    const { accepted } = this.channels.restore(
      sessionId,
      candidates.map((c) => c.injection),
    );
    if (accepted.length === 0) return;
    const promoted = new Set(accepted.map((item) => item.injectId));
    for (const { entry, injection } of candidates) {
      if (!promoted.has(injection.injectId)) continue;
      // The row MOVES between queues rather than being rewritten, so the prompt keeps its arrival
      // order and its original queue time; only which path owns it changes.
      this.store.movePendingSteering(entry.rowId, CHANNEL_STEERING_KIND, injection.injectId);
      this.channelRows.set(injection.injectId, { rowId: entry.rowId, sessionId });
    }
    const remaining = candidates
      .filter(({ injection }) => !promoted.has(injection.injectId))
      .map(({ entry }) => entry);
    if (remaining.length === 0) this.pendingSteering.delete(sessionId);
    else this.pendingSteering.set(sessionId, remaining);
    this.logger.info(
      { sessionId, promoted: accepted.length, stillQueued: remaining.length },
      'channel: queued prompts promoted onto a newly attached channel',
    );
  }

  /**
   * Record that a session's channel confirmed one prompt, and retire that prompt wherever it is.
   *
   * `sent` is the daemon's only evidence a prompt reached the session, and it can arrive after
   * the item has already been handed back for turn-boundary delivery — a sweep, a detach or a
   * shutdown landing between the push and the acknowledgement. Retiring the entry here is what
   * stops the same operator instruction being delivered a second time, and remembering the id is
   * what stops a recovery running the OTHER way round from re-queuing it a moment later.
   */
  private markInjectDelivered(sessionId: string | undefined, injectId: string): void {
    // Whose prompt this is, even when the attachment that confirmed it has already been retired:
    // the row bookkeeping remembers the session, and without that attribution a confirmation
    // arriving after a sweep cannot stop the same text being delivered again.
    const owner = sessionId ?? this.channelRows.get(injectId)?.sessionId;
    this.retireChannelRow(injectId);
    // Cancelling a queued prompt is a delete of an operator's message, so when the ack CAN be
    // attributed it is honoured only against the session it came from. An inject id names one
    // session's prompt; an ack for it arriving over a DIFFERENT session's channel is not evidence
    // that prompt was delivered, and acting on it would silently swallow a message nothing has
    // confirmed anything about.
    //
    // With no attributable owner every queue is searched, because the id is then the only
    // evidence there is — and it is good evidence: it is a uuid this daemon minted and handed to
    // exactly one channel, so a queue carrying it IS the prompt being confirmed. That case is the
    // ordinary late ack (an attachment the registry has already dropped takes its row bookkeeping
    // with it), and refusing it there would re-deliver the instruction at the next turn boundary.
    const scope = owner === undefined ? [...this.pendingSteering.keys()] : [owner];
    for (const queueSessionId of scope) {
      const queue = this.pendingSteering.get(queueSessionId);
      if (queue === undefined) continue;
      const index = queue.findIndex((entry) => entry.injectId === injectId);
      if (index === -1) continue;
      const [removed] = queue.splice(index, 1);
      if (removed !== undefined) this.store.deletePendingSteering(removed.rowId);
      if (queue.length === 0) this.pendingSteering.delete(queueSessionId);
      this.rememberDelivered(queueSessionId, injectId);
      this.logger.info(
        { sessionId: queueSessionId, injectId },
        'channel: delivery confirmed after the prompt had already fallen back; not re-delivering',
      );
      return;
    }
    if (owner !== undefined) this.rememberDelivered(owner, injectId);
  }

  /** Forget the durable row mirroring one channel-held prompt, if this daemon still owns it. A
   *  prompt that has already moved to the turn-boundary queue is not in this map and is not this
   *  method's business — its row belongs to that queue now. */
  private retireChannelRow(injectId: string): void {
    const row = this.channelRows.get(injectId);
    if (row === undefined) return;
    this.channelRows.delete(injectId);
    this.store.deletePendingSteering(row.rowId);
  }

  /**
   * Remember one delivered inject id, evicting once past either bound.
   *
   * The MAP of sessions evicts least-recently-used, not oldest-inserted. Both bounds exist to
   * stop a long-lived daemon leaking, and under insertion order the session it drops first is the
   * one it saw first — which on a daemon that has been up for days is the session the operator
   * has been working in all along, while sixty-four sessions they opened once each are kept. An
   * eviction is a silently re-delivered prompt, so it has to fall on the session least likely to
   * need this memory next, and use — a write here or a read in {@link wasDelivered} — is the only
   * signal there is.
   *
   * Each session's own ids stay insertion-ordered: an id is written once and never confirmed
   * again, so for them insertion order already IS recency, and a second structure would buy
   * nothing.
   */
  private rememberDelivered(sessionId: string, injectId: string): void {
    const seen = this.touchDelivered(sessionId) ?? new Set<string>();
    // Re-inserted even when it already existed — that is what moves it to the newest end.
    this.deliveredInjects.set(sessionId, seen);
    // Evicted AFTER the insert, so the session just used can never be the one dropped: a Map
    // iterates insertion order, and this key is now the last of them.
    if (this.deliveredInjects.size > DELIVERED_INJECT_SESSIONS) {
      const oldest = this.deliveredInjects.keys().next();
      if (!oldest.done) this.deliveredInjects.delete(oldest.value);
    }
    seen.add(injectId);
    if (seen.size > DELIVERED_INJECT_MEMORY) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
  }

  /** Mark a session as the most recently used one and hand back its remembered ids, if it has
   *  any. Deleting and re-inserting is how a key becomes the newest in a Map — there is no
   *  cheaper way to move one, and the alternative is carrying a second index for a structure
   *  bounded at {@link DELIVERED_INJECT_SESSIONS} entries. */
  private touchDelivered(sessionId: string): Set<string> | undefined {
    const seen = this.deliveredInjects.get(sessionId);
    if (seen === undefined) return undefined;
    this.deliveredInjects.delete(sessionId);
    this.deliveredInjects.set(sessionId, seen);
    return seen;
  }

  /** Was this prompt already confirmed delivered to this session? A read counts as use: asking
   *  is what a session does while its channel is churning, and that is exactly when its memory
   *  must not be the next one evicted. */
  private wasDelivered(sessionId: string, injectId: string): boolean {
    return this.touchDelivered(sessionId)?.has(injectId) === true;
  }

  /**
   * The delivery side of {@link queueSteering}, installed into the hook receiver as its
   * steering source: consume everything queued for `sessionId`, expire what aged past the
   * TTL (with a card — the operator was told it was queued, so it must not vanish silently),
   * and hand back the surviving texts joined in arrival order for the answer to WHICHEVER hook
   * asked first (Stop or UserPromptSubmit — the receiver routes both here). The `Map.delete`
   * below is what makes consumption exactly-once: the second hook to fire for a session finds
   * nothing queued, never a repeat delivery.
   */
  private takePendingSteering(sessionId: string): string | undefined {
    const queue = this.pendingSteering.get(sessionId);
    if (queue === undefined) return undefined;
    this.pendingSteering.delete(sessionId);
    // The store mirror empties with the map, in the same breath: consumption is exactly-once for
    // the queue, and a row that outlived it would make the NEXT daemon start re-deliver text this
    // hook has already answered with.
    this.store.deletePendingSteeringForSession(sessionId, INTERACTIVE_STEERING_KIND);
    const now = this.clock();
    const fresh = queue.filter((q) => now - q.queuedAtMs <= STEERING_TTL_MS);
    const expired = queue.length - fresh.length;
    if (expired > 0) {
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          event: 'notification',
          sessionId,
          title: 'Steering expired',
          body:
            `${expired} queued message${expired === 1 ? '' : 's'} aged past ` +
            `${STEERING_TTL_MS / 60_000} minutes before the session finished a turn or the ` +
            `user typed again — dropped, not delivered.`,
          level: 'warn',
          notificationType: 'steering_expired',
        },
      });
    }
    if (fresh.length === 0) return undefined;
    this.sendEnvelope({
      type: 'hook.notification',
      payload: {
        event: 'notification',
        sessionId,
        title: 'Steering delivered',
        body:
          `${fresh.length === 1 ? 'Your message was' : `${fresh.length} messages were`} ` +
          `handed to the session at its turn boundary — it is continuing with your guidance.`,
        level: 'success',
        notificationType: 'steering_delivered',
      },
    });
    this.logger.info({ sessionId, delivered: fresh.length, expired }, 'steering delivered');
    return fresh.map((q) => q.text).join('\n\n');
  }

  /**
   * Rebuild the prompt queues a previous daemon run left behind, and account for every row that
   * cannot be rebuilt.
   *
   * Queued text is the one thing here the operator was explicitly PROMISED: the phone is told it
   * "delivers when the session finishes its current turn". A restart used to answer that promise
   * with silence — the next Stop hook found an empty map, answered `{ ok: true }`, and no
   * envelope ever mentioned the text again. So every row leaves this method one of three ways,
   * and none of them is quietly.
   *
   * INTERACTIVE rows go back on the queue. A registered terminal session is a different process
   * entirely: it outlived this daemon, it is still sitting at its prompt, and its next turn
   * boundary is a real delivery point.
   *
   * MANAGED rows cannot go back. Their SDK subprocess did not survive the daemon that spawned it
   * (a clean shutdown stops every handle; a crash leaves records that recovery deliberately does
   * not re-attach), so the `waiting_input` they were queued behind will never arrive. Dropped
   * with a card, rather than parked in a queue that has no drain.
   *
   * EXPIRED rows are dropped for the reason {@link takePendingSteering} drops them at delivery
   * time: guidance written for a context that is now hours gone lands as a non sequitur. The TTL
   * runs from the ORIGINAL queue time, so time spent with the daemon down counts against it —
   * which is exactly the staleness it exists to catch.
   */
  private reloadPendingSteering(): void {
    const rows = this.store.listPendingSteering();
    if (rows.length === 0) return;
    const now = this.clock();
    // Counted per session, because that is how the operator reads them: one card per session
    // naming a number, not one card per message.
    const expired = new Map<string, number>();
    const undeliverable = new Map<string, number>();
    let restored = 0;
    for (const row of rows) {
      if (row.kind !== INTERACTIVE_STEERING_KIND && row.kind !== CHANNEL_STEERING_KIND) {
        this.store.deletePendingSteering(row.id);
        undeliverable.set(row.sessionId, (undeliverable.get(row.sessionId) ?? 0) + 1);
        continue;
      }
      if (now - row.queuedAtMs > STEERING_TTL_MS) {
        this.store.deletePendingSteering(row.id);
        expired.set(row.sessionId, (expired.get(row.sessionId) ?? 0) + 1);
        continue;
      }
      if (row.kind === CHANNEL_STEERING_KIND) {
        // A prompt that was on a live channel when the previous daemon died cannot go straight
        // back on one: nothing is attached yet, and whether that session's channel server is even
        // still running is not knowable here. So it joins the turn-boundary queue, which is a
        // real delivery path for a terminal session that outlived the daemon — and if a channel
        // server does re-attach, `attach` promotes it straight back onto the faster path. The
        // kind moves with it, because the map and the rows must not disagree about which queue
        // owns the prompt: a row left tagged 'channel' would survive the delete that retires this
        // queue and be restored again at the NEXT start, long after it delivered.
        this.store.movePendingSteering(row.id, INTERACTIVE_STEERING_KIND, row.injectId);
      }
      // Rows arrive id-ordered, and the id IS arrival order, so appending rebuilds each queue in
      // the order the operator wrote it — the one property they will notice if it is wrong.
      const queue = this.pendingSteering.get(row.sessionId) ?? [];
      queue.push({
        text: row.text,
        queuedAtMs: row.queuedAtMs,
        rowId: row.id,
        injectId: row.injectId,
      });
      this.pendingSteering.set(row.sessionId, queue);
      restored += 1;
    }
    let expiredCount = 0;
    for (const [sessionId, count] of expired) {
      expiredCount += count;
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          event: 'notification',
          sessionId,
          title: 'Steering expired',
          body:
            `${count} message${count === 1 ? '' : 's'} queued for this session aged past ` +
            `${STEERING_TTL_MS / 60_000} minutes before it finished a turn — dropped, not ` +
            `delivered.`,
          level: 'warn',
          notificationType: 'steering_expired',
        },
      });
    }
    let undeliverableCount = 0;
    for (const [sessionId, count] of undeliverable) {
      undeliverableCount += count;
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          event: 'notification',
          sessionId,
          title: 'Queued messages not delivered',
          body:
            `${count} message${count === 1 ? '' : 's'} queued for this session never reached ` +
            `it: the session ended when the daemon restarted, so the turn boundary ` +
            `${count === 1 ? 'it was' : 'they were'} waiting for never came. Re-send once it is ` +
            `running again.`,
          level: 'warn',
          notificationType: 'steering_dropped',
        },
      });
    }
    this.logger.info(
      { restored, expired: expiredCount, undeliverable: undeliverableCount },
      'restored queued prompts left by a previous run',
    );
  }

  /**
   * Phone-initiated spawn. The failure path matters as much as the success one: `/run`'s Discord
   * reply is sent the moment the frame leaves the relay, so it says "Session spawn requested."
   * whatever happens next. Everything that goes wrong AFTER a handle exists already reaches the
   * phone — the session's own event stream carries it as text plus a `failed` status, which is
   * how an unauthenticated spawn surfaces "Not logged in · Please run /login". Everything that
   * goes wrong BEFORE one exists (the registry failing to load, the SDK adapter refusing to
   * construct) had no channel at all and died in the daemon's log, leaving the phone on that ack
   * forever with nothing to retry and nothing to read.
   *
   * So this window gets an explicit envelope, exactly like the un-resumable orphan above. It
   * stays NARROW — once `attachSessionPipes` has run, the handle owns its own reporting and a
   * second channel would double-report or contradict it. The manager's first registry write
   * runs after that point, so its failure is logged, never sent.
   */
  private async handleSessionSpawn(msg: MessageOf<'session.spawn'>): Promise<void> {
    const { requestId, prompt, resumeSessionId, cwd, accountId } = msg.payload;
    // A working directory that does not exist reaches the SDK child as a launch that never
    // produces a first event, so the requester would watch 'starting' forever. Refuse it here,
    // while the answer can still be an error envelope the phone shows against the request.
    if (cwd !== undefined && cwd !== null) {
      const problem = await describeBadDirectory(cwd);
      if (problem !== undefined) {
        this.logger.warn({ requestId, cwd }, 'session.spawn refused: bad working directory');
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'spawn_failed',
            message: `session.spawn: the working directory ${problem} (${cwd})`,
            relatesTo: msg.id,
          },
        });
        return;
      }
    }
    // Resolve which slot this spawn runs in: an explicit reserved account (its group profile), an
    // explicit shared account (must be the live global one), a bound working directory (its group),
    // or global. This is where a folder-bound spawn is pointed at its group's profile dir and its
    // group is made live; a refusal (§8's two forbidden cases) is answered before anything spawns.
    let spawnSlot: { slot: SlotId; accountId: string | undefined; configDir: string | undefined };
    try {
      spawnSlot = await this.resolveSpawnSlot(
        cwd ?? undefined,
        accountId ?? undefined,
        resumeSessionId ?? undefined,
      );
    } catch (err) {
      if (err instanceof SpawnBindingError) {
        this.logger.warn({ requestId, err }, 'session.spawn refused: account/slot binding');
        this.sendEnvelope({
          type: 'error',
          payload: {
            code: 'spawn_failed',
            message: `session.spawn: ${err.message}`,
            relatesTo: msg.id,
          },
        });
        return;
      }
      // A resolution fault (a failed ensure-live, an engine read error) is not a refusal — fall
      // back to the global slot rather than blocking the spawn, and let the loud-account warning
      // and the poll cycle's own repair catch a genuinely broken binding.
      this.logger.error({ err, requestId }, 'session.spawn slot resolution failed; using global');
      spawnSlot = { slot: 'global', accountId: accountId ?? undefined, configDir: undefined };
    }
    // The account the session is attributed to and spawned on: for a bound folder this is the
    // group's live member the resolver chose, not the (absent) payload account.
    const spawnAccountId = spawnSlot.accountId;

    // Set once the handle's pipes are attached — the line the catch below must not cross.
    let attached = false;
    try {
      const resumeAnchor = this.resolveSpawnResumeAnchor(resumeSessionId ?? undefined);
      // A global spawn (no bound config dir) must not silently run on a group profile that a
      // CLAUDE_CONFIG_DIR this daemon inherited happens to name — the SDK analog of the launcher's
      // global-path config-dir scrub. Only a dir that resolves to a group slot is dropped, so a
      // legitimate custom global config dir is left untouched (it maps to the global slot).
      const scrubInheritedConfigDir =
        spawnSlot.configDir === undefined &&
        (await this.slotForSessionConfigDir(process.env.CLAUDE_CONFIG_DIR)) !== 'global';
      const client = this.createAgentSdkClient(spawnSlot.configDir, scrubInheritedConfigDir);
      // The spawn origin rides every status frame the new session emits (see
      // forwardSessionEvent): a spawn mints a sessionId the requester has no other way to
      // learn, and the bot needs the link to keep a resumed conversation in the thread the
      // user typed into. `resumedFrom` echoes the CALLER'S ref (the wire id it knows), never
      // the resolved SDK anchor.
      const origin = {
        requestId,
        ...(resumeSessionId !== undefined && resumeSessionId !== null
          ? { resumedFrom: resumeSessionId }
          : {}),
      };
      await this.sessionManager.spawnManaged({
        client,
        prompt,
        // Always 'default' so remote approve/deny actually works — see the constant's decision
        // comment for why the daemon (not the spawn payload) owns this policy in protocol v1.
        permissionMode: MANAGED_SESSION_PERMISSION_MODE,
        ...(resumeAnchor !== undefined ? { resumeSessionId: resumeAnchor } : {}),
        ...(cwd !== undefined && cwd !== null ? { cwd } : {}),
        ...(spawnAccountId !== undefined ? { accountId: spawnAccountId } : {}),
        ...(this.autoContinue !== undefined ? { autoContinue: this.autoContinue } : {}),
        // Attached before the first turn can run, so a turn that fails at once still reaches
        // the requester with its error and its failed state.
        onStart: (handle) => {
          // Record the session's slot (fixed at spawn) so its status frames carry it and the
          // post-switch resume scopes to it. Only non-global is stored; an absent entry reads
          // as global.
          if (spawnSlot.slot !== 'global') this.sessionSlots.set(handle.id, spawnSlot.slot);
          this.attachSessionPipes(handle, spawnAccountId, origin);
          attached = true;
          // Announce the session NOW, before its first turn produces anything. The session
          // runtime only emits on a state CHANGE, and the first SDK event of a turn emits its
          // output BEFORE the starting→running transition — so without this frame the
          // requester would meet the new sessionId through an anonymous output chunk it cannot
          // yet route (the bot would mint a stray thread for it). The outbox preserves send
          // order, so this status is guaranteed to arrive ahead of every event the pipes
          // forward.
          this.forwardSessionEvent(
            handle.id,
            spawnAccountId,
            { kind: 'status', state: 'starting' },
            origin,
            spawnSlot.slot,
          );
        },
      });
    } catch (err) {
      // The session is running and on the phone; the manager's next state-changing write
      // retries the registry, so this is only worth a log line.
      if (attached) {
        this.logger.warn({ err, requestId }, 'spawned session failed its first registry write');
        return;
      }
      this.logger.error({ err, requestId }, 'session.spawn failed to start');
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'spawn_failed',
          message:
            'session.spawn: the session could not be started ' +
            `(${err instanceof Error ? err.message : String(err)})`,
          relatesTo: msg.id,
        },
      });
    }
  }

  /**
   * The slot an operator's switch to `account` (or a spawn naming it) goes to: for an unknown
   * account, the global slot; for a shared one, the folder slot it is live in (inherited, or in a
   * folder that excludes the global account), else the global slot — the global slot cannot take
   * an account live in a folder slot, and switching it where it is live is what resumes that
   * folder's sessions parked on a usage limit; for a reserved one, the slot of the rule including
   * it — when several rules include it, the one it is live in, or `undefined` when it is live in
   * none of them (there is then no single answer, and the caller must not guess one).
   */
  private async switchSlotFor(account: AccountView | undefined): Promise<SlotId | undefined> {
    if (account === undefined) return 'global';
    // A parallel session's slot is never a switch or spawn target: its rules are left out of both
    // the account's rules and the live scan. (A switch of the account it holds is then refused by
    // the engine, with its own words.)
    const leaseSlots = new Set(
      ((await this.switchEngine.listRules?.()) ?? [])
        .filter(isLeaseRule)
        .map((r) => ruleSlotId(r.id)),
    );
    const ruleIds = (account.ruleIds ?? []).filter((id) => !leaseSlots.has(ruleSlotId(id)));
    if (ruleIds.length === 1) return ruleSlotId(ruleIds[0]!);
    const live = this.switchEngine.liveSlots
      ? await this.switchEngine.liveSlots()
      : new Map<SlotId, string | null>();
    if (ruleIds.length === 0) {
      const inFolder = [...live].find(
        ([slot, id]) => slot !== 'global' && !leaseSlots.has(slot) && id === account.id,
      );
      return inFolder?.[0] ?? 'global';
    }
    return ruleIds.map((id) => ruleSlotId(id)).find((slot) => live.get(slot) === account.id);
  }

  /**
   * Resolve which slot a managed spawn runs in, honoring §8's decision tree:
   *  - an explicit RESERVED account → the slot of the rule including it (see {@link switchSlotFor};
   *    the slot is ensured live first, and the session binds to the rule's profile dir);
   *  - an explicit SHARED account → the global slot, but only when it is the account live in the
   *    global slot (a session cannot switch the global slot out from under others) — otherwise
   *    refused;
   *  - no account but a working directory with a folder rule → that rule's slot, spawned on whatever
   *    account the slot holds (an included one, or an inherited one while they are all out) — where
   *    the rule follows the precedence rule: a spawn that resumes a NAMED session whose alias has a
   *    rule in the folder the session was recorded in goes to that alias rule, ahead of the folder's;
   *  - anything else → the global slot, inheriting the global live login (the historical model).
   * Returns the account to attribute/spawn, the config dir to bind (a rule profile, or undefined
   * for the shared config dir), and the slot to record.
   */
  private async resolveSpawnSlot(
    cwd: string | undefined,
    accountId: string | undefined,
    resumeRef?: string,
  ): Promise<{ slot: SlotId; accountId: string | undefined; configDir: string | undefined }> {
    const engine = this.switchEngine;
    // Folder support absent (older engine / lifecycle fake): the historical global behavior.
    if (engine.configDirForAccount === undefined || engine.listAllAccounts === undefined) {
      return { slot: 'global', accountId, configDir: undefined };
    }

    if (accountId !== undefined) {
      // An account a parallel session holds runs in that terminal only: nothing is spawned on it.
      const lease = await engine.leaseOf?.(accountId);
      if (lease !== undefined) throw new SpawnBindingError(leasedSpawnRefusal(lease.label));
      const acct = (await engine.listAllAccounts()).find((a) => a.id === accountId);
      if (acct?.ruleIds !== undefined && acct.ruleIds.length > 0) {
        // Reserved account: make its rule's slot live before the spawn reads the profile's
        // credentials. A failure to place the session in that slot (no single slot, ensure-live
        // threw, or no config dir resolves) is a REFUSAL, not a resolution fault: a reserved account
        // must never fall back to the global slot, or the session would silently run under the
        // global account. Rethrow as SpawnBindingError so the handler answers the phone instead of
        // spawning on global.
        try {
          const slot = await this.switchSlotFor(acct);
          const ruleId = slot === undefined ? undefined : ruleIdOfSlot(slot);
          if (slot === undefined || ruleId === undefined) {
            throw new SpawnBindingError(
              `account "${acct.label}" is included by several folders and live in none of them; ` +
                'start the session in one of its folders',
            );
          }
          if (engine.ensureRuleLive) await engine.ensureRuleLive(ruleId);
          const configDir =
            engine.configDirForSlot?.(slot) ?? (await engine.configDirForAccount(accountId));
          if (configDir === undefined) {
            throw new SpawnBindingError(
              `account "${acct.label}" belongs to a folder but its profile could not be ` +
                `prepared; re-login it (cctl accounts relogin ${acct.label})`,
            );
          }
          return { slot, accountId, configDir };
        } catch (err) {
          if (err instanceof SpawnBindingError) throw err;
          throw new SpawnBindingError(
            `account "${acct.label}" belongs to a folder but its slot could not be made live ` +
              `(${err instanceof Error ? err.message : String(err)}); see its folders with ` +
              'cctl folders',
          );
        }
      }
      // Shared (or unknown) account. A KNOWN shared account runs where it is already live: the
      // global slot, or the slot of the rule this session runs under when it is live there (as the
      // rule's fallback, or under a rule that excludes the global account). That rule is the one
      // the guard will require — the precedence rule, so a resumed named session's alias rule
      // outranks the folder's. A spawn never switches a slot out from under the sessions on it, so
      // anywhere else it is refused. An unknown id keeps the legacy attribution-tag behavior.
      const globalLive = await engine.getActiveId('global');
      if (acct !== undefined && accountId !== globalLive) {
        const match =
          cwd !== undefined
            ? await this.resolveSessionRuleFor(cwd, this.spawnResumeAnchorOrNone(resumeRef))
            : null;
        if (match !== null) {
          const slot = ruleSlotId(match.ruleId);
          if ((await engine.getActiveId(slot)) === accountId) {
            const configDir =
              engine.configDirForSlot?.(slot) ?? (await engine.configDirForAccount(accountId));
            if (configDir !== undefined) return { slot, accountId, configDir };
          }
        }
        throw new SpawnBindingError(
          `account "${acct.label}" is a shared account live neither in the global slot nor in ` +
            `the slot of this session's rule; switch to it first (cctl switch ${acct.label}) ` +
            'or start the session without naming an account',
        );
      }
      return { slot: 'global', accountId, configDir: undefined };
    }

    // No explicit account: resolve the working directory's folder rule (and a resumed session's
    // alias rule).
    if (cwd !== undefined && engine.resolveFolderRule) {
      const match = await this.resolveSessionRuleFor(cwd, this.spawnResumeAnchorOrNone(resumeRef));
      if (match !== null) {
        // Once the cwd is known to have a rule, the session MUST run in that rule's slot. Any
        // failure to place it there is a REFUSAL, never a fall-through to the global slot: a session
        // in a ruled folder that ran under the global account would spend the wrong quota and defeat
        // the rule. Every failure path below raises SpawnBindingError so the handler answers the
        // phone with a clear message instead of spawning on global.
        const slot = ruleSlotId(match.ruleId);
        try {
          const live = engine.ensureRuleLive
            ? await engine.ensureRuleLive(match.ruleId)
            : undefined;
          const account = live?.liveAccount ?? (await engine.getActiveId(slot));
          const configDir =
            account === null || account === undefined
              ? undefined
              : (engine.configDirForSlot?.(slot) ?? (await engine.configDirForAccount(account)));
          if (account === null || account === undefined || configDir === undefined) {
            throw new SpawnBindingError(
              'the folder of this session has no working account (every account in its pool is ' +
                'quarantined or live in another slot); see its pool with cctl folders',
            );
          }
          return { slot, accountId: account, configDir };
        } catch (err) {
          if (err instanceof SpawnBindingError) throw err;
          throw new SpawnBindingError(
            `the folder of this session could not be made live ` +
              `(${err instanceof Error ? err.message : String(err)}); see its pool with cctl folders`,
          );
        }
      }
    }
    return { slot: 'global', accountId: undefined, configDir: undefined };
  }

  /** The resume anchor of a spawn's `resumeRef` for routing, or undefined when it has none or it
   *  cannot be resumed: the spawn path reports an unresumable ref itself. */
  private spawnResumeAnchorOrNone(resumeRef: string | undefined): string | undefined {
    try {
      return this.resolveSpawnResumeAnchor(resumeRef);
    } catch {
      return undefined;
    }
  }

  /**
   * The rule a Claude Code session in `cwd` runs under. A session with a CUSTOM title is judged by
   * the precedence rule — the alias rule of that title for the folder the session was RECORDED in
   * outranks the folder rule of `cwd` — so a resumed spawn, or a moved background session, lands on
   * the slot the guard will require of it (a session reports its title on every prompt, and the guard
   * keys the alias on the same recorded folder). Otherwise, and whenever the title cannot be learned
   * (no catalog seam, no session id, an unknown session, a read failure), the folder rule decides;
   * the guard still judges the real title.
   */
  private async resolveSessionRuleFor(
    cwd: string,
    sessionId: string | undefined,
  ): Promise<{ ruleId: string; folder: string } | null> {
    const engine = this.switchEngine;
    if (
      sessionId !== undefined &&
      this.sessionIdentityOf !== undefined &&
      engine.resolveSessionRule !== undefined &&
      // No transcript is read while no rule holds a session alias: no title could change the answer.
      (await this.loadRules()).some((r) => (r.aliases?.length ?? 0) > 0)
    ) {
      const identity = await this.sessionIdentityOf(sessionId).catch(() => null);
      const title = identity?.unreadable === true ? null : (identity?.customTitle ?? null);
      if (identity !== null && title !== null && title.trim() !== '') {
        // The recorded folder as every other reader decides it: the trusted one, else `cwd` when
        // the transcript's project directory can stand for it, else none (null: no alias rule
        // applies).
        const recorded = recordedFolderFor(
          { folder: identity.folder, dirName: identity.dirName ?? '' },
          { spelled: cwd, canonical: cwd },
          (f) => f,
        );
        return engine.resolveSessionRule(cwd, title, recorded);
      }
    }
    return engine.resolveFolderRule ? engine.resolveFolderRule(cwd) : null;
  }

  /**
   * Translate a spawn's `resumeSessionId` into the Agent SDK resume anchor it needs.
   * The bot (and any remote caller) only ever learns the daemon-minted WIRE sessionId, but
   * the SDK resumes by its own conversation id — the `resumeId` captured at session_init and
   * persisted on the record. Passing the wire id straight through (the old behaviour) could
   * never resume a bot-known session. A ref matching no managed record is passed through
   * unchanged: a host-side caller may legitimately hold a raw SDK id. A known record that
   * never reached session_init has nothing to resume from — refused loudly, not spawned
   * fresh with the context silently dropped.
   */
  private resolveSpawnResumeAnchor(ref: string | undefined): string | undefined {
    if (ref === undefined) return undefined;
    const record = this.sessionManager.list().find((r) => r.id === ref && r.kind === 'managed');
    if (!record) return ref;
    if (record.resumeId === undefined || record.resumeId === null || record.resumeId === '') {
      throw new Error(
        `session '${ref}' cannot be resumed: it never reached session_init (no resume anchor)`,
      );
    }
    return record.resumeId;
  }

  /**
   * Phone-initiated stop: interrupt → grace window → hard stop. `escalateStop` owns the
   * ladder (tested in session-runtime); this handler owns idempotency and routing. There is
   * deliberately NO stop.result envelope — the acknowledgment rides on the `session.status`
   * transitions the stopped handle's own event stream already forwards (running →
   * done/failed), so the phone's source of truth for "it stopped" is the same as for every
   * other state change.
   */
  private async handleSessionStop(msg: MessageOf<'session.stop'>): Promise<void> {
    const { sessionId, idempotencyKey } = msg.payload;

    // Duplicate-CHECK first, before any await: a double-tapped Stop (same key, re-sent or replayed)
    // must not run the ladder twice — a second interrupt() landing inside the first stop's grace
    // window would turn a graceful wind-down into a harder stop than asked for.
    if (this.seenStopKeys.has(idempotencyKey)) {
      this.logger.info({ sessionId, idempotencyKey }, 'duplicate session.stop ignored');
      return;
    }

    const handle = this.sessionManager.get(sessionId);
    if (!handle) {
      // Unknown/inactive session: tell the phone explicitly (`relatesTo` = the stop frame's
      // own envelope id, the protocol's correlation anchor) rather than leaving the Stop
      // button waiting on a session.status ack that will never come — and never crash.
      // Deliberately do NOT rememberStopKey here: burning the key on a stop that merely RACED a
      // not-yet-live session (e.g. during the startup resume window) would make the card's stable
      // per-(user,action,session) key un-stoppable forever once the session comes live. Sibling CLI
      // handlers likewise only remember keys on success.
      this.logger.warn({ sessionId }, 'session.stop for unknown/inactive session');
      this.sendEnvelope({
        type: 'error',
        payload: {
          code: 'unknown_session',
          message: `session.stop: no live session '${sessionId}' in this daemon`,
          relatesTo: msg.id,
        },
      });
      return;
    }

    // Remember the key now that a live handle exists — still BEFORE the first await. `get()` is
    // synchronous, so nothing has yielded since the duplicate-CHECK above; the "suppress before the
    // first await" invariant that protects the grace window from a double-tap is preserved.
    this.rememberStopKey(idempotencyKey);
    // Text queued for a session being stopped must not start a turn: the stop's own interrupt can
    // settle it idle, and delivering there would hand the grace window to work the operator is
    // ending.
    this.dropManagedInjects(sessionId);

    const result = await escalateStop(handle, {
      ...(this.stopGraceMs !== undefined ? { graceMs: this.stopGraceMs } : {}),
    });
    // The rung is the honest answer to "did it die cleanly?" — logged for the record; the
    // phone reads the outcome off the forwarded session.status transition.
    this.logger.info(
      { sessionId, rung: result.rung, state: result.state },
      'session.stop escalation finished',
    );
  }

  /** Remember a session.stop idempotencyKey. Kept as a named method (not an inline
   *  {@link rememberBounded} call) because handleSessionStop's key-burning rules reference it. */
  private rememberStopKey(key: string): void {
    rememberBounded(this.seenStopKeys, key, MAX_SEEN_STOP_KEYS);
  }

  /**
   * Phone-initiated prune of dormant session records. The registry primitive
   * (`sessionManager.prune`) owns what "dormant" means — terminal records, plus non-terminal
   * leftovers with no live handle in this process (their owner is gone) — so a session with
   * live work is structurally untouchable; this handler owns idempotency and the result
   * reply. Unlike stop there IS a dedicated result envelope: pruned records disappear rather
   * than transition, so no session.status ack ever comes, and the phone needs the exact
   * pruned ids to clear its own cached session list — plus the registry's remaining ids, so
   * it can also drop cached ghosts this daemon holds no record of at all.
   */
  private async handleSessionPrune(msg: MessageOf<'session.prune'>): Promise<void> {
    const { requestId, idempotencyKey } = msg.payload;
    if (this.seenPruneKeys.has(idempotencyKey)) {
      this.logger.info({ requestId, idempotencyKey }, 'duplicate session.prune ignored');
      return;
    }
    // Burn the key before the first await. Unlike stop there is no not-yet-live race to
    // protect the key from: a prune always applies to whatever is dormant right now, and a
    // failed prune should NOT be silently retried by a replayed frame — the phone got an
    // explicit ok:false result to act on.
    rememberBounded(this.seenPruneKeys, idempotencyKey, MAX_SEEN_STOP_KEYS);

    if (this.sessionManager.prune === undefined) {
      this.sendEnvelope({
        type: 'session.prune.result',
        payload: {
          requestId,
          ok: false,
          prunedSessionIds: [],
          error: 'this daemon cannot prune session records',
        },
      });
      return;
    }
    try {
      const pruned = await this.sessionManager.prune();
      // Drop the display-only Store mirror rows too: the registry record is gone, so a
      // leftover mirror row would show the pruned session in `cctl session status` forever.
      // Best-effort per row — the mirror is observability, never authoritative.
      for (const record of pruned) {
        try {
          this.store.deleteSession(record.id);
        } catch (err) {
          this.logger.warn(
            { err, sessionId: record.id },
            'failed to drop a pruned session from the display mirror',
          );
        }
      }
      this.logger.info({ sessionIds: pruned.map((r) => r.id) }, 'pruned dormant session records');
      this.sendEnvelope({
        type: 'session.prune.result',
        payload: {
          requestId,
          ok: true,
          prunedSessionIds: pruned.map((r) => r.id),
          // The full post-prune registry view, so the bot can also clear cached rows for
          // sessions this daemon holds NO record of (lost rather than pruned) — without it
          // those ghosts would outlive every prune. Computed after the prune, so it can
          // only over-include (a session spawned mid-prune), never name a pruned id.
          remainingSessionIds: this.sessionManager.list().map((r) => r.id),
        },
      });
    } catch (err) {
      this.logger.error({ err }, 'session prune failed');
      this.sendEnvelope({
        type: 'session.prune.result',
        payload: {
          requestId,
          ok: false,
          prunedSessionIds: [],
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  // ---- managed-session plumbing (spawn + resume share all of it) ----

  /**
   * Stamp session records a previous daemon run left behind as 'orphaned' — bookkeeping
   * only, no re-attach. Resuming an SDK session always starts a real turn, so re-attach is
   * strictly on demand: the operator's next prompt.inject to an orphan resumes it with that
   * text as the turn (see {@link handlePromptInject}). Orphans stay visible in `list()`,
   * never silently dropped.
   *
   * PERSISTENCE DECISION: session records live in session-runtime's `sessions.json` (atomic
   * temp+rename with a serialized write queue) and ONLY there — the Store's `sessions` table
   * stays deliberately unwired. Mirroring every state change into sqlite would create a
   * second source of truth that recover()/resumeOrphan never read, and a crash between the
   * two writes guarantees eventual divergence; nothing reads the table today. If the planned
   * `cctl session status` wants sqlite access, the mirror must land in the same commit as its
   * reader (see the matching note in store.ts).
   */
  private async reconcileOrphanedSessions(): Promise<void> {
    const orphaned = await this.sessionManager.recover();
    if (orphaned.length > 0) {
      this.logger.info(
        { sessionIds: orphaned.map((r) => r.id) },
        'found orphaned sessions from a previous run; each re-attaches on its next operator prompt',
      );
    }
    // A session that was PARKED on a usage limit was promised something the others were not:
    // "it resumes after a switch to an account with usage left". The process holding it is gone,
    // so no switch can resume it any more and nothing else would ever say so — the phone would
    // just stop hearing from a session it was told was waiting. Recovery makes it re-attachable
    // (an orphan), and this is the card that tells the operator it is on them now.
    for (const record of orphaned.filter((r) => r.parkedOnUsageLimit === true)) {
      this.sendEnvelope({
        type: 'hook.notification',
        payload: {
          event: 'notification',
          sessionId: record.id,
          title: 'A parked session did not survive the restart',
          body:
            `Session ${record.id} was parked on a usage limit when the daemon stopped, so the ` +
            `switch that would have resumed it never reached it. Send it a message to pick it ` +
            `up where it stopped.`,
          level: 'warn',
          notificationType: 'usage_stall_lost',
        },
      });
    }
  }

  /**
   * Subscribe the two channels every managed session must forward, identically for fresh
   * spawns and crash-resumed sessions: display events → session.status/session.output
   * envelopes, and STRUCTURED permission requests → the pending-permission pipeline. Also
   * sweeps the session's permission routes on terminal status — which is what keeps
   * `managedPermissionRoutes` bounded (a session's requests never outlive the session).
   * Returns the event listener so a caller can replay a state the handle reached before it was
   * subscribed through the same path, terminal cleanup included.
   */
  private attachSessionPipes(
    handle: SessionHandle,
    accountId: string | undefined,
    spawnOrigin?: SpawnOrigin,
  ): (event: SessionEvent) => void {
    // The account is looked up per event rather than closed over, because it can change under a
    // live session (see {@link sessionAccounts}). This is where it is seeded: a spawn's payload
    // or a re-attached record's account is the truth until a switch says otherwise.
    if (accountId !== undefined) this.sessionAccounts.set(handle.id, accountId);
    const onEvent = (event: SessionEvent): void => {
      const runningAs = this.sessionAccounts.get(handle.id) ?? accountId;
      // Captured before any terminal delete so the terminal frame still carries the slot.
      const slot = this.sessionSlots.get(handle.id) ?? 'global';
      if (event.kind === 'status' && (event.state === 'done' || event.state === 'failed')) {
        this.sweepManagedPermissionRoutes(handle.id);
        this.sweepManagedQuestionRoutes(handle.id);
        // Read above, dropped here: the terminal frame still names the account and slot the session
        // was actually running under when it ended.
        this.sessionAccounts.delete(handle.id);
        this.sessionSlots.delete(handle.id);
      }
      this.forwardSessionEvent(handle.id, runningAs, event, spawnOrigin, slot);
    };
    handle.onEvent(onEvent);
    // Optional on SessionHandle (observed terminals have no structured permission seam);
    // managed handles always implement it.
    handle.onPermissionRequest?.((req) => {
      this.handleManagedPermissionRequest(handle.id, req);
    });
    // The question seam, symmetric with the permission one — structured AskUserQuestion requests
    // from a managed session's SDK gate.
    handle.onQuestionRequest?.((req) => {
      this.handleManagedQuestionRequest(handle.id, req);
    });
    return onEvent;
  }

  /**
   * An SDK-originated permission request: the managed session's `canUseTool` has PARKED a
   * tool awaiting a human decision. Bookkeeping mirrors the hook-originated path (a
   * `pending_permissions` row + a `permission.request` envelope) so the phone sees ONE kind of
   * permission card regardless of origin — but the request is ALSO registered in
   * `managedPermissionRoutes`, because resolution travels a different leg: back into the
   * in-process SessionHandle that owns the blocked promise, not the hook receiver's
   * DB-guarded resolve.
   *
   * No `expiresAt` on the envelope: unlike hook prompts (15-min TTL), an SDK-parked prompt
   * deliberately has NO deadline (never auto-allow/deny on timeout) — it
   * stays pending until a human answers or the turn/session ends, at which point the runtime
   * denies it fail-closed.
   */
  private handleManagedPermissionRequest(sessionId: string, req: PermissionRequest): void {
    // The SDK can re-deliver a control_request for a still-pending id (see the runtime's
    // permissionGate.register) — a repeat must not re-insert the row or push a second card.
    if (this.managedPermissionRoutes.has(req.requestId)) return;
    this.managedPermissionRoutes.set(req.requestId, sessionId);
    // Same duplicate-guard against the DB: protects the PRIMARY KEY insert from an id that
    // (however improbably) collides with a hook-originated row.
    if (this.store.getPendingPermission(req.requestId) === undefined) {
      this.store.insertPendingPermission({
        requestId: req.requestId,
        sessionId,
        tool: req.tool,
        summary: req.summary,
        createdAtMs: this.clock(),
        // Marks the row as SDK-owned so the hook receiver's resolve path refuses it: only
        // THIS process's in-memory gate can actually apply a decision to a parked tool, and
        // a resolver in any other process flipping the shared row would record an allow/deny
        // nothing ever applied.
        origin: 'managed',
      });
    }
    this.sendEnvelope({
      type: 'permission.request',
      payload: {
        requestId: req.requestId,
        sessionId,
        tool: req.tool,
        summary: req.summary,
        ...(req.permissionMode !== undefined ? { permissionMode: req.permissionMode } : {}),
      },
    });
    // Deliberately NO companion hook.notification, the same as the hook path: the card is the
    // message, and a managed session's own event stream already carries the "Permission
    // required: …" milestone outside quiet mode.
  }

  /** Drop every permission route owned by `sessionId` once it ends, mirroring the runtime's
   *  fail-closed teardown onto the audit rows: the session's gate has already DENIED any
   *  still-pending request when it went terminal, so the row must not linger 'pending'. That
   *  also makes a LATE phone response harmless — with the route gone it falls through to the
   *  hook receiver's resolve, whose already-resolved DB guard rejects it instead of recording
   *  a decision nothing ever applied. (The WHERE-guarded update leaves rows a human actually
   *  answered untouched.) */
  private sweepManagedPermissionRoutes(sessionId: string): void {
    for (const [requestId, owner] of this.managedPermissionRoutes) {
      if (owner !== sessionId) continue;
      this.managedPermissionRoutes.delete(requestId);
      this.store.resolvePendingPermission(requestId, 'deny');
    }
  }

  /**
   * An SDK-originated AskUserQuestion request: the managed session's `canUseTool` has PARKED the
   * tool awaiting the human's answers. The exact mirror of {@link handleManagedPermissionRequest}
   * — a `pending_questions` row + a `question.request` envelope so the phone sees one kind of
   * question card regardless of origin — but registered in {@link managedQuestionRoutes} because
   * resolution travels back into the in-process SessionHandle, not the hook receiver's DB resolve.
   *
   * No `expiresAt`: an SDK-parked question deliberately has NO deadline (never auto-answer on
   * timeout); it stays pending until a human answers or the turn/session ends, at which point the
   * runtime denies it fail-closed. No companion `hook.notification` either: the managed session's
   * own event stream already surfaces the "Question: …" milestone.
   */
  private handleManagedQuestionRequest(sessionId: string, req: QuestionRequest): void {
    // The SDK can re-deliver a control_request for a still-pending id — a repeat must not
    // re-insert the row or push a second card.
    if (this.managedQuestionRoutes.has(req.requestId)) return;
    this.managedQuestionRoutes.set(req.requestId, sessionId);
    if (this.store.getPendingQuestion(req.requestId) === undefined) {
      this.store.insertPendingQuestion({
        requestId: req.requestId,
        sessionId,
        createdAtMs: this.clock(),
        // SDK-owned so the hook receiver's resolve path refuses it — only THIS process's gate can
        // answer a parked question.
        origin: 'managed',
      });
    }
    this.sendEnvelope({
      type: 'question.request',
      payload: {
        requestId: req.requestId,
        sessionId,
        questions: req.questions,
        ...(req.permissionMode !== undefined ? { permissionMode: req.permissionMode } : {}),
      },
    });
  }

  /** Drop every question route owned by `sessionId` once it ends — the mirror of
   *  {@link sweepManagedPermissionRoutes}. The session's gate has already denied any still-pending
   *  question when it went terminal, so the row must not linger unresolved, and a LATE phone
   *  answer becomes harmless: with the route gone it falls through to the hook receiver's resolve,
   *  whose already-resolved DB guard rejects it. */
  private sweepManagedQuestionRoutes(sessionId: string): void {
    for (const [requestId, owner] of this.managedQuestionRoutes) {
      if (owner !== sessionId) continue;
      this.managedQuestionRoutes.delete(requestId);
      this.store.resolvePendingQuestion(requestId, this.clock());
    }
  }

  /** Translate a session backend's own event vocabulary into wire envelopes for the phone. */
  private forwardSessionEvent(
    sessionId: string,
    accountId: string | undefined,
    event: SessionEvent,
    spawnOrigin?: SpawnOrigin,
    slot?: SlotId,
  ): void {
    // The session's slot rides its status frames so the phone can show which folder-bound account
    // (or the global one) a session runs on. Passed explicitly where a terminal frame has already
    // dropped the map entry; otherwise looked up, defaulting to global for an unmapped session.
    const sessionSlot = slot ?? this.sessionSlots.get(sessionId) ?? 'global';
    if (event.kind === 'status') {
      // Mirror the transition into the display-only Store table BEFORE shipping the envelope,
      // so `cctl session status` reflects the same state the phone just saw. Failure to mirror
      // must never block the live envelope — see mirrorManagedSession.
      this.mirrorManagedSession(sessionId, accountId, event.state);
      // A held error line is the reason a quiet-mode turn failed: posted just ahead of the failed
      // status, as that turn's one outcome line. Any other transition means the turn ended some
      // other way, so the held line was only prose and is dropped. Not gated on quiet mode being
      // on NOW: a line is only ever held while it was, so quiet mode turned off mid-turn must not
      // lose the one reason the phone never saw.
      const heldError = this.quietHeldErrors.get(sessionId);
      this.quietHeldErrors.delete(sessionId);
      if (event.state === 'failed' && heldError !== undefined) {
        this.sendSessionOutput(sessionId, 'error', heldError);
      }
      this.sendEnvelope({
        type: 'session.status',
        payload: {
          sessionId,
          state: event.state,
          ...(accountId !== undefined ? { accountId } : {}),
          slot: sessionSlot,
          ...(spawnOrigin !== undefined ? { spawnRequestId: spawnOrigin.requestId } : {}),
          ...(spawnOrigin?.resumedFrom !== undefined
            ? { resumedFrom: spawnOrigin.resumedFrom }
            : {}),
          quiet: this.quietSessionFrames(),
        },
      });
      // The turn boundary queued injects have been waiting for. Terminal states instead end the
      // wait: nothing will deliver, so the queue is dropped rather than left to look pending.
      // Only after this status has gone out: delivering can start the next turn from inside this
      // call, and its `running` must reach the phone after the `waiting_input` that preceded it.
      if (event.state === 'waiting_input') this.drainManagedInjects(sessionId);
      else if (event.state === 'done' || event.state === 'failed')
        this.dropManagedInjects(sessionId);
      return;
    }

    const kind = event.kind === 'output' ? 'stdout' : event.kind;
    // Quiet mode sends one message per turn: the turn's summary, which carries Claude's final reply
    // (or why the turn failed). Prose, tool and milestone lines (retry, park and resume notes
    // included) stay off the phone; an error line is held as the possible failure reason (see
    // quietHeldErrors). Skipped lines take no seq, so the bot sees no gap where there is no loss.
    if (this.quietSessionFrames() && kind !== 'summary') {
      if (kind === 'error') this.quietHeldErrors.set(sessionId, event.text);
      return;
    }
    // A summary or an error line that reaches the phone is the turn's reason already, so a line
    // held before quiet mode went off must not follow it at the failed transition.
    if (kind === 'summary' || kind === 'error') this.quietHeldErrors.delete(sessionId);
    this.sendSessionOutput(sessionId, kind, event.text);
  }

  /** Ship one `session.output` chunk under the session's next seq. */
  private sendSessionOutput(
    sessionId: string,
    kind: PayloadOf<'session.output'>['kind'],
    text: string,
  ): void {
    const seq = this.outputSeq.get(sessionId) ?? 0;
    this.outputSeq.set(sessionId, seq + 1);
    this.sendEnvelope({
      type: 'session.output',
      // `epoch` is this run's token so the bot can tell a restart-induced seq reset (which
      // re-numbers from 0) apart from real output loss — see {@link outputEpoch}. `quiet` is the
      // mode this line was filtered under, which the bot plans it by even when it arrives later.
      payload: {
        sessionId,
        seq,
        kind,
        text,
        truncated: false,
        epoch: this.outputEpoch,
        quiet: this.quietSessionFrames(),
      },
    });
  }

  // ---- cctl session CLI commands (interactive-session registry) ----
  //
  // These back the `cctl session register|label|watch` loopback endpoints (hookReceiver). They
  // manage a DISPLAY-ONLY registry of interactive Claude Code sessions the user opted into
  // tracking, mirrored into the Store `sessions` table (kind='interactive') so `cctl session
  // status` reads them offline. This is purely additive observability: it never touches the
  // hook stream, the managed-session pipeline, or recovery (store.ts). SEMANTICS:
  //   - register:   opt a session into tracking; default `watch: true` (registering implies you
  //     want it on the phone). Idempotent; a no-change re-register answers 'already_registered'
  //     and keeps any prior label/watch choice.
  //   - label:      name a REGISTERED session (404 if not registered — register is the gateway).
  //   - watch:      set the per-session streaming opt-in on a REGISTERED session (404 otherwise).
  //   - unregister: drop a REGISTERED session from tracking (404 otherwise) — the undo for
  //     register, including registrations made with a mistyped id.
  // label/watch/unregister (and prompt.inject) accept EITHER the real session id or a registered
  // label as their ref — see resolveInteractiveRef. A label matching more than one session is
  // 409 'ambiguous_label', never a guess. register never resolves labels: its sessionId is what
  // CREATES the row, so it must be the real Claude session id.
  // The watch flag is RECORDED as the control surface; enforcing it (filtering the unconditional
  // hook stream) is deferred so it cannot regress live cards — see watchSession.

  /** Bind this daemon's registry methods as the receiver's CLI handlers. `register` is async
   *  (it reads the switch engine for attribution); `label`/`watch` are synchronous and wrapped
   *  in a resolved promise to satisfy the uniformly-async handler contract. */
  private cliHandlers(): HookReceiverCliHandlers {
    return {
      registerSession: (input) => this.registerSession(input),
      labelSession: (input) => Promise.resolve(this.labelSession(input)),
      watchSession: (input) => Promise.resolve(this.watchSession(input)),
      unregisterSession: (input) => Promise.resolve(this.unregisterSession(input)),
    };
  }

  /** Bind this daemon's channel bookkeeping as the receiver's channel handlers. */
  private channelHandlers(): HookReceiverChannelHandlers {
    return {
      attach: (input) => {
        const result = this.channels.attach(input);
        if (result.ok) {
          // The session has a live channel again, so anything of its own that has been waiting
          // for a turn boundary can take the faster path instead — including prompts a previous
          // channel handed back, and prompts this daemon restored from a previous run.
          this.promoteSteeringToChannel(input.sessionId);
          return { ok: true, attachId: result.attachment.attachId };
        }
        // A shutdown refusal is retryable and a duplicate server is not, so the client can back
        // off in one case and exit in the other instead of guessing from prose.
        return result.reason === 'closing'
          ? { ok: false, error: 'daemon is shutting down', retryable: true }
          : {
              ok: false,
              error: `a channel server is already attached to session '${input.sessionId}'`,
            };
      },
      take: (attachId, source) => this.channels.take(attachId, source),
      ack: (attachId, injectId, state) => {
        // Read the attachment BEFORE the ack, so a confirmation still names its session even for
        // an item the registry no longer holds.
        const sessionId = this.channels.get(attachId)?.sessionId;
        const result = this.channels.ack(attachId, injectId, state);
        if (state === 'sent') {
          // Acted on whatever the registry says, because a `sent` ack is proof of delivery even
          // when it arrives after the item was handed back — which is precisely the case that
          // otherwise delivers the operator's instruction twice.
          this.markInjectDelivered(sessionId, injectId);
        }
        if (result.requeued) {
          this.logger.warn(
            { attachId, injectId },
            'channel: server could not write an injection; requeued',
          );
        }
        return result.ok;
      },
      reply: (attachId, text) => {
        const attachment = this.channels.get(attachId);
        if (attachment === undefined) return false;
        // The model's answer to whoever sent the prompt. It rides the same notification card
        // path as every other session output, so it lands in that session's own Discord thread
        // without the model ever needing to know a channel id.
        this.sendEnvelope({
          type: 'hook.notification',
          payload: {
            event: 'notification',
            sessionId: attachment.sessionId,
            title: attachment.name ?? 'Session reply',
            body: text,
            level: 'info',
            notificationType: 'channel_reply',
          },
        });
        return true;
      },
      detach: (attachId) => {
        const attachment = this.channels.get(attachId);
        const recovered = this.channels.detach(attachId);
        if (attachment !== undefined) {
          this.logger.info({ sessionId: attachment.sessionId }, 'channel: server detached');
          this.recoverChannelInjections(attachment.sessionId, recovered);
        }
      },
    };
  }

  /**
   * Map a session's launch-time `CLAUDE_CONFIG_DIR` (as forwarded on the hook POST) to the slot it
   * runs in. A folder-bound config dir names its group's slot; an absent/main/unrecognized dir — and
   * an engine without folder support — is the global slot. A read fault never propagates: attribution
   * is observability and must not block registration, so a failure degrades to global.
   */
  private async slotForSessionConfigDir(configDir: string | null | undefined): Promise<SlotId> {
    if (this.switchEngine.slotForConfigDir === undefined) return 'global';
    return this.switchEngine.slotForConfigDir(configDir).catch((): SlotId => 'global');
  }

  /** Opt an interactive session into daemon tracking. Async because it reads the switch engine
   *  for the attribution tag. Idempotent on `idempotencyKey` AND value-idempotent (a re-register
   *  preserves the prior label/watch). */
  private async registerSession(input: SessionRegisterInput): Promise<SessionCommandResult> {
    if (this.seenSessionCmdKeys.has(input.idempotencyKey)) {
      const current = this.readInteractiveSession(input.sessionId);
      return {
        ok: true,
        status: 'already_handled',
        session: current ? interactiveView(current) : minimalInteractiveView(input.sessionId),
      };
    }
    const existing = this.readInteractiveSession(input.sessionId);
    // A repeated register that would change nothing gets its own status (not a fresh
    // "Registered" that reads as if something happened): the keys differ across deliberate
    // invocations, so key-idempotency can't catch this — it is VALUE-level feedback. No
    // write either, so updatedAtMs honestly reflects the last real change. A re-register
    // that supplies a NEW label falls through: that is a genuine update.
    if (existing !== undefined && (input.label === undefined || input.label === existing.label)) {
      return { ok: true, status: 'already_registered', session: interactiveView(existing) };
    }
    const now = this.clock();
    // The session's SLOT, from its launch-time config dir: a session started in a folder-bound
    // profile is attributed to that slot's live member, not the global account. A read failure or an
    // engine without folder support falls back to the global slot — attribution is observability and
    // must never block registration.
    const slot = await this.slotForSessionConfigDir(input.configDir);
    // Best-effort attribution: tag with the account live in the session's slot, preferring a prior
    // registration's account. Never let a switch-engine read failure block registration.
    const activeId =
      existing?.accountId ??
      (await this.switchEngine.getActiveId(slot).catch(() => null)) ??
      undefined;
    const label = input.label ?? existing?.label;
    const tracked: TrackedInteractiveSession = {
      id: input.sessionId,
      kind: INTERACTIVE_SESSION_KIND,
      state: 'active',
      // Registering implies streaming; but never downgrade a prior explicit `watch: false`.
      watch: existing?.watch ?? true,
      registeredAtMs: existing?.registeredAtMs ?? now,
      updatedAtMs: now,
      ...(label !== undefined ? { label } : {}),
      ...(activeId !== undefined ? { accountId: activeId } : {}),
      ...(existing?.slot !== undefined
        ? { slot: existing.slot }
        : slot !== 'global'
          ? { slot }
          : {}),
    };
    this.writeInteractiveSession(tracked);
    this.rememberSessionCmdKey(input.idempotencyKey);
    return { ok: true, status: 'applied', session: interactiveView(tracked) };
  }

  /**
   * Resolve a label/watch/unregister ref (also used for prompt.inject's sessionId) against the
   * interactive registry. An exact id match wins outright — a label can never shadow a real id,
   * so this checks {@link readInteractiveSession} FIRST and only falls back to a label scan when
   * that misses. The scan is case-sensitive exact match against every interactive row (corrupt
   * rows are skipped, never fatal — same tolerance as readInteractiveSession). Zero label
   * matches is 'none' (the caller's existing not-registered path); more than one is 'ambiguous'
   * (never guess which session the operator meant); exactly one is 'resolved'. Register is
   * deliberately NOT a caller of this — its sessionId creates the row and must be the real id.
   */
  private resolveInteractiveRef(ref: string): InteractiveRefResolution {
    const byId = this.readInteractiveSession(ref);
    if (byId !== undefined) return { outcome: 'resolved', tracked: byId };

    const matches: TrackedInteractiveSession[] = [];
    for (const row of this.store.listSessions()) {
      if (row.kind !== INTERACTIVE_SESSION_KIND) continue;
      let parsed: TrackedInteractiveSession;
      try {
        parsed = JSON.parse(row.json) as TrackedInteractiveSession;
      } catch {
        continue;
      }
      if (parsed.label === ref) matches.push(parsed);
    }
    // Destructuring (rather than indexing matches[0]) keeps this correct under
    // noUncheckedIndexedAccess without an unreachable branch.
    const [tracked, ...rest] = matches;
    if (tracked === undefined) return { outcome: 'none' };
    if (rest.length > 0) return { outcome: 'ambiguous', matches };
    return { outcome: 'resolved', tracked };
  }

  /** The shared "which sessions did that label match" wording for {@link resolveInteractiveRef}'s
   *  ambiguous outcome — used identically by the CLI-command failure result and the
   *  prompt.inject error envelope, so an operator sees the same explanation either way. */
  private ambiguousLabelMessage(ref: string, matches: TrackedInteractiveSession[]): string {
    const ids = matches.map((m) => m.id).join(', ');
    return `label '${ref}' matches ${matches.length} sessions: ${ids} — use the session id`;
  }

  /** The `ambiguous_label` failure shape for label/watch/unregister. */
  private ambiguousLabelResult(
    ref: string,
    matches: TrackedInteractiveSession[],
  ): SessionCommandResult {
    return {
      ok: false,
      code: 'ambiguous_label',
      message: this.ambiguousLabelMessage(ref, matches),
    };
  }

  /** Name a registered interactive session. 404 (`unknown_session`) if it was never registered
   *  — register is the deliberate gateway, which also gives the CLI a clean, testable failure.
   *  `input.sessionId` may be the real id or a registered label — see resolveInteractiveRef. */
  private labelSession(input: SessionLabelInput): SessionCommandResult {
    if (this.seenSessionCmdKeys.has(input.idempotencyKey)) {
      const current = this.readInteractiveSession(input.sessionId);
      return {
        ok: true,
        status: 'already_handled',
        session: current ? interactiveView(current) : minimalInteractiveView(input.sessionId),
      };
    }
    const resolution = this.resolveInteractiveRef(input.sessionId);
    if (resolution.outcome === 'ambiguous') {
      return this.ambiguousLabelResult(input.sessionId, resolution.matches);
    }
    if (resolution.outcome === 'none') return this.notRegistered(input.sessionId);
    const tracked: TrackedInteractiveSession = {
      ...resolution.tracked,
      label: input.label,
      updatedAtMs: this.clock(),
    };
    this.writeInteractiveSession(tracked);
    this.rememberSessionCmdKey(input.idempotencyKey);
    return { ok: true, status: 'applied', session: interactiveView(tracked) };
  }

  /** Set the per-session Discord-streaming opt-in on a registered interactive session.
   *
   * DELIBERATELY records-only: it does NOT gate the daemon's hook stream on this flag. The daemon
   * streams every session's hook notifications unconditionally; auto-filtering (a SessionStart
   * hook auto-registering sessions, then streaming only watched ones) comes later.
   * Gating here now would silence cards for every not-yet-registered session — a regression.
   * So this ships the control surface (persisted + shown in `cctl session status`) that
   * the future filter will consult, without changing what streams today. 404 if not registered.
   * `input.sessionId` may be the real id or a registered label — see resolveInteractiveRef. */
  private watchSession(input: SessionWatchInput): SessionCommandResult {
    if (this.seenSessionCmdKeys.has(input.idempotencyKey)) {
      const current = this.readInteractiveSession(input.sessionId);
      return {
        ok: true,
        status: 'already_handled',
        session: current ? interactiveView(current) : minimalInteractiveView(input.sessionId),
      };
    }
    const resolution = this.resolveInteractiveRef(input.sessionId);
    if (resolution.outcome === 'ambiguous') {
      return this.ambiguousLabelResult(input.sessionId, resolution.matches);
    }
    if (resolution.outcome === 'none') return this.notRegistered(input.sessionId);
    const tracked: TrackedInteractiveSession = {
      ...resolution.tracked,
      watch: input.watch,
      updatedAtMs: this.clock(),
    };
    this.writeInteractiveSession(tracked);
    this.rememberSessionCmdKey(input.idempotencyKey);
    return { ok: true, status: 'applied', session: interactiveView(tracked) };
  }

  /** Drop a registered interactive session from tracking — the undo for `register`, and the
   *  cleanup path for a registration made with a garbage id (register accepts any string, so
   *  a typo like "67" becomes a row only THIS can remove). 404 (`unknown_session`) if it was
   *  never registered, mirroring label/watch; managed rows are untouchable here (the kind
   *  check in readInteractiveSession keeps them apart). `input.sessionId` may be the real id or
   *  a registered label — see resolveInteractiveRef. */
  private unregisterSession(input: SessionCommandBase): SessionCommandResult {
    if (this.seenSessionCmdKeys.has(input.idempotencyKey)) {
      // Replay of an unregister that already applied: the row is gone, so echo the minimal
      // honest view rather than a 404 that would read as "it never existed".
      return {
        ok: true,
        status: 'already_handled',
        session: minimalInteractiveView(input.sessionId),
      };
    }
    const resolution = this.resolveInteractiveRef(input.sessionId);
    if (resolution.outcome === 'ambiguous') {
      return this.ambiguousLabelResult(input.sessionId, resolution.matches);
    }
    if (resolution.outcome === 'none') return this.notRegistered(input.sessionId);
    const existing = resolution.tracked;
    this.store.deleteSession(existing.id);
    // Queued steering dies with the registration: nothing would ever deliver it (delivery is
    // gated on the registry), and a later re-register must not inherit stale guidance — neither
    // from this run nor, now that the queue is persisted, from any earlier one.
    this.pendingSteering.delete(existing.id);
    // EVERY kind, not just this queue's. The same prompt is tagged `channel` while it sits on a
    // live channel, and a delete scoped to one tag leaves that row in the table — where the next
    // daemon start reloads it onto the turn-boundary queue as text still waiting to deliver. Then
    // a re-register of the same session id inherits exactly the stale guidance from a dead
    // channel this promises it will not, and the first Stop hook hands it over.
    for (const kind of ALL_STEERING_KINDS) {
      this.store.deletePendingSteeringForSession(existing.id, kind);
    }
    // The in-memory half of the same promise: whatever is still sitting on the session's live
    // channel is the same operator text by a faster route, and the registry would go on handing
    // it to a channel server for a session this daemon has just been told to stop tracking. Their
    // rows have gone with the delete above, so only the id bookkeeping is left to retire.
    for (const item of this.channels.discard(existing.id)) this.channelRows.delete(item.injectId);
    this.rememberSessionCmdKey(input.idempotencyKey);
    // Echo the view of what was removed so the CLI can confirm WHICH session it just forgot.
    return { ok: true, status: 'applied', session: interactiveView(existing) };
  }

  /** The one 404 body for label/watch/unregister against a session that was never registered. */
  private notRegistered(sessionId: string): SessionCommandResult {
    return {
      ok: false,
      code: 'unknown_session',
      message:
        `session '${sessionId}' is not registered - run \`cctl session register\` ` +
        `(or /cctl:register) in that session first`,
    };
  }

  /** Read a registered interactive session from the Store mirror, or `undefined` if the id is
   *  not an interactive row (or is a corrupt/foreign row — treated as not registered so a
   *  re-register heals it). Never a managed row: managed and interactive share the table but
   *  the kind column keeps them apart. */
  private readInteractiveSession(sessionId: string): TrackedInteractiveSession | undefined {
    const row = this.store.getSession(sessionId);
    if (!row || row.kind !== INTERACTIVE_SESSION_KIND) return undefined;
    try {
      return JSON.parse(row.json) as TrackedInteractiveSession;
    } catch {
      return undefined;
    }
  }

  /** Upsert an interactive session into the display-only Store table. */
  private writeInteractiveSession(tracked: TrackedInteractiveSession): void {
    this.store.upsertSession({
      id: tracked.id,
      kind: tracked.kind,
      state: tracked.state,
      accountId: tracked.accountId ?? null,
      slot: tracked.slot ?? 'global',
      json: JSON.stringify(tracked),
      updatedAtMs: tracked.updatedAtMs,
    });
  }

  /** Remember a `cctl session register|label|watch` idempotencyKey. */
  private rememberSessionCmdKey(key: string): void {
    rememberBounded(this.seenSessionCmdKeys, key, MAX_SEEN_SESSION_CMD_KEYS);
  }

  /** Mirror a managed session's state transition into the display-only Store table (kind
   *  'managed'), so `cctl session status` shows phone-spawned sessions alongside interactive
   *  ones. Pulls the richer SessionRecord from the manager when available (resumeId/cwd/summary),
   *  else writes a minimal snapshot from what the event carried. Best-effort: a serialize/write
   *  failure here must not break live envelope forwarding, so it is swallowed (the next
   *  transition rewrites the row; the table is observability, never authoritative — store.ts). */
  private mirrorManagedSession(
    sessionId: string,
    accountId: string | undefined,
    state: string,
  ): void {
    try {
      const record = this.sessionManager.list().find((r) => r.id === sessionId);
      const json = record ?? {
        id: sessionId,
        kind: 'managed',
        state,
        ...(accountId !== undefined ? { accountId } : {}),
      };
      this.store.upsertSession({
        id: sessionId,
        kind: 'managed',
        state,
        accountId: accountId ?? record?.accountId ?? null,
        slot: this.sessionSlots.get(sessionId) ?? 'global',
        json: JSON.stringify(json),
        updatedAtMs: this.clock(),
      });
    } catch (err) {
      this.logger.warn(
        { err, sessionId },
        'failed to mirror managed session to store (display only)',
      );
    }
  }

  // ---- outbound ----

  private sendEnvelope(draft: EnvelopeDraftSansDaemonId): void {
    // The one gate for the daemon's own fleet notices in quiet mode: every one of them leaves
    // through here, so a notice site cannot forget it. The kept ones (quarantine, the replies to a
    // `/say`) are simply not on the dropped list.
    if (draft.type === 'hook.notification' && this.isQuiet() && quietDropsNotice(draft.payload)) {
      this.logger.info(
        { notificationType: draft.payload.notificationType },
        'fleet notice suppressed (quiet mode)',
      );
      return;
    }
    const daemonId = this.controlPlaneClient.getIdentity()?.daemonId ?? 'unknown';
    this.controlPlaneClient.send({ ...draft, daemonId });
  }
}

// ---------------------------------------------------------------------------
// Quarantine-notice edge detection (pure, so it is testable without poll cycles)
// ---------------------------------------------------------------------------

/** Per-account bookkeeping carried between poll cycles to detect quarantine transitions and
 *  debounce repeat pushes. */
export interface QuarantineNoticeState {
  quarantined: boolean;
  /** Epoch ms of the last notice pushed for this account; 0 = none yet. */
  lastNoticeAtMs: number;
}

/** One quarantine-notice to push. */
export interface QuarantineNotice {
  accountId: string;
  label: string;
}

/**
 * Decide which accounts should get a quarantine push this cycle and compute the state to carry
 * forward. Pure (no IO, no clock read) so the tricky edge + debounce logic can be unit-tested
 * directly instead of by orchestrating multiple live poll cycles.
 *
 * Rules (quarantine + guided re-login, plus a restart-storm guard):
 *   - Fire ONLY on a false→true transition THIS process observed. An account already
 *     quarantined at first sight (no prior state) is recorded SILENTLY — its standing state is
 *     already carried on every usage snapshot's advisory, and re-alerting on every daemon
 *     restart (the state resets in-memory) would storm the phone.
 *   - Suppress a repeat push within `debounceMs` of the last one for that account, so a refresh
 *     that flaps in and out of quarantine can't spam.
 */
export function reconcileQuarantineNotices(
  accounts: { accountId: string; label: string; quarantined: boolean }[],
  prevState: Map<string, QuarantineNoticeState>,
  nowMs: number,
  debounceMs: number,
): { notices: QuarantineNotice[]; nextState: Map<string, QuarantineNoticeState> } {
  const notices: QuarantineNotice[] = [];
  const nextState = new Map<string, QuarantineNoticeState>(prevState);

  for (const account of accounts) {
    const prev = prevState.get(account.accountId);

    // First observation this run: record silently (see restart-storm rule above).
    if (prev === undefined) {
      nextState.set(account.accountId, {
        quarantined: account.quarantined,
        lastNoticeAtMs: 0,
      });
      continue;
    }

    const enteringQuarantine = account.quarantined && !prev.quarantined;
    // `lastNoticeAtMs === 0` means "never pushed a notice for this account" — that must NEVER
    // be debounced (otherwise the first transition is silently swallowed whenever the clock is
    // still below the debounce window). Only a REAL prior notice starts the debounce timer.
    const outsideDebounce = prev.lastNoticeAtMs === 0 || nowMs - prev.lastNoticeAtMs >= debounceMs;
    if (enteringQuarantine && outsideDebounce) {
      notices.push({ accountId: account.accountId, label: account.label });
      nextState.set(account.accountId, { quarantined: true, lastNoticeAtMs: nowMs });
    } else {
      // Track the current flag but PRESERVE lastNoticeAtMs, so the debounce window spans a flap
      // that clears and re-triggers quickly.
      nextState.set(account.accountId, {
        quarantined: account.quarantined,
        lastNoticeAtMs: prev.lastNoticeAtMs,
      });
    }
  }

  return { notices, nextState };
}

/** `{ weight }` for an account whose plan tier resolves, `{}` otherwise — the present-or-absent
 *  contract the burn measurement and the pacing model share, so an unreadable tier degrades to
 *  the 1x fallback in ONE place and is reported rather than silently applied. */
function planWeightOf(account: Parameters<typeof planWeight>[0]): { weight?: number } {
  const result = planWeight(account);
  return result.known ? { weight: result.weight } : {};
}

/** Why `path` cannot be a session's working directory, or undefined when it can: a spawn
 *  refuses a directory the SDK child could not start in, rather than announcing a session
 *  that never produces its first event. */
async function describeBadDirectory(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isDirectory() ? undefined : 'is not a directory';
  } catch {
    return 'does not exist';
  }
}
