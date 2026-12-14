import { loginsMatching, nonEmptyText, type StoredAccount } from '@claude-control/switch-engine';
import { PLAIN_PALETTE, sanitizeForTerminal, type Palette } from './ansi.js';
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
  palette: Palette = PLAIN_PALETTE,
): string | undefined {
  const others = rows.filter((row) => row.id !== added.id);
  const sameAccount = loginsMatching(others, { accountUuid: added.accountUuid })[0];
  const isSeat = ORGANIZATION_PLANS.has(added.subscriptionType ?? '');
  if (!isSeat && sameAccount === undefined) return undefined;
  if (!others.some((row) => !sameOrganization(row, added))) return undefined;
  const quoted = (row: StoredAccount): string =>
    `"${palette.bold(sanitizeForTerminal(row.label))}"`;
  const tag = palette.yellow('note:');
  const first =
    sameAccount !== undefined
      ? `${tag} ${quoted(added)} and ${quoted(sameAccount)} are one account in two organizations.`
      : `${tag} ${quoted(added)} is an organization seat in the shared pool.`;
  const command = palette.cyan(`cctl folder include <folder> ${shellQuote(added.label)}`);
  return (
    `${first}\n` +
    '  Auto-switch between organizations re-sends the conversation uncached\n' +
    `  (${palette.yellow("10 to 20 times a turn's input cost")}) and can drop earlier thinking.\n` +
    `  Keep it to chosen folders: ${command}`
  );
}
