import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { linkSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installHooks,
  installBindGuard,
  ensureBindGuard,
  removeBindGuard,
  uninstallHooks,
  buildDaemonHookSpecs,
  isBindGuardInSettingsText,
  type HookCommandSpec,
} from './hookInstaller.js';
import { BIND_GUARD_MARKER, bindGuardPath, buildBindGuardCommand } from './bindGuard.js';
import { DEFAULT_HOOK_EVENT_NAMES, DEFAULT_SECRET_HEADER } from './hookReceiver.js';
import { ensureGroupProfile } from '@claude-control/switch-engine';

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

function runs(hook: { command?: string; args?: string[] }): string {
  return [hook.command ?? '', ...(hook.args ?? [])].join(' ');
}

describe('installHooks', () => {
  let dir: string;
  let settingsPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hook-installer-'));
    settingsPath = join(dir, 'settings.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const spec = (event: string, command = `cmd-${event}`): HookCommandSpec => ({ event, command });

  it('creates settings.json from scratch when none exists', async () => {
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    const settings = (await readJson(settingsPath)) as { hooks: Record<string, unknown> };
    expect(settings.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'cmd-Stop' }] }]);
  });

  it('is idempotent: installing the same hooks twice does not duplicate entries', async () => {
    await installHooks({ settingsPath, hooks: [spec('Stop'), spec('Notification')] });
    await installHooks({ settingsPath, hooks: [spec('Stop'), spec('Notification')] });
    const settings = (await readJson(settingsPath)) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.Stop?.[0]?.hooks).toHaveLength(1);
    expect(settings.hooks.Notification).toHaveLength(1);
    expect(settings.hooks.Notification?.[0]?.hooks).toHaveLength(1);
  });

  it('does not rewrite a settings.json that already carries every hook', async () => {
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    // A hard link stands in for a group profile sharing main's settings.json.
    const sharer = join(dir, 'sharer.json');
    linkSync(settingsPath, sharer);
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    expect(statSync(settingsPath, { bigint: true }).ino).toBe(
      statSync(sharer, { bigint: true }).ino,
    );
  });

  it('preserves unrelated top-level settings keys', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(ls)'] }, hooks: {} }, null, 2),
    );
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    const settings = (await readJson(settingsPath)) as Record<string, unknown>;
    expect(settings.theme).toBe('dark');
    expect(settings.permissions).toEqual({ allow: ['Bash(ls)'] });
  });

  it("preserves another tool's existing hook entries for the same event", async () => {
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'some-other-tool --notify' }] }],
          },
        },
        null,
        2,
      ),
    );
    await installHooks({ settingsPath, hooks: [spec('Stop', 'our-command')] });
    const settings = (await readJson(settingsPath)) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    const allCommands = settings.hooks.Stop.flatMap((g) => g.hooks.map(runs));
    expect(allCommands).toContain('some-other-tool --notify');
    expect(allCommands).toContain('our-command');
  });

  it('preserves entries under a different matcher, and adds ours under its own matcher', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { matcher: 'Write', hooks: [{ type: 'command', command: 'lint-on-write' }] },
            ],
          },
        },
        null,
        2,
      ),
    );
    await installHooks({
      settingsPath,
      hooks: [{ event: 'PreToolUse', matcher: 'Bash', command: 'our-cmd' }],
    });
    const settings = (await readJson(settingsPath)) as {
      hooks: { PreToolUse: { matcher?: string; hooks: { command: string }[] }[] };
    };
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    const write = settings.hooks.PreToolUse.find((g) => g.matcher === 'Write');
    const bash = settings.hooks.PreToolUse.find((g) => g.matcher === 'Bash');
    expect(write?.hooks[0]?.command).toBe('lint-on-write');
    expect(bash?.hooks[0]?.command).toBe('our-cmd');
  });

  it('self-heals a malformed "hooks" value instead of throwing', async () => {
    await writeFile(settingsPath, JSON.stringify({ hooks: 'not-an-object', other: true }, null, 2));
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    const settings = (await readJson(settingsPath)) as {
      hooks: Record<string, unknown>;
      other: boolean;
    };
    expect(settings.other).toBe(true);
    expect(Array.isArray(settings.hooks.Stop)).toBe(true);
  });

  it('self-heals a malformed per-event value (not an array) instead of throwing', async () => {
    await writeFile(settingsPath, JSON.stringify({ hooks: { Stop: 'garbage' } }, null, 2));
    await installHooks({ settingsPath, hooks: [spec('Stop')] });
    const settings = (await readJson(settingsPath)) as { hooks: { Stop: unknown[] } };
    expect(Array.isArray(settings.hooks.Stop)).toBe(true);
    expect(settings.hooks.Stop).toHaveLength(1);
  });

  it('refuses to overwrite a settings.json that is not valid JSON', async () => {
    await writeFile(settingsPath, '{not valid json');
    await expect(installHooks({ settingsPath, hooks: [spec('Stop')] })).rejects.toThrow(
      /not valid JSON/,
    );
    // The original (corrupt) content is untouched — we never destructively overwrote it.
    expect(await readFile(settingsPath, 'utf8')).toBe('{not valid json');
  });

  // An earlier command generation embedded an OS-assigned per-run port, so exact-command
  // dedup alone appended one dead entry per restart. These pin the ownedCommandMarker prune
  // that closes that hole (and now migrates old generations to the current command shape).
  describe('ownedCommandMarker (stale-generation pruning)', () => {
    /** Mirrors production: the marker is the secret-header name baked into every command. */
    const MARKER = 'x-claude-control-secret';
    const ourCommand = (port: number) => `curl -H "${MARKER}: s3cr3t" http://127.0.0.1:${port}/`;
    const install = (port: number) =>
      installHooks({
        settingsPath,
        hooks: [
          { event: 'PermissionRequest', command: ourCommand(port) },
          { event: 'Stop', command: ourCommand(port) },
        ],
        ownedCommandMarker: MARKER,
      });
    const commandsFor = (settings: unknown, event: string): string[] => {
      const groups = (settings as { hooks: Record<string, { hooks: { command: string }[] }[]> })
        .hooks[event];
      return (groups ?? []).flatMap((g) => g.hooks.map(runs));
    };

    it('a restart with a new port REPLACES the previous entry instead of appending', async () => {
      await install(1111);
      await install(2222);
      const settings = await readJson(settingsPath);
      for (const event of ['PermissionRequest', 'Stop']) {
        expect(commandsFor(settings, event)).toEqual([ourCommand(2222)]);
      }
    });

    it('migrates a previous-generation curl entry to the current forwarder command', async () => {
      // The exact previous production shape: port-embedding curl with the secret header.
      const legacy = `curl -s -X POST -H "content-type: application/json" -H "${MARKER}: s3cr3t" --data-binary @- http://127.0.0.1:53441/`;
      await writeFile(
        settingsPath,
        JSON.stringify(
          { hooks: { Stop: [{ hooks: [{ type: 'command', command: legacy }] }] } },
          null,
          2,
        ),
      );
      const specs = buildDaemonHookSpecs({
        secret: 's3cr3t',
        forwarderPath: 'C:\\data\\hook-forward.cjs',
      });
      await installHooks({ settingsPath, hooks: specs, ownedCommandMarker: MARKER });
      const settings = await readJson(settingsPath);
      const stopSpec = specs.find((s) => s.event === 'Stop');
      expect(commandsFor(settings, 'Stop')).toEqual([runs(stopSpec ?? {})]);
    });

    it('stays idempotent when the port has NOT changed', async () => {
      await install(1111);
      await install(1111);
      const settings = await readJson(settingsPath);
      expect(commandsFor(settings, 'Stop')).toEqual([ourCommand(1111)]);
    });

    it('never prunes foreign entries — no marker means not ours', async () => {
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              Stop: [
                { hooks: [{ type: 'command', command: 'some-other-tool --notify' }] },
                // Our stale generation shares a group with nobody, pointing at a dead port.
                { hooks: [{ type: 'command', command: ourCommand(1111) }] },
              ],
            },
          },
          null,
          2,
        ),
      );
      await install(2222);
      const settings = await readJson(settingsPath);
      const commands = commandsFor(settings, 'Stop');
      expect(commands).toContain('some-other-tool --notify');
      expect(commands).toContain(ourCommand(2222));
      expect(commands).not.toContain(ourCommand(1111));
    });

    it('drops a group its pruning emptied, but preserves a group that was already empty', async () => {
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: {
              Stop: [
                { matcher: 'Bash', hooks: [{ type: 'command', command: ourCommand(1111) }] },
                { matcher: 'Write', hooks: [] }, // someone else's pre-existing empty group
              ],
            },
          },
          null,
          2,
        ),
      );
      await install(2222);
      const settings = (await readJson(settingsPath)) as {
        hooks: { Stop: { matcher?: string; hooks: unknown[] }[] };
      };
      const matchers = settings.hooks.Stop.map((g) => g.matcher);
      expect(matchers).not.toContain('Bash'); // emptied by pruning → dropped
      expect(matchers).toContain('Write'); // already empty → preserved
      expect(commandsFor(settings, 'Stop')).toEqual([ourCommand(2222)]);
    });

    it('removes our entry from an event the current specs no longer install', async () => {
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            hooks: { Notification: [{ hooks: [{ type: 'command', command: ourCommand(1111) }] }] },
          },
          null,
          2,
        ),
      );
      await install(2222); // installs PermissionRequest + Stop only
      const settings = (await readJson(settingsPath)) as { hooks: Record<string, unknown> };
      expect(settings.hooks).not.toHaveProperty('Notification');
    });
  });

  it('installs multiple distinct events in one call', async () => {
    await installHooks({
      settingsPath,
      hooks: [spec('PermissionRequest'), spec('Stop'), spec('Notification')],
    });
    const settings = (await readJson(settingsPath)) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks).sort()).toEqual([
      'Notification',
      'PermissionRequest',
      'Stop',
    ]);
  });

  it('installs all six default daemon hook events, including StopFailure', async () => {
    const specs = buildDaemonHookSpecs({
      secret: 's3cr3t',
      forwarderPath: 'C:\\data\\hook-forward.cjs',
    });
    await installHooks({ settingsPath, hooks: specs });
    const settings = (await readJson(settingsPath)) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks).sort()).toEqual([
      'Notification',
      'PermissionRequest',
      'PostToolUse',
      'Stop',
      'StopFailure',
      'UserPromptSubmit',
    ]);
  });

  it('replaces a stale owned entry (e.g. after a secret rotation) instead of accumulating it', async () => {
    // Two real daemon specs for the SAME forwarder but different secrets — simulates a hook
    // secret rotating between two daemon starts. No ownedCommandMarker passed: this proves
    // the marker-free path recognizes both generations as ours via the secret-header name.
    const forwarderPath = 'C:\\data\\hook-forward.cjs';
    const before = buildDaemonHookSpecs({ forwarderPath, secret: 'old-secret' });
    const after = buildDaemonHookSpecs({ forwarderPath, secret: 'new-secret' });
    await installHooks({ settingsPath, hooks: before });
    await installHooks({ settingsPath, hooks: after });

    const settings = (await readJson(settingsPath)) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const event of [
      'PermissionRequest',
      'Stop',
      'Notification',
      'PostToolUse',
      'UserPromptSubmit',
    ]) {
      const commands = settings.hooks[event]?.[0]?.hooks.map(runs) ?? [];
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain('new-secret');
      expect(commands[0]).not.toContain('old-secret');
    }
  });

  it('never touches a foreign hook that happens to share an event with ours', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'some-other-tool --notify' }] }] },
        },
        null,
        2,
      ),
    );
    const forwarderPath = 'C:\\data\\hook-forward.cjs';
    const before = buildDaemonHookSpecs({ forwarderPath, secret: 'old-secret' });
    const after = buildDaemonHookSpecs({ forwarderPath, secret: 'new-secret' });
    await installHooks({ settingsPath, hooks: before });
    await installHooks({ settingsPath, hooks: after });

    const settings = (await readJson(settingsPath)) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    const commands = settings.hooks.Stop.flatMap((g) => g.hooks.map(runs));
    expect(commands).toContain('some-other-tool --notify');
    expect(commands.filter((c) => c.includes('new-secret'))).toHaveLength(1);
    expect(commands.some((c) => c.includes('old-secret'))).toBe(false);
  });
});

