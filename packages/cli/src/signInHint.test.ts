// The claude window and the pasted-code prompt are replaced; nothing here reads a terminal.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredAccount } from '@claude-control/switch-engine';
import { buildProgram } from './program.js';

const io = vi.hoisted(() => ({ dataRoot: '', spawnSync: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: io.spawnSync,
}));
vi.mock('node:readline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:readline')>()),
  createInterface: () => ({
    question: (_prompt: string, answer: (line: string) => void) => answer('not a code'),
    close: () => undefined,
  }),
}));
vi.mock('@claude-control/switch-engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@claude-control/switch-engine')>();
  return {
    ...real,
    defaultPaths: (...args: Parameters<typeof real.defaultPaths>) => ({
      ...real.defaultPaths(...args),
      vaultDir: join(io.dataRoot, 'claude-control', 'vault'),
    }),
  };
});

const engine = vi.hoisted(() => ({
  listAllAccounts: vi.fn((): Promise<StoredAccount[]> => Promise.resolve([])),
  storedOrganizationName: vi.fn((): Promise<string | undefined> => Promise.resolve(undefined)),
  readLiveOauth: vi.fn(() => Promise.resolve(undefined)),
  assertVaultCanEncrypt: vi.fn((): Promise<void> => Promise.resolve()),
}));
vi.mock('./context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./context.js')>()),
  buildEngine: () => engine,
}));

const PICK = 'If the sign-in page asks you to select an organization, choose';

const seat: StoredAccount = {
  id: 'acct-1',
  label: 'work',
  organizationUuid: 'org-a',
  quarantined: false,
  createdAtMs: 0,
  updatedAtMs: 0,
};

const unplaced: StoredAccount = {
  id: 'acct-1',
  label: 'work',
  quarantined: false,
  createdAtMs: 0,
  updatedAtMs: 0,
};

// Each command ends in a refusal (no window, no code); only what it printed first is under test.
async function printed(args: string[]): Promise<string> {
  let out = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    await buildProgram().parseAsync(args, { from: 'user' });
  } catch {
    // The command ends in a refusal by design.
  } finally {
    write.mockRestore();
  }
  return out;
}

beforeEach(async () => {
  io.dataRoot = await mkdtemp(join(tmpdir(), 'cctl-signin-'));
  io.spawnSync.mockReset().mockReturnValue({ error: new Error('spawn claude ENOENT') });
  engine.listAllAccounts.mockResolvedValue([seat]);
  engine.storedOrganizationName.mockReset().mockResolvedValue('Example Co');
});

afterEach(async () => {
  await rm(io.dataRoot, { recursive: true, force: true });
});

describe('accounts relogin', () => {
  it('names the stored organization after the steps', async () => {
    expect(await printed(['accounts', 'relogin', 'work'])).toBe(
      'Re-logging in "work" (acct-1). A throwaway Claude window will open.\n' +
        '  1. /login - pick the SAME account this entry belongs to (attribution is preserved).\n' +
        '  2. Send one short message so the login completes.\n' +
        '  3. /exit\n' +
        `${PICK} Example Co.\n\n`,
    );
    expect(engine.storedOrganizationName).toHaveBeenCalledWith('acct-1');
  });

  it('falls back to the label when the bundle gives no name', async () => {
    engine.storedOrganizationName.mockResolvedValue(undefined);
    expect(await printed(['accounts', 'relogin', 'work'])).toContain(
      `  3. /exit\n${PICK} the organization "work" was added with.\n\n`,
    );
  });

  it('says nothing about organizations for a row that records none', async () => {
    engine.listAllAccounts.mockResolvedValue([unplaced]);
    const out = await printed(['accounts', 'relogin', 'work']);
    expect(out).toContain('  3. /exit\n\n');
    expect(out).not.toContain('organization');
    expect(engine.storedOrganizationName).not.toHaveBeenCalled();
  });
});

describe('accounts reauth', () => {
  it('names the stored organization after the steps, before the code is asked for', async () => {
    const out = await printed(['accounts', 'reauth', 'work']);
    expect(out).toMatch(/^Re-authenticating "work" \(acct-1\)\.\n/);
    expect(out.endsWith(`copy the WHOLE thing.\n${PICK} Example Co.\n\n`)).toBe(true);
  });

  it('falls back to the label when the bundle gives no name', async () => {
    engine.storedOrganizationName.mockResolvedValue(undefined);
    expect(await printed(['accounts', 'reauth', 'work'])).toContain(
      `copy the WHOLE thing.\n${PICK} the organization "work" was added with.\n\n`,
    );
  });

  it('says nothing about organizations for a row that records none', async () => {
    engine.listAllAccounts.mockResolvedValue([unplaced]);
    expect(await printed(['accounts', 'reauth', 'work'])).not.toContain('organization');
  });
});

describe('accounts add --fresh', () => {
  it('asks for the organization to add, before the window opens', async () => {
    expect(await printed(['accounts', 'add', 'second', '--fresh'])).toBe(
      'Opening a throwaway Claude window. In it:\n' +
        '  1. /login - pick the NEW account in the browser (it may preselect the current one).\n' +
        '  2. Send one short message so the login completes.\n' +
        '  3. /exit\n' +
        `${PICK} the one to add. ` +
        'Each organization of one account is added as its own cctl account.\n\n',
    );
    expect(io.spawnSync).toHaveBeenCalledTimes(1);
  });
});
