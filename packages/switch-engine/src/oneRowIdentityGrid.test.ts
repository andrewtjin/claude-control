// Pinned so that any change to how a vault without a pair answers an identity fails here.

import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SwitchEngine, importIdentityRefusal } from './switchEngine.js';
import { InsecurePassthroughProtector } from './dpapi.js';
import { CredentialStore } from './credentialStore.js';
import { IntentStore } from './intent.js';
import { Vault } from './vault.js';
import { sandboxPaths } from './paths.js';
import type { ClaudeOauth, CredentialBundle, OauthAccount } from './types.js';

const NOW = 100_000_000;
const HOUR = 3_600_000;

const oauth = (access: string, expiresAt: number): ClaudeOauth => ({
  accessToken: access,
  refreshToken: 'r-' + access,
  expiresAt,
});
const show = (v: string | undefined): string => (v === undefined ? '-' : JSON.stringify(v));

interface Shape {
  name: string;
  block: OauthAccount | undefined;
}
const SHAPES: Shape[] = [{ name: 'none', block: undefined }];
for (const account of [undefined, '', 'acct-1', 'acct-2']) {
  for (const organization of [undefined, '', 'org-a', 'org-b']) {
    SHAPES.push({
      name: `acct=${show(account)},org=${show(organization)}`,
      block: {
        emailAddress: 'me@example.com',
        ...(account !== undefined ? { accountUuid: account } : {}),
        ...(organization !== undefined ? { organizationUuid: organization } : {}),
      },
    });
  }
}

const VARIANTS = [
  { name: 'row-org-a', organization: 'org-a' },
  { name: 'row-no-org', organization: undefined },
] as const;

async function harness(rowOrganization: string | undefined, exchanged: OauthAccount | undefined) {
  const root = await mkdtemp(join(tmpdir(), 'ce-grid-'));
  const paths = sandboxPaths(root);
  await mkdir(paths.claudeDir, { recursive: true });
  await mkdir(join(root, 'home'), { recursive: true });
  const protector = new InsecurePassthroughProtector();
  const engine = new SwitchEngine({
    paths,
    protector,
    refresh: (cur) => Promise.resolve({ ...cur, accessToken: 'NET-' + cur.accessToken }),
    exchange: () =>
      Promise.resolve({
        claudeAiOauth: oauth('NEW', NOW + 10 * HOUR),
        ...(exchanged !== undefined ? { oauthAccount: exchanged } : {}),
      }),
    clock: () => NOW,
    refreshSkewMs: 5 * 60 * 1000,
    minSwitchIntervalMs: 0,
    lockOptions: { timeoutMs: 2000, pollMs: 10 },
  });
  const vault = new Vault(paths.vaultDir, protector, () => NOW);
  const work = await vault.addAccount('work', {
    claudeAiOauth: oauth('OLD', NOW + HOUR),
    oauthAccount: {
      accountUuid: 'acct-1',
      emailAddress: 'me@example.com',
      ...(rowOrganization !== undefined ? { organizationUuid: rowOrganization } : {}),
    },
  });
  return {
    root,
    paths,
    engine,
    vault,
    work,
    credStore: new CredentialStore(paths),
    intent: new IntentStore(paths.vaultDir),
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const settle = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: unknown) => `refused:${(e as { code?: string }).code ?? (e as Error).name}`,
  );

const withBlock = (
  claudeAiOauth: ClaudeOauth,
  block: OauthAccount | undefined,
): CredentialBundle =>
  block === undefined ? { claudeAiOauth } : { claudeAiOauth, oauthAccount: block };

async function writeLiveBlock(h: Harness, block: OauthAccount | undefined): Promise<void> {
  if (block === undefined) await h.credStore.clearOauthAccount();
  else await h.credStore.writeOauthAccount(block);
}

async function observe(
  h: Harness,
  outcome: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const row = await h.vault.getAccount(h.work.id);
  const stored = await h.vault
    .readBundle(h.work.id)
    .then((b) => b.claudeAiOauth.accessToken)
    .catch(() => null);
  const live = (await h.credStore.readLiveCredentials().catch(() => undefined))?.accessToken;
  return JSON.stringify({
    outcome,
    stored,
    row: [row?.accountUuid ?? null, row?.organizationUuid ?? null, row?.emailAddress ?? null],
    live: live ?? null,
    ...extra,
  });
}

async function inConfigDir(h: Harness, name: string, block: OauthAccount | undefined) {
  const dir = join(h.root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, '.claude.json'),
    JSON.stringify(block === undefined ? {} : { oauthAccount: block }),
  );
  return dir;
}

