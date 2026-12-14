// Non-destructively wires our hooks into a Claude Code profile's `settings.json`.
//
// `settings.json` is the CLI's own config file — it can carry hooks other tools installed,
// plus unrelated keys (theme, permissions, etc.) that this module has no business touching.
// The merge is therefore read-modify-write and additive only: every unrecognized key, and
// every hook entry that isn't recognizably ours, is round-tripped byte-for-byte-equivalent
// (same JSON values; `JSON.parse`+`JSON.stringify` does not guarantee identical key ORDER,
// which is why this is "preserve values", not "preserve the file verbatim").
//
// Idempotent + self-healing: running `installHooks` again never duplicates an entry, and if
// our own hook state was left malformed by e.g. a manual edit or a partial write, the next
// call coalesces it back to canonical form rather than erroring or piling on a duplicate.
// Exact-command dedup alone is NOT enough for that: our command has changed shape across
// releases (an earlier generation was a curl one-liner embedding an OS-assigned per-run
// port, minting a never-seen command every restart), and it still varies with the node and
// script paths — a stale generation would accumulate forever. `ownedCommandMarker` closes
// that hole — entries carrying the marker are recognizably OURS regardless of which
// generation they came from, and any that don't match a current spec are pruned before the
// merge.
//
// The exact `settings.json` hooks schema (event names, matcher semantics, the
// installed CLI version's exact expectations) is reverse-engineered — see docs/VERIFICATION.md.

import {
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildBindGuardCommand, writeBindGuard } from './bindGuard.js';
import {
  DEFAULT_HOOK_EVENT_NAMES,
  DEFAULT_SECRET_HEADER,
  type HookEventNames,
} from './hookReceiver.js';

/** Write via temp-then-rename in the same directory so a crash mid-write can never leave
 *  `settings.json` half-written — a reader sees either the whole old file or the whole new
 *  one. switch-engine has the same helper, but it's package-internal (not part of its public
 *  surface); duplicating six lines here is cheaper than depending on another package's
 *  private module. */
async function atomicWriteFile(target: string, data: string): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, target);
}

/**
 * Write main settings.json crash-safely, then re-link each profile settings.json that shared the
 * replaced inode. The temp+rename gives main a fresh inode, leaving such a profile on a copy of the
 * old main; it holds nothing main did not, yet the profile repair would back it up as a losing copy
 * and push older backups out of the bounded set. A profile on any other inode is left alone, for the
 * guard propagation and the profile repair to back up first.
 */
