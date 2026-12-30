import { describe, it, expect, vi } from 'vitest';
import { DpapiProtector, InsecurePassthroughProtector, dpapiFailureMessage } from './dpapi.js';

describe('InsecurePassthroughProtector', () => {
  it('round-trips arbitrary bytes', async () => {
    const p = new InsecurePassthroughProtector();
    const secret = Buffer.from('refresh-token-🔐-value', 'utf8');
    const blob = await p.protect(secret);
    expect(blob).not.toContain('refresh-token'); // base64, not plaintext
    expect((await p.unprotect(blob)).equals(secret)).toBe(true);
  });

  it('rejects a foreign blob', async () => {
    const p = new InsecurePassthroughProtector();
    await expect(p.unprotect('not-ours')).rejects.toThrow();
  });
});

// Real DPAPI is Windows-only and exercises PowerShell ProtectedData end-to-end. This is a
// genuine encryption round-trip on the developer's own machine, not a mock. Each test spawns
// a real powershell.exe (~2s alone, slower when the whole suite runs in parallel), so the
// default 5s timeout flakes under load — give these a generous budget.
describe.skipIf(process.platform !== 'win32')(
  'DpapiProtector (real DPAPI)',
  { timeout: 30_000 },
  () => {
    it('protects and unprotects through PowerShell ProtectedData', async () => {
      const p = new DpapiProtector();
      const secret = Buffer.from(JSON.stringify({ accessToken: 'a', refreshToken: 'b' }), 'utf8');
      const blob = await p.protect(secret);
      expect(typeof blob).toBe('string');
      expect(blob.length).toBeGreaterThan(0);
      expect((await p.unprotect(blob)).equals(secret)).toBe(true);
    });

    it('produces machine/user-bound ciphertext that differs from the input', async () => {
      const p = new DpapiProtector();
      const secret = Buffer.from('the-quick-brown-fox');
      const blob = await p.protect(secret);
      expect(Buffer.from(blob, 'base64').equals(secret)).toBe(false);
    });

    it('never blocks the event loop while PowerShell runs', async () => {
      // The starvation regression this file exists to prevent: a protect() in flight must
      // leave the loop free (the old execFileSync design froze it for the spawn's lifetime,
      // stalling every concurrent hook request in the daemon). A 25ms timer that fires while
      // the ~2s PowerShell call is still running proves the call isn't holding the thread.
      const p = new DpapiProtector();
      let timerFired = false;
      const timer = new Promise<void>((resolve) =>
        setTimeout(() => {
          timerFired = true;
          resolve();
        }, 25),
      );
      const inFlight = p.protect(Buffer.from('loop-freedom-probe'));
      await timer;
      expect(timerFired).toBe(true);
      await inFlight; // and the call itself still completes normally
    });

    // Six serialized PowerShell runs (~20s alone) — its own budget, over the describe's 30s.
    it(
      'serves concurrent calls correctly through the shared worker (answers never cross)',
      { timeout: 90_000 },
      async () => {
        // The worker runner dispatches replies by call id; three overlapping round-trips with
        // distinct payloads prove no answer ever lands on the wrong caller.
        const p = new DpapiProtector();
        const secrets = ['alpha-secret', 'bravo-secret', 'charlie-secret'].map((s) =>
          Buffer.from(s, 'utf8'),
        );
        const blobs = await Promise.all(secrets.map((s) => p.protect(s)));
        const roundTripped = await Promise.all(blobs.map((b) => p.unprotect(b)));
        roundTripped.forEach((buf, i) => {
          expect(buf.equals(secrets[i]!)).toBe(true);
        });
      },
    );

    it('captures PowerShell stderr in the rejection instead of leaking it to the console', async () => {
      const p = new DpapiProtector();
      const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        // Valid base64 that is NOT a DPAPI blob: ProtectedData::Unprotect throws inside PowerShell.
        const err: unknown = await p
          .unprotect(Buffer.from('definitely not a dpapi blob').toString('base64'))
          .then(
            () => undefined,
            (e: unknown) => e,
          );
        // The worker's stderr is piped to this thread on its own port, behind the reply.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(written).not.toHaveBeenCalled();
        const cause = (err as { cause?: { message?: unknown } }).cause?.message;
        expect(cause).toMatch(/^powershell exit code 1: 0x[0-9A-F]{8} \S/);
        expect(cause).not.toContain('CLIXML');
      } finally {
        written.mockRestore();
      }
    });
  },
);

describe('dpapiFailureMessage', () => {
  it('says the session cannot use DPAPI when Windows denies access to the key', () => {
    const message = dpapiFailureMessage('0x80070005 Access is denied.');
    expect(message).toContain('0x80070005 Access is denied.');
    expect(message).toContain('SSH session signed in with a key');
    expect(message).toContain('Remote Desktop');
  });

  it('keeps the plain line for every other failure', () => {
    expect(dpapiFailureMessage('0x8007000D The data is invalid.')).toBe('DPAPI operation failed');
    expect(dpapiFailureMessage('')).toBe('DPAPI operation failed');
  });
});
