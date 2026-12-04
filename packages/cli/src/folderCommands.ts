// The folder-rule command surface: `folder include|exclude|reset`, `folders`, `where`, `shell-init`
// and `claude`, plus the folder sections other commands print (`usage`, `timeline`, `accounts list`)
// and the slot choice behind `switch --folder`. A session alias's rule (`cctl session include`, see
// sessionRules.ts) is a rule like any other: its reports come from here too, and `cctl claude`
// launches a named session on it (see launchRouting.ts).
//
// A folder rule applies to its folder and everything under it (the longest matching rule wins, with
// no merging). It includes accounts — reserved to the folders that include them, and used there
// first — and excludes shared accounts the folder must not use; everything else is inherited from the
// shared pool. Action bodies stay thin: the engine owns the state machine (include / exclude / reset
// / ensure-live), the pure helpers own resolution (launcher.ts), text (shellInit.ts) and rendering
// (folderRender.ts). Here we only wire, resolve refs, and print what changed.

import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import {
  SlotError,
  SwitchEngineError,
  canonicalizeFolder,
  describeRuleScopes,
  exactFolderRule,
  folderBindingsPath,
  folderKey,
  folderUniquenessKey,
  profilesRoot,
  resolveAccountRef,
  recordedFolderFor,
  resolveFolderRule,
  resolveSessionRule,
  ruleSlotId,
  rulesIncluding,
  isLeaseRule,
  operatorRules,
  selfHolder,
  shellQuoteArg,
  slotWordsOf,
  type AccountView,
  type ExcludeResult,
  type FolderRule,
  type IncludeResult,
  type Paths,
  type PoolEntry,
  type ResetResult,
  type RunningSession,
  type SessionIdentity,
  type ResolveResult,
  type RuleLiveResult,
  type LeaseDeferReason,
  type LeaseHolder,
  type LeaseOccupancyProbe,
  type LeaseView,
  type SessionSlotClaim,
  type SessionSlotPlan,
  type SlotId,
  type StoredAccount,
} from '@claude-control/switch-engine';
import {
  MEMORY_BASE_ENV,
  PENDING_LOGIN_REASON,
  defaultPaths,
  withProfileMemoryBase,
} from '@claude-control/switch-engine';
import {
  DEFAULT_CONFIRM_TIMEOUT_MS,
  Store,
  bindGuardPath,
  ensureBindGuard,
  bindTokensDir,
  isMoveTarget,
  mintBindToken,
  readHeartbeat,
  removeBindToken,
  sessionIdentities,
} from '@claude-control/daemon';
import {
  billingLabel,
  planLabel,
  timelineInputFromWire,
  type AccountUsageInput,
} from '@claude-control/usage-advisor';
import type { AccountUsage } from '@claude-control/shared-protocol';
import { buildEngine, daemonDbPath, fail } from './context.js';
import {
  backgroundHostOptions,
  createClaudeBackgroundHost,
  type ClaudeBackgroundHost,
} from './backgroundHost.js';
import {
  leaseArgRefusal,
  parseBackgroundRequest,
  routeBackgroundLaunch,
  startsBackgroundSession,
  type BackgroundRequest,
  runHolding,
  selfRelaunchRefusal,
  selfRelaunchingWord,
  type ConfigView,
  type RouteContext,
  type RouteDecision,
  type RouteMode,
} from './backgroundAttach.js';
import { detectPalette, sanitizeForTerminal } from './ansi.js';
import type { Palette } from './ansi.js';
import {
  renderFolderRulesSection,
  renderFolders,
  renderReservedAccounts,
  renderWhere,
  nothingUsableReason,
  resumeCommand,
  shellQuote,
  slotName,
  vscodeProfileNames,
  type FolderRuleView,
  type FoldersView,
  type GlobalSlotView,
  type PoolEntryView,
  type ReservedAccountView,
  type SlotLiveView,
  type WhereAliasView,
} from './folderRender.js';
import {
  launchSessionContext,
  resolveLaunchRule,
  type LaunchRuleDecision,
} from './launchRouting.js';
import { canonicalOrRaw } from './sessionAliases.js';
import {
  olderDaemonReason,
  olderDaemonScopeReason,
  olderInstallReason,
  type GatedScope,
} from './folderRulesSupport.js';
import {
  cliLeaseProbe,
  holdLeaseSignals,
  leaseInUse,
  sweepBeforeLeaseRefusal,
  trackChildHolder,
} from './leaseCli.js';
import { daemonHeartbeatPath, daemonSettingsPath, readSettingsReport } from './settings.js';
import {
  bannerContextForLaunch,
  buildLaunchEnv,
  configDirPointsIntoProfiles,
  findClaudeOnPath,
  resolveLaunchTarget,
  spawnClaude,
  type LaunchSlot,
} from './launcher.js';
import {
  isSupportedShell,
  renderShellInit,
  resolveShellInitTarget,
  SUPPORTED_SHELLS,
} from './shellInit.js';
import { hasGuardedRules, resolveGuardProfileSettingsPaths } from './guardProfiles.js';

type Engine = ReturnType<typeof buildEngine>;

/** Canonicalize a CLI folder argument with the same rules the engine uses, failing the command with
 *  the reason on a bad path. */
function canonicalizeCliFolder(input: string): string {
  const r = canonicalizeFolder(input, {
    platform: process.platform,
    cwd: process.cwd(),
    realpath: (p) => realpathSync.native(p),
  });
  if (!r.ok) fail(`cannot use folder "${input}": ${r.reason}`);
  return r.path;
}

/** The profile config dir for a folder rule — the same location the engine materializes
 *  (`<profilesRoot>/<ruleId>`). Computed here rather than read from the (possibly stale) snapshot. */
function ruleProfilePath(vaultDir: string, ruleId: string): string {
  return join(profilesRoot(vaultDir), ruleId);
}

/** The label of an account id among `accounts`, falling back to the id itself. */
function labelOf(accounts: readonly StoredAccount[], id: string): string {
  return accounts.find((a) => a.id === id)?.label ?? id;
}

/** Several ids as one comma-separated list of labels. */
function labelsOf(accounts: readonly StoredAccount[], ids: readonly string[]): string {
  return ids.map((id) => labelOf(accounts, id)).join(', ');
}

export { slotName };

/** Whether a rule applies to a session alias only (no folder of its own): its reports speak of the
 *  session, not of a folder. */
export function isAliasRule(rule: FolderRule): boolean {
  return rule.folders.length === 0 && (rule.aliases?.length ?? 0) > 0;
}

/** Install (or, once the last rule is gone, remove) the enforcement guard hook so a rule change takes
 *  effect immediately — without waiting for a daemon restart. Best-effort: an unwritable
 *  settings.json is reported as a warning, never a command failure, because the daemon also
 *  reconciles the guard on its next start. */
