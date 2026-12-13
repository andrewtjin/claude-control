// Pinned so a change to how the poller and the cache answer a vault without a pair fails here.

import { describe, it, expect } from 'vitest';
import type { CredentialBundle, SlotLiveToken } from '@claude-control/switch-engine';
import { createPollTokenGetter } from './pollTokenGetter.js';
import { createCachedUsageReader } from './cachedUsageReader.js';

const NOW = 100_000_000;
const show = (v: string | undefined): string => (v === undefined ? '-' : JSON.stringify(v));

type Ids = { accountUuid?: string; organizationUuid?: string };
const SHAPES: Array<{ name: string; ids: Ids | undefined }> = [{ name: 'none', ids: undefined }];
for (const account of [undefined, '', 'acct-1', 'acct-2']) {
  for (const organization of [undefined, '', 'org-a', 'org-b']) {
    SHAPES.push({
      name: `acct=${show(account)},org=${show(organization)}`,
      ids: {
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

function rowOf(organization: string | undefined) {
  return {
    id: 'work',
    label: 'work',
    accountUuid: 'acct-1',
    emailAddress: 'me@example.com',
    ...(organization !== undefined ? { organizationUuid: organization } : {}),
    quarantined: false,
    createdAtMs: 0,
    updatedAtMs: 0,
  };
}

// `bundleIds: null` stores a bundle with no identity block at all.
async function poll(
  organization: string | undefined,
  opts: { bundleIds?: Ids | null; profile?: unknown; slotIds?: Ids; verify: boolean },
): Promise<string> {
  const row = rowOf(organization);
  const quarantined: string[] = [];
  const block =
    opts.bundleIds === undefined
      ? {
          accountUuid: 'acct-1',
          ...(organization !== undefined ? { organizationUuid: organization } : {}),
        }
      : opts.bundleIds;
  const bundle: CredentialBundle = {
    claudeAiOauth: { accessToken: 'VAULT', refreshToken: 'r', expiresAt: NOW + 3_600_000 },
    ...(block === null ? {} : { oauthAccount: block }),
  };
  const slot: SlotLiveToken | undefined =
    opts.slotIds === undefined
      ? undefined
      : { slot: 'global', accessToken: 'LIVE', expiresAt: NOW + 3_600_000, ...opts.slotIds };
  const getToken = createPollTokenGetter({
    vault: { readBundle: () => Promise.resolve(bundle) },
    engine: {
      refreshToken: () => Promise.reject(new Error('no refresh here')),
      liveSlotToken: () => Promise.resolve(slot),
    },
    minTtlMs: 60_000,
    clock: () => NOW,
    identity: {
      lookupAccount: () => Promise.resolve(row),
      quarantine: (_id, reason) => {
        quarantined.push(reason);
        return Promise.resolve();
      },
      verifyOwnership: opts.verify,
      fetchFn: () => Promise.resolve({ ok: true, json: () => Promise.resolve(opts.profile ?? {}) }),
    },
  });
  const token = await getToken('work').then(
    (t) => `token:${String(t)}`,
    () => 'threw',
  );
  return JSON.stringify({ token, quarantined: quarantined.length > 0 });
}

async function cached(organization: string | undefined, ids: Ids | undefined): Promise<string> {
  const row = rowOf(organization);
  const cache = {
    ...(ids?.accountUuid !== undefined ? { accountUuid: ids.accountUuid } : {}),
    limits: [],
  };
  const read = createCachedUsageReader({
    vault: {
      getActiveId: () => Promise.resolve('work'),
      getAccount: () => Promise.resolve(row),
      listAllAccounts: () => Promise.resolve([row]),
    },
    claudeJsonPath: 'ignored',
    readFileFn: () => Promise.resolve(JSON.stringify({ cachedUsageUtilization: cache })),
  });
  return JSON.stringify({ served: (await read('work')) !== undefined });
}

function profileOf(ids: Ids | undefined): unknown {
  if (ids === undefined) return {};
  return {
    ...(ids.accountUuid !== undefined ? { account: { uuid: ids.accountUuid } } : {}),
    ...(ids.organizationUuid !== undefined ? { organization: { uuid: ids.organizationUuid } } : {}),
  };
}

const FLOWS: Record<
  string,
  (organization: string | undefined, ids: Ids | undefined) => Promise<string>
> = {
  bundleCheck: (org, ids) => poll(org, { bundleIds: ids ?? null, verify: false }),
  profileCheck: (org, ids) => poll(org, { profile: profileOf(ids), verify: true }),
  slotCheck: (org, ids) => poll(org, { slotIds: ids ?? {}, verify: false }),
  cachedUsage: (org, ids) => cached(org, ids),
};

describe('the poller and the usage cache over a one-row vault, every identity shape', () => {
  const table = new Map<string, Record<string, unknown>>();

  it('answer exactly as pinned', async () => {
    const lines: string[] = [];
    for (const [flow, run] of Object.entries(FLOWS)) {
      for (const variant of VARIANTS) {
        for (const shape of SHAPES) {
          const observed = await run(variant.organization, shape.ids);
          const key = `${flow}|${variant.name}|${shape.name}`;
          table.set(key, JSON.parse(observed) as Record<string, unknown>);
          lines.push(`${key} ${observed}`);
        }
      }
    }
    expect(lines).toHaveLength(136);
    expect(lines.join('\n')).toMatchSnapshot();
  });

  // The row's account proving another organization than the row records is another login.
  it('quarantines the account signed in to another organization', () => {
    for (const flow of ['bundleCheck', 'profileCheck', 'slotCheck']) {
      expect(table.get(`${flow}|row-org-a|acct="acct-1",org="org-b"`)).toEqual({
        token: 'threw',
        quarantined: true,
      });
    }
  });
});