const FLOWS: Record<string, (h: Harness, block: OauthAccount | undefined) => Promise<string>> = {
  configdir: async (h, block) => {
    const dir = await inConfigDir(h, 'capture', block);
    await new CredentialStore({
      claudeDir: dir,
      credentialsPath: join(dir, '.credentials.json'),
      claudeJsonPath: join(dir, '.claude.json'),
      vaultDir: h.paths.vaultDir,
    }).writeLiveCredentials(oauth('NEW', NOW + 10 * HOUR));
    return observe(h, await settle(h.engine.reloginFromConfigDir(h.work.id, dir)));
  },
  reauth: async (h) =>
    observe(
      h,
      await settle(h.engine.reauthenticate(h.work.id, { code: 'c', state: 's', verifier: 'v' })),
    ),
  keychain: async (h, block) => {
    await h.credStore.writeLiveCredentials(oauth('PRIOR', NOW + HOUR));
    const prior = await h.engine.readLiveOauth();
    const dir = await inConfigDir(h, 'kc', block);
    await h.credStore.writeLiveCredentials(oauth('NEW', NOW + 10 * HOUR));
    return observe(h, await settle(h.engine.reloginFromKeychainDelta(h.work.id, dir, prior)));
  },
  adoption: async (h, block) => {
    await h.vault.setActive(h.work.id);
    await h.credStore.writeLiveCredentials(oauth('ROTATED', NOW + 5 * HOUR));
    await writeLiveBlock(h, block);
    const outcome = await settle(h.engine.refreshToken(h.work.id));
    return observe(h, outcome, {
      block: (await h.vault.readBundle(h.work.id)).oauthAccount ?? null,
    });
  },
  recovery: async (h, block) => {
    await h.credStore.writeLiveCredentials(oauth('ROTATED', NOW + 5 * HOUR));
    await writeLiveBlock(h, block);
    await h.intent.write({
      phase: 'written',
      targetId: h.work.id,
      prevActiveId: null,
      hasRollback: false,
      startedAtMs: NOW,
    });
    const outcome = await settle(h.engine.recover());
    return observe(h, outcome, {
      active: (await h.vault.getActiveId()) === h.work.id,
      liveBlock: (await h.credStore.readOauthAccount().catch(() => undefined)) ?? null,
    });
  },
  writeBundle: async (h, block) =>
    observe(
      h,
      await settle(h.vault.writeBundle(h.work.id, withBlock(oauth('NEW', NOW + 10 * HOUR), block))),
    ),
  syncMetadata: async (h, block) =>
    observe(
      h,
      await settle(h.vault.syncMetadata(h.work.id, withBlock(oauth('OLD', NOW + HOUR), block))),
    ),
  importPlan: async (h, block) => {
    const row = (await h.vault.getAccount(h.work.id))!;
    return observe(h, importIdentityRefusal(row, block, [row]) === undefined ? 'replace' : 'skip');
  },
  importReplace: async (h, block) =>
    observe(
      h,
      await settle(
        h.engine.importBundle(h.work.id, withBlock(oauth('NEW', NOW + 10 * HOUR), block)),
      ),
    ),
  capture: async (h, block) => {
    await h.credStore.writeLiveCredentials(oauth('SECOND', NOW + 10 * HOUR));
    await writeLiveBlock(h, block);
    const outcome = await settle(h.engine.captureCurrentLogin('second'));
    return observe(h, outcome, { rows: (await h.vault.listAccounts()).length });
  },
  getActiveId: async (h, block) => {
    await h.vault.setActive(h.work.id);
    await h.credStore.writeLiveCredentials(oauth('FRESH', NOW + 5 * HOUR));
    await writeLiveBlock(h, block);
    const id = await h.engine.getActiveId();
    return observe(h, id === h.work.id ? 'work' : String(id));
  },
};

describe('a one-row vault, every flow against every identity shape', () => {
  const table = new Map<string, Record<string, unknown>>();

  it('answers exactly as pinned', { timeout: 300_000 }, async () => {
    const lines: string[] = [];
    for (const [flow, run] of Object.entries(FLOWS)) {
      for (const variant of VARIANTS) {
        for (const shape of SHAPES) {
          const h = await harness(variant.organization, shape.block);
          try {
            const observed = await run(h, shape.block);
            const key = `${flow}|${variant.name}|${shape.name}`;
            table.set(key, JSON.parse(observed) as Record<string, unknown>);
            lines.push(`${key} ${observed}`);
          } finally {
            await rm(h.root, { recursive: true, force: true });
          }
        }
      }
    }
    expect(lines).toHaveLength(374);
    expect(lines.join('\n')).toMatchSnapshot();
  });

  // (a) The row's account proving another organization than the row records is another login.
  it('refuses, or treats as foreign, the account signed in to another organization', () => {
    const cell = (flow: string) => table.get(`${flow}|row-org-a|acct="acct-1",org="org-b"`);
    for (const flow of ['configdir', 'reauth', 'keychain', 'importReplace']) {
      expect(cell(flow)).toMatchObject({
        outcome: 'refused:relogin_identity_mismatch',
        stored: 'OLD',
      });
    }
    expect(cell('importPlan')).toMatchObject({ outcome: 'skip' });
    expect(cell('adoption')).toMatchObject({ stored: 'OLD' });
    expect(cell('recovery')).toMatchObject({ active: false });
    expect(cell('writeBundle')).toMatchObject({ row: ['acct-1', 'org-a', 'me@example.com'] });
    expect(cell('getActiveId')).not.toMatchObject({ outcome: 'work' });
    expect(cell('capture')).toMatchObject({ outcome: 'ok', rows: 2 });
  });

  // (b) An empty organization id is read as absent and never written onto the row.
  it('never writes an empty organization id onto the row', () => {
    for (const flow of ['configdir', 'reauth', 'keychain', 'writeBundle', 'syncMetadata']) {
      const cell = table.get(`${flow}|row-no-org|acct="acct-1",org=""`);
      expect(cell).toMatchObject({ row: ['acct-1', null, 'me@example.com'] });
    }
  });
});