export async function reconcileFolderGuard(engine: Engine, paths: Paths): Promise<void> {
  const rules = await engine.listRules();
  // Parallel sessions alone need no guard (see hasGuardedRules).
  const hasRules = hasGuardedRules(rules);
  try {
    await ensureBindGuard({
      settingsPath: join(paths.claudeDir, 'settings.json'),
      guardPath: bindGuardPath(dirname(paths.vaultDir)),
      snapshotPath: folderBindingsPath(paths.vaultDir),
      hasBindings: hasRules,
      // Propagate the guard into (or clean it out of) every rule profile's settings.json — a
      // rule-slot session reads its profile copy, which a temp+rename write to main un-shares.
      profileSettingsPaths: resolveGuardProfileSettingsPaths(paths.vaultDir, rules, hasRules),
    });
  } catch (err) {
    process.stderr.write(
      `warning: could not update the enforcement guard hook ` +
        `(${err instanceof Error ? err.message : String(err)}); ` +
        `restart the daemon to enforce folder rules: cctl daemon restart\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// Account references
// ---------------------------------------------------------------------------

/** Split a comma-separated account argument into its refs. Never defaults: an empty list is the
 *  caller's usage error, because a default would silently reserve the account in use and halt every
 *  other folder using it. */
export function parseAccountList(arg: string): string[] {
  return arg
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
}

/** Resolve one ref the way every account command does (id, then label), and failing that by email
 *  (case-insensitive): a folder command is often typed from the address an account is known by. */
export function resolveAccountRefOrEmail(accounts: StoredAccount[], ref: string): ResolveResult {
  const byRef = resolveAccountRef(accounts, ref);
  if (byRef.ok || byRef.reason === 'ambiguous') return byRef;
  const lower = ref.toLowerCase();
  const byEmail = accounts.filter((a) => a.emailAddress?.toLowerCase() === lower);
  if (byEmail.length === 1) return { ok: true, account: byEmail[0]! };
  if (byEmail.length > 1) {
    return {
      ok: false,
      reason: 'ambiguous',
      message: `"${ref}" is the email of ${byEmail.length} accounts; use the label or the id.`,
    };
  }
  return byRef;
}

/** Resolve a comma-separated account argument across the WHOLE registry (shared and reserved rows)
 *  to distinct ids in the order given, failing on the first ref that does not resolve. */
export async function resolveAccountArg(
  engine: Engine,
  verb: string,
  arg: string,
  command: 'folder' | 'session' = 'folder',
): Promise<string[]> {
  const refs = parseAccountList(arg);
  if (refs.length === 0) {
    const scope = command === 'folder' ? '.' : '<alias>';
    fail(
      `${command} ${verb} needs at least one account, e.g. cctl ${command} ${verb} ${scope} ` +
        'work@example.com',
    );
  }
  const all = await engine.listAllAccounts();
  const ids: string[] = [];
  for (const ref of refs) {
    const resolved = resolveAccountRefOrEmail(all, ref);
    if (!resolved.ok) fail(resolved.message);
    if (!ids.includes(resolved.account.id)) ids.push(resolved.account.id);
  }
  return ids;
}

/** Resolve one account ref across the whole registry (shared pool + reserved accounts). */
async function resolveAcrossAll(engine: Engine, ref: string): Promise<AccountView> {
  const all = await engine.listAllAccounts();
  const resolved = resolveAccountRef(all, ref);
  if (!resolved.ok) fail(resolved.message);
  return resolved.account;
}

/** Why the running daemon cannot be trusted with a shared account live in a folder slot, or
 *  undefined when it can (see folderRulesSupport.ts). */
async function olderDaemonRunning(): Promise<string | undefined> {
  const [report, heartbeat] = await Promise.all([
    readSettingsReport(daemonSettingsPath()),
    readHeartbeat(daemonHeartbeatPath()),
  ]);
  return olderDaemonReason(report, heartbeat);
}

/** Refuse a command while a daemon that predates folder rules runs, when the command could leave a
 *  SHARED account live in a folder slot (see folderRulesSupport.ts): that daemon could put the same
 *  account live in the global slot too. Every such command calls this — a rule edit, a reset that
 *  can release a live account, a switch of a shared account into a folder slot, a launch that may
 *  seat one — before anything is resolved or written, so a refusal changes nothing. */
export async function refuseOnOlderDaemon(): Promise<void> {
  const reason = await olderDaemonRunning();
  if (reason !== undefined) fail(`${reason}. Nothing was changed.`);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

/** How the account live in a slot relates to that slot: one of the rule's includes, a shared account
 *  the slot inherits, or a login its pool does not hold. Judged by membership, not by the pool list,
 *  which leaves quarantined accounts out. */
function liveSource(
  accountId: string,
  rule: FolderRule | undefined,
  accounts: readonly AccountView[],
): SlotLiveView['source'] {
  const account = accounts.find((a) => a.id === accountId);
  const shared = account !== undefined && (account.ruleIds ?? []).length === 0;
  if (rule === undefined) return shared ? 'inherited' : 'outside';
  if (rule.include.includes(accountId)) return 'include';
  return shared && !rule.exclude.includes(accountId) ? 'inherited' : 'outside';
}

/** Refuse a session-alias rule edit while a daemon that predates alias rules runs (see
 *  folderRulesSupport.ts): such a daemon cannot read a rules file holding one. Checked before
 *  anything is resolved or written, so a refusal changes nothing. */
export async function refuseOnOlderDaemonForAliases(): Promise<void> {
  await refuseOnOlderDaemonFor('alias');
}

/** Refuse a change that writes a kind of rule an older running daemon cannot read (see
 *  folderRulesSupport.ts): a session alias rule, or a parallel session. Checked before anything is
 *  resolved or written, so a refusal changes nothing. */
export async function refuseOnOlderDaemonFor(kind: GatedScope): Promise<void> {
  const [report, heartbeat] = await Promise.all([
    readSettingsReport(daemonSettingsPath()),
    readHeartbeat(daemonHeartbeatPath()),
  ]);
  const reason =
    olderDaemonReason(report, heartbeat) ?? olderDaemonScopeReason(kind, report, heartbeat);
  if (reason !== undefined) fail(`${reason}. Nothing was changed.`);
}

/** The live view of a slot from its reconciled live account id. */
export function buildLiveView(
  liveId: string | null,
  rule: FolderRule | undefined,
  accounts: readonly AccountView[],
): SlotLiveView | null {
  if (liveId === null) return null;
  return {
    label: labelOf(accounts, liveId),
    source: liveSource(liveId, rule, accounts),
    quarantined: accounts.find((a) => a.id === liveId)?.quarantined === true,
  };
}

/**
 * The pool of a slot as the folder views show it, in pool order. The engine's pool leaves quarantined
 * accounts out (they can never be taken); the views put them back where they would sit — an included
 * one at its include position, a shared one after the usable inherited accounts — so a dead login is
 * visible where the operator expects it rather than silently missing.
 */
export function buildPoolView(
  rule: FolderRule | undefined,
  pool: readonly PoolEntry[],
  liveId: string | null,
  accounts: readonly AccountView[],
  rules: readonly FolderRule[],
): PoolEntryView[] {
  const fromEntry = (e: PoolEntry): PoolEntryView => ({
    label: e.account.label,
    source: e.source,
    live: e.account.id === liveId,
    liveElsewhere: e.liveElsewhere === null ? null : slotName(e.liveElsewhere, rules),
    quarantined: false,
    autoTarget: e.autoTarget,
    ...(e.byHandOnly ? { byHandOnly: true as const } : {}),
  });
  const dead = (a: StoredAccount, source: PoolEntryView['source']): PoolEntryView => ({
    label: a.label,
    source,
    live: a.id === liveId,
    liveElsewhere: null,
    quarantined: true,
    ...(a.quarantineReason === PENDING_LOGIN_REASON ? { awaitsLogin: true as const } : {}),
    autoTarget: false,
  });
  const included: PoolEntryView[] = [];
  for (const id of rule?.include ?? []) {
    const entry = pool.find((e) => e.source === 'include' && e.account.id === id);
    const account = accounts.find((a) => a.id === id);
    if (entry !== undefined) included.push(fromEntry(entry));
    else if (account?.quarantined === true) included.push(dead(account, 'include'));
  }
  const inherited = pool.filter((e) => e.source === 'inherited').map(fromEntry);
  const deadShared = accounts
    .filter(
      (a) =>
        a.quarantined && (a.ruleIds ?? []).length === 0 && !(rule?.exclude ?? []).includes(a.id),
    )
    .map((a) => dead(a, 'inherited'));
  return [...included, ...inherited, ...deadShared];
}

/** Everything the folder views read, in one pass: the rules, who is live in each slot, every account
 *  (shared and reserved), and each slot's pool. */
async function readFolderPicture(engine: Engine): Promise<{
  /** The operator's rules: what every rule view lists. */
  rules: FolderRule[];
  /** Every rule, parallel sessions included: what names the slot an account is live in. */
  allRules: FolderRule[];
  live: Map<SlotId, string | null>;
  accounts: AccountView[];
}> {
  const [allRules, live, accounts] = await Promise.all([
    engine.listRules(),
    engine.liveSlots(),
    engine.listAllAccounts(),
  ]);
  return { rules: operatorRules(allRules), allRules, live, accounts };
}

/** One rule's pool as the views show it (see {@link buildPoolView}). */
async function rulePoolView(
  engine: Engine,
  rule: FolderRule,
  picture: Awaited<ReturnType<typeof readFolderPicture>>,
): Promise<PoolEntryView[]> {
  const slot = ruleSlotId(rule.id);
  const liveId = picture.live.get(slot) ?? null;
  return buildPoolView(
    rule,
    await engine.slotPool(slot),
    liveId,
    picture.accounts,
    picture.allRules,
  );
}

/** The full view of one rule. */
async function buildRuleView(
  engine: Engine,
  rule: FolderRule,
  picture: Awaited<ReturnType<typeof readFolderPicture>>,
): Promise<FolderRuleView> {
  const slot = ruleSlotId(rule.id);
  const liveId = picture.live.get(slot) ?? null;
  return {
    label: rule.label,
    folders: rule.folders,
    ...((rule.aliases ?? []).length > 0 ? { aliases: rule.aliases } : {}),
    include: rule.include.map((id) => labelOf(picture.accounts, id)),
    exclude: rule.exclude.map((id) => labelOf(picture.accounts, id)),
    ...(rule.fallback === false ? { fallbackOff: true as const } : {}),
    live: buildLiveView(liveId, rule, picture.accounts),
    pool: await rulePoolView(engine, rule, picture),
    profileDir: ruleProfilePath(defaultPaths().vaultDir, rule.id),
  };
}

/** The named sessions with a rule of their own in exactly `folder` (canonical), for `cctl where`:
 *  they outrank the folder's rule, so the operator has to see them to know where a resumed session
 *  runs. */
export function whereAliasViews(
  folder: string,
  picture: Pick<Awaited<ReturnType<typeof readFolderPicture>>, 'rules' | 'live' | 'accounts'>,
  platform: NodeJS.Platform = process.platform,
): WhereAliasView[] {
  const here = folderKey(folder, platform);
  const out: WhereAliasView[] = [];
  for (const rule of picture.rules) {
    for (const a of scopedAliasesOf(rule, platform)) {
      if (folderKey(a.folder, platform) !== here) continue;
      const liveId = picture.live.get(ruleSlotId(rule.id)) ?? null;
      out.push({
        alias: a.alias,
        ruleLabel: rule.label,
        include: rule.include.map((id) => labelOf(picture.accounts, id)),
        exclude: rule.exclude.map((id) => labelOf(picture.accounts, id)),
        liveLabel: liveId === null ? null : labelOf(picture.accounts, liveId),
      });
    }
  }
  return out;
}

/** A rule's alias scopes with their folders in canonical spelling (as the guard compares them),
 *  each with the alias as entered. */
function scopedAliasesOf(
  rule: FolderRule,
  platform: NodeJS.Platform,
): { folder: string; alias: string }[] {
  return (rule.aliases ?? []).map((a) => ({
    folder: canonicalOrRaw(a.folder, { platform, cwd: process.cwd() }),
    alias: a.alias,
  }));
}

/** The memory base a session on this profile is given (see withProfileMemoryBase), for the env
 *  lines `where` prints; none when the profile needs none. */
function memoryBaseOf(profileDir: string): { memoryBase?: string } {
  const env = withProfileMemoryBase(
    { CLAUDE_CONFIG_DIR: profileDir },
    profilesRoot(defaultPaths().vaultDir),
    process.platform,
  );
  const base = env[MEMORY_BASE_ENV];
  return base === undefined ? {} : { memoryBase: base };
}

/** The global slot's view: its live account and the shared pool. */
async function buildGlobalView(
  engine: Engine,
  picture: Awaited<ReturnType<typeof readFolderPicture>>,
): Promise<GlobalSlotView> {
  const liveId = picture.live.get('global') ?? null;
  const pool = await engine.slotPool('global');
  return {
    live: buildLiveView(liveId, undefined, picture.accounts),
    pool: buildPoolView(undefined, pool, liveId, picture.accounts, picture.allRules),
  };
}

/** What `cctl folders` shows: every rule's view, the global slot's, and the guard footer — read
 *  once here so the command and the full-screen view render the same picture from one reader. */
export async function readFoldersView(engine: Engine): Promise<FoldersView> {
  const [picture, freshness] = await Promise.all([
    readFolderPicture(engine),
    engine.getGuardSnapshotFreshness(),
  ]);
  const [rules, global] = await Promise.all([
    Promise.all(picture.rules.map((r) => buildRuleView(engine, r, picture))),
    picture.rules.length > 0 ? buildGlobalView(engine, picture) : { live: null, pool: [] },
  ]);
  return {
    rules,
    global,
    footer: { present: freshness.present, fresh: freshness.fresh, enforce: freshness.enforce },
  };
}

/** The per-folder section `cctl usage` and `cctl timeline` end on, or '' when no folder has a rule —
 *  so the shared-pool views those commands print are joined by what each folder runs on. */
export async function renderFolderRulesAppendix(engine: Engine, palette: Palette): Promise<string> {
  const rules = operatorRules(await engine.listRules());
  // Nothing more to read with no rules: every `usage` and `timeline` call reaches this.
  if (rules.length === 0) return '';
  const picture = await readFolderPicture(engine);
  const views = await Promise.all(picture.rules.map((r) => buildRuleView(engine, r, picture)));
  return '\n\n' + renderFolderRulesSection(views, palette);
}

/** The reserved accounts, as `cctl accounts list` shows them below the shared table: each WITH its
 *  email, its plan and billing cells (the same ones the shared table derives, so one account never
 *  reads two ways), and the folders of every rule that includes it. Pure over its inputs; `nowMs`
 *  drives the billing estimate and defaults to the real clock, as the shared table's does. */
export function buildReservedViews(
  accounts: readonly AccountView[],
  rules: readonly FolderRule[],
  live: ReadonlyMap<SlotId, string | null>,
  nowMs: number = Date.now(),
  leases: readonly LeaseView[] = [],
): ReservedAccountView[] {
  return accounts
    .filter((a) => (a.ruleIds ?? []).length > 0)
    .map((a) => {
      const including = rulesIncluding(a.id, rules);
      return {
        id: a.id,
        label: a.label,
        email: a.emailAddress,
        plan: planLabel(a),
        billing: billingLabel(a, nowMs),
        quarantined: a.quarantined,
        live: including.some((r) => live.get(ruleSlotId(r.id)) === a.id),
        reservedToRules: including.some((r) => !isLeaseRule(r)),
        // A parallel session is no rule the operator made: it says what holds the account, judged
        // from its holders (one whose processes all exited is not in use by them).
        includedBy: including.map((r) => {
          if (!isLeaseRule(r)) return describeRuleScopes(r);
          const view = leases.find((l) => l.ruleId === r.id);
          const use = view === undefined ? undefined : leaseInUse(view);
          return use === undefined
            ? 'in use: parallel session'
            : use.running
              ? `in use: parallel session (${use.phrase})`
              : `parallel session (${use.phrase})`;
        }),
      };
    });
}

/** The reserved-accounts section appended to `cctl accounts list`, or '' when none is reserved. */
export async function renderReservedAppendix(engine: Engine, palette: Palette): Promise<string> {
  const rules = await engine.listRules();
  if (rules.length === 0) return '';
  const picture = await readFolderPicture(engine);
  const leases = await engine.listLeases({ mode: 'quick' }).catch(() => [] as LeaseView[]);
  const views = buildReservedViews(
    picture.accounts,
    picture.allRules,
    picture.live,
    Date.now(),
    leases,
  );
  // An account only a parallel session holds is reserved to no folder: it gets a section of its own.
  const text = [
    renderReservedAccounts(
      views.filter((v) => v.reservedToRules),
      palette,
    ),
    renderReservedAccounts(
      views.filter((v) => !v.reservedToRules),
      palette,
      'In use by a parallel session (out of the pool until it ends; * = live there):',
    ),
  ]
    .filter((t) => t !== '')
    .join('\n\n');
  return text === '' ? '' : '\n\n' + text;
}

// ---------------------------------------------------------------------------
// What a rule change did, in words
// ---------------------------------------------------------------------------

/** What the describe* helpers need besides the result: the registry as it stands AFTER the change. */
export interface ChangeContext {
  accounts: readonly AccountView[];
  rules: readonly FolderRule[];
  vaultDir: string;
  palette: Palette;
  /** Each rule's pool as the views show it, by rule id: what says why a slot has nothing usable.
   *  Absent, that reason is given in general terms. */
  pools?: ReadonlyMap<string, PoolEntryView[]>;
}

/** How a report names a rule's slot: the folder's, or — for a session alias's rule — the
 *  session's. */
function slotNoun(rule: FolderRule): string {
  return isAliasRule(rule) ? "the session's slot" : "the folder's slot";
}

/** The lines every rule change ends on: who is live in the rule's slot now, and the running sessions
 *  that keep their old account until relaunched (resumed, for a session alias's rule — those whose
 *  title could not be learned are counted apart, since they only MAY be that session). */
function liveAndSessionLines(
  rule: FolderRule,
  live: Pick<RuleLiveResult, 'liveAccount' | 'noWorkingAccount'>,
  sessions: readonly RunningSession[],
  ctx: ChangeContext,
): string[] {
  const lines: string[] = [];
  const slot = slotNoun(rule);
  if (live.liveAccount === null) {
    const pool = ctx.pools?.get(rule.id);
    const why =
      pool !== undefined
        ? nothingUsableReason(pool)
        : 'every account it may use is quarantined, live in another slot or excluded ' +
          '(cctl folders shows which)';
    lines.push(ctx.palette.red(`  ${slot} has no working account: ${why}`));
  } else {
    const label = sanitizeForTerminal(labelOf(ctx.accounts, live.liveAccount));
    const source = liveSource(live.liveAccount, rule, ctx.accounts);
    const why =
      source === 'include'
        ? 'included'
        : source === 'inherited'
          ? 'inherited from the shared pool'
          : 'outside its pool';
    lines.push(
      live.noWorkingAccount
        ? ctx.palette.red(
            `  live in ${slot}: ${label}, which is quarantined; re-login it: ` +
              `cctl accounts relogin ${shellQuote(label)}`,
          )
        : `  live in ${slot}: ${label} (${why})`,
    );
  }
  const alias = isAliasRule(rule) ? rule.aliases?.[0] : undefined;
  if (alias === undefined) {
    if (sessions.length > 0) {
      lines.push(
        ctx.palette.yellow(
          `  ${sessions.length} running session(s) under this folder keep their current account ` +
            'until relaunched with: cctl claude',
        ),
      );
    }
    return lines;
  }
  const named = sessions.filter((s) => s.unidentified !== true).length;
  const unknown = sessions.length - named;
  const resume = resumeCommand(alias.alias);
  if (named > 0) {
    lines.push(
      ctx.palette.yellow(
        `  ${named} running session(s) named "${sanitizeForTerminal(alias.alias)}" keep their ` +
          `current account until resumed with: ${resume}`,
      ),
    );
  }
  if (unknown > 0) {
    // Their titles could not be learned (an unreadable transcript, or no prompt sent yet): any of
    // them may be this session, and would keep its account the same way.
    lines.push(
      ctx.palette.yellow(
        `  ${unknown} running session(s) in ${sanitizeForTerminal(alias.folder)} could not be ` +
          'identified (a transcript that cannot be read, or no prompt sent yet); if one of them is ' +
          `this session, it keeps its current account until resumed with: ${resume}`,
      ),
    );
  }
  return lines;
}

/** The line saying a `--label` was not applied: it names a rule only when the command creates one,
 *  so an existing rule keeps its label. Nothing when no label was given or it matches. */
function labelNotApplied(
  result: { created: boolean; rule: FolderRule },
  label: string | undefined,
): string[] {
  if (label === undefined || result.created) return [];
  const wanted = sanitizeForTerminal(label).trim();
  if (wanted === result.rule.label) return [];
  const folder = result.rule.folders[0];
  return [
    `  --label was not applied: the rule already exists and keeps its label ` +
      `${sanitizeForTerminal(result.rule.label)} (--label names a rule only when it creates it).`,
    ...(folder === undefined || wanted === ''
      ? []
      : [
          `  Rename it with: cctl folder rename ${wanted.startsWith('-') ? '-- ' : ''}` +
            `${shellQuote(folder)} ${shellQuote(wanted)}`,
        ]),
  ];
}

// A VS Code profile already set up opens its folder's slot, so a rename must not move one elsewhere.
async function refuseProfileNameMove(engine: Engine, folder: string, label: string) {
  const wanted = sanitizeForTerminal(label).trim();
  const rules = await engine.listRules();
  const target = exactFolderRule(canonicalizeCliFolder(folder), rules, process.platform);
  if (target === undefined || wanted === '' || wanted === target.label) return;
  const before = vscodeProfileNames(rules);
  const after = vscodeProfileNames(
    rules.map((r) => (r.id === target.id ? { ...r, label: wanted } : r)),
  );
  const mine = after.get(target.id);
  for (const r of rules) {
    if (r.id === target.id) continue;
    const name = `the folder rule ${sanitizeForTerminal(r.label)} (on ${foldersOf(r)})`;
    if (after.get(r.id) !== before.get(r.id)) {
      fail(
        `renaming would move a VS Code profile name between folders: ${name} would go from ` +
          `${before.get(r.id)} to ${after.get(r.id)}; rename that rule first, or choose another name`,
      );
    }
    if (after.get(r.id) === mine) {
      fail(`${name} already gets the VS Code profile ${mine}; choose another name`);
    }
  }
}

// A VS Code profile set up under the old name keeps working: it points at the rule's profile by id.
function describeRename(rule: FolderRule, from: string, rules: readonly FolderRule[]): string {
  if (rule.label === from) {
    return `The folder rule is already named ${sanitizeForTerminal(rule.label)}.`;
  }
  const now = vscodeProfileNames(rules).get(rule.id);
  const was = vscodeProfileNames(
    rules.map((r) => (r.id === rule.id ? { ...r, label: from } : r)),
  ).get(rule.id);
  return [
    `Renamed the folder rule ${sanitizeForTerminal(from)} to ${sanitizeForTerminal(rule.label)}.`,
    ...(now === was
      ? []
      : [
          `  cctl where now suggests the VS Code profile ${now}; one already set up as ${was} ` +
            'keeps working.',
        ]),
  ].join('\n');
}

/** A VS Code profile name as an optional field: present only when there is one. */
function profileOf(name: string | undefined): { vscodeProfile?: string } {
  return name === undefined ? {} : { vscodeProfile: name };
}

/** The rule's folders (and session aliases) as one phrase. */
function foldersOf(rule: FolderRule): string {
  return sanitizeForTerminal(describeRuleScopes(rule));
}

/** A rule as a report names it: "the folder rule on <folders>", or "the rule for session "<alias>"
 *  in <folder>". */
function ruleName(rule: FolderRule): string {
  return isAliasRule(rule)
    ? `the rule for ${foldersOf(rule)}`
    : `the folder rule on ${foldersOf(rule)}`;
}

/** "Created ..." for a new rule: "a folder rule on <folders>" or "a rule for session ...". */
function newRuleName(rule: FolderRule): string {
  return isAliasRule(rule)
    ? `a rule for ${foldersOf(rule)}`
    : `a folder rule on ${foldersOf(rule)}`;
}

/** `cctl folder include`'s report: the rule, every account that left the shared pool, every slot
 *  moved off one of them (an include can change which account ANOTHER place runs on), the slot's
 *  live account, and the sessions that keep their old one. */
export function describeInclude(
  result: IncludeResult,
  requested: readonly string[],
  ctx: ChangeContext,
  label?: string,
): string {
  const { rule } = result;
  const names = sanitizeForTerminal(labelsOf(ctx.accounts, requested));
  const lines = [
    result.created
      ? `Created ${newRuleName(rule)}: it uses ${names} first, then the shared pool.`
      : `Included ${names} in ${ruleName(rule)}.`,
    ...labelNotApplied(result, label),
  ];
  if (result.reserved.length > 0) {
    lines.push(
      `  reserved: ${sanitizeForTerminal(labelsOf(ctx.accounts, result.reserved))} left the ` +
        'shared pool; only folders that include an account may use it now.',
    );
  }
  // An account another rule already reserved is shared between the folders that include it.
  for (const id of requested) {
    if (result.reserved.includes(id)) continue;
    const including = rulesIncluding(id, ctx.rules).filter((r) => r.id !== rule.id);
    const name = sanitizeForTerminal(labelOf(ctx.accounts, id));
    // A parallel session is no folder: while it runs, the account is held there and nowhere else.
    if (including.some(isLeaseRule)) {
      lines.push(
        `  ${name} is in use by its parallel session; ${slotNoun(rule)} can use it once ` +
          "that session's terminals exit.",
      );
    }
    const others = including.filter((r) => !isLeaseRule(r));
    if (others.length === 0) continue;
    lines.push(
      `  ${name} is also included by ` +
        `${sanitizeForTerminal(others.map((r) => describeRuleScopes(r)).join('; '))}; ` +
        'those folders share it, live in one of them at a time.',
    );
  }
  if (result.unexcluded.length > 0) {
    lines.push(
      `  no longer excluded here: ${sanitizeForTerminal(labelsOf(ctx.accounts, result.unexcluded))}.`,
    );
  }
  for (const h of result.handedOff) {
    lines.push(
      `  ${sanitizeForTerminal(slotName(h.slot, ctx.rules))} switched off ` +
        `${sanitizeForTerminal(labelOf(ctx.accounts, h.from))} (now reserved) and is on ` +
        `${sanitizeForTerminal(labelOf(ctx.accounts, h.to))}.`,
    );
  }
  lines.push(...liveAndSessionLines(rule, result.live, result.runningSessions, ctx));
  lines.push(`  profile: ${sanitizeForTerminal(ruleProfilePath(ctx.vaultDir, rule.id))}`);
  return lines.join('\n');
}

/** `cctl folder exclude`'s report: the rule, that the accounts stay usable elsewhere, the slot moved
 *  off an excluded account, the live account, and the sessions that keep their old one. */
export function describeExclude(
  result: ExcludeResult,
  requested: readonly string[],
  ctx: ChangeContext,
  label?: string,
): string {
  const { rule } = result;
  const names = sanitizeForTerminal(labelsOf(ctx.accounts, requested));
  const lines = [
    result.created
      ? `Created ${newRuleName(rule)} that excludes ${names}; it uses the rest of ` +
        'the shared pool, in its own slot.'
      : `Excluded ${names} from ${ruleName(rule)}.`,
    ...labelNotApplied(result, label),
    `  ${names} ${requested.length === 1 ? 'stays' : 'stay'} usable everywhere else.`,
  ];
  if (result.movedOff !== null) {
    const from = sanitizeForTerminal(labelOf(ctx.accounts, result.movedOff));
    lines.push(
      result.live.liveAccount === null
        ? ctx.palette.yellow(
            `  ${slotNoun(rule)} was cleared off ${from}: nothing else in its pool is available.`,
          )
        : `  ${slotNoun(rule)} switched off ${from}.`,
    );
  }
  lines.push(...liveAndSessionLines(rule, result.live, result.runningSessions, ctx));
  return lines.join('\n');
}

/** Why accounts a reset took out of a rule stayed out of the shared pool: other folder rules still
 *  include them, or a parallel session holds them (no folder: they rejoin the pool when it ends). */
function stillReservedLines(
  ids: readonly string[],
  ruleId: string | undefined,
  ctx: ChangeContext,
): string[] {
  const byRules = ids.filter((id) =>
    rulesIncluding(id, ctx.rules).some((r) => r.id !== ruleId && !isLeaseRule(r)),
  );
  const bySession = ids.filter((id) => !byRules.includes(id));
  const lines: string[] = [];
  if (byRules.length > 0) {
    lines.push(
      `  still reserved to other folders: ${sanitizeForTerminal(labelsOf(ctx.accounts, byRules))}.`,
    );
  }
  if (bySession.length > 0) {
    lines.push(
      `  still in use by a parallel session: ${sanitizeForTerminal(labelsOf(ctx.accounts, bySession))}` +
        " (back in the pool when that session's terminals exit).",
    );
  }
  return lines;
}

export function describeFallback(
  rule: FolderRule,
  was: boolean,
  on: boolean,
  accounts: readonly AccountView[],
): string {
  const where = foldersOf(rule);
  if (was === on) return `Fallback is already ${on ? 'on' : 'off'} for ${where}.`;
  if (on) {
    return (
      `Fallback on for ${where}: when its own accounts can take no more work, it uses the ` +
      'shared accounts it inherits.'
    );
  }
  const own = sanitizeForTerminal(labelsOf(accounts, rule.include));
  const folder = rule.folders[0];
  return [
    `Fallback off for ${where}: it stays on its own accounts (${own}) and waits when they are out.`,
    '  A shared account still runs there by hand: cctl switch <account> --folder ' +
      `${folder === undefined ? '<folder>' : shellQuote(folder)}`,
  ].join('\n');
}

/** `cctl folder reset`'s report. `before` is the folder's rule as it was, so the report can say
 *  which named accounts were included and which excluded; `liveAfter` is the slot's live account
 *  now (a surviving rule only). */
export function describeReset(
  result: ResetResult,
  before: FolderRule | undefined,
  liveAfter: string | null,
  ctx: ChangeContext,
  requested: readonly string[] | undefined,
): string {
  const folder = sanitizeForTerminal(result.folder);
  // A session alias's rule is named by the session; what it falls back to is the rule of its folder.
  const subject =
    result.alias !== undefined
      ? `session "${sanitizeForTerminal(result.alias)}" in ${folder}`
      : folder;
  const released =
    result.released.length > 0
      ? [
          `  returned to the shared pool: ${sanitizeForTerminal(labelsOf(ctx.accounts, result.released))}` +
            (result.adoptedRotation ? ' (the slot’s latest login was saved first)' : '') +
            '.',
        ]
      : [];
  // What the folder runs on now that its own rule is gone or shrunk: a parent's rule, or the global
  // slot (the longest match wins, so removing a nested rule exposes its parent's).
  const nowRunsOn = (): string => {
    const match = resolveFolderRule(result.folder, ctx.rules, process.platform);
    return match === null
      ? 'the global slot and the shared pool'
      : `the folder rule on ${sanitizeForTerminal(match.folder)}`;
  };

  if (result.dissolved) {
    const lines = [
      result.alias !== undefined
        ? `Removed the rule for ${subject}. That session now uses ${nowRunsOn()}.`
        : `Removed the folder rule on ${before ? foldersOf(before) : folder}. ${folder} now uses ${nowRunsOn()}.`,
      ...released,
    ];
    const stillReserved = (before?.include ?? []).filter((id) => !result.released.includes(id));
    lines.push(...stillReservedLines(stillReserved, before?.id, ctx));
    lines.push('  the profile dir is kept for history; its live login was cleared.');
    if (result.runningSessions.length > 0) {
      lines.push(
        ctx.palette.yellow(
          result.alias !== undefined
            ? `  ${result.runningSessions.length} running session(s) of it lost the session's ` +
                `login; resume them with: ${resumeCommand(result.alias)}`
            : `  ${result.runningSessions.length} running session(s) under it lost the folder's ` +
                'login; relaunch them with: cctl claude',
        ),
      );
    }
    return lines.join('\n');
  }

  const rule = result.rule;
  if (requested === undefined || rule === undefined) {
    // One of several folders left a rule that keeps the others.
    return [
      `${subject} left its folder rule, which stays on ${rule ? foldersOf(rule) : 'its other folders'}.`,
      `  ${result.alias !== undefined ? 'That session' : folder} now uses ${nowRunsOn()}.`,
    ].join('\n');
  }

  const wasIncluded = requested.filter((id) => before?.include.includes(id) === true);
  const wasExcluded = requested.filter((id) => before?.exclude.includes(id) === true);
  const lines: string[] = [];
  if (wasIncluded.length > 0) {
    lines.push(
      `Removed ${sanitizeForTerminal(labelsOf(ctx.accounts, wasIncluded))} from what ` +
        `${foldersOf(rule)} includes.`,
    );
  }
  if (wasExcluded.length > 0) {
    lines.push(
      `Removed ${sanitizeForTerminal(labelsOf(ctx.accounts, wasExcluded))} from what ` +
        `${foldersOf(rule)} excludes: the ${isAliasRule(rule) ? 'session' : 'folder'} may use ${wasExcluded.length === 1 ? 'it' : 'them'} again.`,
    );
  }
  lines.push(...released);
  const stillReserved = wasIncluded.filter((id) => !result.released.includes(id));
  lines.push(...stillReservedLines(stillReserved, rule.id, ctx));
  lines.push(
    ...liveAndSessionLines(
      rule,
      { liveAccount: liveAfter, noWorkingAccount: liveAfter === null },
      result.runningSessions,
      ctx,
    ),
  );
  return lines.join('\n');
}

