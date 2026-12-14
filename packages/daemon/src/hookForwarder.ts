// The hook forwarder script: the single program every installed hook command runs.
//
// Claude Code executes hook commands synchronously — the session waits for the command to
// exit before continuing. The previous command shape (a curl one-liner with the receiver's
// per-run port baked in) made that wait expensive whenever the daemon wasn't running: on
// Windows, a POST to a dead loopback port does not fail fast (the connect can burn seconds
// before giving up, firewall policy permitting no RST), and with PostToolUse matching every
// tool, EVERY tool call in every session paid it. This module replaces the curl with a tiny
// self-contained Node script whose whole job is a fast, honest answer to "is the daemon
// there?":
//
//   - Endpoint file ABSENT (a clean daemon shutdown removes it): exit 0 immediately with no
//     network at all — the only cost is process startup.
//   - Endpoint file present but nothing listening (crash leftover): one connect attempt to
//     127.0.0.1 bounded by a short CONNECT-ONLY timeout, then the stale endpoint file is
//     removed so every later event takes the no-network fast path. Exit 0. The removal is
//     GUARDED: the file is re-read at failure time and deleted only if it still names the
//     port that failed — a daemon restarting mid-flight re-publishes the file for its new
//     port, and an unguarded unlink would hide that healthy receiver from every later hook
//     (live-observed; the daemon's periodic re-publish is the second layer of defense).
//
// A daemon that is down must not stay invisible: every hook silently becoming a no-op is how a
// dead daemon (and auto-switch with it) went unnoticed for days. So on the two daemon-down
// paths above, a UserPromptSubmit — the moment a person is looking at the session — prints one
// `systemMessage` naming the outage and the command that ends it, at most once per
// DOWN_NOTICE_EVERY_MS across every session (a marker file's mtime is the shared clock). No
// other event carries it: they fire per tool call, and nobody is reading them as they go.
//
// Reading the receiver's CURRENT port from the endpoint file at fire time also makes the
// installed command port-independent: a running session's hook snapshot keeps working across
// daemon restarts instead of pointing at a dead port forever. Events that fire while the
// daemon is down are dropped by design; while it is up, delivery stays complete, ordered
// (the session serializes its own hook events; connections are accepted in arrival order),
// and unduplicated — exactly as before.
//
// The script must stay dependency-free CommonJS (any Node on PATH can run it, regardless of
// the surrounding repo) and must NEVER exit non-zero or write to stderr: a hook failure is
// the daemon's problem, never the session's.

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Stable on-disk location beside `hook-endpoint.json` — the script finds the endpoint file
 *  by its own directory, so the two must stay colocated (both live in the daemon data dir). */
export function hookForwarderPath(dataDir: string): string {
  return join(dataDir, 'hook-forward.cjs');
}

/** The forwarder program. Kept as a source constant (not a shipped asset file) so the daemon
 *  can (re)write it on every start — upgrades apply on restart, and a deleted or hand-edited
 *  copy heals itself the same way settings.json entries do. */