async function writeSettings(
  settingsPath: string,
  data: string,
  profileSettingsPaths: readonly string[] = [],
): Promise<void> {
  const old = await stat(settingsPath, { bigint: true }).catch(() => undefined);
  await atomicWriteFile(settingsPath, data);
  if (old === undefined || old.ino === 0n) return;
  for (const profilePath of profileSettingsPaths) {
    try {
      const profile = await stat(profilePath, { bigint: true });
      if (profile.ino === old.ino && profile.dev === old.dev) {
        await linkOrCopy(settingsPath, profilePath);
      }
    } catch {
      // Best-effort: the profile repair still heals a link this could not.
    }
  }
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

// With args, Claude Code spawns command directly, with no shell (2.1.139 and later).
export interface HookCommand {
  command: string;
  args?: string[];
}

export interface HookCommandSpec extends HookCommand {
  event: string;
  matcher?: string;
}

interface HookEntry extends HookCommand {
  type: 'command';
}

interface HookGroup {
  matcher?: string;
  hooks: HookEntry[];
}

/** A record with arbitrary extra keys we must preserve when rewriting. */
type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHookEntry(value: unknown): value is HookEntry {
  return (
    isRecord(value) &&
    value.type === 'command' &&
    typeof value.command === 'string' &&
    (value.args === undefined ||
      (Array.isArray(value.args) && value.args.every((a) => typeof a === 'string')))
  );
}

function hookText(hook: { command: string; args?: unknown }): string {
  const args: unknown[] = Array.isArray(hook.args) ? hook.args : [];
  return [hook.command, ...args].join(' ');
}

function hookKey(hook: { command: string; args?: unknown }): string {
  return JSON.stringify([hook.command, hook.args]);
}

function toEntry(hook: HookCommand): HookEntry {
  return {
    type: 'command',
    command: hook.command,
    ...(hook.args !== undefined ? { args: hook.args } : {}),
  };
}

function isHookGroup(value: unknown): value is HookGroup {
  return (
    isRecord(value) &&
    Array.isArray(value.hooks) &&
    (value.matcher === undefined || typeof value.matcher === 'string')
  );
}

// ---------------------------------------------------------------------------
// Ownership marker
// ---------------------------------------------------------------------------

// Every command WE install carries this header, independent of the (rotatable) secret value —
// it's how `installHooks`/`uninstallHooks` recognize "this entry is ours" without depending on
// a specific secret. Without it, a secret rotation (see hookSecret.ts) would leave the
// previous entry stranded forever as a dead, no-longer-valid duplicate instead of being
// replaced. Any command NOT carrying this marker belongs to some other tool and is never
// touched by either function.
const MANAGED_HEADER = 'x-claude-control-managed';
const MANAGED_HEADER_VALUE = '1';

/** Recognize a command as ours across EVERY generation we ever shipped: the early curl
 *  one-liners carried the explicit managed header above, while the current forwarder command
 *  carries only the secret header — whose NAME is equally unique to us and equally
 *  secret-value-independent. Checking both means uninstall/prune can clean up any mix of
 *  generations, and neither check can ever match another tool's hook. */
function isOwnedHookCommand(hook: HookCommand): boolean {
  const text = hookText(hook);
  return (
    text.includes(`${MANAGED_HEADER}: ${MANAGED_HEADER_VALUE}`) ||
    text.includes(DEFAULT_SECRET_HEADER)
  );
}

/** Recognize the enforcement guard command by its exact installed SHAPE, not by a loose substring.
 *
 *  This is DELIBERATELY separate from {@link isOwnedHookCommand}: the guard and the forwarder both
 *  live in the shared matcher-less UserPromptSubmit group, and if either counted as "the other's" the
 *  installer's owned-entry prune would evict one when refreshing the other. The forwarder's install
 *  therefore never touches a guard entry (it is not `isOwnedHookCommand`), and the guard's install
 *  never touches a forwarder entry (below). A full `uninstallHooks` removes both. */
const SHELL_FORM_GUARD_RE = /^"[^"]+"\s+"[^"]*bind-guard\.cjs"$/;
const GUARD_SCRIPT_RE = /(^|[\\/])bind-guard\.cjs$/;
function isBindGuardCommand(hook: HookCommand): boolean {
  // Releases before exec form wrote a shell line; recognizing it lets an upgrade replace it.
  if (hook.args === undefined) return SHELL_FORM_GUARD_RE.test(hook.command);
  return hook.args.length === 1 && GUARD_SCRIPT_RE.test(hook.args[0] ?? '');
}

// ---------------------------------------------------------------------------
// installHooks
// ---------------------------------------------------------------------------

export interface InstallHooksOptions {
  settingsPath: string;
  hooks: HookCommandSpec[];
  /** Ownership fingerprint: a substring that appears in every command WE ever installed and
   *  in nobody else's (the daemon passes its secret-header name). When set, entries carrying
   *  it that don't exactly match a current spec are treated as stale generations of ours —
   *  same hook, dead port from a previous run — and removed before the merge. Without it,
   *  exact-command dedup can only recognize the CURRENT command, so every port rotation
   *  would append a fresh entry and leave the old one behind. Optional because the marker is
   *  meaningless for callers whose commands are stable across runs. */
  ownedCommandMarker?: string;
  /** Group profile settings.json files that share main's inode; kept on it across a rewrite. */
  profileSettingsPaths?: string[];
}

export async function installHooks(options: InstallHooksOptions): Promise<void> {
  const settings = await readSettings(options.settingsPath);
  // Serialized before the merge so an install that changes nothing writes nothing: a temp+rename
  // gives main a fresh inode, cutting the hard links that share it into group profiles.
  const before = JSON.stringify(settings, null, 2);

  // Self-healing: an unrecognizable `hooks` value (missing, null, a string, ...) is replaced
  // with a fresh object rather than erroring — the rest of the file is untouched either way.
  const hooksSection: JsonObject = isRecord(settings.hooks) ? settings.hooks : {};
  settings.hooks = hooksSection;

  // Prune first: an old generation of ours is replaced, not joined, and leaves events we dropped.
  if (options.ownedCommandMarker !== undefined) {
    pruneStaleOwnedEntries(hooksSection, options.hooks, options.ownedCommandMarker);
  }

  for (const spec of options.hooks) {
    mergeOneHook(hooksSection, spec);
  }

  const after = JSON.stringify(settings, null, 2);
  if (after !== before) {
    await writeSettings(options.settingsPath, after, options.profileSettingsPaths);
  }
}

// ---------------------------------------------------------------------------
// installBindGuard
// ---------------------------------------------------------------------------

export interface InstallBindGuardOptions {
  settingsPath: string;
  hook: HookCommand;
  /** The event the guard fires on. Defaults to UserPromptSubmit (spec §9); overridable only so a
   *  caller with renamed events can keep them consistent. */
  eventName?: string;
  /** Group profile settings.json files that share main's inode; kept on it across a rewrite. */
  profileSettingsPaths?: string[];
}

/**
 * Install the enforcement guard as a SECOND entry under the (matcher-less) UserPromptSubmit group,
 * alongside the relay forwarder — never replacing it. This is a narrower merge than
 * {@link installHooks}: it prunes only PRIOR GENERATIONS OF THE GUARD (recognized by the script
 * filename, so a node/script/snapshot path change is replaced, not accumulated) and leaves every
 * other entry — the forwarder, other tools' hooks, foreign keys — byte-value-equivalent. Idempotent:
 * a settings.json already carrying the current guard command is left as it is.
 *
 * "Upgrade from a settings.json that only has the old hooks" is exactly this path: the forwarder
 * entry is present, no guard is, and this adds one without disturbing the forwarder.
 */
export async function installBindGuard(options: InstallBindGuardOptions): Promise<void> {
  const settings = await readSettings(options.settingsPath);
  // As in installHooks: skip the write when nothing changed, so the profile hard links survive.
  const before = JSON.stringify(settings, null, 2);
  const hooksSection: JsonObject = isRecord(settings.hooks) ? settings.hooks : {};
  settings.hooks = hooksSection;

  const event = options.eventName ?? DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const existing = hooksSection[event];
  const groups: unknown[] = Array.isArray(existing) ? existing : [];

  // The guard runs unconditionally, like the forwarder — the matcher-less group is where both live.
  let targetGroup = groups.find((g): g is HookGroup => isHookGroup(g) && g.matcher === undefined);
  if (!targetGroup) {
    targetGroup = { hooks: [] };
    groups.push(targetGroup);
  }

  // Drop only stale generations of OUR guard; keep the forwarder and everything else untouched.
  targetGroup.hooks = targetGroup.hooks.filter(
    (h) => !isHookEntry(h) || !isBindGuardCommand(h) || hookKey(h) === hookKey(options.hook),
  );
  const alreadyPresent = targetGroup.hooks.some(
    (h) => isHookEntry(h) && hookKey(h) === hookKey(options.hook),
  );
  if (!alreadyPresent) {
    targetGroup.hooks.push(toEntry(options.hook));
  }

  hooksSection[event] = groups;
  const after = JSON.stringify(settings, null, 2);
  if (after !== before) {
    await writeSettings(options.settingsPath, after, options.profileSettingsPaths);
  }
}

// ---------------------------------------------------------------------------
// removeBindGuard / ensureBindGuard
// ---------------------------------------------------------------------------

export interface RemoveBindGuardOptions {
  settingsPath: string;
  /** The event the guard was installed on. Defaults to UserPromptSubmit (spec §9). */
  eventName?: string;
  /** Group profile settings.json files that share main's inode; kept on it across a rewrite. */
  profileSettingsPaths?: string[];
}

/**
 * Remove a previously installed enforcement guard entry (recognized by the guard script filename),
 * leaving the relay forwarder and every other entry — other tools' hooks, foreign keys — untouched.
 * The counterpart to {@link installBindGuard}, used when the last folder binding goes away so a stale
 * guard cannot linger. A group left empty ONLY because its guard entry was removed is dropped; a
 * group that was already empty (someone else's state) is preserved. Returns whether anything changed.
 */
export async function removeBindGuard(options: RemoveBindGuardOptions): Promise<boolean> {
  const settings = await readSettings(options.settingsPath);
  if (!isRecord(settings.hooks)) return false;
  const hooksSection: JsonObject = settings.hooks;
  const event = options.eventName ?? DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const existing = hooksSection[event];
  if (!Array.isArray(existing)) return false;

  let changed = false;
  const kept: unknown[] = [];
  for (const group of existing as unknown[]) {
    if (!isHookGroup(group)) {
      kept.push(group);
      continue;
    }
    const before = group.hooks.length;
    const keptHooks = group.hooks.filter((h) => !isHookEntry(h) || !isBindGuardCommand(h));
    if (keptHooks.length === before) {
      kept.push(group);
      continue;
    }
    changed = true;
    // A group emptied solely by removing our guard is dead weight — drop it. One still holding the
    // forwarder (or anything else) is rewritten without the guard.
    if (keptHooks.length > 0) kept.push({ ...group, hooks: keptHooks });
  }

  if (!changed) return false;
  if (kept.length === 0) delete hooksSection[event];
  else hooksSection[event] = kept;
  await writeSettings(
    options.settingsPath,
    JSON.stringify(settings, null, 2),
    options.profileSettingsPaths,
  );
  return true;
}

export interface EnsureBindGuardOptions {
  settingsPath: string;
  /** Where the guard script lives on disk — `bindGuardPath(dataDir)`. (Re)written when bindings
   *  exist so the installed command always points at a current script. */
  guardPath: string;
  /** The non-secret folder-bindings snapshot the guard reads — `folderBindingsPath(vaultDir)`. Baked
   *  into the generated script, so a change here rewrites (not accumulates) the guard. */
  snapshotPath: string;
  /** Whether any folder is currently bound. Guard install is meaningful only then; when false the
   *  guard is removed instead, so an unbind of the last folder leaves nothing behind. */
  hasBindings: boolean;
  /** Node executable the hook command runs the script with. Defaults to the current process's. */
  nodePath?: string;
  eventName?: string;
  /**
   * `settings.json` inside each group profile dir. A group-slot session runs with
   * `CLAUDE_CONFIG_DIR` set to its profile, so it reads THAT settings.json, not main's — but the
   * profile's settings.json is shared with main by a hard link that a temp+rename write to main
   * severs. Relying on the profile reconcile's newest-wins repair to carry a SECURITY control across
   * that link leaves a window where a group-slot session runs unguarded. So when bindings exist the
   * guard is propagated into each profile settings.json directly (by re-linking it to the
   * guard-carrying main inode); on removal any guard entry stranded in a severed profile copy is
   * cleaned. Absent for callers that do not manage group profiles.
   */
  profileSettingsPaths?: string[];
}

/**
 * Reconcile the enforcement guard with whether any folder is bound: when bindings exist, write the
 * guard script and register its UserPromptSubmit hook beside the forwarder; when none exist, remove a
 * previously installed guard. Idempotent and safe to call on every daemon start and after every
 * bind/unbind — this is the ONE path that actually installs the guard, so folder bindings are
 * enforced at prompt time rather than only recorded. Returns what it did.
 *
 * Writing the script and installing the hook are deliberately paired here: installing the hook
 * without writing the script would register a `node <script>` command with nothing behind it.
 */
export async function ensureBindGuard(
  options: EnsureBindGuardOptions,
): Promise<'installed' | 'removed' | 'absent'> {
  const eventOpt = options.eventName !== undefined ? { eventName: options.eventName } : {};
  const profileSettingsPaths = options.profileSettingsPaths ?? [];
  if (!options.hasBindings) {
    const removed = await removeBindGuard({
      settingsPath: options.settingsPath,
      ...eventOpt,
      profileSettingsPaths,
    });
    // A guard entry can be stranded in a profile settings.json whose hard link to main was severed
    // by an earlier write; clean those too so the last unbind leaves nothing enforcing.
    for (const profilePath of profileSettingsPaths) {
      try {
        await removeBindGuard({ settingsPath: profilePath, ...eventOpt });
      } catch {
        // Best-effort: a profile we cannot rewrite is not fatal to the unbind.
      }
    }
    return removed ? 'removed' : 'absent';
  }
  // Script first, so the installed command always has a current script behind it.
  await writeBindGuard(options.guardPath, options.snapshotPath);
  await installBindGuard({
    settingsPath: options.settingsPath,
    hook: buildBindGuardCommand({
      guardPath: options.guardPath,
      ...(options.nodePath !== undefined ? { nodePath: options.nodePath } : {}),
    }),
    ...eventOpt,
    profileSettingsPaths,
  });
  // Propagate the guard into each group profile's settings.json. The install above wrote main via
  // temp+rename (a fresh inode), so any profile still hard-linked to the OLD main inode now points at
  // a copy WITHOUT the guard; re-link each to the guard-carrying main inode so a group-slot session
  // reading its profile settings.json is enforced (and the profile link is not left broken).
  for (const profilePath of profileSettingsPaths) {
    try {
      await propagateGuardToProfile(options.settingsPath, profilePath);
    } catch {
      // Best-effort: a profile we cannot re-link only degrades enforcement for that one slot until
      // the next reconcile; it must never break the bind that already succeeded.
    }
  }
  return 'installed';
}

/**
 * Ensure a group profile's `settings.json` carries the guard by sharing main's (guard-carrying) inode.
 * Leaves a profile that already contains the guard untouched (so a group session's own edits are not
 * clobbered, and the profile reconcile's newest-wins repair still owns steady-state link healing);
 * otherwise removes the diverged profile copy and hard-links it to main. Cross-volume, where a hard
 * link is impossible, falls back to copying main's content.
 */
async function propagateGuardToProfile(
  mainSettingsPath: string,
  profileSettingsPath: string,
): Promise<void> {
  let profileRaw: string | undefined;
  try {
    profileRaw = await readFile(profileSettingsPath, 'utf8');
  } catch (err) {
    // No profile settings.json yet: link one to main so the slot is enforced from the first prompt.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await linkOrCopy(mainSettingsPath, profileSettingsPath);
      return;
    }
    throw err;
  }
  // Already enforced (guard present in the profile's own copy): leave it to the profile reconcile.
  if (isBindGuardInSettingsText(profileRaw)) return;
  // Already one inode with main (which carries the guard): nothing to do.
  try {
    const [mainId, profileId] = await Promise.all([
      stat(mainSettingsPath),
      stat(profileSettingsPath),
    ]);
    if (mainId.ino === profileId.ino && mainId.dev === profileId.dev && mainId.ino !== 0) return;
  } catch {
    // fall through to re-link
  }
  // The profile copy has diverged from main (a severed hard link) and lacks the guard, yet may carry
  // unique local edits — the re-link below overwrites it. Save its current content first so those
  // edits are recoverable, matching the profile reconcile's newest-wins-with-backup contract; a
  // straight unbacked overwrite here would silently discard them. Best-effort: a backup we cannot
  // write must not block enforcing the guard on this slot.
  try {
    await backupProfileSettings(profileSettingsPath, profileRaw);
  } catch {
    // A backup that cannot be written is not worth failing the guard propagation over.
  }
  await linkOrCopy(mainSettingsPath, profileSettingsPath);
}