describe('uninstallHooks', () => {
  let dir: string;
  let settingsPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hook-installer-uninstall-'));
    settingsPath = join(dir, 'settings.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('removes every installed daemon hook (all six events) and leaves foreign entries + other keys intact', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          theme: 'dark',
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'some-other-tool --notify' }] }],
          },
        },
        null,
        2,
      ),
    );
    await installHooks({
      settingsPath,
      hooks: buildDaemonHookSpecs({
        forwarderPath: 'C:\\data\\hook-forward.cjs',
        secret: 's3cr3t',
      }),
    });
    await expect(uninstallHooks({ settingsPath })).resolves.toBe('removed');

    const settings = (await readJson(settingsPath)) as {
      theme: string;
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    expect(settings.theme).toBe('dark');
    // The events we introduced are GONE, not left as empty arrays: an uninstall has to leave
    // settings.json looking as though the install never happened, and `"PermissionRequest": []`
    // is still our shape in someone else's file.
    // StopFailure joined the default set later than the others and once outlived an uninstall.
    expect(Object.keys(settings.hooks)).toEqual(['Stop']);
    const stopCommands = (settings.hooks.Stop ?? []).flatMap((g) => g.hooks.map(runs));
    expect(stopCommands).toEqual(['some-other-tool --notify']);
  });

  it('drops only the events it filled, never an empty one belonging to somebody else', async () => {
    // An empty array under an event we never touch is not ours to tidy up — the tidying is
    // limited to the keys this installer created.
    await writeFile(settingsPath, JSON.stringify({ hooks: { SessionStart: [] } }, null, 2), 'utf8');
    await installHooks({
      settingsPath,
      hooks: buildDaemonHookSpecs({
        forwarderPath: 'C:\\data\\hook-forward.cjs',
        secret: 's3cr3t',
      }),
    });
    await expect(uninstallHooks({ settingsPath })).resolves.toBe('removed');

    const settings = (await readJson(settingsPath)) as { hooks: Record<string, unknown[]> };
    expect(settings.hooks).toEqual({ SessionStart: [] });
  });

  it('is a no-op (no rewrite) when nothing of ours is installed', async () => {
    await writeFile(settingsPath, JSON.stringify({ hooks: {} }, null, 2), 'utf8');
    const before = await readFile(settingsPath, 'utf8');
    await expect(uninstallHooks({ settingsPath })).resolves.toBe('none');
    expect(await readFile(settingsPath, 'utf8')).toBe(before);
  });

  it('does nothing (and does not throw) when settings.json does not exist', async () => {
    await expect(uninstallHooks({ settingsPath })).resolves.toBe('none');
  });
});