/** Read the registry after a change, for the describe* helpers. `vaultDir` names the profiles the
 *  reports print (default: this machine's). */
export async function changeContext(
  engine: Engine,
  vaultDir: string = defaultPaths().vaultDir,
): Promise<ChangeContext> {
  const picture = await readFolderPicture(engine);
  const pools = new Map<string, PoolEntryView[]>();
  for (const rule of picture.rules) pools.set(rule.id, await rulePoolView(engine, rule, picture));
  return {
    accounts: picture.accounts,
    rules: picture.allRules,
    vaultDir,
    palette: detectPalette(),
    pools,
  };
}

/** Run a rule change: an engine refusal is the whole error line (it already says what is wrong and
 *  that nothing moved); anything else escapes as a real failure. */
export async function engineCall<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof SwitchEngineError) fail(err.message);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// `cctl switch --folder`
// ---------------------------------------------------------------------------

/** The slot `cctl switch <account> --folder <folder>` targets: the slot of the rule the folder runs
 *  under (the longest match), or the global slot when no rule applies there — `ruleFolders` names
 *  which, for the report. */
export async function switchSlotForFolder(
  engine: Engine,
  folder: string,
): Promise<{ slot: SlotId; ruleFolders: string[] | null }> {
  const canonical = canonicalizeCliFolder(folder);
  const match = resolveFolderRule(canonical, await engine.listRules(), process.platform);
  return match === null
    ? { slot: 'global', ruleFolders: null }
    : { slot: ruleSlotId(match.rule.id), ruleFolders: match.rule.folders };
}