/** How many timestamped backups of a repaired profile settings.json to keep — the same bound the
 *  profile reconcile uses for the shared files it repairs. */
const MAX_PROFILE_SETTINGS_BACKUPS = 5;

/** Save a group profile's existing settings.json content to `<profileDir>/.cctl-backup/settings.json.<ms>`
 *  before it is overwritten by a guard re-link, pruning to the newest {@link MAX_PROFILE_SETTINGS_BACKUPS}.
 *  Mirrors the switch-engine profile reconcile's backup shape (same dir name, `<name>.<ms>` stamp with a
 *  `-N` suffix to break a same-millisecond collision) so both repair paths recover a clobbered file the
 *  same way. */
async function backupProfileSettings(profileSettingsPath: string, content: string): Promise<void> {
  const backupDir = join(dirname(profileSettingsPath), '.cctl-backup');
  await mkdir(backupDir, { recursive: true });
  // A counter breaks a same-millisecond collision so a rapid double-repair keeps both copies.
  let stamp = `${Date.now()}`;
  let dest = join(backupDir, `settings.json.${stamp}`);
  let bump = 0;
  for (;;) {
    try {
      await stat(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
    bump += 1;
    stamp = `${Date.now()}-${bump}`;
    dest = join(backupDir, `settings.json.${stamp}`);
  }
  await writeFile(dest, content, 'utf8');
  await pruneProfileSettingsBackups(backupDir);
}

/** Keep only the newest {@link MAX_PROFILE_SETTINGS_BACKUPS} `settings.json.<ms>` backups, dropping the
 *  oldest by their millisecond stamp (lexicographic on equal-width integers preserves numeric order; a
 *  `-N` collision suffix sorts after its base, i.e. as newer, which is correct). */
async function pruneProfileSettingsBackups(backupDir: string): Promise<void> {
  const prefix = 'settings.json.';
  let entries: string[];
  try {
    entries = (await readdir(backupDir)).filter((e) => e.startsWith(prefix)).sort();
  } catch {
    return;
  }
  for (let i = 0; i < entries.length - MAX_PROFILE_SETTINGS_BACKUPS; i += 1) {
    const entry = entries[i];
    if (entry === undefined) continue;
    try {
      await unlink(join(backupDir, entry));
    } catch {
      // A backup that cannot be pruned is not worth failing a repair over.
    }
  }
}

/** Replace `dest` with a hard link to `src`, falling back to a content copy across volumes (EXDEV). */
async function linkOrCopy(src: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await unlink(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  try {
    await link(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      await copyFile(src, dest);
      return;
    }
    throw err;
  }
}

/** Whether a settings.json text carries OUR guard hook (the precise installed command shape). Parses
 *  when it can, so a foreign hook that merely mentions the filename does not read as ours; falls back
 *  to a conservative negative on unparseable text (the caller then re-links, which is safe).
 *
 *  Exported so `cctl doctor` recognizes an installed guard by the SAME exact-shape rule the installer
 *  uses. A looser check (e.g. a bare `bind-guard.cjs` substring over the whole file) would let a
 *  foreign look-alike hook — or an incidental mention of the filename in a comment or path — read as
 *  the guard, so doctor would report the enforcement guard installed when it is not. Keeping one
 *  definition stops the two detectors from drifting. */
export function isBindGuardInSettingsText(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.hooks)) return false;
  for (const groups of Object.values(parsed.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isHookGroup(group)) continue;
      for (const entry of group.hooks) {
        if (isHookEntry(entry) && isBindGuardCommand(entry)) return true;
      }
    }
  }
  return false;
}

