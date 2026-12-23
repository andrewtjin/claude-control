import { describe, it, expect } from 'vitest';
import type { StoredAccount } from '@claude-control/switch-engine';
import { ANSI_PALETTE } from './ansi.js';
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
  '  Auto-switch between organizations re-sends the conversation uncached\n' +
  "  (10 to 20 times a turn's input cost) and can drop earlier thinking.\n";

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
        "  Keep it to chosen folders: cctl folder include <folder> 'work'",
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
      'note: "work" and "personal" are one account in two organizations.\n' +
        COST +
        "  Keep it to chosen folders: cctl folder include <folder> 'work'",
    );
  });

  it('stays within 76 columns a line', () => {
    const seat = row('s', 'work', { subscriptionType: 'team' });
    const lines = sharedPoolNote(seat, [row('o', 'old'), seat])?.split('\n') ?? [];
    expect(lines).toHaveLength(4);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(76);
  });

  it('paints the tag, the labels, the cost and the command, and changes no visible text', () => {
    const first = row('p', 'personal', { accountUuid: 'acct-1', organizationUuid: 'org-a' });
    const second = row('w', 'work', { accountUuid: 'acct-1', organizationUuid: 'org-b' });
    const p = ANSI_PALETTE;
    const painted = sharedPoolNote(second, [first, second], p);
    expect(painted).toBe(
      `${p.yellow('note:')} "${p.bold('work')}" and "${p.bold('personal')}" are one account in two organizations.\n` +
        '  Auto-switch between organizations re-sends the conversation uncached\n' +
        `  (${p.yellow("10 to 20 times a turn's input cost")}) and can drop earlier thinking.\n` +
        `  Keep it to chosen folders: ${p.cyan("cctl folder include <folder> 'work'")}`,
    );
    const codes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    expect(painted?.replace(codes, '')).toBe(sharedPoolNote(second, [first, second]));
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