/** A refused switch in plain words: the engine's reason, that nothing changed, and what to do. */
export function describeSlotRefusal(err: SlotError, accountLabel: string): string {
  const label = sanitizeForTerminal(accountLabel);
  switch (err.code) {
    case 'slot_ambiguous':
      return `${err.message}. Nothing was changed - name the folder: cctl switch ${label} --folder <folder>.`;
    case 'live_elsewhere':
      return (
        `${err.message}. Nothing was changed - switch that slot to another account first, or ` +
        'pick an account that is free (cctl folders shows who is live where).'
      );
    case 'slot_mismatch':
      return (
        `${err.message}. Nothing was changed - pick an account that folder may use, or change its ` +
        'rule (cctl folder include / cctl folder reset).'
      );
    case 'leased':
      // The engine's words name the session and when the account comes back.
      return err.message;
    default:
      return `${err.message}. Nothing was changed - check cctl folders.`;
  }
}

/** Also used by `cctl switch`: the rule whose slot a just-switched account is now live in, with
 *  that slot in words (a parallel session's slot is not a folder's), or null when it went to the
 *  global slot. */
export async function describeSwitchedGroup(
  engine: Engine,
  accountId: string,
): Promise<{ label: string; folders: string[]; scopes: string; slot: string } | null> {
  const [rules, live] = await Promise.all([engine.listRules(), engine.liveSlots()]);
  const rule = rules.find((r) => live.get(ruleSlotId(r.id)) === accountId);
  return rule
    ? {
        label: rule.label,
        folders: rule.folders,
        scopes: describeRuleScopes(rule),
        slot: slotWordsOf(rule),
      }
    : null;
}

/** The slot `cctl switch` asserts for an account named without `--folder`: the global slot for a
 *  shared one, the rule's slot for an account one rule includes, and none for an account several
 *  rules include — the engine then takes the slot it is live in, or refuses and says to name the
 *  folder, rather than this command picking one. */