/** Merge one hook spec into `hooksSection[event]`, preserving every well-formed group/entry
 *  already there and adding ours only if an equivalent one isn't already present. */
function mergeOneHook(hooksSection: JsonObject, spec: HookCommandSpec): void {
  const existingForEvent = hooksSection[spec.event];
  // Self-healing: a malformed (non-array) value for this event is replaced, not preserved —
  // there is nothing safe to keep from it.
  const groups: unknown[] = Array.isArray(existingForEvent) ? existingForEvent : [];

  let targetGroup = groups.find(
    (g): g is HookGroup => isHookGroup(g) && g.matcher === spec.matcher,
  );
  if (!targetGroup) {
    targetGroup = { hooks: [], ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}) };
    groups.push(targetGroup);
  }

  // Prune stale copies of THIS install's own hook (recognized by the managed marker, not by
  // exact command text) before re-adding it — see the marker comment above for why this
  // can't just be an exact-match dedupe.
  targetGroup.hooks = targetGroup.hooks.filter(
    (h) => !isHookEntry(h) || !isOwnedHookCommand(h) || hookKey(h) === hookKey(spec),
  );

  // Only well-formed entries are checked for a duplicate — a malformed one can't be trusted
  // to mean "already installed", so we'd rather add ours than silently skip it.
  const alreadyPresent = targetGroup.hooks.some(
    (h) => isHookEntry(h) && hookKey(h) === hookKey(spec),
  );
  if (!alreadyPresent) {
    targetGroup.hooks.push(toEntry(spec));
  }

  hooksSection[spec.event] = groups;
}

