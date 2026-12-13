import { describe, expect, it } from 'vitest';
import {
  compareLogins,
  duplicateLogins,
  contradictsLogin,
  findLogin,
  holdsAccountInTwoOrganizations,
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
    expect(compareLogins({ accountUuid: 'acct-1' }, { accountUuid: 'acct-1' })).toBe('likely');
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

describe('login comparison with organizations', () => {
  const A = 'acct-1';
  const cases: Array<[unknown, unknown, ReturnType<typeof compareLogins>]> = [
    ['org-a', 'org-a', 'same'],
    ['org-a', 'org-b', 'different'],
    ['org-a', undefined, 'likely'],
    [undefined, 'org-b', 'likely'],
    [undefined, undefined, 'likely'],
    ['org-a', '', 'likely'],
    ['', '', 'likely'],
    ['org-a', 7, 'likely'],
    [null, 'org-a', 'likely'],
  ];

  it('compares the organization only once the account ids agree', () => {
    for (const [orgA, orgB, match] of cases) {
      const a = { accountUuid: A, organizationUuid: orgA };
      const b = { accountUuid: A, organizationUuid: orgB };
      expect(compareLogins(a, b), `${String(orgA)} vs ${String(orgB)}`).toBe(match);
      expect(compareLogins(b, a)).toBe(match);
      expect(isOtherLogin(a, b)).toBe(match === 'different');
      expect(mayBeSameLogin(a, b)).toBe(match === 'same' || match === 'likely');
    }
    expect(
      compareLogins(
        { accountUuid: 'acct-1', organizationUuid: 'org-a' },
        { accountUuid: 'acct-2', organizationUuid: 'org-a' },
      ),
    ).toBe('different');
    expect(compareLogins({ organizationUuid: 'org-a' }, { organizationUuid: 'org-a' })).toBe(
      'unknown',
    );
    expect(compareLogins({ accountUuid: 7 }, { accountUuid: 7 })).toBe('unknown');
    expect(compareLogins({ accountUuid: '' }, { accountUuid: '' })).toBe('unknown');
  });

  const rows = [
    { id: 'a', accountUuid: A, organizationUuid: 'org-a' },
    { id: 'b', accountUuid: A, organizationUuid: 'org-b' },
    { id: 'n', accountUuid: A },
    { id: 'x', accountUuid: 'acct-2' },
  ];

  it('finds the one row a login belongs to, and none when it cannot tell which', () => {
    expect(findLogin(rows, { accountUuid: A, organizationUuid: 'org-b' })?.id).toBe('b');
    expect(findLogin(rows, { accountUuid: A, organizationUuid: 'org-c' })?.id).toBe('n');
    expect(findLogin(rows, { accountUuid: A })).toBeUndefined();
    expect(findLogin(rows.slice(0, 2), { accountUuid: A, organizationUuid: 'org-c' })).toBe(
      undefined,
    );
    expect(findLogin([rows[0]!, rows[3]!], { accountUuid: A })?.id).toBe('a');
    expect(findLogin([rows[2]!], { accountUuid: A, organizationUuid: 'org-a' })?.id).toBe('n');
    expect(findLogin(rows, { accountUuid: 'acct-2', organizationUuid: 'org-a' })?.id).toBe('x');
  });

  it('lists every row a login may belong to', () => {
    const ids = (ref: object) => loginsMatching(rows, ref).map((r) => r.id);
    expect(ids({ accountUuid: A, organizationUuid: 'org-a' })).toEqual(['a', 'n']);
    expect(ids({ accountUuid: A })).toEqual(['a', 'b', 'n']);
    expect(ids({ accountUuid: A, organizationUuid: 'org-c' })).toEqual(['n']);
    expect(ids({})).toEqual([]);
  });

  it('groups duplicates per organization and leaves a row that records none out of a split', () => {
    const groups = (xs: Array<{ id: string; accountUuid?: unknown; organizationUuid?: unknown }>) =>
      duplicateLogins(xs).map((g) => g.map((r) => r.id));
    expect(groups(rows)).toEqual([]);
    expect(groups([...rows, { id: 'a2', accountUuid: A, organizationUuid: 'org-a' }])).toEqual([
      ['a', 'a2'],
    ]);
    expect(groups([rows[0]!, rows[2]!])).toEqual([['a', 'n']]);
    expect(
      groups([
        { id: 'p', accountUuid: A },
        { id: 'q', accountUuid: A, organizationUuid: '' },
      ]),
    ).toEqual([['p', 'q']]);
    expect(
      groups([
        { id: 'p', accountUuid: 7 },
        { id: 'q', accountUuid: 7 },
      ]),
    ).toEqual([]);
  });

  it('tells when rows hold one account in two organizations', () => {
    expect(holdsAccountInTwoOrganizations(rows)).toBe(true);
    expect(holdsAccountInTwoOrganizations([rows[0]!, rows[2]!, rows[3]!])).toBe(false);
    expect(
      holdsAccountInTwoOrganizations([
        { accountUuid: A, organizationUuid: 'org-a' },
        { accountUuid: 'acct-2', organizationUuid: 'org-b' },
      ]),
    ).toBe(false);
    expect(
      holdsAccountInTwoOrganizations([
        { accountUuid: A, organizationUuid: 'org-a' },
        { accountUuid: A, organizationUuid: 7 },
        { accountUuid: '', organizationUuid: 'org-b' },
      ]),
    ).toBe(false);
    expect(holdsAccountInTwoOrganizations([])).toBe(false);
  });
});

describe('an empty account id beside a real one', () => {
  it('names another login, while a missing one proves nothing', () => {
    expect(contradictsLogin({ accountUuid: '' }, { accountUuid: 'acct-1' })).toBe(true);
    expect(contradictsLogin({ accountUuid: 'acct-1' }, { accountUuid: '' })).toBe(true);
    expect(contradictsLogin({}, { accountUuid: 'acct-1' })).toBe(false);
    expect(contradictsLogin({ accountUuid: '' }, { accountUuid: '' })).toBe(false);
    expect(contradictsLogin({ accountUuid: 'acct-1' }, { accountUuid: 'acct-2' })).toBe(true);
    expect(contradictsLogin({ accountUuid: 'acct-1' }, { accountUuid: 'acct-1' })).toBe(false);
  });
});
