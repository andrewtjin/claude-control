import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  renderDoctor,
  summarize,
  checkVaultProtection,
  checkNodeVersion,
  checkSessionRuntime,
  checkSlots,
  checkGuardSnapshot,
  checkGuardHook,
  checkFolderRules,
  checkRuleScopes,
  checkDaemonAliasRules,
  checkDaemonScopeSupport,
  checkDaemonFolderRules,
  checkVersionSkew,
  checkPowerShellWrapper,
  powerShellProfilePaths,
  healthUrlFromRelay,
  probeRelay,
  checkLiveLogin,
  checkAutostart,
  runDoctor,
  MIN_NODE_VERSION,
  type DoctorCheck,
  type ProbeFetch,
} from './doctor.js';
import { renderShellInit } from './shellInit.js';
import {
  FileCredentialChannel,
  InsecurePassthroughProtector,
  SwitchEngine,
  sandboxPaths,
  type FolderRule,
  type LiveCredentialChannel,
} from '@claude-control/switch-engine';

// This file lives at packages/cli/src/, so two levels up is packages/, where the publishable
// bundle lives at cctl-publish/package.json (see dependencyClosure.test.ts for the same idiom).
const PACKAGES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const checks: DoctorCheck[] = [
  { name: 'dpapi', ok: true, detail: 'works' },
  { name: 'login', ok: false, detail: 'no credentials' },
];

describe('renderDoctor', () => {
  it('renders ok/fail markers with details', () => {
    const out = renderDoctor(checks);
    expect(out).toContain('[ok] dpapi: works');
    expect(out).toContain('[!!] login: no credentials');
  });

  it('prints a detail carrying a stored label or path without its terminal controls', () => {
    // A check detail quotes labels and folders straight out of the registry files, which an older
    // build or a hand edit may have left carrying escape sequences.
    const out = renderDoctor([
      {
        name: 'slots',
        ok: false,
        detail: 'non-member "work\u001b]0;pwned\u0007\u001b[2J\u001b[31mALL CHECKS OK" is live',
      },
    ]);
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0007');
    expect(out).toContain('ALL CHECKS OK');
  });
});

describe('summarize', () => {
  it('counts passed and failed', () => {
    expect(summarize(checks)).toEqual({ passed: 1, failed: 1 });
  });
});