// A group or dropped event this empties held only our entry; one that was already empty is kept.
function pruneStaleOwnedEntries(
  hooksSection: JsonObject,
  specs: HookCommandSpec[],
  marker: string,
): void {
  // The same event can appear in several specs, so staleness is judged against the full set
  // of current commands for that event, not just one spec's.
  const currentByEvent = new Map<string, Set<string>>();
  for (const spec of specs) {
    const set = currentByEvent.get(spec.event) ?? new Set<string>();
    set.add(hookKey(spec));
    currentByEvent.set(spec.event, set);
  }

  for (const [event, groups] of Object.entries(hooksSection)) {
    if (!Array.isArray(groups)) continue; // malformed per-event value; mergeOneHook self-heals it
    const currentKeys = currentByEvent.get(event) ?? new Set<string>();
    const kept = groups.filter((group) => {
      if (!isHookGroup(group)) return true; // not recognizably a group — not ours to judge
      const countBefore = group.hooks.length;
      group.hooks = group.hooks.filter((entry) => !isStaleOwnedEntry(entry, marker, currentKeys));
      return group.hooks.length > 0 || group.hooks.length === countBefore;
    });
    if (kept.length === 0 && groups.length > 0 && !currentByEvent.has(event)) {
      delete hooksSection[event];
    } else {
      hooksSection[event] = kept;
    }
  }
}

