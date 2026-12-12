import { describe, expect, it } from 'vitest';
import {
  compareLogins,
  duplicateLogins,
  findLogin,
  isOtherLogin,
  loginsMatching,
  mayBeSameLogin,
} from './login.js';

describe('login comparison by account id', () => {
  it('needs an account id as text on both sides', () => {
    for (const missing of [undefined, {}, { accountUuid: '' }, { accountUuid: 7 }]) {
      expect(compareLogins(missing, { accountUuid: 'acct-1' })).toBe('unknown');
      expect(compareLogins({ accountUuid: 'acct-1' }, missing)).toBe('unknown');
    }
    expect(isOtherLogin(undefined, { accountUuid: 'acct-1' })).toBe(false);
    expect(mayBeSameLogin(undefined, { accountUuid: 'acct-1' })).toBe(false);
  });

  it('tells two accounts apart and one account from itself', () => {
    expect(compareLogins({ accountUuid: 'acct-1' }, { accountUuid: 'acct-2' })).toBe('different');
    expect(compareLogins({ accountUuid: 'acct-1' }, { accountUuid: 'acct-1' })).toBe('same');
    expect(isOtherLogin({ accountUuid: 'acct-1' }, { accountUuid: 'acct-2' })).toBe(true);
    expect(mayBeSameLogin({ accountUuid: 'acct-1' }, { accountUuid: 'acct-1' })).toBe(true);
  });

  it('finds and groups rows by their login', () => {
    const rows = [
      { id: 'a', accountUuid: 'acct-1' },
      { id: 'b', accountUuid: 'acct-2' },
      { id: 'c', accountUuid: 'acct-1' },
      { id: 'd' },
    ];
    expect(findLogin(rows, { accountUuid: 'acct-2' })?.id).toBe('b');
    expect(findLogin(rows, { accountUuid: 'acct-3' })).toBeUndefined();
    expect(findLogin(rows, {})).toBeUndefined();
    expect(loginsMatching(rows, { accountUuid: 'acct-1' }).map((r) => r.id)).toEqual(['a', 'c']);
    expect(duplicateLogins(rows).map((g) => g.map((r) => r.id))).toEqual([['a', 'c']]);
  });
});
