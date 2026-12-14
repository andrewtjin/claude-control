import { describe, it, expect } from 'vitest';
import { createCachedUsageReader } from './cachedUsageReader.js';

/** A fake of the two vault reads the reader needs. */
function fakeVault(activeId: string | null, accountUuid?: string) {
  const row =
    activeId === null
      ? undefined
      : {
          id: activeId,
          label: 'standby',
          quarantined: false,
          createdAtMs: 0,
          updatedAtMs: 0,
          ...(accountUuid !== undefined ? { accountUuid } : {}),
        };
  return {
    getActiveId: () => Promise.resolve(activeId),
    getAccount: (id: string) => Promise.resolve(id === activeId ? row : undefined),
    listAllAccounts: () => Promise.resolve(row === undefined ? [] : [row]),
  };
}

function readerWith(
  claudeJson: unknown,
  vault: ReturnType<typeof fakeVault>,
): (accountId: string) => Promise<unknown> {
  return createCachedUsageReader({
    vault,
    claudeJsonPath: 'ignored',
    readFileFn: () => Promise.resolve(JSON.stringify(claudeJson)),
  });
}

describe('createCachedUsageReader', () => {
  const cache = { accountUuid: 'uuid-A', limits: [{ kind: 'session', percent: 3 }] };

  it('serves the cache when it belongs to the active account being polled', async () => {
    const read = readerWith({ cachedUsageUtilization: cache }, fakeVault('acct-1', 'uuid-A'));
    await expect(read('acct-1')).resolves.toEqual(cache);
  });

  it('returns undefined for any non-active account (the live config never describes them)', async () => {
    const read = readerWith({ cachedUsageUtilization: cache }, fakeVault('acct-1', 'uuid-A'));
    await expect(read('acct-2')).resolves.toBeUndefined();
  });

  it('refuses a cache written by a DIFFERENT account (stale cross-account cache)', async () => {
    // The cache was written while another account was live; a switch back leaves it behind.
    const read = readerWith({ cachedUsageUtilization: cache }, fakeVault('acct-1', 'uuid-B'));
    await expect(read('acct-1')).resolves.toBeUndefined();
  });

  it('refuses a cache stamped with an empty account id', async () => {
    const read = readerWith(
      { cachedUsageUtilization: { ...cache, accountUuid: '' } },
      fakeVault('acct-1', 'uuid-A'),
    );
    await expect(read('acct-1')).resolves.toBeUndefined();
  });

  it('serves an UNPROVABLE mismatch: cache without accountUuid, or vault without one', async () => {
    const unstamped = { limits: [{ kind: 'session', percent: 3 }] };
    const noCacheUuid = readerWith(
      { cachedUsageUtilization: unstamped },
      fakeVault('acct-1', 'uuid-A'),
    );
    await expect(noCacheUuid('acct-1')).resolves.toEqual(unstamped);

    const noVaultUuid = readerWith({ cachedUsageUtilization: cache }, fakeVault('acct-1'));
    await expect(noVaultUuid('acct-1')).resolves.toEqual(cache);
  });

  it('degrades to undefined on unreadable or unparseable ~/.claude.json', async () => {
    const unreadable = createCachedUsageReader({
      vault: fakeVault('acct-1', 'uuid-A'),
      claudeJsonPath: 'ignored',
      readFileFn: () => Promise.reject(new Error('ENOENT')),
    });
    await expect(unreadable('acct-1')).resolves.toBeUndefined();

    const garbage = createCachedUsageReader({
      vault: fakeVault('acct-1', 'uuid-A'),
      claudeJsonPath: 'ignored',
      readFileFn: () => Promise.resolve('{not json'),
    });
    await expect(garbage('acct-1')).resolves.toBeUndefined();
  });
});

describe('createCachedUsageReader: one account in two organizations', () => {
  const row = (id: string, organizationUuid: string) => ({
    id,
    label: id,
    quarantined: false,
    createdAtMs: 0,
    updatedAtMs: 0,
    accountUuid: 'uuid-me',
    organizationUuid,
  });
  const rows = [row('acct-1', 'org-a'), row('acct-2', 'org-b')];
  const vault = {
    getActiveId: () => Promise.resolve('acct-1'),
    getAccount: (id: string) => Promise.resolve(rows.find((r) => r.id === id)),
    listAllAccounts: () => Promise.resolve(rows),
  };
  function reader(fetchedAtMs: number, opened?: { accountId: string; startedAtMs: number }) {
    const options = {
      vault,
      claudeJsonPath: 'ignored',
      readFileFn: () =>
        Promise.resolve(
          JSON.stringify({ cachedUsageUtilization: { accountUuid: 'uuid-me', fetchedAtMs } }),
        ),
      openActivation: () => opened,
    };
    return createCachedUsageReader(options);
  }

  it("does not serve a cache fetched before the account went live, which may be the sibling's", async () => {
    await expect(
      reader(1_000, { accountId: 'acct-1', startedAtMs: 2_000 })('acct-1'),
    ).resolves.toBeUndefined();
  });

  it('does not serve one when it cannot tell when the account went live', async () => {
    await expect(reader(3_000)('acct-1')).resolves.toBeUndefined();
    await expect(
      reader(3_000, { accountId: 'acct-2', startedAtMs: 2_000 })('acct-1'),
    ).resolves.toBeUndefined();
  });

  it('serves a cache fetched since the account went live', async () => {
    await expect(
      reader(3_000, { accountId: 'acct-1', startedAtMs: 2_000 })('acct-1'),
    ).resolves.toEqual({ accountUuid: 'uuid-me', fetchedAtMs: 3_000 });
  });
});
