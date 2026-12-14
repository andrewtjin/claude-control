import { loginsMatching, nonEmptyText, type StoredAccount } from '@claude-control/switch-engine';
import { sanitizeForTerminal } from './ansi.js';
import { shellQuote } from './folderRender.js';

const ORGANIZATION_PLANS = new Set(['team', 'enterprise']);

function sameOrganization(a: StoredAccount, b: StoredAccount): boolean {
  const organization = nonEmptyText(a.organizationUuid);
  return organization !== undefined && organization === nonEmptyText(b.organizationUuid);
}

// `rows` is every stored account, reserved included; a hop is only costly across organizations.
export function sharedPoolNote(
  added: StoredAccount,
  rows: readonly StoredAccount[],
): string | undefined {
  const others = rows.filter((row) => row.id !== added.id);
  const sameAccount = loginsMatching(others, { accountUuid: added.accountUuid })[0];
  const isSeat = ORGANIZATION_PLANS.has(added.subscriptionType ?? '');
  if (!isSeat && sameAccount === undefined) return undefined;
  if (!others.some((row) => !sameOrganization(row, added))) return undefined;
  const label = sanitizeForTerminal(added.label);
  const first =
    sameAccount !== undefined
      ? `note: "${label}" and "${sanitizeForTerminal(sameAccount.label)}" are one account signed in to two\n` +
        `  organizations, and "${label}" is in the shared pool.`
      : `note: "${label}" is an organization seat in the shared pool.`;
  return (
    `${first}\n` +
    '  Auto-switch can move a running session between it and accounts of other organizations. Each\n' +
    '  such move re-sends the conversation uncached (roughly 10 to 20 times the input cost of an\n' +
    '  ordinary turn), drops earlier thinking on models that tie thinking to an organization, and\n' +
    '  runs the session under the other organization from then on.\n' +
    `  To keep it to chosen folders instead: cctl folder include <folder> ${shellQuote(added.label)}`
  );
}
