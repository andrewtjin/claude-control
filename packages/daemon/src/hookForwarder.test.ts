// Tests for the hook forwarder script — the program every installed hook command runs.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer, ServerResponse, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvelopeDraft } from '@claude-control/shared-protocol';
import { hookEndpointPath, writeHookEndpoint } from './hookEndpoint.js';
import { HOOK_FORWARDER_SOURCE, hookForwarderPath, writeHookForwarder } from './hookForwarder.js';
import { HookReceiver } from './hookReceiver.js';
import { Store } from './store.js';

const SECRET_ARG = 'x-claude-control-secret: shh';

// The clock a hook's deadline is stamped on: monotonic, and the same in every process.
const monotonicMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/** The runner's env with CLAUDE_CONFIG_DIR removed — the deterministic "global slot" base a
 *  test starts from before optionally setting the var to a profile dir. */
function envWithoutConfigDir(): NodeJS.ProcessEnv {
  const base = { ...process.env };
  delete base.CLAUDE_CONFIG_DIR;
  return base;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Spawn the forwarder the way Claude Code's hook runner does: payload on stdin, answer on
 *  stdout. The secret header travels as the single `--secret-header` argument. `beforeEnd`
 *  runs between writing the payload and closing stdin — the script reads its endpoint file
 *  at startup but only dials once stdin ends, so holding stdin open is a deterministic way
 *  to interleave work (e.g. rewriting the endpoint file) between those two moments. */
function runForwarder(
  scriptPath: string,
  payload: string,
  args?: string[],
  beforeEnd?: () => Promise<void>,
  env?: NodeJS.ProcessEnv,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [scriptPath, ...(args ?? ['--secret-header', SECRET_ARG])],
      {
        // A hook is spawned under the session's launch env, which the forwarder now reads
        // CLAUDE_CONFIG_DIR from. Tests pin it explicitly (and clear an inherited one by
        // default) so the injected `configDir` is deterministic regardless of the runner's env.
        env: env ?? envWithoutConfigDir(),
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    // The child may exit before stdin is written (the no-daemon fast path) — that EPIPE is
    // the runner's to swallow, exactly as Claude Code does.
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(payload);
    void (beforeEnd ? beforeEnd() : Promise.resolve()).then(
      () => child.stdin.end(),
      (err: unknown) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

interface CapturedRequest {
  headers: IncomingMessage['headers'];
  body: string;
  receivedAtMs: number;
}

/** Poll until `cond` holds — the fire-and-forget forwarder exits before the server has
 *  necessarily read the body, so its delivery assertion needs a short grace window. */
async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A real loopback receiver stand-in: captures every request, answers with `responseBody`
 *  after `delayMs`. `delayMs: Infinity` never answers at all — the stand-in for a daemon
 *  whose event loop is blocked indefinitely. */
function startServer(
  responseBody: string,
  delayMs = 0,
): Promise<{ server: Server; port: number; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      requests.push({ headers: req.headers, body, receivedAtMs: monotonicMs() });
      if (!Number.isFinite(delayMs)) return; // never respond
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(responseBody);
      }, delayMs);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('unreachable');
      resolve({ server, port: address.port, requests });
    });
  });
}

