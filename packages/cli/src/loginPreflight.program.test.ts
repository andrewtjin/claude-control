// `accounts relogin` and `accounts reauth` against a stubbed engine; `claude` is never started.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultError, type AccountView } from '@claude-control/switch-engine';
import { buildProgram } from './program.js';

const sandbox = vi.hoisted(() => ({ root: '' }));
vi.mock('@claude-control/switch-engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@claude-control/switch-engine')>();
  return { ...real, defaultPaths: () => real.sandboxPaths(sandbox.root) };
});

const work: AccountView = {
  id: 'id-1',
  label: 'Work',
  quarantined: true,
  createdAtMs: 0,
  updatedAtMs: 0,
};

const engine = vi.hoisted(() => ({
  listAllAccounts: vi.fn(),
  storedOrganizationName: vi.fn(() => Promise.resolve(undefined)),
  assertVaultCanEncrypt: vi.fn(),
  readLiveOauth: vi.fn(() => Promise.resolve(undefined)),
  reloginFromConfigDir: vi.fn(),
  reauthenticate: vi.fn(),
}));
vi.mock('./context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./context.js')>()),
  buildEngine: () => engine,
}));

const io = vi.hoisted(() => ({ spawnSync: vi.fn(() => ({ status: 0 })) }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: io.spawnSync,
}));
// A code prompt that answers at once, so a flow that reaches it ends instead of waiting on stdin.
vi.mock('node:readline', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:readline')>()),
  createInterface: () => ({
    question: (_prompt: string, answer: (text: string) => void) => answer(''),
    close: () => {},
  }),
}));

const denied = new VaultError('this Windows session cannot use DPAPI');
let printed = '';

beforeEach(async () => {
  sandbox.root = await mkdtemp(join(tmpdir(), 'cctl-preflight-'));
  printed = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  io.spawnSync.mockClear();
  engine.listAllAccounts.mockReset().mockResolvedValue([work]);
  engine.assertVaultCanEncrypt.mockReset().mockRejectedValue(denied);
  engine.reloginFromConfigDir
    .mockReset()
    .mockResolvedValue({ account: work, healedLiveLogin: false });
  engine.reauthenticate.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(sandbox.root, { recursive: true, force: true });
});

describe('a login flow when the vault cannot encrypt', () => {
  it('relogin opens no window', async () => {
    await expect(
      buildProgram().parseAsync(['accounts', 'relogin', 'Work'], { from: 'user' }),
    ).rejects.toBe(denied);
    expect(io.spawnSync).not.toHaveBeenCalled();
    expect(engine.reloginFromConfigDir).not.toHaveBeenCalled();
  });

  it('reauth offers no sign-in link', async () => {
    await expect(
      buildProgram().parseAsync(['accounts', 'reauth', 'Work'], { from: 'user' }),
    ).rejects.toBe(denied);
    expect(printed).not.toContain('https://');
    expect(engine.reauthenticate).not.toHaveBeenCalled();
  });
});
