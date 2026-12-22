// The bot invite link in the self-host guide against the permissions the bot uses.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SELF_HOST_MD = new URL('../../../docs/SELF_HOST.md', import.meta.url);

describe('the bot invite link in the self-host guide', () => {
  // Named by the capability that breaks without each bit, so a missing grant reads as its cause.
  const REQUIRED_BITS: readonly (readonly [bigint, string])[] = [
    [1n << 10n, 'View Channel'],
    [1n << 11n, 'Send Messages'],
    [1n << 14n, 'Embed Links'],
    [1n << 15n, 'Attach Files'],
    [1n << 16n, 'Read Message History'],
    [1n << 34n, 'Manage Threads'],
    [1n << 36n, 'Create Private Threads'],
    [1n << 38n, 'Send Messages in Threads'],
    // A relayed thread message gets its delivered receipt as a reaction.
    [1n << 6n, 'Add Reactions'],
  ];

  const serverInvite = (): URL => {
    const link = /https:\/\/discord\.com\/oauth2\/authorize\?\S*scope=bot\S*/.exec(
      readFileSync(SELF_HOST_MD, 'utf8'),
    );
    if (!link) throw new Error('docs/SELF_HOST.md no longer carries the server invite link');
    return new URL(link[0]);
  };

  it('requests every permission the bot actually uses', () => {
    const mask = serverInvite().searchParams.get('permissions');
    expect(mask).not.toBeNull();
    const granted = BigInt(mask as string);
    const missing = REQUIRED_BITS.filter(([bit]) => (granted & bit) === 0n).map(([, name]) => name);
    expect(missing).toEqual([]);
  });

  it('asks for the command scope, without which the slash commands never appear', () => {
    expect(serverInvite().searchParams.get('scope')).toContain('applications.commands');
  });
});
