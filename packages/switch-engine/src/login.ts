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
  if (accountA !== accountB) return 'different';
  const orgA = id(a?.organizationUuid);
  const orgB = id(b?.organizationUuid);
  if (orgA === undefined || orgB === undefined) return 'likely';
  return orgA === orgB ? 'same' : 'different';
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
  const exact = rows.find((row) => compareLogins(row, ref) === 'same');
  if (exact !== undefined) return exact;
  const likely = rows.filter((row) => compareLogins(row, ref) === 'likely');
  const organizations = new Set(likely.map((row) => id(row.organizationUuid)));
  return organizations.size > 1 ? undefined : likely[0];
}

// A row recording no organization beside two that do cannot be told to duplicate either.
export function duplicateLogins<T extends LoginRef>(rows: readonly T[]): T[][] {
  const byAccount = new Map<string, T[]>();
  for (const row of rows) {
    const account = id(row.accountUuid);
    if (account === undefined) continue;
    byAccount.set(account, [...(byAccount.get(account) ?? []), row]);
  }
  const groups: T[][] = [];
  for (const sameAccount of byAccount.values()) {
    const organizations = new Set(
      sameAccount.map((row) => id(row.organizationUuid)).filter((o) => o !== undefined),
    );
    if (organizations.size <= 1) {
      groups.push(sameAccount);
      continue;
    }
    for (const organization of organizations) {
      groups.push(sameAccount.filter((row) => id(row.organizationUuid) === organization));
    }
  }
  return groups.filter((group) => group.length > 1);
}

export function holdsAccountInTwoOrganizations(rows: readonly LoginRef[]): boolean {
  const organizationsOf = new Map<string, Set<string>>();
  for (const row of rows) {
    const account = id(row.accountUuid);
    const organization = id(row.organizationUuid);
    if (account === undefined || organization === undefined) continue;
    const seen = organizationsOf.get(account) ?? new Set<string>();
    seen.add(organization);
    organizationsOf.set(account, seen);
  }
  return [...organizationsOf.values()].some((seen) => seen.size > 1);
}