export const HOOK_FORWARDER_SOURCE = `'use strict';
// claude-control hook forwarder (written by the daemon; safe to delete — it is
// re-created on daemon start). Forwards the Claude Code hook payload on stdin
// to the local daemon's loopback receiver. PermissionRequest/Stop/UserPromptSubmit
// responses are awaited up to a deadline and printed (decisions and steering ride
// them); everything else is fire-and-forget once the body reaches the socket. No
// daemon (no endpoint file, or nothing listening) => exit 0 quickly, with a
// rate-limited notice on UserPromptSubmit so the outage is seen.
const fs = require('fs');
const path = require('path');
const http = require('http');

const CONNECT_TIMEOUT_MS = 400;

// The most a slow daemon may cost a session per hook; the daemon's early headers lift it.
const RESPONSE_DEADLINE_MS = 500;

// The close waits on unsent bytes, so a daemon that stopped reading would hold it forever.
const CLOSE_GRACE_MS = 100;

// Events whose RESPONSE carries a decision back into the session. Every other
// event's response is an ignored ack, so waiting for it would only re-couple
// tool-call latency to daemon responsiveness.
const RESPONSE_EVENTS = ['PermissionRequest', 'Stop', 'UserPromptSubmit'];

const endpointFile = path.join(__dirname, 'hook-endpoint.json');

// The daemon-down notice: shared marker (its mtime is the last time any session showed it),
// the minimum gap between two showings, and the line itself.
const DOWN_NOTICE_FILE = path.join(__dirname, 'daemon-down-notice');
const DOWN_NOTICE_EVERY_MS = 15 * 60 * 1000;
const DOWN_NOTICE =
  'cctl: the daemon is not running, so auto-switch and every cctl hook are off. ' +
  'Start it: cctl daemon start (or remove the hooks: cctl daemon uninstall)';

function bail() {
  process.exit(0);
}

// An exit with the socket open resets it on Windows, discarding a request the daemon has not read yet.
function closeThenExit(socket) {
  setTimeout(bail, CLOSE_GRACE_MS);
  socket.end(bail);
}

// The daemon is not there. Say so on a UserPromptSubmit unless a session already did within
// the window; otherwise (or if the marker cannot be written, which would turn the rate limit
// into a notice on every prompt) exit quietly as before.
function daemonDown(event) {
  if (event !== 'UserPromptSubmit') bail();
  try {
    // A marker dated in the future (the clock was set back) does not count as a recent
    // showing; otherwise the notice would stay silent until the clock caught up.
    const age = Date.now() - fs.statSync(DOWN_NOTICE_FILE).mtimeMs;
    if (age >= 0 && age < DOWN_NOTICE_EVERY_MS) bail();
  } catch {}
  try {
    fs.writeFileSync(DOWN_NOTICE_FILE, new Date().toISOString() + '\\n');
  } catch {
    bail();
  }
  // Exit from the write callback: stdout to a pipe can be asynchronous (Windows), and an
  // immediate exit could drop the line.
  process.stdout.write(JSON.stringify({ systemMessage: DOWN_NOTICE }) + '\\n', bail);
}

let port;
let daemonPid;
try {
  const parsed = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  if (Number.isInteger(parsed.port) && parsed.port > 0) port = parsed.port;
  daemonPid = parsed.pid;
} catch {
  // No endpoint file (daemon stopped cleanly, or never started) or unreadable: no network.
  // The payload is still read below, only to learn whether this event carries the notice.
}

function daemonAlive() {
  if (!Number.isInteger(daemonPid) || daemonPid <= 0) return false;
  try {
    process.kill(daemonPid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
const flagIndex = process.argv.indexOf('--secret-header');
const headerArg = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
const sep = typeof headerArg === 'string' ? headerArg.indexOf(':') : -1;
if (sep <= 0) bail();

const headers = {
  'content-type': 'application/json',
};
headers[headerArg.slice(0, sep).trim()] = headerArg.slice(sep + 1).trim();

// The whole payload is buffered (hook payloads are small) so the event name can
// pick the mode before the request is sent.
let body = '';
process.stdin.setEncoding('utf8');
process.stdin.on('error', bail);
process.stdin.on('data', (chunk) => {
  body += chunk;
});
process.stdin.on('end', () => {
  let event;
  // The body sent to the daemon: the original payload, plus this session's launch-time
  // config dir. A session's account IS the config dir it runs in (CLAUDE_CONFIG_DIR at
  // launch), and the hook payload carries no such field, so the daemon can only map an
  // event to its slot (global vs a folder-bound group profile) if the forwarder stamps it.
  // The var reaches this hook unchanged (Claude Code passes the launch env through, minus
  // dynamic-linker vars, so a session started under a profile dir sees it). Absent or empty
  // => null, which the daemon reads as the global slot. Injection is best-effort and never
  // affects the never-block contract: a payload that is not a JSON object is forwarded
  // byte-for-byte, exactly as before.
  let outbound = body;
  try {
    const parsed = JSON.parse(body);
    event = parsed.hook_event_name;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const cfg = process.env.CLAUDE_CONFIG_DIR;
      parsed.configDir = typeof cfg === 'string' && cfg.length > 0 ? cfg : null;
      outbound = JSON.stringify(parsed);
    }
  } catch {}
  if (port === undefined) {
    daemonDown(event);
    return;
  }
  // Unknown/unparsable events ride the response: never guess that an answer is ignorable.
  const awaitResponse = typeof event !== 'string' || RESPONSE_EVENTS.indexOf(event) >= 0;
  // On hrtime, which every process shares and a wall-clock step cannot move.
  const nowMs = Number(process.hrtime.bigint() / 1000000n);
  if (awaitResponse) headers['x-cctl-respond-by'] = String(nowMs + RESPONSE_DEADLINE_MS);

  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers });
  let connected = false;
  let flushed = false;
  const connectTimer = setTimeout(() => {
    if (!connected) req.destroy(new Error('connect timeout'));
  }, CONNECT_TIMEOUT_MS);
  // Fire-and-forget completes when BOTH hold: the socket is connected and the body has been
  // flushed to it. From there the kernel owns delivery — a busy daemon reads the event when
  // its loop frees up, and this process's exit cannot lose gracefully-closed TCP data.
  function maybeDone() {
    if (!awaitResponse && connected && flushed) closeThenExit(req.socket);
  }
  req.on('socket', (socket) => {
    socket.on('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      maybeDone();
    });
  });
  req.on('finish', () => {
    flushed = true;
    maybeDone();
  });
  req.on('error', () => {
    clearTimeout(connectTimer);
    if (!connected) {
      // A live daemon that did not accept in time is slow, not gone: keep its endpoint, say nothing.
      if (daemonAlive()) bail();
      // Nothing listening behind a published endpoint: crash leftover. Drop the
      // stale file so later events skip straight to the no-network fast path —
      // but ONLY if it still names the port that just failed. A daemon restart
      // between our startup read and this failure re-publishes the file for the
      // NEW receiver; deleting that would hide a healthy daemon from every
      // later hook (live-observed). Unreadable/changed file: leave it alone.
      try {
        const current = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
        if (current.port === port) fs.unlinkSync(endpointFile);
      } catch {}
      daemonDown(event);
      return;
    }
    bail();
  });
  if (awaitResponse) {
    let answered = false;
    // A reply already sitting in the socket is read in this loop turn, before setImmediate runs.
    const deadline = setTimeout(() => {
      setImmediate(() => {
        if (!answered) closeThenExit(req.socket);
      });
    }, RESPONSE_DEADLINE_MS);
    req.on('response', (res) => {
      answered = true;
      clearTimeout(deadline);
      res.pipe(process.stdout);
      res.on('end', () => process.exit(0));
      res.on('error', bail);
    });
  }
  req.end(outbound);
});
`;

/** Where the forwarder records its last daemon-down notice; a sibling of the script, which
 *  finds it by its own directory. */
export function daemonDownNoticePath(dataDir: string): string {
  return join(dataDir, 'daemon-down-notice');
}

/** Write (or refresh) the forwarder script. Called on daemon start, before hook install, so
 *  the command `buildDaemonHookSpecs` points at always has a current script behind it. Also
 *  clears the daemon-down marker: the outage it recorded is over, so the next one gets its
 *  notice at once instead of waiting out the window a restart's brief gap may have used. */
export async function writeHookForwarder(filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, HOOK_FORWARDER_SOURCE, 'utf8');
  await rm(daemonDownNoticePath(dirname(filePath)), { force: true });
}
