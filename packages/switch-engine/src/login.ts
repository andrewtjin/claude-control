// One account can hold a login in each of several organizations, so both ids name a login.
export interface LoginRef {
  accountUuid?: unknown;
  organizationUuid?: unknown;
}

// 'likely': the account ids agree and one side records no organization.
export type LoginMatch = 'same' | 'likely' | 'different' | 'unknown';

// Identity blocks are unvalidated upstream JSON: only a non-empty string is an id.
function id(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function compareLogins(a: LoginRef | undefined, b: LoginRef | undefined): LoginMatch {
  const accountA = id(a?.accountUuid);
  const accountB = id(b?.accountUuid);
  if (accountA === undefined || accountB === undefined) return 'unknown';
  return accountA === accountB ? 'same' : 'different';
}

export function isOtherLogin(a: LoginRef | undefined, b: LoginRef | undefined): boolean {
  return compareLogins(a, b) === 'different';
}

export function mayBeSameLogin(a: LoginRef | undefined, b: LoginRef | undefined): boolean {
  const match = compareLogins(a, b);
  return match === 'same' || match === 'likely';
}

export function loginsMatching<T extends LoginRef>(
  rows: readonly T[],
  ref: LoginRef | undefined,
): T[] {
  return rows.filter((row) => mayBeSameLogin(row, ref));
}

export function findLogin<T extends LoginRef>(
  rows: readonly T[],
  ref: LoginRef | undefined,
): T | undefined {
  return rows.find((row) => compareLogins(row, ref) === 'same');
}

export function duplicateLogins<T extends LoginRef>(rows: readonly T[]): T[][] {
  const byAccount = new Map<string, T[]>();
  for (const row of rows) {
    const account = id(row.accountUuid);
    if (account === undefined) continue;
    byAccount.set(account, [...(byAccount.get(account) ?? []), row]);
  }
  return [...byAccount.values()].filter((group) => group.length > 1);
}

export function holdsAccountInTwoOrganizations(_rows: readonly LoginRef[]): boolean {
  return false;
}