describe('buildDaemonHookSpecs', () => {
  const base = { secret: 's3cr3t', forwarderPath: 'C:\\data dir\\hook-forward.cjs' };

  it('builds one spec per default hook event, running the forwarder with the secret header', () => {
    const specs = buildDaemonHookSpecs(base);
    expect(specs.map((s) => s.event).sort()).toEqual([
      'PermissionRequest',
      'Stop',
      'StopFailure',
      'UserPromptSubmit',
    ]);
    for (const s of specs) {
      expect(s.args).toEqual([
        'C:\\data dir\\hook-forward.cjs',
        '--secret-header',
        `${DEFAULT_SECRET_HEADER}: s3cr3t`,
      ]);
    }
  });

  it('the UserPromptSubmit spec uses the same forwarder command shape as the others', () => {
    const specs = buildDaemonHookSpecs(base);
    const permissionRequest = specs.find((s) => s.event === 'PermissionRequest');
    const userPromptSubmit = specs.find((s) => s.event === 'UserPromptSubmit');
    expect(userPromptSubmit).toBeDefined();
    expect(userPromptSubmit?.command).toBe(permissionRequest?.command);
    expect(userPromptSubmit?.args).toEqual(permissionRequest?.args);
    expect(userPromptSubmit?.matcher).toBeUndefined();
  });

  it('carries no port — the forwarder discovers the current one at fire time, so the command survives restarts', () => {
    for (const s of buildDaemonHookSpecs(base)) {
      expect(runs(s)).not.toMatch(/127\.0\.0\.1|\bcurl\b|:\d{2,5}\//);
    }
  });

  it('runs under the daemon’s own node binary by default', () => {
    for (const s of buildDaemonHookSpecs(base)) {
      expect(s.command).toBe(process.execPath);
    }
    const custom = buildDaemonHookSpecs({ ...base, nodePath: 'D:\\other node\\node.exe' });
    for (const s of custom) {
      expect(s.command).toBe('D:\\other node\\node.exe');
    }
  });

  it('the PostToolUse spec carries no matcher — the receiver filters, not the hook', () => {
    const specs = buildDaemonHookSpecs({ ...base, commandOutputCards: true });
    const postToolUse = specs.find((s) => s.event === 'PostToolUse');
    expect(postToolUse).toBeDefined();
    expect(postToolUse?.matcher).toBeUndefined();
  });

  it('bakes DEFAULT_SECRET_HEADER into every command — the marker daemonRun prunes by', () => {
    const specs = buildDaemonHookSpecs(base);
    for (const s of specs) {
      expect(runs(s)).toContain(DEFAULT_SECRET_HEADER);
    }
  });

  it('honors custom event names', () => {
    const specs = buildDaemonHookSpecs({
      ...base,
      commandOutputCards: true,
      waitingCards: true,
      eventNames: {
        permissionRequest: 'CustomPerm',
        stop: 'CustomStop',
        notification: 'CustomNotif',
        postToolUse: 'CustomPost',
        userPromptSubmit: 'CustomPrompt',
        stopFailure: 'CustomStopFailure',
      },
    });
    expect(specs.map((s) => s.event).sort()).toEqual([
      'CustomNotif',
      'CustomPerm',
      'CustomPost',
      'CustomPrompt',
      'CustomStop',
      'CustomStopFailure',
    ]);
  });
});

describe('installBindGuard', () => {
  let dir: string;
  let settingsPath: string;
  const UPS = DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const guardCmd = buildBindGuardCommand({
    nodePath: '/usr/bin/node',
    guardPath: '/data/bind-guard.cjs',
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bind-guard-install-'));
    settingsPath = join(dir, 'settings.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function upsCommands(settings: unknown): string[] {
    const hooks = (settings as { hooks?: Record<string, unknown> }).hooks ?? {};
    const groups = hooks[UPS];
    if (!Array.isArray(groups)) return [];
    return groups.flatMap((g: unknown) => {
      const entries = (g as { hooks?: unknown }).hooks;
      return Array.isArray(entries)
        ? entries.map((h: unknown) => runs(h as { command?: string; args?: string[] }))
        : [];
    });
  }

  it('creates settings.json and installs the guard on UserPromptSubmit', async () => {
    await installBindGuard({ settingsPath, hook: guardCmd });
    expect(upsCommands(await readJson(settingsPath))).toEqual([runs(guardCmd)]);
  });

  it('is idempotent: installing twice yields exactly one guard entry', async () => {
    await installBindGuard({ settingsPath, hook: guardCmd });
    await installBindGuard({ settingsPath, hook: guardCmd });
    expect(upsCommands(await readJson(settingsPath))).toEqual([runs(guardCmd)]);
  });

  it('replaces a stale guard generation (different node/script/snapshot path) rather than accumulating', async () => {
    const oldCmd = buildBindGuardCommand({
      nodePath: '/old/node',
      guardPath: '/old/bind-guard.cjs',
    });
    await installBindGuard({ settingsPath, hook: oldCmd });
    await installBindGuard({ settingsPath, hook: guardCmd });
    // Only the current generation remains — both carry the bind-guard.cjs fingerprint.
    expect(upsCommands(await readJson(settingsPath))).toEqual([runs(guardCmd)]);
  });

  it('upgrade path: adds the guard alongside pre-existing forwarder hooks without evicting them', async () => {
    // A settings.json that only has the old forwarder hooks (installed by an older cctl).
    const forwarder = `"/n" "/data/hook-forward.cjs" --secret-header "${DEFAULT_SECRET_HEADER}: shh"`;
    await installHooks({
      settingsPath,
      hooks: [
        { event: UPS, command: forwarder },
        { event: 'Stop', command: forwarder },
      ],
      ownedCommandMarker: DEFAULT_SECRET_HEADER,
    });
    await installBindGuard({ settingsPath, hook: guardCmd });
    const settings = await readJson(settingsPath);
    // The forwarder AND the guard share the matcher-less UserPromptSubmit group.
    expect(upsCommands(settings).sort()).toEqual([runs(guardCmd), forwarder].sort());
  });

  it('a later forwarder re-install does not evict the guard', async () => {
    const forwarder = `"/n" "/data/hook-forward.cjs" --secret-header "${DEFAULT_SECRET_HEADER}: shh"`;
    await installBindGuard({ settingsPath, hook: guardCmd });
    await installHooks({
      settingsPath,
      hooks: [{ event: UPS, command: forwarder }],
      ownedCommandMarker: DEFAULT_SECRET_HEADER,
    });
    expect(upsCommands(await readJson(settingsPath)).sort()).toEqual(
      [runs(guardCmd), forwarder].sort(),
    );
  });

  it("preserves another tool's UserPromptSubmit hook", async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: { [UPS]: [{ hooks: [{ type: 'command', command: 'other-tool --x' }] }] },
      }),
    );
    await installBindGuard({ settingsPath, hook: guardCmd });
    expect(upsCommands(await readJson(settingsPath)).sort()).toEqual(
      [runs(guardCmd), 'other-tool --x'].sort(),
    );
  });

  it('uninstallHooks removes the guard along with the forwarder, leaving other tools alone', async () => {
    const forwarder = `"/n" "/data/hook-forward.cjs" --secret-header "${DEFAULT_SECRET_HEADER}: shh"`;
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          [UPS]: [
            {
              hooks: [
                { type: 'command', command: forwarder },
                { type: 'command', ...guardCmd },
                { type: 'command', command: 'other-tool --x' },
              ],
            },
          ],
        },
      }),
    );
    const outcome = await uninstallHooks({ settingsPath });
    expect(outcome).toBe('removed');
    expect(upsCommands(await readJson(settingsPath))).toEqual(['other-tool --x']);
  });
});