/** An entry is a stale generation of ours when its command carries the ownership marker but
 *  isn't one of the commands being installed right now. Deliberately does NOT require
 *  `type: 'command'`: a half-written entry whose command is recognizably ours is still ours
 *  to heal away. */
function isStaleOwnedEntry(entry: unknown, marker: string, currentKeys: Set<string>): boolean {
  if (!isRecord(entry) || typeof entry.command !== 'string') return false;
  const hook = { command: entry.command, args: entry.args };
  return hookText(hook).includes(marker) && !currentKeys.has(hookKey(hook));
}

async function readSettings(path: string): Promise<JsonObject> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  // Strip a leading UTF-8 BOM before parsing. PowerShell's `Set-Content -Encoding utf8` / `Out-File`
  // and Notepad's "UTF-8 with BOM" prepend U+FEFF, which JSON.parse rejects; without this a
  // hand-edited settings.json on a Windows box would be treated as corrupt and the guard would never
  // install (the failure is swallowed by every caller), leaving folder bindings recorded but not
  // enforced. Re-serialization writes it back without the BOM, which Claude Code reads fine.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt settings.json is not ours to repair wholesale — refuse rather than silently
    // discard whatever the user had. installHooks is meant to be additive, never destructive.
    throw new Error(`settings.json at "${path}" is not valid JSON; refusing to overwrite it`);
  }
  return isRecord(parsed) ? parsed : {};
}