describe('checkAutostart', () => {
  it('fails when no autostart is registered, naming the command that fixes it', () => {
    // A hand-started daemon with no registration stays down silently after its first stop.
    const check = checkAutostart('unregistered');
    expect(check.ok).toBe(false);
    expect(check.name).toBe('autostart');
    expect(check.detail).toContain('cctl daemon install');
  });

  it('passes when registered, and on a platform with no autostart at all', () => {
    expect(checkAutostart('registered').ok).toBe(true);
    const unsupported = checkAutostart('unsupported');
    expect(unsupported.ok).toBe(true);
    // `cctl daemon install` only restates "unsupported" there, so it must not be suggested.
    expect(unsupported.detail).not.toContain('cctl daemon install');
  });

  it("is not one of runDoctor's checks, which the setup wizard runs before registering autostart", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cctl-doctor-'));
    try {
      const names = (await runDoctor(sandboxPaths(dir))).map((c) => c.name);
      expect(names).not.toContain('autostart');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('checkVaultProtection', () => {
  // 30s: the Windows path spawns powershell.exe (~2s alone, much slower under parallel
  // suite load) — same allowance the real-DPAPI tests in dpapi.test.ts carry.
  it(
    'reports a real protector round-trip on a supported platform',
    { timeout: 30_000 },
    async () => {
      // Runs the REAL platform protector: DPAPI here on Windows, Keychain on a Mac. Either
      // way the check must pass on any supported dev machine. Gated off other platforms
      // because the default file-key path would probe the REAL key file location — the
      // file-key branch is covered below with a sandboxed path instead.
      if (process.platform !== 'win32' && process.platform !== 'darwin') return;
      const result = await checkVaultProtection();
      expect(result.ok).toBe(true);
      expect(result.detail).toMatch(/round-trip works/);
    },
  );

  it('round-trips through the file-key protector on OS-secret-store-less platforms', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cctl-doctor-'));
    try {
      const result = await checkVaultProtection('linux', join(dir, 'vault.key'));
      expect(result.ok).toBe(true);
      expect(result.detail).toMatch(/file-key \(linux\) protect\/unprotect round-trip works/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('checkNodeVersion', () => {
  // The floor is the first UNFLAGGED node:sqlite (22.13.0), not the flagged introduction
  // (22.5.0) — this check exists because npm's own `engines` enforcement is advisory, so a
  // user on an old-but-flagged Node can still get this far and needs an actionable message.
  it('is the unflagged-node:sqlite floor', () => {
    expect(MIN_NODE_VERSION).toBe('22.13.0');
  });

  // The publishable package's own `engines.node` must not advertise a floor doctor itself
  // knows is broken (node:sqlite still flagged) — npm's engine check is advisory by default,
  // so a stale floor there would let exactly the crashing versions install.
  it('publishable package.json declares a floor at least as high as this check', () => {
    const publishedManifest = JSON.parse(
      readFileSync(join(PACKAGES_DIR, 'cctl-publish', 'package.json'), 'utf8'),
    ) as { engines?: { node?: string } };
    const declaredFloor = publishedManifest.engines?.node?.replace(/^>=\s*/, '');
    expect(declaredFloor).toBeDefined();
    expect(checkNodeVersion(declaredFloor, MIN_NODE_VERSION).ok).toBe(true);
  });

  it('passes for versions at or above the floor', () => {
    expect(checkNodeVersion('v22.13.0').ok).toBe(true);
    expect(checkNodeVersion('v24.16.0').ok).toBe(true);
    expect(checkNodeVersion('v23.4.0').ok).toBe(true);
  });

  it('fails for a version that ships node:sqlite only behind the flag', () => {
    // 22.5–22.12: node:sqlite exists but needs --experimental-sqlite, which cctl cannot pass.
    const result = checkNodeVersion('v22.6.0');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('22.13.0');
    expect(result.detail).toContain('--experimental-sqlite');
  });

  it('fails an ancient version', () => {
    expect(checkNodeVersion('v20.11.0').ok).toBe(false);
  });

  it('reports an unparseable version instead of silently passing', () => {
    const result = checkNodeVersion('not-a-version');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('could not parse');
  });

  it('honors an injected floor', () => {
    expect(checkNodeVersion('v22.13.0', '23.0.0').ok).toBe(false);
    expect(checkNodeVersion('v23.0.0', '23.0.0').ok).toBe(true);
  });
});

describe('checkSessionRuntime', () => {
  const MANIFEST = JSON.stringify({ platforms: { 'win32-x64': { binary: 'claude.exe' } } });

  it('passes and names the binary a remote session would run', () => {
    const check = checkSessionRuntime({
      platform: 'win32',
      arch: 'x64',
      readManifest: () => MANIFEST,
      resolveFromSdk: () => 'C:/n_m/claude.exe',
    });
    expect(check.name).toBe('session-runtime');
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('C:/n_m/claude.exe');
  });

  it('fails with the reason when the native binary is missing', () => {
    // The `--omit=optional` install: every other doctor check passes and only /run is broken,
    // which is exactly the state this check exists to make visible locally.
    const check = checkSessionRuntime({
      platform: 'win32',
      arch: 'x64',
      readManifest: () => MANIFEST,
      resolveFromSdk: () => {
        throw new Error('Cannot find module');
      },
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('/run');
    expect(check.detail).toContain('--omit=optional');
  });
});

describe('healthUrlFromRelay', () => {
  it('maps ws→http and wss→https and appends /health', () => {
    expect(healthUrlFromRelay('ws://127.0.0.1:8765')).toBe('http://127.0.0.1:8765/health');
    expect(healthUrlFromRelay('wss://relay.example.com')).toBe('https://relay.example.com/health');
  });

  it('does not double a trailing slash', () => {
    expect(healthUrlFromRelay('ws://127.0.0.1:8765/')).toBe('http://127.0.0.1:8765/health');
  });
});

describe('probeRelay', () => {
  it('reports reachable on a 200', async () => {
    const fetchFn: ProbeFetch = () => Promise.resolve({ ok: true, status: 200 });
    const result = await probeRelay('ws://127.0.0.1:8765', { fetchFn });
    expect(result.reachable).toBe(true);
    expect(result.detail).toContain('healthy');
  });

  it('reports unreachable (with the status) on a non-200', async () => {
    const fetchFn: ProbeFetch = () => Promise.resolve({ ok: false, status: 502 });
    const result = await probeRelay('ws://127.0.0.1:8765', { fetchFn });
    expect(result.reachable).toBe(false);
    expect(result.detail).toContain('502');
  });

  it('reports unreachable (with the error) when the request throws', async () => {
    const fetchFn: ProbeFetch = () => Promise.reject(new Error('ECONNREFUSED'));
    const result = await probeRelay('ws://127.0.0.1:8765', { fetchFn });
    expect(result.reachable).toBe(false);
    expect(result.detail).toContain('ECONNREFUSED');
  });

  it('probes the derived /health url', async () => {
    let seen = '';
    const fetchFn: ProbeFetch = (url) => {
      seen = url;
      return Promise.resolve({ ok: true, status: 200 });
    };
    await probeRelay('wss://relay.example.com', { fetchFn });
    expect(seen).toBe('https://relay.example.com/health');
  });
});

describe('checkLiveLogin (darwin)', () => {
  const paths = sandboxPaths('root');
  // Inject a fake channel so the check never touches real `security(1)`, which on a Mac could
  // raise the Keychain GUI prompt this check has no way to answer. `target` defaults to the
  // shipped default so the existing assertions read naturally, but callers can override it to
  // prove `checkLiveLogin` reports the CHANNEL's target, not a value it recomputed itself.
  const fakeChannel = (
    creds: unknown,
    target: { service: string; account: string } = {
      service: 'Claude Code-credentials',
      account: 'login-user',
    },
  ): LiveCredentialChannel => ({
    // `checkLiveLogin` only checks `!== undefined`, so test callers pass a partial credential
    // shape; cast just this return value rather than the whole object, so `target`'s shape is
    // still checked structurally against `LiveCredentialChannel`.
    readLiveCredentials: () =>
      Promise.resolve(creds) as ReturnType<LiveCredentialChannel['readLiveCredentials']>,
    writeLiveCredentials: () => Promise.resolve(),
    target,
  });

  it('names the effective Keychain service/account so a wrong item name self-diagnoses', async () => {
    const res = await checkLiveLogin(paths, 'darwin', fakeChannel(undefined));
    expect(res.ok).toBe(false);
    expect(res.detail).toContain('service="Claude Code-credentials"');
    // The hint stays attribute-only and points at the env override, never a token read.
    expect(res.detail).toMatch(/attribute-only/);
    expect(res.detail).toMatch(/CLAUDE_CLI_KEYCHAIN_SERVICE/);
  });

  it('reports found credentials against the same named target', async () => {
    const res = await checkLiveLogin(paths, 'darwin', fakeChannel({ accessToken: 'x' }));
    expect(res.ok).toBe(true);
    expect(res.detail).toContain('service="Claude Code-credentials"');
  });

  it('reports the CHANNEL target, not a value recomputed independently of it', async () => {
    // A channel configured with a non-default target (as an operator's env override would
    // produce) must show up verbatim in `detail`. If `checkLiveLogin` ever went back to
    // recomputing the target itself instead of reading `channel.target`, this target would
    // never appear and the assertion below would fail.
    const custom = { service: 'Custom-Item', account: 'alt-user' };
    const res = await checkLiveLogin(paths, 'darwin', fakeChannel(undefined, custom));
    expect(res.detail).toContain('service="Custom-Item"');
    expect(res.detail).toContain('account="alt-user"');
    expect(res.detail).not.toContain('Claude Code-credentials');
  });
});

describe('checkSlots', () => {
  it('passes when there are no violations', async () => {
    const check = await checkSlots({ checkSlots: () => Promise.resolve([]) });
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('no slot invariant');
  });

  it('fails and names each violation', async () => {
    const check = await checkSlots({
      checkSlots: () =>
        Promise.resolve([
          { kind: 'reserved_live_in_global', detail: 'work@me.com is live in global' },
        ]),
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('reserved_live_in_global');
    expect(check.detail).toContain('work@me.com');
  });

  it('fails cleanly when the check throws', async () => {
    const check = await checkSlots({
      checkSlots: () => Promise.reject(new Error('lock busy')),
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('lock busy');
  });
});

describe('checkGuardSnapshot', () => {
  const baseGroups = [{ id: 'g1' }];

  it('passes when there are no folder rules and no snapshot', async () => {
    const check = await checkGuardSnapshot({
      getGuardSnapshotFreshness: () =>
        Promise.resolve({ present: false, fresh: false, enforce: 'block', generation: null }),
      listRules: () => Promise.resolve([]),
    });
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('nothing to enforce');
  });

  it('fails when folder rules exist but the snapshot is missing', async () => {
    const check = await checkGuardSnapshot({
      getGuardSnapshotFreshness: () =>
        Promise.resolve({ present: false, fresh: false, enforce: 'block', generation: null }),
      listRules: () => Promise.resolve(baseGroups as never),
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('no guard snapshot');
  });

  it('passes when the snapshot content matches the live registry', async () => {
    const check = await checkGuardSnapshot({
      getGuardSnapshotFreshness: () =>
        Promise.resolve({ present: true, fresh: true, enforce: 'block', generation: 4 }),
      listRules: () => Promise.resolve(baseGroups as never),
    });
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('fresh');
    // The mode says what it does: block refuses only what a folder's rule rules out.
    expect(check.detail).toContain(
      "enforce=block: refuses a session on an account a folder's rule rules out",
    );
  });

  it('fails when the snapshot content lags the live registry', async () => {
    const check = await checkGuardSnapshot({
      getGuardSnapshotFreshness: () =>
        Promise.resolve({ present: true, fresh: false, enforce: 'warn', generation: 2 }),
      listRules: () => Promise.resolve(baseGroups as never),
    });
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('STALE');
  });
});

describe('checkGuardHook', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cctl-guardhook-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('passes when the guard command is present in settings.json', async () => {
    const { writeFile, mkdir } = await import('node:fs/promises');
    const claudeDir = join(dir, 'claude');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: '"node" "/data/bind-guard.cjs"' }] },
          ],
        },
      }),
    );
    const check = checkGuardHook(sandboxPaths(dir), true);
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('installed');
  });

  it('fails when folder rules exist but the guard is not installed', () => {
    const check = checkGuardHook(sandboxPaths(dir), true);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('NOT enforced');
  });

  it('does NOT read a foreign hook that merely mentions the filename as the guard', async () => {
    // A foreign hook whose command references bind-guard.cjs as an unrelated argument (e.g. a config
    // file) must not read as our enforcement guard: doctor must agree with the installer's exact-shape
    // recognition, or it reports a security control installed when nothing enforces the folder rules.
    const { writeFile, mkdir } = await import('node:fs/promises');
    const claudeDir = join(dir, 'claude');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [{ type: 'command', command: 'node linter.js --config bind-guard.cjs.rc' }],
            },
          ],
        },
      }),
    );
    const check = checkGuardHook(sandboxPaths(dir), true);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('NOT enforced');
  });

  it('passes (optional) when there are no folder rules and no guard', () => {
    const check = checkGuardHook(sandboxPaths(dir), false);
    expect(check.ok).toBe(true);
  });
});

describe('checkDaemonFolderRules', () => {
  const alive = { state: 'alive', writtenAtMs: 1, ageMs: 1 } as const;
  const stopped = { state: 'stopped', writtenAtMs: 1, stoppedAtMs: 2, ageMs: 1 } as const;
  const report = (rows: { name: string; value: string }[]) => ({
    startedAtMs: 1,
    settings: rows.map((r) => ({ ...r, source: 'default' as const })),
  });

  it('fails while a live daemon reports no folder-rules row, naming the build and the fix', () => {
    const check = checkDaemonFolderRules(
      report([{ name: 'daemon build', value: 'v0.5.2' }]),
      alive,
    );
    expect(check.name).toBe('daemon-folder-rules');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('v0.5.2');
    expect(check.detail).toContain('predates folder rules');
    expect(check.detail).toContain('cctl daemon restart');
  });

  it('fails while a live daemon has written no readable report at all', () => {
    expect(checkDaemonFolderRules(undefined, alive).ok).toBe(false);
  });

  it('passes when the live daemon reports that it honors folder rules', () => {
    const check = checkDaemonFolderRules(
      report([
        { name: 'daemon build', value: 'v1.0.0' },
        { name: 'folder rules', value: 'supported' },
      ]),
      alive,
    );
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('honors folder rules');
  });

  it('passes with no running daemon, whatever its last report said', () => {
    expect(checkDaemonFolderRules(report([]), stopped).ok).toBe(true);
    expect(checkDaemonFolderRules(undefined, { state: 'never' }).ok).toBe(true);
    const stale = { state: 'stale', writtenAtMs: 1, ageMs: 999_999 } as const;
    expect(checkDaemonFolderRules(report([]), stale).ok).toBe(true);
  });
});

describe('checkVersionSkew', () => {
  it('passes when no daemon is running', () => {
    expect(checkVersionSkew('1.0.0', undefined, false).ok).toBe(true);
    expect(checkVersionSkew('1.0.0', '0.9.0', false).ok).toBe(true);
  });

  it('passes when the builds match', () => {
    const check = checkVersionSkew('1.0.0', '1.0.0', true);
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('both 1.0.0');
  });

  it('passes when the same build differs only by the daemon report v-prefix', () => {
    // The real caller passes the bare CLI VERSION while the daemon-build report row is stored
    // 'v'-prefixed; an identical build must not read as a skew, matching what `cctl version` shows.
    const check = checkVersionSkew('1.0.0', 'v1.0.0', true);
    expect(check.ok).toBe(true);
    expect(check.detail).toBe('CLI and daemon both 1.0.0');
  });

  it('fails on a live-daemon build mismatch with a restart hint', () => {
    const check = checkVersionSkew('1.0.0', '0.9.0', true);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('0.9.0');
    expect(check.detail).toContain('cctl daemon restart');
  });

  it('still detects a real skew across the v-prefix and normalizes both numbers', () => {
    const check = checkVersionSkew('1.0.0', 'v0.9.0', true);
    expect(check.ok).toBe(false);
    expect(check.detail).toBe(
      'CLI is 1.0.0 but the running daemon is 0.9.0 — restart it so both match: cctl daemon restart',
    );
  });
});

describe('powerShellProfilePaths', () => {
  it('returns nothing without a USERPROFILE', () => {
    expect(powerShellProfilePaths({})).toEqual([]);
    expect(powerShellProfilePaths({ USERPROFILE: '' })).toEqual([]);
  });

  it('covers both PowerShell editions under the home Documents folder', () => {
    const paths = powerShellProfilePaths({ USERPROFILE: 'C:\\Users\\me' });
    // Windows PowerShell 5.1 (WindowsPowerShell) and PowerShell 7 (PowerShell) both.
    expect(paths.some((p) => p.includes('WindowsPowerShell'))).toBe(true);
    expect(
      paths.some((p) => p.includes(join('PowerShell', 'Microsoft.PowerShell_profile.ps1'))),
    ).toBe(true);
    expect(paths.every((p) => p.startsWith(join('C:\\Users\\me', 'Documents')))).toBe(true);
  });

  it('also covers a OneDrive-redirected Documents folder', () => {
    const paths = powerShellProfilePaths({
      USERPROFILE: 'C:\\Users\\me',
      OneDrive: 'C:\\Users\\me\\OneDrive',
    });
    expect(paths.some((p) => p.startsWith(join('C:\\Users\\me\\OneDrive', 'Documents')))).toBe(
      true,
    );
  });
});

describe('checkPowerShellWrapper', () => {
  it('passes when no profile carries a wrapper', () => {
    expect(checkPowerShellWrapper(undefined).ok).toBe(true);
    expect(checkPowerShellWrapper('function foo { echo hi }\n').ok).toBe(true);
  });

  it('passes on the shim form (no embedded paths to go stale)', () => {
    const check = checkPowerShellWrapper(renderShellInit('powershell'));
    expect(check.ok).toBe(true);
    expect(check.detail).toContain('shim');
  });

  it('passes when the node-direct wrapper points at existing paths', () => {
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const entry = 'C:\\npm\\cctl\\dist\\bin.js';
    const text = renderShellInit('powershell', { nodePath: node, cctlEntry: entry });
    const check = checkPowerShellWrapper(text, (p) => p === node || p === entry);
    expect(check.ok).toBe(true);
  });

  it('fails when the embedded node path no longer exists, naming it and the fix', () => {
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const entry = 'C:\\npm\\cctl\\dist\\bin.js';
    const text = renderShellInit('powershell', { nodePath: node, cctlEntry: entry });
    // Simulate a node move/upgrade: the entry still exists, the node binary does not.
    const check = checkPowerShellWrapper(text, (p) => p === entry);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(node);
    expect(check.detail).toContain('cctl shell-init powershell');
  });

  it('fails when the embedded cctl entry no longer exists (reinstall/relocate)', () => {
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const entry = 'C:\\npm\\cctl\\dist\\bin.js';
    const text = renderShellInit('powershell', { nodePath: node, cctlEntry: entry });
    const check = checkPowerShellWrapper(text, (p) => p === node);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(entry);
  });
});

describe('checkRuleScopes', () => {
  const rule = (over: Partial<FolderRule>): FolderRule => ({
    id: 'r1',
    label: 'Research',
    folders: [],
    include: [],
    exclude: [],
    activeId: null,
    createdAtMs: 1,
    updatedAtMs: 1,
    ...over,
  });

  it('passes when every rule has a folder or a session alias', () => {
    expect(
      checkRuleScopes([
        rule({ folders: ['C:\\a'] }),
        rule({ aliases: [{ folder: 'C:\\a', alias: 'x' }] }),
      ]),
    ).toMatchObject({ name: 'rule-scopes', ok: true });
  });

  it('flags a rule that applies to nothing, naming it', () => {
    const check = checkRuleScopes([rule({ label: 'Lost' })]);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('1 rule(s) apply to nothing');
    expect(check.detail).toContain('Lost');
  });

  it('flags an alias no session can carry, with the command that removes it', () => {
    for (const alias of ['y'.repeat(201), 'ab\uD800cd']) {
      const check = checkRuleScopes([rule({ aliases: [{ folder: 'C:\\a', alias }] })]);
      expect(check.ok).toBe(false);
      expect(check.detail).toContain('never match a session');
      expect(check.detail).toContain('cctl session reset ');
    }
    // Counted in code points: 200 of them (205 UTF-16 units) still fit.
    const fits = 'a'.repeat(195) + '\u{1F600}'.repeat(5);
    expect(checkRuleScopes([rule({ aliases: [{ folder: 'C:\\a', alias: fits }] })]).ok).toBe(true);
  });
});

describe('checkDaemonAliasRules', () => {
  const alive = { state: 'alive', writtenAtMs: 1, ageMs: 1 } as const;
  const report = (rows: { name: string; value: string }[]) => ({
    startedAtMs: 1,
    settings: rows.map((r) => ({ ...r, source: 'default' as const })),
  });

  it('flags a live daemon that predates alias rules only when an alias rule exists', () => {
    const older = report([{ name: 'folder rules', value: 'supported' }]);
    expect(checkDaemonAliasRules(older, alive, true)).toMatchObject({
      name: 'daemon-alias-rules',
      ok: false,
    });
    expect(checkDaemonAliasRules(older, alive, false)).toMatchObject({ ok: true });
    const current = report([{ name: 'session alias rules', value: 'supported' }]);
    expect(checkDaemonAliasRules(current, alive, true)).toMatchObject({ ok: true });
    expect(checkDaemonAliasRules(older, { state: 'never' }, true)).toMatchObject({ ok: true });
  });

  it('flags a live daemon that predates the fallback switch only while a folder has it off', () => {
    const older = report([{ name: 'folder rules', value: 'supported' }]);
    const refused = checkDaemonScopeSupport('fallback', older, alive, true);
    expect(refused).toMatchObject({ name: 'daemon-folder-fallback', ok: false });
    expect(refused.detail).toContain('predates the folder fallback switch');
    expect(checkDaemonScopeSupport('fallback', older, alive, false)).toMatchObject({ ok: true });
    const current = report([{ name: 'folder fallback switch', value: 'supported' }]);
    expect(checkDaemonScopeSupport('fallback', current, alive, true)).toMatchObject({ ok: true });
  });
});

describe('checkFolderRules', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cctl-doctor-rules-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function sandboxEngine(): SwitchEngine {
    const paths = sandboxPaths(root);
    return new SwitchEngine({
      paths,
      protector: new InsecurePassthroughProtector(),
      liveCredentialChannel: new FileCredentialChannel(paths.credentialsPath),
      minSwitchIntervalMs: 0,
      lockOptions: { timeoutMs: 2000, pollMs: 10 },
    });
  }

  it('still runs every folder-rule check when groups.json was written by a newer build', async () => {
    const paths = sandboxPaths(root);
    await mkdir(paths.vaultDir, { recursive: true });
    await writeFile(
      join(paths.vaultDir, 'groups.json'),
      JSON.stringify({ schemaVersion: 99, generation: 1, groups: [] }),
    );

    const out = await checkFolderRules(sandboxEngine(), paths);

    // One failed check names the unreadable file; the rest still report instead of the whole doctor
    // dying on the first read.
    expect(out.map((c) => c.name)).toEqual([
      'folder-rules',
      'slots',
      'guard-snapshot',
      'guard-hook',
    ]);
    const rules = out.find((c) => c.name === 'folder-rules')!;
    expect(rules.ok).toBe(false);
    expect(rules.detail).toContain('schemaVersion');
    // With the rules unknown, a missing guard is reported as the failure it may be.
    expect(out.find((c) => c.name === 'guard-hook')!.ok).toBe(false);
  });

  it('reports a corrupt groups.json the same way', async () => {
    const paths = sandboxPaths(root);
    await mkdir(paths.vaultDir, { recursive: true });
    await writeFile(join(paths.vaultDir, 'groups.json'), '{ not json');

    const out = await checkFolderRules(sandboxEngine(), paths);

    expect(out[0]).toMatchObject({ name: 'folder-rules', ok: false });
    expect(out).toHaveLength(4);
  });

  it('adds no extra line when the rules read fine', async () => {
    const out = await checkFolderRules(sandboxEngine(), sandboxPaths(root));

    expect(out.map((c) => c.name)).toEqual([
      'slots',
      'rule-scopes',
      'guard-snapshot',
      'guard-hook',
      'parallel-sessions',
    ]);
    expect(out.every((c) => c.ok)).toBe(true);
  });
});