export function switchSlotOf(account: AccountView | undefined): SlotId | undefined {
  const ruleIds = account?.ruleIds ?? [];
  if (ruleIds.length === 0) return 'global';
  return ruleIds.length === 1 ? ruleSlotId(ruleIds[0]!) : undefined;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function buildFolderCommands(program: Command): void {
  const folder = program
    .command('folder')
    .description(
      'give a folder (and everything under it) its own rule over the shared pool: include, exclude, fallback, reset, rename',
    );

  // -------------------------------------------------------------------------
  // folder include
  // -------------------------------------------------------------------------
  folder
    .command('include <folder> <accounts>')
    .description(
      'reserve accounts to a folder and use them there first (comma-separated labels, emails or ids; ' +
        'always named, never the account in use)',
    )
    .option(
      '--label <label>',
      "a display name for the folder's rule, if this creates it (default: the folder)",
    )
    .action(async (folderArg: string, accountsArg: string, opts: { label?: string }) => {
      await refuseOnOlderDaemon();
      const engine = buildEngine();
      const ids = await resolveAccountArg(engine, 'include', accountsArg);
      const result = await engineCall(() =>
        engine.includeInFolder(folderArg, ids, opts.label ? { label: opts.label } : {}),
      );
      process.stdout.write(
        describeInclude(result, ids, await changeContext(engine), opts.label) + '\n',
      );
      // Wire the guard now so the rule is enforced without waiting for a daemon restart.
      await reconcileFolderGuard(engine, defaultPaths());
    });

  // -------------------------------------------------------------------------
  // folder exclude
  // -------------------------------------------------------------------------
  folder
    .command('exclude <folder> <accounts>')
    .description(
      'keep a folder off shared accounts (comma-separated); they stay usable everywhere else',
    )
    .option('--label <label>', "a display name for the folder's rule, if this creates it")
    .option(
      '--force',
      'clear the slot even while sessions run there, when an excluded account is live and nothing else is free',
    )
    .action(
      async (folderArg: string, accountsArg: string, opts: { label?: string; force?: boolean }) => {
        await refuseOnOlderDaemon();
        const engine = buildEngine();
        const ids = await resolveAccountArg(engine, 'exclude', accountsArg);
        // A parallel session refuses the exclude while it holds an account: one whose processes
        // are gone is ended first, as cctl switch does.
        for (const id of ids) await sweepBeforeLeaseRefusal(engine, defaultPaths(), id);
        const result = await engineCall(() =>
          engine.excludeInFolder(folderArg, ids, {
            ...(opts.label ? { label: opts.label } : {}),
            ...(opts.force ? { force: true } : {}),
          }),
        );
        process.stdout.write(
          describeExclude(result, ids, await changeContext(engine), opts.label) + '\n',
        );
        await reconcileFolderGuard(engine, defaultPaths());
      },
    );

  // -------------------------------------------------------------------------
  // folder reset
  // -------------------------------------------------------------------------
  folder
    .command('reset <folder> [accounts]')
    .description(
      "drop named accounts from a folder's rule; with none named, remove the rule entirely (its " +
        'included accounts return to the shared pool unless another folder includes them, and the ' +
        'folder goes back to the global slot)',
    )
    .option('--force', 'go ahead even when sessions are running under the folder')
    .action(
      async (folderArg: string, accountsArg: string | undefined, opts: { force?: boolean }) => {
        // Removing named accounts can return one live in the folder's slot to the shared pool while
        // it stays live there. Removing the whole rule clears the slot and seats nothing, so it is
        // left open: it is also how an operator backs out of rules an older daemon cannot honor.
        if (accountsArg !== undefined) await refuseOnOlderDaemon();
        const engine = buildEngine();
        // An empty account list is a usage error, never "the whole rule": removing the rule must be
        // asked for by leaving the argument out.
        const ids =
          accountsArg === undefined
            ? undefined
            : await resolveAccountArg(engine, 'reset', accountsArg);
        const rulesBefore = await engine.listRules();
        const result = await engineCall(() =>
          engine.resetFolder(folderArg, ids, opts.force ? { force: true } : {}),
        );
        const before = exactFolderRule(result.folder, rulesBefore, process.platform);
        const liveAfter =
          result.rule === undefined
            ? null
            : ((await engine.liveSlots()).get(ruleSlotId(result.rule.id)) ?? null);
        process.stdout.write(
          describeReset(result, before, liveAfter, await changeContext(engine), ids) + '\n',
        );
        // Remove the guard when the last rule is gone; keep it otherwise.
        await reconcileFolderGuard(engine, defaultPaths());
      },
    );

  folder
    .command('rename <folder> <label>')
    .description(
      "change the name a folder's rule is shown by; its accounts, slot and memory stay as they are",
    )
    .action(async (folderArg: string, label: string) => {
      const engine = buildEngine();
      await refuseProfileNameMove(engine, folderArg, label);
      const { rule, from } = await engineCall(() => engine.renameFolderRule(folderArg, label));
      process.stdout.write(describeRename(rule, from, await engine.listRules()) + '\n');
    });

  folder
    .command('fallback <folder> <state>')
    .description(
      'on (the default): once its own accounts can take no more work, a folder uses the shared ' +
        'accounts it inherits; off: it stays on its own accounts, shared ones by hand only',
    )
    .action(async (folderArg: string, state: string) => {
      if (state !== 'on' && state !== 'off') fail(`fallback is on or off, not "${state}"`);
      const on = state === 'on';
      // Off is what an older daemon would ignore; on is what it already does.
      if (!on) await refuseOnOlderDaemonFor('fallback');
      const engine = buildEngine();
      const { rule, was } = await engineCall(() => engine.setFolderFallback(folderArg, on));
      process.stdout.write(describeFallback(rule, was, on, await engine.listAllAccounts()) + '\n');
    });

  // -------------------------------------------------------------------------
  // folders
  // -------------------------------------------------------------------------
  program
    .command('folders')
    .description(
      'list every folder rule: its folders, includes, excludes, live account and pool in order',
    )
    .action(async () => {
      process.stdout.write(
        renderFolders(await readFoldersView(buildEngine()), detectPalette()) + '\n',
      );
    });

  // -------------------------------------------------------------------------
  // where
  // -------------------------------------------------------------------------
  program
    .command('where [folder]')
    .description(
      'explain which rule, account and pool a folder runs on, with the env line and a VS Code snippet',
    )
    .action(async (folderArg: string | undefined) => {
      const engine = buildEngine();
      const canonical = canonicalizeCliFolder(folderArg ?? process.cwd());
      const picture = await readFolderPicture(engine);
      const match = resolveFolderRule(canonical, picture.rules, process.platform);
      const global = await buildGlobalView(engine, picture);
      const rule =
        match === null
          ? null
          : await (async () => {
              const view = await buildRuleView(engine, match.rule, picture);
              return {
                ...view,
                matchedFolder: match.folder,
                ...profileOf(vscodeProfileNames(picture.rules).get(match.rule.id)),
                ...memoryBaseOf(view.profileDir),
              };
            })();
      const aliases = whereAliasViews(canonical, picture);
      const elsewhere =
        folderArg !== undefined &&
        folderUniquenessKey(canonical, process.platform) !==
          folderUniquenessKey(canonicalizeCliFolder(process.cwd()), process.platform);
      process.stdout.write(
        renderWhere(
          {
            folder: canonical,
            rule,
            global,
            ...(aliases.length > 0 ? { aliases } : {}),
            ...(elsewhere ? { elsewhere } : {}),
          },
          detectPalette(),
        ) + '\n',
      );
    });

  // -------------------------------------------------------------------------
  // shell-init
  // -------------------------------------------------------------------------
  program
    .command('shell-init <shell>')
    .description(`print a claude wrapper for your shell (${SUPPORTED_SHELLS.join(' | ')})`)
    .action((shell: string) => {
      if (!isSupportedShell(shell)) {
        fail(`unsupported shell "${shell}". Supported: ${SUPPORTED_SHELLS.join(', ')}.`);
      }
      // Resolve the running node + cctl entry so the PowerShell wrapper can bypass the npm .cmd shim
      // (see shellInit.ts): otherwise cmd.exe would re-expand `%*` and corrupt session arguments.
      const target = resolveShellInitTarget({ execPath: process.execPath, argv: process.argv });
      process.stdout.write(renderShellInit(shell, target));
    });

  // -------------------------------------------------------------------------
  // claude (launcher)
  // -------------------------------------------------------------------------
  // passThroughOptions (with enablePositionalOptions on the program) makes our --account/--override
  // parse only until the first operand or unknown flag, after which EVERYTHING passes through to
  // Claude Code verbatim — so `cctl claude --account x -- --model opus foo` and `cctl claude --model
  // opus` both do the right thing.
  program
    .command('claude [args...]')
    .description('launch Claude Code on the account for the current folder (or --account)')
    .option(
      '--account <ref>',
      'run a specific account in this terminal: on the slot where it is live (the global slot, ' +
        "the slot of the rule this launch runs under or of a named session it opens, or a folder's " +
        "slot it is reserved to), following that slot's switches; else in a parallel session of " +
        'its own (out of the pool and never auto-switched until this terminal exits)',
    )
    .option('--override', 'allow this session in a folder whose rule runs on a DIFFERENT slot')
    .helpOption(false)
    .allowUnknownOption(true)
    .passThroughOptions()
    .action(async (args: string[], opts: { account?: string; override?: boolean }) => {
      await runClaude({
        ...(opts.account !== undefined ? { account: opts.account } : {}),
        override: Boolean(opts.override),
        args,
      });
    });
}

/**
 * The stderr banner line shown when a per-launch relaxation is in effect. Emitted by the launcher
 * itself — not only via the guard's UserPromptSubmit systemMessage — because Claude Code drops that
 * systemMessage in a headless (`-p` / SDK) run, where the guard warning would otherwise be invisible;
 * this line is the reliable signal in every mode. It names the actual session cwd, where the
 * relaxation applies, rather than the account's own folder. Both inputs pass sanitizeForTerminal
 * at this sink so a crafted label/path cannot inject terminal control sequences. `reservedTo` words
 * an --account launch the way the guard's own notice does: an account whose rule holds a session
 * alias is reserved to its rule, one whose rule holds only folders to its folders.
 */
export function relaxationBannerLine(
  kind: 'override' | 'explicit' | 'account',
  label: string,
  cwd: string,
  reservedTo: 'folders' | 'rule' = 'folders',
  outranked?: { via: 'alias' | 'folder'; folder: string; alias: string | null },
): string {
  const safeLabel = sanitizeForTerminal(label);
  const safeCwd = sanitizeForTerminal(cwd);
  if (kind === 'account') {
    // --account on the global slot over the rule here, which would refuse that account there: for
    // this session only. An alias rule's session can keep the account by a rule of its own.
    const folder = sanitizeForTerminal(outranked?.folder ?? cwd);
    if (outranked?.via === 'alias') {
      const alias = sanitizeForTerminal(outranked.alias ?? '');
      // The command is printed to be pasted: an alias or label with a space must stay one argument.
      const command =
        `cctl session include ${shellQuoteArg(alias, process.platform)} ` +
        shellQuoteArg(safeLabel, process.platform);
      return (
        `cctl: --account outranks the rule of session "${alias}" in ${folder} for this session ` +
        `only. To keep this session on ${safeLabel}, run: ${command}\n`
      );
    }
    return `cctl: --account outranks the folder rule of ${folder} for this session only.\n`;
  }
  return kind === 'override'
    ? `cctl: --override in effect: allowing ${safeLabel} in ${safeCwd}, whose folder rule runs ` +
        `on a different slot.\n`
    : `cctl: --account in effect: ${safeLabel} is reserved to its ${reservedTo}; running it in ` +
        `${safeCwd} on purpose.\n`;
}

/**
 * Refuse a launch into a rule's slot while a daemon that predates folder rules runs, unless the slot
 * already holds one of the rule's own included accounts with a working login: making the slot live
 * would otherwise seat (or keep) a SHARED account there, which that daemon could put live in the
 * global slot as well. An included account kept where it is seats nothing new.
 */
async function refuseSeatingUnderOlderDaemon(engine: Engine, rule: FolderRule): Promise<void> {
  const reason = await olderDaemonRunning();
  if (reason === undefined) return;
  const [live, accounts] = await Promise.all([engine.liveSlots(), engine.listAllAccounts()]);
  const liveId = live.get(ruleSlotId(rule.id)) ?? null;
  const working = accounts.find((a) => a.id === liveId)?.quarantined === false;
  if (liveId !== null && rule.include.includes(liveId) && working) return;
  fail(`${reason}. Nothing was changed.`);
}

/** How long `cctl claude` waits for another cctl process (the daemon) that is moving the session it
 *  was asked to open: a move is a stop, a resume and a confirm, seconds each. */
const BACKGROUND_LOCK_WAIT_MS = 90_000;

/** The background-service host `cctl claude` reads and drives: built as the daemon builds its own
 *  (see backgroundHostOptions), so it reads the main config dir cctl resolved and runs every command
 *  against that same dir's service, and takes the locks the daemon takes. */
function launcherBackgroundHost(paths: Paths): ClaudeBackgroundHost {
  return createClaudeBackgroundHost(backgroundHostOptions(paths));
}

/** A folder's canonical key, leniently: a path with no canonical form is keyed as spelled. */
function folderKeyOf(folder: string, platform: NodeJS.Platform): string {
  return folderKey(canonicalOrSpelled(folder, platform), platform);
}

/** The usage the daemon last recorded for an account, as the move judgment reads it: no store yet,
 *  or no snapshot in it, is an account never polled (no limits, so able); a store that cannot be
 *  read says nothing (`undefined`: not known to be able). */
export function lastUsageOf(
  account: AccountView,
  dbPath: string = daemonDbPath(),
): AccountUsageInput | undefined {
  let limits: AccountUsage['limits'] = [];
  if (existsSync(dbPath)) {
    let store: Store | undefined;
    try {
      store = new Store(dbPath);
      const row = store.latestUsageSnapshot(account.id);
      if (row !== undefined) limits = (JSON.parse(row.json) as AccountUsage).limits ?? [];
    } catch {
      return undefined;
    } finally {
      store?.close();
    }
  }
  return timelineInputFromWire([
    {
      accountId: account.id,
      label: account.label,
      active: true,
      quarantined: account.quarantined,
      limits,
    },
  ])[0]!;
}

/** The folders `claude --resume <title>` searches from a folder, as Claude Code searches them: the
 *  folder, every worktree of its git repository (`git worktree list`), and the worktrees Claude
 *  Code makes under it (`.claude/worktrees/*`). A folder outside any repository is searched alone. */
async function titleFolders(cwd: string): Promise<string[]> {
  const listed = await new Promise<string>((resolve) =>
    execFile(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd, timeout: 5_000, windowsHide: true },
      (err, stdout) => resolve(err ? '' : stdout),
    ),
  );
  const worktrees = listed
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
  let own: string[] = [];
  try {
    own = readdirSync(join(cwd, '.claude', 'worktrees')).map((n) =>
      join(cwd, '.claude', 'worktrees', n),
    );
  } catch {
    // No worktrees of Claude Code's here.
  }
  return [cwd, ...worktrees, ...own];
}

/** Ctrl-C held off around a move from the moment it commits: between the stop and the resume the
 *  session runs nowhere, so a move interrupted there would leave it stopped. Its checks before that
 *  touch nothing, and Ctrl-C there ends cctl as usual. Once the move holds them, the signals that
 *  would end cctl (Ctrl-C, Ctrl-Break, a closing terminal) are taken and said once; the move then
 *  finishes or puts the session back, and `interrupted` tells the launch to open nothing after it.
 *  A closing window is not waited on for long (Windows ends a process a few seconds after its
 *  console closes), so the line says how to bring the session back should that cut the move off. */