// ---------------------------------------------------------------------------
// uninstallHooks
// ---------------------------------------------------------------------------

export interface UninstallHooksOptions {
  settingsPath: string;
  /** Event names to prune our entries from. Defaults to the five daemon events (see
   *  `buildDaemonHookSpecs`) — pass the same custom names here if the daemon was ever
   *  installed with `eventNames` overridden, otherwise those entries are left behind. */
  eventNames?: HookEventNames;
  /** Group profile settings.json files that share main's inode; kept on it across a rewrite. */
  profileSettingsPaths?: string[];
}

/**
 * Remove every hook entry `installHooks` is responsible for (recognized by the ownership
 * marks in `isOwnedHookCommand`, regardless of which secret it carries at the time), leaving
 * everything else in settings.json — other tools' hooks, unrelated keys, even our own groups'
 * `matcher` — completely untouched. A settings.json with nothing of ours to remove is left
 * alone: no rewrite, not even a re-serialize. The outcome says which case happened, so a
 * caller reporting to a human never claims a removal that was actually a no-op.
 */
export async function uninstallHooks(options: UninstallHooksOptions): Promise<'removed' | 'none'> {
  const settings = await readSettings(options.settingsPath);
  if (!isRecord(settings.hooks)) return 'none'; // nothing installed, nothing to remove
  const hooksSection: JsonObject = settings.hooks;

  // `HookEventNames` has no index signature, so `Object.values` can't infer a typed array from
  // it (TypeScript silently falls back to `any[]`) — list the six fields explicitly instead.
  // Every event `installHooks` writes must appear here, or its entry survives an uninstall.
  const activeEventNames = options.eventNames ?? DEFAULT_HOOK_EVENT_NAMES;
  const events: string[] = [
    activeEventNames.permissionRequest,
    activeEventNames.stop,
    activeEventNames.stopFailure,
    activeEventNames.notification,
    activeEventNames.postToolUse,
    activeEventNames.userPromptSubmit,
  ];
  let changed = false;

  for (const event of events) {
    const existing = hooksSection[event];
    if (!Array.isArray(existing)) continue;
    // `Array.isArray` narrows to `any[]` (that's how the built-in signature is declared), so
    // pin it back down to `unknown[]` rather than letting `any` leak into the map/filter below.
    const existingGroups: unknown[] = existing;

    // Tracked per event, not just globally: only an event we actually took something out of may
    // be rewritten. One whose entries are all somebody else's has to come through byte-for-byte,
    // even when another event did change and forces a write.
    let prunedHere = false;
    const prunedGroups = existingGroups
      .map((g) => {
        if (!isHookGroup(g)) return g; // not recognizably ours to interpret — leave as-is
        // Remove both of ours: the forwarder (owned marker) and the enforcement guard (script name).
        const keptHooks = g.hooks.filter(
          (h) => !isHookEntry(h) || (!isOwnedHookCommand(h) && !isBindGuardCommand(h)),
        );
        if (keptHooks.length !== g.hooks.length) prunedHere = true;
        return { ...g, hooks: keptHooks };
      })
      // A group left with zero hooks by the prune above is dead weight — drop it too.
      .filter((g) => !isHookGroup(g) || g.hooks.length > 0);
    if (prunedGroups.length !== existingGroups.length) prunedHere = true;
    if (!prunedHere) continue;
    changed = true;

    // An event whose last group was ours is not "installed with nothing" — it is not installed,
    // and `"PermissionRequest": []` left in a file we were told to withdraw from still shapes
    // that file around us. Drop the key so an uninstall leaves settings.json as it would have
    // been had we never written to it.
    if (prunedGroups.length === 0) delete hooksSection[event];
    else hooksSection[event] = prunedGroups;
  }

  if (!changed) return 'none';
  await writeSettings(
    options.settingsPath,
    JSON.stringify(settings, null, 2),
    options.profileSettingsPaths,
  );
  return 'removed';
}