describe('ensureBindGuard', () => {
  let dir: string;
  let settingsPath: string;
  let guardPath: string;
  const UPS = DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const snapshotPath = '/data/folder-bindings.json';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ensure-bind-guard-'));
    settingsPath = join(dir, 'settings.json');
    // The guard script is written under this data dir; bindGuardPath decides the exact name.
    guardPath = bindGuardPath(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function upsCommands(settings: unknown): string[] {
    const hooks = (settings as { hooks?: Record<string, unknown> }).hooks ?? {};
    const groups = hooks[UPS];
    if (!Array.isArray(groups)) return [];
    return groups.flatMap((g: unknown) => {
      const entries = (g as { hooks?: unknown }).hooks;
      return Array.isArray(entries)
        ? entries.map((h: unknown) => runs(h as { command?: string; args?: string[] }))
        : [];
    });
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  it('with bindings: writes the guard script AND lands the marker in settings.json', async () => {
    // This is the invariant the whole feature rests on: after this call the guard is enforceable.
    const outcome = await ensureBindGuard({
      settingsPath,
      guardPath,
      snapshotPath,
      hasBindings: true,
    });
    expect(outcome).toBe('installed');

    // The hook entry carries the guard fingerprint that doctor and uninstall recognize.
    const raw = await readFile(settingsPath, 'utf8');
    expect(raw.includes(BIND_GUARD_MARKER)).toBe(true);
    expect(upsCommands(JSON.parse(raw))).toEqual([runs(buildBindGuardCommand({ guardPath }))]);

    // The script the command points at was actually written, with the snapshot path baked in —
    // installing the hook without the script would register a command with nothing behind it.
    expect(await exists(guardPath)).toBe(true);
    const script = await readFile(guardPath, 'utf8');
    expect(script.includes(JSON.stringify(snapshotPath))).toBe(true);
  });

  it('installs beside a pre-existing forwarder without evicting it (the upgrade path)', async () => {
    const forwarder = `"/n" "/data/hook-forward.cjs" --secret-header "${DEFAULT_SECRET_HEADER}: shh"`;
    await installHooks({
      settingsPath,
      hooks: [{ event: UPS, command: forwarder }],
      ownedCommandMarker: DEFAULT_SECRET_HEADER,
    });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });
    expect(upsCommands(await readJson(settingsPath)).sort()).toEqual(
      [runs(buildBindGuardCommand({ guardPath })), forwarder].sort(),
    );
  });

  it('is idempotent: re-running with bindings keeps exactly one guard entry', async () => {
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });
    expect(upsCommands(await readJson(settingsPath))).toEqual([
      runs(buildBindGuardCommand({ guardPath })),
    ]);
  });

  it('with no bindings: removes only the guard, leaving the forwarder installed', async () => {
    const forwarder = `"/n" "/data/hook-forward.cjs" --secret-header "${DEFAULT_SECRET_HEADER}: shh"`;
    await installHooks({
      settingsPath,
      hooks: [{ event: UPS, command: forwarder }],
      ownedCommandMarker: DEFAULT_SECRET_HEADER,
    });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });

    const removed = await ensureBindGuard({
      settingsPath,
      guardPath,
      snapshotPath,
      hasBindings: false,
    });
    expect(removed).toBe('removed');
    expect(upsCommands(await readJson(settingsPath))).toEqual([forwarder]);
  });

  it('with no bindings and nothing installed: reports absent and writes nothing', async () => {
    const outcome = await ensureBindGuard({
      settingsPath,
      guardPath,
      snapshotPath,
      hasBindings: false,
    });
    expect(outcome).toBe('absent');
    expect(await exists(settingsPath)).toBe(false);
  });
});