function moveShield(say: (line: string) => void): {
  shield: RouteContext['shield'];
  interrupted: () => boolean;
} {
  let interrupted = false;
  const signals: NodeJS.Signals[] =
    process.platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGHUP'];
  let recovery: (() => string | undefined) | undefined;
  const onSignal = (): void => {
    if (!interrupted) {
      // Said once, with the way back in case the window closes before the move ends.
      const hint = recovery?.();
      say(
        'cctl: finishing the move first; stopping now would leave the session stopped.' +
          (hint !== undefined
            ? ` If this window closes before it finishes, bring it back with: ${hint}`
            : ''),
      );
    }
    interrupted = true;
  };
  return {
    async shield(fn, note) {
      recovery = note;
      let holding = false;
      const hold = (): void => {
        if (holding) return;
        holding = true;
        for (const sig of signals) process.on(sig, onSignal);
      };
      try {
        return await fn(hold);
      } finally {
        if (holding) for (const sig of signals) process.off(sig, onSignal);
      }
    },
    interrupted: () => interrupted,
  };
}

/**
 * What the background-session routing needs from the engine (see backgroundAttach.ts): where a
 * session in a folder belongs — the slot `cctl claude` would launch in there, made live as a launch
 * there makes it, behind the same older-daemon fence — and any config dir in words.
 */
function routeContext(
  engine: Engine,
  paths: Paths,
  host: ClaudeBackgroundHost,
  daemonRunning: boolean,
  shield: RouteContext['shield'],
  launchRule: () => Promise<LaunchRuleDecision>,
): RouteContext {
  const platform = process.platform;
  const profileOf = (ruleId: string): string => ruleProfilePath(paths.vaultDir, ruleId);
  return {
    host,
    cwd: process.cwd(),
    platform,
    sameFolder: (a, b) => folderKeyOf(a, platform) === folderKeyOf(b, platform),
    titleFolders,
    // The rule the launch itself runs under — the same decision the launch makes below (a named
    // session's alias rule first), so what is checked for trap rows is where it really opens.
    async launchConfigDir() {
      const { match } = await launchRule();
      return match === null ? null : profileOf(match.rule.id);
    },
    shield,
    async homeOf(cwd, sessionId) {
      const match = await ruleOfSession(engine, cwd, sessionId, platform);
      if (match === null) return { configDir: null, movable: false };
      const rule = match.rule;
      const configDir = profileOf(rule.id);
      await refuseSeatingUnderOlderDaemon(engine, rule);
      let live: RuleLiveResult;
      try {
        live = await engine.ensureRuleLive(rule.id);
      } catch (err) {
        if (err instanceof SwitchEngineError) {
          return { configDir, movable: false, unusable: err.message };
        }
        throw err;
      }
      if (live.noWorkingAccount || live.liveAccount === null) {
        const picture = await readFolderPicture(engine);
        const why = nothingUsableReason(await rulePoolView(engine, rule, picture));
        return {
          configDir,
          movable: false,
          unusable: `${match.folder} has a folder rule, but no account it may use is usable: ${why}`,
        };
      }
      const account = (await engine.listAllAccounts()).find((a) => a.id === live.liveAccount);
      const usage = account !== undefined ? lastUsageOf(account) : undefined;
      return {
        configDir,
        movable: isMoveTarget(rule.include, live.liveAccount, usage, Date.now()),
      };
    },
    async view(configDir) {
      const [rules, live, accounts] = await Promise.all([
        engine.listRules(),
        engine.liveSlots(),
        engine.listAllAccounts(),
      ]);
      const labelIn = (slot: SlotId): string | undefined => {
        const id = live.get(slot) ?? null;
        return id === null ? undefined : labelOf(accounts, id);
      };
      const named = (account: string | undefined, slot: string): ConfigView =>
        account !== undefined ? { account: sanitizeForTerminal(account), slot } : { slot };
      if (configDir === null) return named(labelIn('global'), 'the global slot');
      const key = folderKeyOf(configDir, platform);
      const rule = rules.find((r) => folderKeyOf(profileOf(r.id), platform) === key);
      if (rule === undefined) {
        return { slot: 'the profile of a folder rule since removed', removed: true };
      }
      if (isLeaseRule(rule)) {
        return {
          ...named(labelIn(ruleSlotId(rule.id)), slotName(ruleSlotId(rule.id), rules)),
          parallel: true,
        };
      }
      return named(labelIn(ruleSlotId(rule.id)), `the folder slot of ${foldersOf(rule)}`);
    },
    daemonRunning,
    say: (line) => process.stderr.write(`${sanitizeForTerminal(line)}\n`),
    lockWaitMs: BACKGROUND_LOCK_WAIT_MS,
    timing: {
      clock: () => performance.now(),
      confirmTimeoutMs: DEFAULT_CONFIRM_TIMEOUT_MS,
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      // Only a way back that failed is logged by a move; it reaches the operator as one line.
      logger: {
        debug: () => {},
        info: () => {},
        warn: (_obj, msg) => process.stderr.write(`cctl: ${String(msg)}\n`),
        error: (_obj, msg) => process.stderr.write(`cctl: ${String(msg)}\n`),
      },
    },
  };
}

/** A folder's canonical path, or the path as spelled when it has none. */
function canonicalOrSpelled(folder: string, platform: NodeJS.Platform): string {
  return canonicalOrRaw(folder, { platform, cwd: process.cwd() });
}

/**
 * The rule a Claude Code session working in `cwd` runs under: with a session id whose transcript
 * records a custom title, the alias rule of that title in the folder the conversation was recorded
 * in (decided as the guard decides it), else the folder rule of `cwd`. Leniently canonicalized; a
 * transcript that cannot be read leaves the folder rule deciding (the guard still judges the real
 * title).
 */
async function ruleOfSession(
  engine: Engine,
  cwd: string,
  sessionId: string | undefined,
  platform: NodeJS.Platform,
): Promise<{ rule: FolderRule; folder: string } | null> {
  const rules = await engine.listRules();
  const folder = canonicalOrSpelled(cwd, platform);
  if (sessionId !== undefined && rules.some((r) => (r.aliases ?? []).length > 0)) {
    const paths = defaultPaths();
    const identity = (
      await sessionIdentities(paths.claudeDir, [sessionId]).catch(
        () => new Map<string, SessionIdentity>(),
      )
    ).get(sessionId.toLowerCase());
    const title = identity?.unreadable === true ? null : (identity?.customTitle ?? null);
    if (identity !== undefined && title !== null && title.trim() !== '') {
      const recorded = recordedFolderFor(
        { folder: identity.folder, dirName: identity.dirName ?? '' },
        { spelled: cwd, canonical: folder },
        (f) => canonicalOrSpelled(f, platform),
      );
      const match = resolveSessionRule(folder, title, rules, platform, recorded);
      return match === null ? null : { rule: match.rule, folder: match.folder };
    }
  }
  return resolveFolderRule(folder, rules, platform);
}

/** The launch slot for a config dir the routing chose: its account and slot for the banner, and the
 *  profile it runs in. */
async function slotOfConfig(ctx: RouteContext, configDir: string | null): Promise<LaunchSlot> {
  const view = await ctx.view(configDir);
  const label = view.account ?? 'no account';
  return configDir === null
    ? { kind: 'global', label, context: view.slot }
    : { kind: 'group', profileDir: configDir, label, context: view.slot };
}

/** Whether cctl's daemon is running (its heartbeat is fresh). */
async function daemonIsRunning(): Promise<boolean> {
  try {
    return (await readHeartbeat(daemonHeartbeatPath())).state === 'alive';
  } catch {
    return false;
  }
}

/** Orchestrate `cctl claude`: resolve the slot (explicit account > folder rule > global), make it
 *  live, print the one-line banner, and spawn the real executable. Arguments that reach a background
 *  session (`attach <session>`, `--resume <session>`, `stop|rm <session>`, the picker, the agents
 *  view) are first routed to where that session runs or belongs, or checked against the slot's
 *  rows (see backgroundAttach.ts). */