// ---------------------------------------------------------------------------
// Building the daemon's own hook specs
// ---------------------------------------------------------------------------

export interface BuildDaemonHookSpecsOptions {
  /** Shared secret `hookReceiver` requires (see hookReceiver.ts `secretHeader`). */
  secret: string;
  /** Absolute path of the forwarder script (see hookForwarder.ts) the command runs. */
  forwarderPath: string;
  /** Node executable to run the forwarder with. Defaults to the running process's own
   *  binary — the daemon IS Node, so its binary is known-good and needs no PATH lookup. */
  nodePath?: string;
  eventNames?: typeof DEFAULT_HOOK_EVENT_NAMES;
  /** Header name the receiver expects the secret on; must match `HookReceiverOptions.secretHeader`. */
  secretHeader?: string;
  // Each spawns node on every firing, so it is installed only while its cards are on.
  commandOutputCards?: boolean;
  waitingCards?: boolean;
}

/**
 * The hook specs the daemon needs on every profile it manages: forward the CLI's hook
 * JSON (fed on stdin, per Claude Code's hook contract) as an HTTP POST to the loopback
 * receiver, via the forwarder script (hookForwarder.ts) so the daemon-down fast path and
 * the connect-timeout policy live in ONE place instead of five duplicated one-liners.
 * The command deliberately carries no port — the forwarder discovers the current one from
 * the endpoint file at fire time, so the installed entries (and every running session's
 * startup snapshot of them) stay valid across daemon restarts. The secret header stays on
 * the command line both as the receiver's auth and as the ownership marker `installHooks`
 * prunes stale generations by — including previous-shape curl entries, which carried the
 * same header name. PostToolUse carries no matcher on purpose: it must observe every tool
 * (the receiver decides which runs are worth forwarding, not the hook filter).
 */
export function buildDaemonHookSpecs(options: BuildDaemonHookSpecsOptions): HookCommandSpec[] {
  const eventNames = options.eventNames ?? DEFAULT_HOOK_EVENT_NAMES;
  const secretHeader = options.secretHeader ?? DEFAULT_SECRET_HEADER;
  // No shell: Claude Code picks one per machine, and PowerShell cannot parse a quoted-path line.
  const hook: HookCommand = {
    command: options.nodePath ?? process.execPath,
    args: [options.forwarderPath, '--secret-header', `${secretHeader}: ${options.secret}`],
  };
  return [
    { event: eventNames.permissionRequest, ...hook },
    { event: eventNames.stop, ...hook },
    ...(options.waitingCards === true ? [{ event: eventNames.notification, ...hook }] : []),
    ...(options.commandOutputCards === true ? [{ event: eventNames.postToolUse, ...hook }] : []),
    { event: eventNames.userPromptSubmit, ...hook },
    // Fires instead of Stop when a turn dies of an API error; response ignored by the CLI
    // (detection-only), so the forwarder's fire-and-forget-or-await split doesn't matter here.
    { event: eventNames.stopFailure, ...hook },
  ];
}