describe('removeBindGuard', () => {
  let dir: string;
  let settingsPath: string;
  const UPS = DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const guardCmd = buildBindGuardCommand({ guardPath: '/data/bind-guard.cjs' });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'remove-bind-guard-'));
    settingsPath = join(dir, 'settings.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('drops a group emptied by the guard removal but preserves an already-empty foreign group', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          [UPS]: [{ hooks: [{ type: 'command', ...guardCmd }] }, { matcher: 'x', hooks: [] }],
        },
      }),
    );
    const changed = await removeBindGuard({ settingsPath });
    expect(changed).toBe(true);
    const settings = (await readJson(settingsPath)) as {
      hooks: Record<string, unknown[]>;
    };
    // Our guard-only group is gone; the foreign empty group is untouched.
    expect(settings.hooks[UPS]).toEqual([{ matcher: 'x', hooks: [] }]);
  });

  it('returns false and rewrites nothing when there is no guard to remove', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ hooks: { [UPS]: [{ hooks: [{ type: 'command', command: 'other' }] }] } }),
    );
    expect(await removeBindGuard({ settingsPath })).toBe(false);
  });
});

// A settings.json written by PowerShell/Notepad carries a UTF-8 BOM, which strict JSON.parse rejects.
// The installer must tolerate it, or the guard silently never installs and bindings go unenforced.
describe('ensureBindGuard on a BOM-prefixed settings.json', () => {
  let dir: string;
  let settingsPath: string;
  let guardPath: string;
  const snapshotPath = '/data/folder-bindings.json';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ensure-bind-guard-bom-'));
    settingsPath = join(dir, 'settings.json');
    guardPath = bindGuardPath(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('installs the guard into a settings.json that begins with a UTF-8 BOM', async () => {
    await writeFile(settingsPath, '﻿' + JSON.stringify({ someKey: true }, null, 2), 'utf8');
    const outcome = await ensureBindGuard({
      settingsPath,
      guardPath,
      snapshotPath,
      hasBindings: true,
    });
    expect(outcome).toBe('installed');
    const raw = await readFile(settingsPath, 'utf8');
    expect(raw.includes(BIND_GUARD_MARKER)).toBe(true);
    // The pre-existing key is preserved; the file is rewritten without the BOM (valid JSON).
    expect(raw.charCodeAt(0)).not.toBe(0xfeff);
    expect((JSON.parse(raw) as { someKey?: boolean }).someKey).toBe(true);
  });
});

// The guard entry is recognized by its exact installed command SHAPE, not a loose substring, so a
// foreign hook that merely mentions the filename is never pruned or replaced.
describe('ensureBindGuard preserves a foreign look-alike hook', () => {
  let dir: string;
  let settingsPath: string;
  let guardPath: string;
  const UPS = DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const snapshotPath = '/data/folder-bindings.json';
  const FOREIGN = 'node /home/me/my-linter.js --config bind-guard.cjs.rc';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ensure-bind-guard-foreign-'));
    settingsPath = join(dir, 'settings.json');
    guardPath = bindGuardPath(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function upsCommands(settings: unknown): string[] {
    const groups = (settings as { hooks?: Record<string, unknown> }).hooks?.[UPS];
    if (!Array.isArray(groups)) return [];
    return groups.flatMap((g: unknown) => {
      const entries = (g as { hooks?: unknown }).hooks;
      return Array.isArray(entries)
        ? entries.map((h: unknown) => runs(h as { command?: string; args?: string[] }))
        : [];
    });
  }

  it('installs the guard without evicting a foreign hook containing "bind-guard.cjs"', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ hooks: { [UPS]: [{ hooks: [{ type: 'command', command: FOREIGN }] }] } }),
    );
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });
    const cmds = upsCommands(await readJson(settingsPath));
    expect(cmds).toContain(FOREIGN);
    expect(cmds).toContain(runs(buildBindGuardCommand({ guardPath })));
  });

  it('removes only our guard, leaving the foreign look-alike hook intact', async () => {
    await writeFile(
      settingsPath,
      JSON.stringify({ hooks: { [UPS]: [{ hooks: [{ type: 'command', command: FOREIGN }] }] } }),
    );
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: false });
    expect(upsCommands(await readJson(settingsPath))).toEqual([FOREIGN]);
  });
});

