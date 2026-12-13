import { describe, it, expect } from 'vitest';
import type { StoredAccount } from '@claude-control/switch-engine';
import { sharedPoolNote } from './sharedPoolNote.js';

const row = (id: string, label: string, extra: Partial<StoredAccount> = {}): StoredAccount => ({
  id,
  label,
  quarantined: false,
  createdAtMs: 0,
  updatedAtMs: 0,
  ...extra,
});

const COST =
  '  Auto-switch can move a running session between it and accounts of other organizations. Each\n' +
  '  such move re-sends the conversation uncached (roughly 10 to 20 times the input cost of an\n' +
  '  ordinary turn), drops earlier thinking on models that tie thinking to an organization, and\n' +
  '  runs the session under the other organization from then on.\n';

describe('sharedPoolNote', () => {
  it('warns about an organization seat stored beside an account of another organization', () => {
    const seat = row('s', 'work', {
      subscriptionType: 'team',
      accountUuid: 'acct-1',
      organizationUuid: 'org-a',
    });
    const other = row('p', 'personal', { accountUuid: 'acct-2', organizationUuid: 'org-b' });
    expect(sharedPoolNote(seat, [other, seat])).toBe(
      'note: "work" is an organization seat in the shared pool.\n' +
        COST +
        "  To keep it to chosen folders instead: cctl folder include <folder> 'work'",
    );
  });

  it('does not take two empty organization ids for one organization', () => {
    const seat = row('s', 'work', {
      subscriptionType: 'team',
      accountUuid: 'acct-1',
      organizationUuid: '',
    });
    const other = row('p', 'personal', { accountUuid: 'acct-2', organizationUuid: '' });
    expect(sharedPoolNote(seat, [seat, other])).toContain('is an organization seat');
  });

  it('treats an enterprise seat the same way', () => {
    const seat = row('s', 'work', { subscriptionType: 'enterprise' });
    expect(sharedPoolNote(seat, [row('p', 'personal'), seat])).toContain(
      'note: "work" is an organization seat',
    );
  });

  it('names both labels when the account is stored in a second organization', () => {
    const first = row('p', 'personal', {
      subscriptionType: 'max',
      accountUuid: 'acct-1',
      organizationUuid: 'org-a',
    });
    const second = row('w', 'work', {
      subscriptionType: 'max',
      accountUuid: 'acct-1',
      organizationUuid: 'org-b',
    });
    expect(sharedPoolNote(second, [first, second])).toBe(
      'note: "work" and "personal" are one account signed in to two\n' +
        '  organizations, and "work" is in the shared pool.\n' +
        COST +
        "  To keep it to chosen folders instead: cctl folder include <folder> 'work'",
    );
  });

  it('says nothing for an ordinary personal-plan account', () => {
    const added = row('n', 'standby', { subscriptionType: 'pro', accountUuid: 'acct-3' });
    const stored = row('p', 'personal', { accountUuid: 'acct-2', organizationUuid: 'org-b' });
    expect(sharedPoolNote(added, [stored, added])).toBeUndefined();
  });

  it('says nothing for the only account in the vault', () => {
    const seat = row('s', 'work', { subscriptionType: 'team', organizationUuid: 'org-a' });
    expect(sharedPoolNote(seat, [seat])).toBeUndefined();
  });

  it('says nothing for a seat whose every neighbour is provably in the same organization', () => {
    const seat = row('s', 'work', {
      subscriptionType: 'team',
      accountUuid: 'acct-1',
      organizationUuid: 'org-a',
    });
    const colleague = row('c', 'colleague', {
      subscriptionType: 'team',
      accountUuid: 'acct-2',
      organizationUuid: 'org-a',
    });
    expect(sharedPoolNote(seat, [colleague, seat])).toBeUndefined();
  });

  it('warns when a neighbour records no organization, so it is not provably the same one', () => {
    const seat = row('s', 'work', { subscriptionType: 'team', organizationUuid: 'org-a' });
    expect(sharedPoolNote(seat, [row('o', 'old'), seat])).toBeDefined();
  });

  it('quotes a label that needs it in the folder command', () => {
    const seat = row('s', "it's work", { subscriptionType: 'team' });
    expect(sharedPoolNote(seat, [row('o', 'old'), seat])).toMatch(
      /cctl folder include <folder> .*it.*s work/,
    );
  });
});