describe('hook forwarder script', () => {
  let dataDir: string;
  let scriptPath: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'cctl-fwd-'));
    scriptPath = hookForwarderPath(dataDir);
    await writeHookForwarder(scriptPath);
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('writeHookForwarder writes the script verbatim', async () => {
    expect(await readFile(scriptPath, 'utf8')).toBe(HOOK_FORWARDER_SOURCE);
  });

  it('no endpoint file → exits 0 silently without any network', async () => {
    const result = await runForwarder(scriptPath, '{"hook_event_name":"PostToolUse"}');
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  it('daemon up → forwards the payload with the secret header and prints the response verbatim', async () => {
    const { server, port, requests } = await startServer('{"decision":"block","reason":"go"}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const payload = '{"hook_event_name":"Stop","session_id":"s-1"}';
      const result = await runForwarder(scriptPath, payload);
      expect(result).toEqual({
        code: 0,
        stdout: '{"decision":"block","reason":"go"}',
        stderr: '',
      });
      expect(requests).toHaveLength(1);
      // The forwarder re-serializes to stamp configDir; the original fields survive verbatim.
      expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
        hook_event_name: 'Stop',
        session_id: 's-1',
        configDir: null,
      });
      expect(requests[0]?.headers['x-claude-control-secret']).toBe('shh');
      expect(requests[0]?.headers['content-type']).toBe('application/json');
      const msLeft =
        Number(requests[0]?.headers['x-cctl-respond-by']) - (requests[0]?.receivedAtMs ?? 0);
      expect(msLeft).toBeGreaterThan(0);
      expect(msLeft).toBeLessThanOrEqual(500);
    } finally {
      server.close();
    }
  });

  it('stamps the launch-time CLAUDE_CONFIG_DIR onto the forwarded body as configDir', async () => {
    const { server, port, requests } = await startServer('{"ok":true}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const profileDir = 'C:\\profiles\\group-xyz';
      const result = await runForwarder(
        scriptPath,
        '{"hook_event_name":"UserPromptSubmit","session_id":"s-9"}',
        undefined,
        undefined,
        { ...envWithoutConfigDir(), CLAUDE_CONFIG_DIR: profileDir },
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
        hook_event_name: 'UserPromptSubmit',
        session_id: 's-9',
        configDir: profileDir,
      });
    } finally {
      server.close();
    }
  });

  it('stamps configDir:null when CLAUDE_CONFIG_DIR is unset (the global slot)', async () => {
    const { server, port, requests } = await startServer('{"ok":true}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      await runForwarder(scriptPath, '{"hook_event_name":"PermissionRequest"}');
      expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
        hook_event_name: 'PermissionRequest',
        configDir: null,
      });
    } finally {
      server.close();
    }
  });

  it('a non-object JSON payload is forwarded byte-for-byte — configDir only attaches to an object', async () => {
    // The hook contract always sends an object, but a defensive forwarder must never turn a
    // scalar/array into an object: it forwards whatever it got, unchanged.
    const { server, port, requests } = await startServer('{"ok":true}', 600);
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const payload = '[1,2,3]';
      const result = await runForwarder(scriptPath, payload, undefined, undefined, {
        ...envWithoutConfigDir(),
        CLAUDE_CONFIG_DIR: 'C:\\profiles\\g',
      });
      expect(result.code).toBe(0);
      await until(() => requests.length === 1);
      expect(requests[0]?.body).toBe(payload);
    } finally {
      server.close();
    }
  }, 15_000);

  it('UserPromptSubmit rides the response — its additionalContext must reach the session, not fire-and-forget', async () => {
    const responseBody =
      '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"go"}}';
    // Fire-and-forget never prints a response, so a printed one proves this event rides it.
    const { server, port } = await startServer(responseBody);
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const payload = '{"hook_event_name":"UserPromptSubmit","session_id":"s-1"}';
      const result = await runForwarder(scriptPath, payload);
      expect(result).toEqual({ code: 0, stdout: responseBody, stderr: '' });
    } finally {
      server.close();
    }
  }, 15_000);

  it('Notification/PostToolUse are fire-and-forget: exit without any response, body still delivered', async () => {
    for (const event of ['Notification', 'PostToolUse']) {
      // The server NEVER responds — the stand-in for a daemon whose loop is blocked
      // indefinitely. A response-riding forwarder would hang here until the test timeout;
      // fire-and-forget must exit once the body reaches the socket (no wall-clock bound, so
      // the proof is immune to suite-load spawn jitter) — and the body must still arrive.
      const { server, port, requests } = await startServer('unused', Infinity);
      try {
        await writeHookEndpoint(hookEndpointPath(dataDir), { port });
        const payload = `{"hook_event_name":"${event}","session_id":"s-1"}`;
        const result = await runForwarder(scriptPath, payload);
        expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
        await until(() => requests.length === 1);
        expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
          hook_event_name: event,
          session_id: 's-1',
          configDir: null,
        });
      } finally {
        server.close();
      }
    }
  }, 20_000);

  it('an unparsable payload rides the response — never guess that an answer is ignorable', async () => {
    const { server, port } = await startServer('{"ok":true}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const result = await runForwarder(scriptPath, 'not json at all');
      expect(result).toEqual({ code: 0, stdout: '{"ok":true}', stderr: '' });
    } finally {
      server.close();
    }
  }, 15_000);

  it('endpoint file pointing at a dead port → exits 0 silently and removes the stale file', async () => {
    // Grab a real ephemeral port, then close the listener so nothing answers on it.
    const { server, port } = await startServer('unused');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await writeHookEndpoint(hookEndpointPath(dataDir), { port });

    const result = await runForwarder(scriptPath, '{"hook_event_name":"PostToolUse"}');
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(existsSync(hookEndpointPath(dataDir))).toBe(false);
  }, 15_000);

  it('never deletes an endpoint file re-published after the failed port was read (restart race)', async () => {
    // The live incident: a forwarder reads port A, the daemon restarts and publishes port B,
    // the forwarder's connect to A fails and its cleanup unlinks the file — hiding the new,
    // healthy daemon from every later hook. The guard re-reads the file at failure time and
    // deletes only if it still names the failed port.
    const { server: deadServer, port: deadPort } = await startServer('unused');
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));
    const { server: liveServer, port: livePort } = await startServer('{"ok":true}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port: deadPort });
      // The script reads the file during startup and only dials on stdin end — holding stdin
      // open lets the "daemon restart" (file rewrite) land deterministically in between. If a
      // slow spawn makes the rewrite land BEFORE the startup read, the forwarder just talks
      // to the live port instead: a fire-and-forget payload makes every assertion below hold
      // on either interleave (exit 0, empty stdout, file preserved with the new port).
      const result = await runForwarder(
        scriptPath,
        '{"hook_event_name":"PostToolUse"}',
        undefined,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          await writeHookEndpoint(hookEndpointPath(dataDir), { port: livePort });
        },
      );
      expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
      const preserved = JSON.parse(await readFile(hookEndpointPath(dataDir), 'utf8')) as {
        port: number;
      };
      expect(preserved.port).toBe(livePort);
    } finally {
      liveServer.close();
    }
  }, 20_000);

  it('a corrupt endpoint file behaves like no daemon — exit 0, no crash', async () => {
    await writeFile(hookEndpointPath(dataDir), '{not json', 'utf8');
    const result = await runForwarder(scriptPath, '{}');
    expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  describe('daemon-down notice', () => {
    const PROMPT = '{"hook_event_name":"UserPromptSubmit","session_id":"s-1"}';
    const noticePath = () => join(dataDir, 'daemon-down-notice');
    /** The one line Claude Code shows the person: a JSON systemMessage naming the fix. */
    const expectNotice = (result: RunResult) => {
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout) as { systemMessage: string };
      expect(Object.keys(parsed)).toEqual(['systemMessage']);
      expect(parsed.systemMessage).toContain('daemon is not running');
      expect(parsed.systemMessage).toContain('cctl daemon start');
      // Names the off switch too, for a daemon stopped on purpose with its hooks left behind.
      expect(parsed.systemMessage).toContain('cctl daemon uninstall');
    };
    const silent = { code: 0, stdout: '', stderr: '' };

    it('no endpoint file + UserPromptSubmit → one systemMessage, and the marker is written', async () => {
      expectNotice(await runForwarder(scriptPath, PROMPT));
      expect(existsSync(noticePath())).toBe(true);
    });

    it('a second prompt inside the window stays silent, from any session', async () => {
      expectNotice(await runForwarder(scriptPath, PROMPT));
      const other = '{"hook_event_name":"UserPromptSubmit","session_id":"s-2"}';
      expect(await runForwarder(scriptPath, other)).toEqual(silent);
    });

    it('shows again once the window has passed', async () => {
      await writeFile(noticePath(), 'old\n', 'utf8');
      const sixteenMinutesAgo = (Date.now() - 16 * 60 * 1000) / 1000;
      await utimes(noticePath(), sixteenMinutesAgo, sixteenMinutesAgo);
      expectNotice(await runForwarder(scriptPath, PROMPT));
    });

    it('a marker dated in the future (clock set back) does not suppress the notice', async () => {
      await writeFile(noticePath(), 'future\n', 'utf8');
      const tomorrow = (Date.now() + 24 * 60 * 60 * 1000) / 1000;
      await utimes(noticePath(), tomorrow, tomorrow);
      expectNotice(await runForwarder(scriptPath, PROMPT));
    });

    it('a daemon start (writeHookForwarder) clears the marker, so the next outage is told at once', async () => {
      expectNotice(await runForwarder(scriptPath, PROMPT));
      await writeHookForwarder(scriptPath);
      expect(existsSync(noticePath())).toBe(false);
      expectNotice(await runForwarder(scriptPath, PROMPT));
    });

    it('a dead port + UserPromptSubmit → the notice, and the stale endpoint is still removed', async () => {
      const { server, port } = await startServer('unused');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      expectNotice(await runForwarder(scriptPath, PROMPT));
      expect(existsSync(hookEndpointPath(dataDir))).toBe(false);
    }, 15_000);

    it('a refused connect to a daemon whose process is alive keeps its endpoint and stays silent', async () => {
      // Dropping a busy daemon's endpoint would switch off every later hook until it re-published.
      const { server, port } = await startServer('unused');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await writeHookEndpoint(hookEndpointPath(dataDir), { port, pid: process.pid });
      expect(await runForwarder(scriptPath, PROMPT)).toEqual(silent);
      expect(existsSync(hookEndpointPath(dataDir))).toBe(true);
      expect(existsSync(noticePath())).toBe(false);
    }, 15_000);

    it('a refused connect to a daemon running as another user keeps its endpoint and stays silent', async () => {
      // Signalling it fails with EPERM, as an elevated daemon does for a hook that is not.
      const { server, port } = await startServer('unused');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const pid = process.platform === 'win32' ? 4 : 1;
      await writeHookEndpoint(hookEndpointPath(dataDir), { port, pid });
      expect(await runForwarder(scriptPath, PROMPT)).toEqual(silent);
      expect(existsSync(hookEndpointPath(dataDir))).toBe(true);
      expect(existsSync(noticePath())).toBe(false);
    }, 15_000);

    it('a refused connect to a daemon whose process is gone → the notice, and the endpoint is removed', async () => {
      const { server, port } = await startServer('unused');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await writeHookEndpoint(hookEndpointPath(dataDir), { port, pid: await exitedPid() });
      expectNotice(await runForwarder(scriptPath, PROMPT));
      expect(existsSync(hookEndpointPath(dataDir))).toBe(false);
    }, 15_000);

    it('never on per-tool events or Stop: those stay silent with no marker written', async () => {
      for (const event of ['PostToolUse', 'Notification', 'Stop', 'PermissionRequest']) {
        const result = await runForwarder(scriptPath, `{"hook_event_name":"${event}"}`);
        expect(result).toEqual(silent);
      }
      expect(existsSync(noticePath())).toBe(false);
    });

    it('a marker that cannot be written suppresses the notice rather than repeating it', async () => {
      // A directory where the marker belongs: stat says "long ago", the write fails. Without
      // the guard every prompt would print the notice, since nothing records the showing.
      await mkdir(noticePath());
      const longAgo = (Date.now() - 60 * 60 * 1000) / 1000;
      await utimes(noticePath(), longAgo, longAgo);
      expect(await runForwarder(scriptPath, PROMPT)).toEqual(silent);
    });

    it('a live daemon never triggers it: the response is passed through untouched', async () => {
      const { server, port } = await startServer('{"ok":true}');
      try {
        await writeHookEndpoint(hookEndpointPath(dataDir), { port });
        expect(await runForwarder(scriptPath, PROMPT)).toEqual({
          ...silent,
          stdout: '{"ok":true}',
        });
        expect(existsSync(noticePath())).toBe(false);
      } finally {
        server.close();
      }
    });
  });

  it('missing --secret-header argument → exits 0 without contacting the daemon', async () => {
    const { server, port, requests } = await startServer('{"ok":true}');
    try {
      await writeHookEndpoint(hookEndpointPath(dataDir), { port });
      const result = await runForwarder(scriptPath, '{}', []);
      expect(result).toEqual({ code: 0, stdout: '', stderr: '' });
      expect(requests).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  describe('a stalled daemon never freezes the session', () => {
    const STALL_MS = 5000;
    // Far below the stall, with room for two node startups on a loaded box.
    const FREEZE_BOUND_MS = 3000;
    const STEERING = 'go left';
    let store: Store;
    let receiver: HookReceiver;
    let queued: Map<string, string>;
    let emitted: EnvelopeDraft[];
    let port: number;
    let stallNextHook: boolean;
    let stallInSteering: boolean;
    let stallOnEmit: string | undefined;
    let throwOnEmit: string | undefined;
    let clockOffsetMs: number;
    // Blocks the receiver's loop the way a slow poll phase or a starved daemon does.
    const stall = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

    beforeEach(async () => {
      store = new Store(':memory:');
      queued = new Map();
      emitted = [];
      stallNextHook = false;
      stallInSteering = false;
      stallOnEmit = undefined;
      throwOnEmit = undefined;
      clockOffsetMs = 0;
      receiver = new HookReceiver({
        store,
        secret: 'shh',
        emit: (draft) => {
          if (draft.type === stallOnEmit) stall(700);
          if (draft.type === throwOnEmit) throw new Error('emit failed');
          emitted.push(draft);
        },
        daemonId: () => 'daemon-1',
        clock: () => Date.now() + clockOffsetMs,
        permissionHoldMs: 10_000,
        questionHoldMs: 10_000,
        onSessionSeen: () => {
          if (!stallNextHook) return;
          stallNextHook = false;
          stall(STALL_MS);
        },
      });
      receiver.setSteeringSource((sessionId) => {
        if (stallInSteering) stall(700);
        const text = queued.get(sessionId);
        queued.delete(sessionId);
        return text;
      });
      port = await receiver.listen(0);
      await writeHookEndpoint(hookEndpointPath(dataDir), { port, pid: process.pid });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await receiver.close();
      store.close();
    });

    // Stalls the daemon inside its next response-header write, the step that claims a reply.
    const stallInNextHeaders = () => {
      const writeHead = Reflect.get(ServerResponse.prototype, 'writeHead') as () => ServerResponse;
      vi.spyOn(ServerResponse.prototype, 'writeHead').mockImplementationOnce(function (
        this: ServerResponse,
        ...args: unknown[]
      ) {
        stall(1500);
        return Reflect.apply(writeHead, this, args) as ServerResponse;
      });
    };

    const steered = {
      Stop: { decision: 'block', reason: STEERING },
      UserPromptSubmit: {
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: STEERING },
      },
    };
    for (const [event, delivered] of Object.entries(steered)) {
      it(`${event} returns within the deadline with no output; its steering waits for the next hook`, async () => {
        const payload = `{"hook_event_name":"${event}","session_id":"s-1"}`;
        queued.set('s-1', STEERING);
        stallNextHook = true;
        const late = await runTimed(scriptPath, payload);
        expect(late).toMatchObject({ code: 0, stdout: '' });
        expect(late.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
        expect(queued.get('s-1')).toBe(STEERING);

        const next = await runForwarder(scriptPath, payload);
        expect(JSON.parse(next.stdout)).toEqual(delivered);
        expect(queued.size).toBe(0);
      }, 30_000);

      it(`${event}: steering taken just before the daemon stalls reaches the session exactly once`, async () => {
        const payload = `{"hook_event_name":"${event}","session_id":"s-1"}`;
        queued.set('s-1', STEERING);
        stallInSteering = true;
        const first = await runTimed(scriptPath, payload);
        stallInSteering = false;
        const next = await runForwarder(scriptPath, payload);
        expect(first.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
        expect([first.stdout, next.stdout].filter((out) => out.includes(STEERING))).toHaveLength(1);
        expect(queued.size).toBe(0);
      }, 30_000);

      it(`${event}: steering claimed while the daemon stalls writing the claim reaches the session exactly once`, async () => {
        const payload = `{"hook_event_name":"${event}","session_id":"s-1"}`;
        queued.set('s-1', STEERING);
        stallInNextHeaders();
        const first = await runTimed(scriptPath, payload);
        const next = await runForwarder(scriptPath, payload);
        expect(first.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
        expect([first.stdout, next.stdout].filter((out) => out.includes(STEERING))).toHaveLength(1);
        expect(queued.size).toBe(0);
      }, 30_000);
    }

    it('a permission claimed while the daemon stalls writing the claim pushes no phone card', async () => {
      stallInNextHeaders();
      const payload = {
        hook_event_name: 'PermissionRequest',
        session_id: 's-1',
        tool_name: 'Bash',
      };
      const late = await runTimed(scriptPath, JSON.stringify(payload));
      expect(late).toMatchObject({ code: 0, stdout: '' });
      expect(late.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
      expect(emitted.map((e) => e.type)).not.toContain('permission.request');
    }, 30_000);

    it('a daemon error after it claimed the reply still ends the hook', async () => {
      throwOnEmit = 'permission.request';
      const payload =
        '{"hook_event_name":"PermissionRequest","session_id":"s-1","tool_name":"Bash"}';
      const result = await runTimed(scriptPath, payload);
      expect(result.code).toBe(0);
      expect(result.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
    }, 30_000);

    for (const event of ['Stop', 'PostToolUse']) {
      it(`${event} still reaches a daemon that stalled before reading it`, async () => {
        const { server, port: stalledPort, requests } = await startServer('{"ok":true}');
        server.once('connection', () => stall(STALL_MS));
        try {
          await writeHookEndpoint(hookEndpointPath(dataDir), {
            port: stalledPort,
            pid: process.pid,
          });
          const payload = `{"hook_event_name":"${event}","session_id":"s-1"}`;
          const result = await runTimed(scriptPath, payload);
          expect(result).toMatchObject({ code: 0, stdout: '' });
          expect(result.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
          await until(() => requests.length === 1);
          expect(JSON.parse(requests[0]?.body ?? '')).toMatchObject({ hook_event_name: event });
        } finally {
          server.close();
        }
      }, 30_000);
    }

    it('a prompt too large for the socket buffers still returns when the daemon stalls before reading it', async () => {
      const { server, port: stalledPort } = await startServer('{"ok":true}');
      server.once('connection', () => stall(STALL_MS));
      try {
        await writeHookEndpoint(hookEndpointPath(dataDir), { port: stalledPort, pid: process.pid });
        const prompt = 'x'.repeat(32 * 1024 * 1024);
        const payload = JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: 's-1',
          prompt,
        });
        const result = await runTimed(scriptPath, payload);
        expect(result).toMatchObject({ code: 0, stdout: '' });
        expect(result.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
      } finally {
        server.close();
      }
    }, 30_000);

    it('a wall clock set back does not make a late hook look in time', async () => {
      clockOffsetMs = -10_000;
      queued.set('s-1', STEERING);
      stallNextHook = true;
      const late = await runTimed(scriptPath, '{"hook_event_name":"Stop","session_id":"s-1"}');
      expect(late).toMatchObject({ code: 0, stdout: '' });
      expect(queued.get('s-1')).toBe(STEERING);
    }, 30_000);

    it('a hook handled less than the margin before its deadline is answered as late', async () => {
      queued.set('s-1', STEERING);
      const post = async (msLeft: number) => {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-claude-control-secret': 'shh',
            'x-cctl-respond-by': String(monotonicMs() + msLeft),
          },
          body: '{"hook_event_name":"Stop","session_id":"s-1"}',
        });
        return response.text();
      };
      expect(await post(50)).not.toContain(STEERING);
      expect(queued.get('s-1')).toBe(STEERING);
      expect(await post(400)).toContain(STEERING);
    });

    it('a late permission whose claim headers went out is still answered, with no phone card', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-claude-control-secret': 'shh',
          'x-cctl-respond-by': String(monotonicMs() + 50),
        },
        body: '{"hook_event_name":"PermissionRequest","session_id":"s-1","tool_name":"Bash"}',
        signal: AbortSignal.timeout(FREEZE_BOUND_MS),
      });
      expect(await response.text()).toBe('{}');
      expect(emitted.map((e) => e.type)).not.toContain('permission.request');
    });

    const prompts = {
      'permission.request': { tool_name: 'Bash' },
      'question.request': {
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Which color?', options: [{ label: 'teal' }] }] },
      },
    };
    for (const [card, fields] of Object.entries(prompts)) {
      it(`a ${card} prompt goes back to the terminal within the deadline, with no phone card`, async () => {
        stallNextHook = true;
        const payload = { hook_event_name: 'PermissionRequest', session_id: 's-1', ...fields };
        const late = await runTimed(scriptPath, JSON.stringify(payload));
        expect(late).toMatchObject({ code: 0, stdout: '' });
        expect(late.elapsedMs).toBeLessThan(FREEZE_BOUND_MS);
        // A card for a prompt nobody waits on could be approved, and the approval would go nowhere.
        expect(emitted.map((e) => e.type)).not.toContain(card);
      }, 30_000);
    }

    for (const [card, fields] of Object.entries(prompts)) {
      it(`a held ${card}, its card pushed while the daemon stalls, is answered however long the phone takes`, async () => {
        stallOnEmit = card;
        const payload = { hook_event_name: 'PermissionRequest', session_id: 's-1', ...fields };
        const pending = runForwarder(scriptPath, JSON.stringify(payload));
        await until(() => emitted.some((e) => e.type === card), 10_000);
        // Well past the forwarder's deadline: only the daemon's hold keeps it waiting.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const request = emitted.find((e) => e.type === card);
        if (request?.type === 'permission.request') {
          receiver.resolvePermission(request.payload.requestId, 'allow');
        } else if (request?.type === 'question.request') {
          receiver.resolveQuestion(request.payload.requestId, [
            { question: 'Which color?', selected: ['teal'] },
          ]);
        }
        const result = await pending;
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(card === 'permission.request' ? '"allow"' : 'teal');
      }, 30_000);
    }
  });
});

function exitedPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('error', reject);
    child.on('exit', () => resolve(child.pid ?? -1));
  });
}

// Timed from another process: this one's loop, which hosts the receiver, is stalled on purpose.
function runTimed(
  scriptPath: string,
  payload: string,
): Promise<{ code: number | null; stdout: string; elapsedMs: number }> {
  const timer = `
const { spawn } = require('node:child_process');
const startedAt = Date.now();
const child = spawn(process.execPath, [process.argv[1], '--secret-header', process.argv[2]]);
let stdout = '';
child.stdout.on('data', (chunk) => (stdout += chunk));
child.on('close', (code) => {
  process.stdout.write(JSON.stringify({ code, stdout, elapsedMs: Date.now() - startedAt }));
});
process.stdin.pipe(child.stdin);
`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', timer, scriptPath, SECRET_ARG], {
      env: envWithoutConfigDir(),
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => resolve(JSON.parse(out) as Awaited<ReturnType<typeof runTimed>>));
    child.stdin.end(payload);
  });
}