// A group-slot session reads its profile's settings.json, which is shared with main by a hard link a
// temp+rename guard install severs. The reconcile must propagate the guard into each profile so the
// slot is enforced, and clean any stranded guard on the last unbind.
describe('ensureBindGuard propagation into group profiles', () => {
  let dir: string;
  let mainSettings: string;
  let profileSettings: string;
  let guardPath: string;
  const snapshotPath = '/data/folder-bindings.json';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ensure-bind-guard-prof-'));
    mainSettings = join(dir, 'settings.json');
    const profileDir = join(dir, 'profiles', 'g1');
    await mkdir(profileDir, { recursive: true });
    await writeFile(mainSettings, JSON.stringify({ hooks: {} }, null, 2), 'utf8');
    profileSettings = join(profileDir, 'settings.json');
    // profile.ts shares settings.json with main by a hard link (steady state before the guard write).
    linkSync(mainSettings, profileSettings);
    guardPath = bindGuardPath(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function hasGuard(text: string): boolean {
    return text.includes(BIND_GUARD_MARKER);
  }

  it('lands the guard in the profile settings.json (which main un-shared by temp+rename)', async () => {
    await ensureBindGuard({
      settingsPath: mainSettings,
      guardPath,
      snapshotPath,
      hasBindings: true,
      profileSettingsPaths: [profileSettings],
    });
    // Both the main and the profile copy carry the guard: the group-slot session is enforced.
    expect(hasGuard(await readFile(mainSettings, 'utf8'))).toBe(true);
    expect(hasGuard(await readFile(profileSettings, 'utf8'))).toBe(true);
    // And they are one inode again (the profile link was healed to the guard-carrying main), so a
    // doctor slot check does not report a broken profile link on the happy path.
    expect(statSync(mainSettings).ino).toBe(statSync(profileSettings).ino);
  });

  it('cleans a guard entry stranded in a severed profile copy on the last unbind', async () => {
    // Simulate the severed state: main has no guard, but the profile copy (its own inode) does.
    writeFileSync(
      profileSettings,
      JSON.stringify({
        hooks: {
          [DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit]: [
            { hooks: [{ type: 'command', ...buildBindGuardCommand({ guardPath }) }] },
          ],
        },
      }),
    );
    expect(hasGuard(await readFile(profileSettings, 'utf8'))).toBe(true);

    await ensureBindGuard({
      settingsPath: mainSettings,
      guardPath,
      snapshotPath,
      hasBindings: false,
      profileSettingsPaths: [profileSettings],
    });
    expect(hasGuard(await readFile(profileSettings, 'utf8'))).toBe(false);
  });

  it('a repeat reconcile with nothing to change leaves main and the profile on one inode', async () => {
    const opts = {
      settingsPath: mainSettings,
      guardPath,
      snapshotPath,
      hasBindings: true,
      profileSettingsPaths: [profileSettings],
    };
    await ensureBindGuard(opts);
    const inoBefore = statSync(mainSettings, { bigint: true }).ino;
    await ensureBindGuard(opts);
    // An unchanged main must not be rewritten: a temp+rename would give it a fresh inode and cut
    // the link of any profile the caller did not pass. Main's own inode pins that, since the
    // re-link of the passed profile would keep the pair below equal even after a needless rewrite.
    expect(statSync(mainSettings, { bigint: true }).ino).toBe(inoBefore);
    expect(statSync(mainSettings, { bigint: true }).ino).toBe(
      statSync(profileSettings, { bigint: true }).ino,
    );
  });

  it('backs up a diverged, guard-less profile copy before the guard re-link (no silent edit loss)', async () => {
    // Sever the profile from main and give it a unique local edit but NO guard. writeFileSync in place
    // would keep the shared inode (and mutate main too), so unlink + write a fresh independent file.
    await rm(profileSettings);
    await writeFile(
      profileSettings,
      JSON.stringify({ permissions: { allow: ['UNIQUE_PROFILE_EDIT'] }, hooks: {} }),
      'utf8',
    );

    await ensureBindGuard({
      settingsPath: mainSettings,
      guardPath,
      snapshotPath,
      hasBindings: true,
      profileSettingsPaths: [profileSettings],
    });

    // The guard is now enforced in the profile...
    expect(hasGuard(await readFile(profileSettings, 'utf8'))).toBe(true);
    // ...and the unique edit was saved to <profileDir>/.cctl-backup/ rather than silently discarded.
    const backupDir = join(dir, 'profiles', 'g1', '.cctl-backup');
    const backups = (await readdir(backupDir)).filter((e) => e.startsWith('settings.json.'));
    expect(backups.length).toBe(1);
    const backedUp = JSON.parse(await readFile(join(backupDir, backups[0] as string), 'utf8')) as {
      permissions?: { allow?: string[] };
    };
    expect(backedUp.permissions?.allow).toContain('UNIQUE_PROFILE_EDIT');
  });

  describe('a genuine hook change to main', () => {
    const planted = [1, 2, 3, 4, 5].map((n) => `settings.json.100000000000${n}`);
    const newHook: HookCommandSpec = { event: 'Stop', command: 'node forward.cjs --stop' };
    let backupDir: string;

    beforeEach(async () => {
      await ensureBindGuard({
        settingsPath: mainSettings,
        guardPath,
        snapshotPath,
        hasBindings: true,
        profileSettingsPaths: [profileSettings],
      });
      backupDir = join(dir, 'profiles', 'g1', '.cctl-backup');
      await mkdir(backupDir, { recursive: true });
      for (const name of planted) await writeFile(join(backupDir, name), 'older edit', 'utf8');
    });

    /** Install the new hook as a daemon start does, then run the profile repair. */
    async function installAndRepair(): Promise<void> {
      await installHooks({
        settingsPath: mainSettings,
        hooks: [newHook],
        profileSettingsPaths: [profileSettings],
      });
      ensureGroupProfile(join(dir, 'profiles', 'g1'), dir);
    }

    it('keeps the profile on main and every older backup', async () => {
      await installAndRepair();
      expect(statSync(mainSettings, { bigint: true }).ino).toBe(
        statSync(profileSettings, { bigint: true }).ino,
      );
      expect(await readFile(profileSettings, 'utf8')).toContain('forward.cjs --stop');
      expect((await readdir(backupDir)).sort()).toEqual(planted);
    });

    it('still backs up a hand-edited profile copy', async () => {
      await rm(profileSettings);
      await writeFile(
        profileSettings,
        JSON.stringify({ permissions: { allow: ['UNIQUE_PROFILE_EDIT'] } }),
        'utf8',
      );
      // Older than main's rewrite, so main wins the repair.
      await utimes(profileSettings, new Date(0), new Date(0));
      await installAndRepair();
      const added = (await readdir(backupDir)).filter((name) => !planted.includes(name));
      expect(added).toHaveLength(1);
      expect(await readFile(join(backupDir, added[0] as string), 'utf8')).toContain(
        'UNIQUE_PROFILE_EDIT',
      );
    });

    // Taking our hooks out rewrites main as well, so it must keep the profile on main the same way.
    it.each([
      [
        'the last unbind',
        () =>
          ensureBindGuard({
            settingsPath: mainSettings,
            guardPath,
            snapshotPath,
            hasBindings: false,
            profileSettingsPaths: [profileSettings],
          }),
      ],
      [
        'an uninstall',
        () =>
          uninstallHooks({ settingsPath: mainSettings, profileSettingsPaths: [profileSettings] }),
      ],
    ])('keeps the profile on main and every older backup after %s', async (_case, remove) => {
      await remove();
      // Checked before the repair, which would otherwise heal an identical severed copy unseen.
      expect(statSync(mainSettings, { bigint: true }).ino).toBe(
        statSync(profileSettings, { bigint: true }).ino,
      );
      ensureGroupProfile(join(dir, 'profiles', 'g1'), dir);
      expect(hasGuard(await readFile(profileSettings, 'utf8'))).toBe(false);
      expect((await readdir(backupDir)).sort()).toEqual(planted);
    });
  });
});

// Without Git Bash, Claude Code runs a shell-form hook in PowerShell, which cannot parse quoted paths.
describe('exec form: our hooks run node with no shell', () => {
  let dir: string;
  let settingsPath: string;
  let guardPath: string;
  const UPS = DEFAULT_HOOK_EVENT_NAMES.userPromptSubmit;
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
  const forwarderPath = 'C:\\data dir\\hook-forward.cjs';
  const snapshotPath = '/data/folder-bindings.json';
  const forwarder = {
    type: 'command',
    command: nodePath,
    args: [forwarderPath, '--secret-header', `${DEFAULT_SECRET_HEADER}: s3cr3t`],
  };
  const specs = () => buildDaemonHookSpecs({ secret: 's3cr3t', forwarderPath, nodePath });
  const entries = async (event: string): Promise<unknown[]> => {
    const settings = (await readJson(settingsPath)) as {
      hooks: Record<string, { hooks: unknown[] }[] | undefined>;
    };
    return (settings.hooks[event] ?? []).flatMap((g) => g.hooks);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hook-exec-form-'));
    settingsPath = join(dir, 'settings.json');
    guardPath = bindGuardPath(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('installs the forwarder as node plus separate arguments', async () => {
    await installHooks({ settingsPath, hooks: specs() });
    for (const event of ['PermissionRequest', 'Stop', 'StopFailure', UPS]) {
      expect(await entries(event)).toEqual([forwarder]);
    }
  });

  it('installs the guard as node with the guard script as its only argument', async () => {
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true, nodePath });
    expect(await entries(UPS)).toEqual([{ type: 'command', command: nodePath, args: [guardPath] }]);
  });

  it('upgrade: replaces the shell-form forwarder and guard an older cctl wrote', async () => {
    const oldForwarder = `"${nodePath}" "${forwarderPath}" --secret-header "${DEFAULT_SECRET_HEADER}: s3cr3t"`;
    const oldGuard = `"${nodePath}" "${guardPath}"`;
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          [UPS]: [
            {
              hooks: [
                { type: 'command', command: oldForwarder },
                { type: 'command', command: oldGuard },
              ],
            },
          ],
          Stop: [{ hooks: [{ type: 'command', command: oldForwarder }] }],
        },
      }),
    );
    await installHooks({ settingsPath, hooks: specs(), ownedCommandMarker: DEFAULT_SECRET_HEADER });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true, nodePath });
    const ups = await entries(UPS);
    expect(ups).toHaveLength(2);
    expect(ups).toContainEqual(forwarder);
    expect(ups).toContainEqual({ type: 'command', command: nodePath, args: [guardPath] });
    expect(await entries('Stop')).toEqual([forwarder]);
  });

  it('never takes a foreign hook that runs the same node binary for ours', async () => {
    const foreign = { type: 'command', command: nodePath, args: ['C:\\tools\\notify.js'] };
    const lookAlike = {
      type: 'command',
      command: nodePath,
      args: ['C:\\tools\\bind-guard.cjs.rc'],
    };
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          [UPS]: [{ hooks: [foreign, lookAlike] }],
          Stop: [{ hooks: [foreign] }],
        },
      }),
    );
    await installHooks({ settingsPath, hooks: specs(), ownedCommandMarker: DEFAULT_SECRET_HEADER });
    await ensureBindGuard({ settingsPath, guardPath, snapshotPath, hasBindings: true, nodePath });
    expect(await entries(UPS)).toHaveLength(4);
    expect(await entries('Stop')).toEqual([foreign, forwarder]);

    await uninstallHooks({ settingsPath });
    expect(await entries(UPS)).toEqual([foreign, lookAlike]);
    expect(await entries('Stop')).toEqual([foreign]);
  });

  it('doctor sees the exec-form guard, and not a look-alike argument', () => {
    const settingsWith = (args: string[]) =>
      JSON.stringify({
        hooks: { [UPS]: [{ hooks: [{ type: 'command', command: nodePath, args }] }] },
      });
    expect(isBindGuardInSettingsText(settingsWith([guardPath]))).toBe(true);
    expect(isBindGuardInSettingsText(settingsWith(['C:\\tools\\bind-guard.cjs.rc']))).toBe(false);
  });
});