async function runClaude(opts: {
  account?: string;
  override: boolean;
  args: string[];
}): Promise<void> {
  // Refused before anything is read or started, on every platform: Claude Code would start copies
  // of this session without end (see selfRelaunchingWord).
  const relaunching = selfRelaunchingWord(opts.args);
  if (relaunching !== undefined) fail(selfRelaunchRefusal(relaunching));
  const engine = buildEngine();
  const paths = defaultPaths();
  const platform = process.platform;
  const profRoot = profilesRoot(paths.vaultDir);

  // The rule a launch with no explicit account runs under (THE precedence rule over the session
  // Claude Code's own arguments open), decided once: the background routing's trap check and the
  // slot choice below must agree on it, and its note is printed once.
  let launchRuleMemo: Promise<LaunchRuleDecision> | undefined;
  const launchRule = (): Promise<LaunchRuleDecision> =>
    (launchRuleMemo ??= (async () => {
      const decision = await resolveLaunchRule({
        ...launchSessionContext({
          cwd: process.cwd(),
          claudeDir: paths.claudeDir,
          platform,
          canonicalLaunch: canonicalizeCliFolder,
        }),
        args: opts.args,
        rules: await engine.listRules(),
        platform,
      });
      if (decision.note !== null) process.stderr.write(decision.note);
      return decision;
    })());

  // Folder profiles never exist on macOS (folder rules are refused there), so nothing is routed.
  const request = platform === 'darwin' ? undefined : parseBackgroundRequest(opts.args);
  let routing: { ctx: RouteContext; decision: RouteDecision } | undefined;
  const route = async (mode: RouteMode): Promise<RouteDecision> => {
    const say = (line: string): void => void process.stderr.write(`${sanitizeForTerminal(line)}\n`);
    const guard = moveShield(say);
    const ctx = routeContext(
      engine,
      paths,
      launcherBackgroundHost(paths),
      await daemonIsRunning(),
      guard.shield,
      launchRule,
    );
    const decision = await routeBackgroundLaunch(request!, ctx, mode);
    if (guard.interrupted()) {
      // Asked to stop while a move ran: the move finished (or put the session back), and nothing is
      // opened after it.
      if ('hold' in decision) decision.hold?.lock.release();
      say('cctl: interrupted; not opening the session.');
      process.exitCode = 130;
      return { kind: 'refuse', message: '' };
    }
    if (decision.kind === 'refuse') fail(decision.message);
    routing = { ctx, decision };
    return decision;
  };
  // Without --account or --override the launch follows the session: it opens where the session
  // belongs, or where it runs while it cannot move there.
  if (request !== undefined && opts.account === undefined && !opts.override) {
    const decision = await route({ kind: 'follow' });
    // Interrupted while a move ran (any other refusal has ended the command already).
    if (decision.kind === 'refuse') return;
    if (decision.kind === 'open') {
      await launchRouted(routing!.ctx, decision, profRoot);
      return;
    }
  }

  let slot: LaunchSlot;
  let explicit = false;
  // What an explicit reserved account is reserved to, for the --account banner.
  let reservedTo: 'folders' | 'rule' = 'folders';
  // Set when --account runs on the global slot over the rule here, which would refuse it: the line
  // that says so, and the override token that lets the guard through for this session only.
  let outranks: string | undefined;
  // Set when --account runs as a parallel session: what was planned, and the account.
  let parallel: { plan: LeasePlan; account: AccountView; launchRuleId: string | null } | undefined;

  if (opts.account !== undefined) {
    const acct = await resolveAcrossAll(engine, opts.account);
    const label = sanitizeForTerminal(acct.label);
    // The rule this launch runs under here (THE precedence rule over the session the arguments
    // open): the slot --account outranks, and the one a shared account may already serve.
    const { match, alias } = await launchRule();
    const launchRuleId = match?.rule.id ?? null;
    const plan = await planAccountSlot(engine, paths, acct.id, launchRuleId);
    if (plan.kind === 'refused') fail(sanitizeForTerminal(plan.message));
    switch (plan.kind) {
      case 'global': {
        slot = {
          kind: 'global',
          label: acct.label,
          context: 'the global slot; this session follows global switches',
        };
        if (plan.overrides && match !== null) {
          // The rule here refuses this account on the global slot; --account outranks it, for this
          // session only. A background session would outlive the token that says so.
          const scope =
            match.via === 'alias'
              ? `the rule of session "${alias ?? ''}" in ${match.folder}`
              : `the folder rule of ${match.folder}`;
          if (startsBackgroundSession(opts.args)) {
            fail(
              `${label} runs here on the global slot only because --account outranks ` +
                `${sanitizeForTerminal(scope)}, and that lasts only as long as this terminal; "--bg" ` +
                'starts a background session that outlives it. To give a named session its own ' +
                `account, run: cctl session include <name> ${label}`,
            );
          }
          outranks = relaxationBannerLine('account', acct.label, process.cwd(), 'folders', {
            via: match.via,
            folder: match.folder,
            alias,
          });
        }
        break;
      }
      case 'rule': {
        const rule = await engine.getRule(plan.ruleId);
        if (rule === undefined)
          fail(`${label} changed slots while this launch started; run it again.`);
        // A reserved account live in a rule that includes it, or a shared account live in this
        // launch's rule slot (its fallback): no switch, the slot as it is. The reserved one is
        // relaxed into this folder by today's explicit token; the rule's own account needs none.
        const reserved = (acct.ruleIds ?? []).includes(rule.id);
        explicit = reserved && rule.id !== launchRuleId;
        reservedTo = (rule.aliases?.length ?? 0) > 0 ? 'rule' : 'folders';
        slot = {
          kind: 'group',
          profileDir: ruleProfilePath(paths.vaultDir, rule.id),
          label: acct.label,
          context: isAliasRule(rule)
            ? `the slot of ${describeRuleScopes(rule)}; this session follows that rule's switches`
            : `the folder slot of ${describeRuleScopes(rule)}; this session follows that folder's switches`,
        };
        break;
      }
      case 'lease': {
        // Everything that can refuse a parallel session is checked before anything is claimed.
        const refusal = leaseArgRefusal(opts.args, label);
        if (refusal !== undefined) fail(refusal);
        // An older install first: when the running daemon is that install's (its autostart starts
        // it), restarting the daemon would only bring the same build back.
        const install = olderInstallReason();
        if (install !== undefined) fail(`${sanitizeForTerminal(install)}. Nothing was changed.`);
        await refuseOnOlderDaemonFor('lease');
        // A session the arguments open that runs in a background service is never taken from it,
        // and --account cannot move it there: refused before the claim.
        if (request !== undefined) {
          const decision = await route({ kind: 'fixed', configDir: plan.profileDir });
          if (decision.kind === 'refuse') return;
          if (decision.kind === 'open') {
            decision.hold?.lock.release();
            const short = openedSessionRef(decision.args) ?? requestRef(request) ?? '';
            const where = (await routing!.ctx.view(decision.configDir)).slot;
            fail(
              `session ${sanitizeForTerminal(short)} runs in the background on ` +
                `${sanitizeForTerminal(where)}; --account cannot move a running session. Open it ` +
                `where it runs: cctl claude attach ${sanitizeForTerminal(short)}`,
            );
          }
        }
        parallel = { plan, account: acct, launchRuleId };
        slot = {
          kind: 'group',
          profileDir: plan.profileDir,
          label: acct.label,
          context: 'parallel session, this terminal only',
        };
        break;
      }
    }
  } else {
    // No explicit account: THE precedence rule decides — the alias rule of the session Claude Code's
    // own arguments open (matched in the folder that session is recorded in), else the cwd's folder
    // rule, else global — unless --override asks for the global account here on purpose (the guard
    // honors that launch's token for this session). The argv is only read here; it is passed to the
    // child untouched below.
    let match: { rule: FolderRule; folder: string; via: 'alias' | 'folder' } | null = null;
    let alias: string | null = null;
    if (!opts.override) {
      const decision = await launchRule();
      match = decision.match;
      alias = decision.alias;
    }
    if (match !== null) {
      // How the rule is named: the folder, or the named session in its folder.
      const scope =
        match.via === 'alias' ? `session "${alias ?? ''}" in ${match.folder}` : match.folder;
      const rule = match.rule;
      await refuseSeatingUnderOlderDaemon(engine, rule);
      let live;
      try {
        live = await engine.ensureRuleLive(rule.id);
      } catch (err) {
        if (err instanceof SwitchEngineError) fail(err.message);
        throw err;
      }
      if (live.noWorkingAccount || live.liveAccount === null) {
        const picture = await readFolderPicture(engine);
        const why = nothingUsableReason(await rulePoolView(engine, rule, picture));
        fail(
          `${sanitizeForTerminal(scope)} has ${match.via === 'alias' ? 'a rule' : 'a folder rule'}, ` +
            `but no account it may use is usable: ${why}.`,
        );
      }
      const liveLabel = labelOf(await engine.listAllAccounts(), live.liveAccount);
      slot = {
        kind: 'group',
        profileDir: ruleProfilePath(paths.vaultDir, rule.id),
        label: liveLabel,
        context: `${scope} ${match.via === 'alias' ? 'rule' : 'folder rule'}`,
      };
    } else {
      const globalLive = await engine.getActiveId('global');
      const label =
        (globalLive
          ? (await engine.listAccounts()).find((a) => a.id === globalLive)?.label
          : null) ?? 'the shared account';
      slot = { kind: 'global', label, context: 'global' };
    }
  }

  // With the slot chosen by --account or --override, the session is not moved, but it is still never
  // taken from the service that runs it: an open there would kill it where it runs.
  if (request !== undefined && routing === undefined) {
    const decision = await route({
      kind: 'fixed',
      configDir: slot.kind === 'group' ? (slot.profileDir ?? null) : null,
    });
    if (decision.kind === 'refuse') return;
    if (decision.kind === 'open') {
      await launchRouted(routing!.ctx, decision, profRoot);
      return;
    }
  }
  const hold = routing?.decision.kind === 'pass' ? routing.decision.hold : undefined;
  const holdHost = routing?.ctx.host;
  if (parallel !== undefined) {
    await runParallelSession({
      engine,
      paths,
      profRoot,
      slot,
      override: opts.override,
      args: opts.args,
      plan: parallel.plan,
      account: parallel.account,
      launchRuleId: parallel.launchRuleId,
      holdHost: holdHost ?? NO_JOURNAL,
      hold,
    });
    return;
  }
  await runHolding(holdHost ?? NO_JOURNAL, hold, (spawned) =>
    launchOnSlot({
      slot,
      explicit,
      reservedTo,
      override: opts.override,
      ...(outranks !== undefined ? { outranks } : {}),
      args: opts.args,
      paths,
      profRoot,
      onSpawn: spawned,
    }),
  );
}

/** A plan that runs `--account` as a parallel session. */
type LeasePlan = Extract<SessionSlotPlan, { kind: 'lease' }>;

/**
 * Where `cctl claude --account` runs (see the engine's planSessionSlot), after ending the parallel
 * sessions whose processes are gone: a quick check whenever one exists, and the full check of this
 * account's own before planning a join (with no daemon, nothing else would end one whose terminal
 * was closed). A check that fails decides nothing: the plan follows.
 */
async function planAccountSlot(
  engine: Engine,
  paths: Paths,
  accountId: string,
  launchRuleId: string | null,
): Promise<SessionSlotPlan> {
  const probe = cliLeaseProbe(paths) ?? NO_LEASE_WORKERS;
  if ((await engine.listRules()).some(isLeaseRule)) {
    await engine.sweepLeases({ mode: 'quick', probe }).catch(() => undefined);
  }
  const plan = await engine.planSessionSlot(accountId, { launchRuleId });
  if (plan.kind !== 'lease' || !plan.join) return plan;
  await engine.sweepLeases({ mode: 'full', only: accountId, probe }).catch(() => undefined);
  return engine.planSessionSlot(accountId, { launchRuleId });
}

/** The background workers of a platform with no parallel sessions: none. */
const NO_LEASE_WORKERS: LeaseOccupancyProbe = () => Promise.resolve([]);

/** The session an `open` route names in its arguments (`attach <id>`), if any. */
function openedSessionRef(args: readonly string[]): string | undefined {
  const at = args.indexOf('attach');
  return at >= 0 ? args[at + 1] : undefined;
}

/** The session a background request names, if it names one. */
function requestRef(request: BackgroundRequest): string | undefined {
  return 'ref' in request ? request.ref : undefined;
}

/**
 * Run Claude Code as a parallel session: the account in a slot of its own, in this terminal only.
 * From before the claim until the release returns, the signals that would end this process (Ctrl-C,
 * and on Windows Ctrl-Break and a closing console) are held, so an extra Ctrl-C after Claude Code
 * exits, or closing the tab, cannot cut the release short. The claim decides again under the lock;
 * a slot it no longer plans as a parallel session claims nothing and is refused. Claude Code's
 * process is recorded as a holder once spawned (retried while it runs, see trackChildHolder). The
 * release always runs, on a failed launch too, and never changes the exit code; when it cannot end
 * the session (a roster it cannot read, background workers, a lock it cannot take) it says so, and
 * the daemon's next poll or the next refusing command finishes the job.
 */
async function runParallelSession(input: {
  engine: Engine;
  paths: Paths;
  profRoot: string;
  slot: LaunchSlot;
  override: boolean;
  args: string[];
  plan: LeasePlan;
  account: AccountView;
  launchRuleId: string | null;
  holdHost: Parameters<typeof runHolding>[0];
  hold: Parameters<typeof runHolding>[1];
}): Promise<void> {
  const { engine, paths, account } = input;
  const label = sanitizeForTerminal(account.label);
  // The account's name when a later line is printed: it can be renamed while the session runs, and
  // every command such a line suggests must still resolve.
  const labelNow = async (): Promise<string> => {
    try {
      const now = (await engine.listAllAccounts()).find((a) => a.id === account.id)?.label;
      return now === undefined ? label : sanitizeForTerminal(now);
    } catch {
      return label;
    }
  };
  const say = (line: string): void => void process.stderr.write(`${line}\n`);
  const shield = holdLeaseSignals();
  try {
    const me = selfHolder('launcher');
    let claim: SessionSlotClaim;
    try {
      claim = await engine.claimSessionSlot(account.id, me, { launchRuleId: input.launchRuleId });
    } catch (err) {
      input.hold?.lock.release();
      if (err instanceof SwitchEngineError) fail(sanitizeForTerminal(err.message));
      throw err;
    }
    if (claim.kind !== 'lease') {
      // Live elsewhere by the time the lock was held: nothing was claimed.
      input.hold?.lock.release();
      fail(`${label} changed slots while this launch started; run it again.`);
    }
    // The guard on disk is this build's, or none when parallel sessions are all there is.
    await reconcileFolderGuard(engine, paths);
    // What else runs on the session now: other terminals, and background sessions its profile's
    // service hosts (which no terminal shows).
    const shared: string[] = [];
    const terminals = claim.joined ? claim.otherTerminals : 0;
    const background = claim.joined ? (claim.otherBackground ?? 0) : 0;
    const leftover = claim.joined ? (claim.otherLeftover ?? 0) : 0;
    if (terminals > 0) shared.push(`${terminals} other terminal${terminals === 1 ? '' : 's'}`);
    if (background > 0) {
      shared.push(`${background} background session${background === 1 ? '' : 's'}`);
    }
    if (leftover > 0) {
      shared.push(`${leftover} Claude Code process${leftover === 1 ? '' : 'es'} left running`);
    }
    const slot: LaunchSlot = {
      ...input.slot,
      profileDir: claim.profileDir,
      context:
        shared.length > 0
          ? `parallel session, this terminal only; shared with ${joinWords(shared)}`
          : 'parallel session, this terminal only',
    };
    const child = trackChildHolder({
      add: (holders) => engine.addLeaseHolders(claim.ruleId, holders),
      say,
      label: labelNow,
    });
    const probe = cliLeaseProbe(paths) ?? NO_LEASE_WORKERS;
    try {
      await runHolding(input.holdHost, input.hold, (spawned) =>
        launchOnSlot({
          slot,
          explicit: false,
          reservedTo: 'folders',
          override: input.override,
          parallel: true,
          args: input.args,
          paths,
          profRoot: input.profRoot,
          onSpawn: (pid) => {
            spawned?.(pid);
            child.record(pid);
          },
        }),
      );
    } finally {
      child.stop();
      await child.settled();
      await releaseParallelSession(
        engine,
        claim.ruleId,
        [me, ...child.holders()],
        probe,
        await labelNow(),
      );
    }
  } finally {
    shield.release();
  }
}