// Both hooks spawn node on every firing, and send nothing unless their cards are on.
describe('PostToolUse and Notification install only when their cards are on', () => {
  let dir: string;
  let settingsPath: string;
  const forwarderPath = 'C:\\data dir\\hook-forward.cjs';
  const base = { secret: 's3cr3t', forwarderPath };
  const forwarder = {
    type: 'command',
    command: process.execPath,
    args: [forwarderPath, '--secret-header', `${DEFAULT_SECRET_HEADER}: s3cr3t`],
  };
  const install = (cards: { commandOutputCards?: boolean; waitingCards?: boolean }) =>
    installHooks({
      settingsPath,
      hooks: buildDaemonHookSpecs({ ...base, ...cards }),
      ownedCommandMarker: DEFAULT_SECRET_HEADER,
    });
  const hooks = async (): Promise<Record<string, { hooks: unknown[] }[]>> =>
    ((await readJson(settingsPath)) as { hooks: Record<string, { hooks: unknown[] }[]> }).hooks;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hook-optional-'));
    settingsPath = join(dir, 'settings.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('installs neither by default', async () => {
    await install({});
    const installed = await hooks();
    expect(installed).not.toHaveProperty('PostToolUse');
    expect(installed).not.toHaveProperty('Notification');
  });

  it('installs PostToolUse when command output cards are on, and Notification when waiting cards are on', async () => {
    await install({ commandOutputCards: true });
    let installed = await hooks();
    expect(installed.PostToolUse?.flatMap((g) => g.hooks)).toEqual([forwarder]);
    expect(installed).not.toHaveProperty('Notification');

    await install({ waitingCards: true });
    installed = await hooks();
    expect(installed).not.toHaveProperty('PostToolUse');
    expect(installed.Notification?.flatMap((g) => g.hooks)).toEqual([forwarder]);
  });

  it('upgrade: removes both entries an older cctl wrote and keeps a foreign hook beside them', async () => {
    const oldForwarder = `"${process.execPath}" "${forwarderPath}" --secret-header "${DEFAULT_SECRET_HEADER}: s3cr3t"`;
    const foreign = { type: 'command', command: 'notify-send done' };
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PostToolUse: [{ hooks: [{ type: 'command', command: oldForwarder }, foreign] }],
          Notification: [{ hooks: [forwarder] }],
          Stop: [{ hooks: [{ type: 'command', command: oldForwarder }] }],
        },
      }),
    );
    await install({});
    const installed = await hooks();
    expect(installed.PostToolUse?.flatMap((g) => g.hooks)).toEqual([foreign]);
    expect(installed).not.toHaveProperty('Notification');
    expect(installed.Stop?.flatMap((g) => g.hooks)).toEqual([forwarder]);
  });
});