/** Release this terminal's holders of a parallel session, saying what is left to do when it could
 *  not end it. Never throws and never touches the exit code. */
async function releaseParallelSession(
  engine: Engine,
  ruleId: string,
  holders: LeaseHolder[],
  probe: LeaseOccupancyProbe,
  label: string,
): Promise<void> {
  const later = (reason: string, fix?: string): void =>
    void process.stderr.write(
      `cctl: could not return ${label} to the pool yet (${sanitizeForTerminal(reason)}); ` +
        (fix ??
          // The next check can find a Claude Code this session left running, which then keeps the
          // account: it is never promised back unconditionally.
          `the daemon checks again on its next poll (with no daemon, the next cctl claude ` +
            `--account ${label} or cctl switch ${label} does): it then returns ${label} to the ` +
            `pool, or, if a Claude Code process started from this session still runs on its ` +
            `profile, keeps ${label} reserved until that exits (cctl doctor names it).`) +
        '\n',
    );
  try {
    const released = await engine.releaseLease(ruleId, holders, probe);
    if (released.heldBy !== undefined && released.heldBy.length > 0) {
      // A Claude Code this session started (a backgrounded `claude -p`) outlived it on its
      // profile: it holds the account now, and nothing ends the session while it runs.
      const one = released.heldBy.length === 1;
      const pids = released.heldBy.join(', ');
      const alsoBackground = released.deferredToBackground
        ? ', and so do the background session(s) this session started'
        : '';
      process.stderr.write(
        `cctl: ${label} stays reserved: Claude Code process${one ? '' : 'es'} ` +
          `${pids}, started from this session, still run${one ? 's' : ''} ` +
          `on its profile and may use its login${alsoBackground}. It rejoins the pool when ` +
          `${one ? 'that process exits' : 'they exit'}; to free it now, ` +
          `end ${one ? 'it' : 'them'} (pid ${pids}).\n`,
      );
    } else if (released.deferredToBackground) {
      process.stderr.write(
        `cctl: ${label} stays reserved while the background session(s) this session started ` +
          'run; it rejoins the pool when they end.\n',
      );
    } else if (released.deferred === 'login_unadopted') {
      later(
        LEASE_DEFER_WORDS.login_unadopted,
        `log in again with cctl accounts relogin ${label}, which writes a fresh login of ` +
          `${label} over it; the next check then frees the account.`,
      );
    } else if (released.deferred !== undefined) {
      later(LEASE_DEFER_WORDS[released.deferred]);
    }
  } catch (err) {
    later(err instanceof Error ? err.message : String(err));
  }
}

/** Phrases joined as a list: "a", "a and b", "a, b and c". */
function joinWords(parts: readonly string[]): string {
  return parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)!}`;
}

/** Why a release was deferred, in words. */
const LEASE_DEFER_WORDS: Record<LeaseDeferReason, string> = {
  roster_unreadable: 'its background-session roster could not be read',
  no_probe: 'its background-session roster could not be read',
  processes_unreadable:
    'the process list that shows what still runs on its profile could not be read',
  slot_untrusted: 'its slot has an unfinished change',
  login_unadopted: 'its slot holds a login that could not be saved to the vault',
  teardown_failed: 'ending it failed part-way',
};

/** A host for {@link runHolding} when nothing is held. */
const NO_JOURNAL = { attachedBy: () => Promise.resolve(false) };

/** The real executable, located and classified, or the command fails saying why. */
function claudeLaunchTarget(platform: NodeJS.Platform): { command: string; prefixArgs: string[] } {
  const candidate = findClaudeOnPath({ platform });
  if (candidate === undefined) {
    fail('could not find `claude` on PATH. Install Claude Code, or add its directory to PATH.');
  }
  const target = resolveLaunchTarget(candidate, { platform, readFileSync });
  if (target.kind === 'refused') fail(target.reason);
  return target;
}

/** Whether a global launch drops an inherited CLAUDE_CONFIG_DIR: only one naming a folder profile
 *  (see configDirPointsIntoProfiles), so a session started from inside one lands on the main dir. */
function dropsInheritedConfigDir(slot: LaunchSlot, profRoot: string): boolean {
  return (
    slot.kind === 'global' &&
    configDirPointsIntoProfiles(process.env.CLAUDE_CONFIG_DIR, profRoot, {
      platform: process.platform,
      cwd: process.cwd(),
      realpath: (p) => realpathSync.native(p),
    })
  );
}

/**
 * Run what the background-session routing chose: Claude Code under that config dir, with the
 * routing's arguments, behind the same banner as any launch. The config dir is named exactly as the
 * routing's own commands named it (see ClaudeBackgroundHost.configEnv), whatever CLAUDE_CONFIG_DIR
 * this shell inherited, so the terminal opens the service the session was found in. No relaxation
 * token is minted: opening a running background session starts no session of its own, and the
 * session keeps the environment it was started with.
 */
async function launchRouted(
  ctx: RouteContext,
  decision: Extract<RouteDecision, { kind: 'open' }>,
  profRoot: string,
): Promise<void> {
  await runHolding(ctx.host, decision.hold, async (spawned) => {
    const target = claudeLaunchTarget(process.platform);
    const slot = await slotOfConfig(ctx, decision.configDir);
    const env = buildLaunchEnv({
      baseEnv: process.env,
      slot,
      dropInheritedConfigDir: true,
      profilesRoot: profRoot,
    });
    // The slot is the one this config dir holds, so naming the dir as the routing named it keeps
    // the memory base buildLaunchEnv gave the slot.
    const named = ctx.host.configEnv(decision.configDir);
    if (named !== undefined) env.CLAUDE_CONFIG_DIR = named;
    process.stderr.write(
      `cctl: Claude Code on ${sanitizeForTerminal(slot.label)} (${sanitizeForTerminal(slot.context)})\n`,
    );
    try {
      process.exitCode = await spawnClaude({
        command: target.command,
        args: [...target.prefixArgs, ...decision.args],
        env,
        onSpawn: spawned,
      });
    } catch (err) {
      fail(`failed to launch Claude Code: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

/** The launch itself, on the slot `cctl claude` resolved: the banner, the relaxation tokens, and the
 *  real executable with the operator's arguments. */
async function launchOnSlot(input: {
  slot: LaunchSlot;
  explicit: boolean;
  /** What an explicit account is reserved to (see relaxationBannerLine). */
  reservedTo: 'folders' | 'rule';
  override: boolean;
  /** The line saying --account outranks the rule here, which would refuse the account on the
   *  global slot: printed, and an override token minted, for this session only. */
  outranks?: string;
  /** A parallel session. A current guard lets its profile through without a token; both tokens are
   *  minted anyway for a guard older than parallel sessions, which reads the slot as a plain rule
   *  slot. No relaxation line is printed: nothing is relaxed. */
  parallel?: boolean;
  args: string[];
  paths: Paths;
  profRoot: string;
  /** Told the pid of the Claude Code it starts (see runHolding). */
  onSpawn?: (pid: number) => void;
}): Promise<void> {
  const { explicit, paths, profRoot } = input;
  const parallel = input.parallel === true;
  let slot = input.slot;
  const platform = process.platform;
  const target = claudeLaunchTarget(platform);

  // Build the child env.
  const dropInheritedConfigDir = dropsInheritedConfigDir(slot, profRoot);

  // Banner honesty on a global launch: an inherited CLAUDE_CONFIG_DIR that does NOT point into the
  // profiles root is left untouched (only a profile-root dir is dropped), so the child actually runs
  // on THAT config store — a different account than the global slot the banner would otherwise name.
  // bannerContextForLaunch names the inherited dir rather than silently claiming the global slot.
  slot = {
    ...slot,
    context: bannerContextForLaunch(slot, process.env.CLAUDE_CONFIG_DIR, dropInheritedConfigDir),
  };
  // Mint per-launch relaxation tokens for the guard so the knobs cannot be forged by ambient env: a
  // token is a random value the guard verifies against a record on disk keyed to THIS launch's slot,
  // and it is removed the instant the session exits. CCTL_LAUNCH_EXPLICIT is only meaningful for a
  // group slot (the guard's case B is a group-slot rule), so an explicit shared-account launch mints
  // none.
  const tokensDir = bindTokensDir(folderBindingsPath(paths.vaultDir));
  const slotKey = slotProfileKey(slot, platform);
  let explicitToken: string | undefined;
  let overrideToken: string | undefined;
  if ((explicit || parallel) && slot.kind === 'group') {
    explicitToken = mintBindToken({ tokensDir, kind: 'explicit', profileKey: slotKey });
  }
  if (input.override || input.outranks !== undefined || parallel) {
    overrideToken = mintBindToken({ tokensDir, kind: 'override', profileKey: slotKey });
  }

  const env = buildLaunchEnv({
    baseEnv: process.env,
    slot,
    ...(explicitToken !== undefined ? { explicitToken } : {}),
    ...(overrideToken !== undefined ? { overrideToken } : {}),
    dropInheritedConfigDir,
    profilesRoot: profRoot,
  });

  // One-line banner on stderr (stdout belongs to the child's TUI).
  process.stderr.write(
    `cctl: Claude Code on ${sanitizeForTerminal(slot.label)} (${sanitizeForTerminal(slot.context)})\n`,
  );
  // When a relaxation is in effect, say so on the launcher's OWN stderr — not only via the guard's
  // systemMessage. Claude Code drops UserPromptSubmit systemMessages in a headless (-p / SDK) run, so
  // the guard warning would be invisible there; this banner line is the reliable signal in every mode.
  // It names the actual session cwd (where the relaxation applies), not the account's own folder.
  if (input.outranks !== undefined) {
    // One line for --account outranking the rule here, not an --override line beside it.
    process.stderr.write(input.outranks);
  } else if (input.override && !parallel) {
    // A parallel session runs on a slot of its own, so --override relaxes nothing there.
    process.stderr.write(relaxationBannerLine('override', slot.label, process.cwd()));
  }
  if (explicitToken !== undefined && !parallel) {
    process.stderr.write(
      relaxationBannerLine('explicit', slot.label, process.cwd(), input.reservedTo),
    );
  }

  try {
    const code = await spawnClaude({
      command: target.command,
      args: [...target.prefixArgs, ...input.args],
      env,
      ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
    });
    process.exitCode = code;
  } catch (err) {
    fail(`failed to launch Claude Code: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // The token is valid only while its launch is alive: drop it as soon as the child exits (or the
    // launch fails). A leftover from a hard kill is pruned by age on the next mint.
    if (explicitToken !== undefined) removeBindToken(tokensDir, explicitToken);
    if (overrideToken !== undefined) removeBindToken(tokensDir, overrideToken);
  }
}

/** The folderKey of a launch slot's config dir — '' for the global slot, the canonical key of the
 *  group's profile dir otherwise. The guard binds a relaxation token to this key so a token minted
 *  for one slot cannot relax a session running on another. */
function slotProfileKey(slot: LaunchSlot, platform: NodeJS.Platform): string {
  if (slot.kind !== 'group' || slot.profileDir === undefined) return '';
  const r = canonicalizeFolder(slot.profileDir, {
    platform,
    cwd: process.cwd(),
    realpath: (p) => realpathSync.native(p),
  });
  return r.ok ? folderKey(r.path, platform) : folderKey(slot.profileDir, platform);
}
