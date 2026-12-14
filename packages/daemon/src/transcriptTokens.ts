// Real token counts for work done on THIS machine, read out of Claude Code's own transcripts.
//
// Everything else cctl measures is a PERCENT of an opaque limit reported by the usage endpoint.
// Claude Code additionally writes one JSON line per assistant turn into
// `<claudeDir>/projects/<encoded-cwd>/<session>.jsonl`, and every one of those lines carries the
// turn's real `usage` block. Reading those and joining their timestamps against the attribution
// journal's activation intervals is what turns "account A sits at 62% of its weekly cap" into
// "account A burned 1.2B tokens" — an absolute number, not a percentage of an unknown.
//
// WHY THIS LIVES IN THE DAEMON PACKAGE: the two things these turns must be joined with — the
// activation intervals and the `Store` holding them — are here, and the daemon is the process
// that ships the aggregate to the phone. The CLI already depends on this package for `Store`, so
// `cctl stats` gets the reader for free; putting it in the CLI would instead force the daemon to
// depend on the CLI. It reads only local files and makes no network call of any kind.
//
// This module does IO. The aggregation it feeds is pure and lives in tokenStats.ts.
//
// THREE THINGS THIS FILE GETS RIGHT, EACH LEARNED FROM THE REAL CORPUS ON A DEVELOPMENT MACHINE
// (874 files, 6.3 GB, 101k turn lines):
//
//  1. DEDUPLICATION BY `message.id`. One API response is written as SEVERAL `assistant` lines
//     (one per content block: text, thinking, each tool_use) and every one of them repeats the
//     SAME `usage` object. Summing lines instead of responses over-counts by ~3.3x. The same key
//     also absorbs the other two duplication sources for free: a resumed/forked session copies
//     earlier turns into a new session file (158 message ids appear in more than one file), and
//     any Claude Code version that inlines a sub-agent turn into its parent transcript would
//     repeat that turn's id. `message.id` is present on 100% of turn lines where `requestId` is
//     missing on 11%, so it — not `requestId` — is the key.
//
//  2. SUB-AGENT TRANSCRIPTS COUNT, ONCE. Sub-agent turns live in their own files under
//     `<session>/subagents/**/agent-*.jsonl` (all flagged `isSidechain: true`) and are NOT
//     repeated in the parent session's file. Their tokens are real spend, so they are scanned
//     like any other file; rule 1 is what guarantees they can never be counted twice, whichever
//     layout a future CLI version writes.
//
//  3. STREAMING, ON BYTES. The largest single transcript here is 657 MB — past the 512 MB cap on
//     a JS string, so `readFile` throws outright. Lines are split on the newline BYTE and only
//     the ones whose raw bytes contain `"usage"` are decoded and parsed; decoding every
//     multi-megabyte attachment line into a JS string first costs ~3.5x the whole scan.

import { createReadStream } from 'node:fs';
import { Worker } from 'node:worker_threads';

/** One assistant turn's recorded token usage. `cacheCreation`/`cacheRead` are kept SEPARATE from
 *  `input` deliberately: they are separate wire fields, they dominate the totals in practice
 *  (cache reads outweigh plain input by ~3 orders of magnitude on a real machine), and they are
 *  billed differently — folding them together would quietly destroy the only interesting signal. */
export interface TranscriptTurn {
  /** Epoch ms of the turn, from the line's `timestamp`. Lines without a parseable one are skipped
   *  (an unattributable, undatable turn cannot be placed in a window or against an account). */
  tsMs: number;
  /** The session this turn belongs to, from the transcript file name (a sub-agent turn inherits its
   *  parent session id — see {@link sessionIdForFile}). Attribution maps this to the session's slot
   *  so a folder-bound group's turns join against the member live in that group's slot, not the
   *  global account. `null` when the file name is not a recognizable session id. Optional so a caller
   *  that never tracked sessions (older callers, some tests) is unaffected — the reader always sets
   *  it, and an absent value attributes to the global slot exactly as `null` does. */
  sessionId?: string | null;
  // The only link between a fork's copied turn and the turn it copies.
  messageId?: string | null;
  /** `message.model`, verbatim. Never normalized or filtered: model ids change without notice, and
   *  silently dropping an unrecognized one would understate the totals. */
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/** The outcome of one scan, including what it could NOT read. Every count here is rendered by the
 *  callers rather than logged and forgotten: a total computed over 40 of 442 files is a different
 *  claim from the same total over all 442, and the reader is the only layer that knows. */
export interface TranscriptScan {
  turns: TranscriptTurn[];
  /** Files opened and read to the end. */
  filesScanned: number;
  /** Files skipped without opening because their mtime predates the window (see below). */
  filesSkippedByMtime: number;
  /** Files that could not be read at all (deleted mid-scan, permission denied, IO error). */
  filesUnreadable: number;
  /** Lines that looked like a turn but would not parse — a torn write from a crash mid-append. */
  malformedLines: number;
  /** Turn lines dropped as a repeat of an already-counted `message.id` (see rule 1 above). */
  duplicateTurns: number;
  /** Directories that could not be listed at all (permission denied, a stale mount) — NOT the
   *  ordinary "this project/session has no subagents" case, which is a missing directory and
   *  contributes nothing here. One unreadable project folder must show up somewhere, or its
   *  entire spend goes missing while every count claims nothing failed. */
  dirsUnreadable: number;
}

export interface ReadTranscriptTurnsOptions {
  /** The Claude config dir — ALWAYS from `Paths.claudeDir`, never a hardcoded `~/.claude`, so
   *  `CLAUDE_CONFIG_DIR` is honored and tests can point the whole scan at a temp dir. */
  claudeDir: string;
  /** Only turns at or after this instant are returned. */
  sinceMs: number;
  /** Only these sessions' files (their top-level transcript and sub-agent files) are read; every
   *  other file is passed over without being opened or counted. Absent = every session. */
  sessionIds?: ReadonlySet<string>;
  /** How far `message.id` de-duplication reaches (rule 1). `'global'` (the default) counts each API
   *  response once machine-wide — right for totals, where a forked session's copied turns were
   *  already spent by its parent. `'session'` counts it once PER SESSION — right for a per-session
   *  view, where the fork's inherited history is part of that conversation and must not vanish
   *  just because its parent was scanned first. */
  dedupe?: 'global' | 'session';
}

type ScanMessage =
  { turns: TranscriptTurn[] } | { done: Omit<TranscriptScan, 'turns'> } | { error: string };

const SCAN_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { createReadStream } = require('node:fs');
const { readdir, stat } = require('node:fs/promises');
const { join } = require('node:path');

// The byte prefilter (rule 3): a line without these bytes cannot be a turn line.
const USAGE_NEEDLE = Buffer.from('"usage"');
const NEWLINE = 0x0a;
// Large enough that a multi-megabyte attachment line rarely needs more than a few concatenations.
const READ_CHUNK_BYTES = 1 << 20;
const BATCH_TURNS = 2000;

// A missing directory holds nothing; any other listing failure is a gap in the scan, so it counts.
async function discoverTranscriptFiles(claudeDir) {
  const files = [];
  let dirsUnreadable = 0;
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') dirsUnreadable++;
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.jsonl')) files.push(path);
    }
  };
  await walk(join(claudeDir, 'projects'));
  return { files, dirsUnreadable };
}

// A sub-agent's spend is its parent session's: <session>/subagents/**/agent-*.jsonl.
function sessionIdForFile(file) {
  const segments = file.split(/[\\/]+/).filter((s) => s !== '');
  const subIdx = segments.lastIndexOf('subagents');
  if (subIdx > 0) {
    const parent = segments[subIdx - 1];
    return parent !== undefined && parent !== '' ? parent : null;
  }
  const base = segments[segments.length - 1];
  if (base === undefined || !base.endsWith('.jsonl')) return null;
  const id = base.slice(0, -'.jsonl'.length);
  return id !== '' ? id : null;
}

// A negative or NaN count would corrupt every total above it.
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// Every shape that is not a countable turn means "skip this line", never "abort this file".
function turnFromLine(line, sessionId) {
  if (typeof line !== 'object' || line === null || line.type !== 'assistant') return null;
  const message = line.message;
  if (typeof message !== 'object' || message === null) return null;
  const usage = message.usage;
  if (typeof usage !== 'object' || usage === null) return null;
  const tsMs = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : NaN;
  if (!Number.isFinite(tsMs)) return null;
  const messageId = typeof message.id === 'string' && message.id !== '' ? message.id : null;
  return {
    turn: {
      tsMs,
      sessionId,
      messageId,
      model: typeof message.model === 'string' && message.model !== '' ? message.model : 'unknown',
      inputTokens: countOf(usage.input_tokens),
      outputTokens: countOf(usage.output_tokens),
      cacheCreationTokens: countOf(usage.cache_creation_input_tokens),
      cacheReadTokens: countOf(usage.cache_read_input_tokens),
    },
    messageId,
  };
}

// Splits on the newline BYTE and decodes only the lines carrying the usage needle (rule 3).
function scanFile(file, handleLine) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(file, { highWaterMark: READ_CHUNK_BYTES });
    let pending = Buffer.alloc(0);
    stream.on('data', (bytes) => {
      const buffer = pending.length > 0 ? Buffer.concat([pending, bytes]) : bytes;
      let start = 0;
      for (;;) {
        const end = buffer.indexOf(NEWLINE, start);
        if (end === -1) break;
        handleLine(buffer.subarray(start, end));
        start = end + 1;
      }
      pending = buffer.subarray(start);
    });
    stream.on('end', () => {
      if (pending.length > 0) handleLine(pending);
      resolve();
    });
    stream.on('error', reject);
  });
}

async function scan({ claudeDir, sinceMs, sessionIds, dedupe }) {
  const { files, dirsUnreadable } = await discoverTranscriptFiles(claudeDir);
  const counts = {
    filesScanned: 0,
    filesSkippedByMtime: 0,
    filesUnreadable: 0,
    malformedLines: 0,
    duplicateTurns: 0,
    dirsUnreadable,
  };
  // Global across ALL files: a forked or resumed session copies earlier turns into a new file.
  const seenMessageIds = new Set();
  let batch = [];
  for (const file of files) {
    const sessionId = sessionIdForFile(file);
    if (sessionIds !== undefined && (sessionId === null || !sessionIds.has(sessionId))) continue;
    // A sub-agent file shares its parent's prefix, so its turns still de-dup with the parent's.
    const keyPrefix = dedupe === 'session' ? (sessionId ?? '') + '\u0000' : '';
    try {
      // A transcript is append-only, so its mtime bounds the newest turn it can hold.
      if ((await stat(file)).mtimeMs < sinceMs) {
        counts.filesSkippedByMtime++;
        continue;
      }
    } catch {
      counts.filesUnreadable++;
      continue;
    }
    try {
      await scanFile(file, (bytes) => {
        if (bytes.length === 0 || !bytes.includes(USAGE_NEEDLE)) return;
        let parsed;
        try {
          parsed = JSON.parse(bytes.toString('utf8'));
        } catch {
          counts.malformedLines++;
          return;
        }
        const found = turnFromLine(parsed, sessionId);
        if (!found || found.turn.tsMs < sinceMs) return;
        if (found.messageId !== null) {
          const key = keyPrefix + found.messageId;
          if (seenMessageIds.has(key)) {
            counts.duplicateTurns++;
            return;
          }
          seenMessageIds.add(key);
        }
        batch.push(found.turn);
        if (batch.length >= BATCH_TURNS) {
          parentPort.postMessage({ turns: batch });
          batch = [];
        }
      });
      counts.filesScanned++;
    } catch {
      // Deleted mid-scan, locked, or an IO error: reported in the counts, and the scan goes on.
      counts.filesUnreadable++;
    }
  }
  if (batch.length > 0) parentPort.postMessage({ turns: batch });
  parentPort.postMessage({ done: counts });
}

scan(workerData).catch((err) => {
  parentPort.postMessage({ error: String((err && err.stack) || err) });
});
`;

const NEWLINE = 0x0a;
const READ_CHUNK_BYTES = 1 << 20;

// The same byte splitter as the worker's scanFile, whose source is a string and cannot import it.
export async function forEachLine(
  file: string,
  handleLine: (bytes: Buffer) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(file, { highWaterMark: READ_CHUNK_BYTES });
    let pending: Buffer = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      const buffer = pending.length > 0 ? Buffer.concat([pending, bytes]) : bytes;
      let start = 0;
      for (;;) {
        const end = buffer.indexOf(NEWLINE, start);
        if (end === -1) break;
        handleLine(buffer.subarray(start, end));
        start = end + 1;
      }
      pending = buffer.subarray(start);
    });
    stream.on('end', () => {
      if (pending.length > 0) handleLine(pending);
      resolve();
    });
    stream.on('error', reject);
  });
}

// On a worker thread: parsing a window of transcripts on the daemon's loop held every hook.
export function readTranscriptTurns(options: ReadTranscriptTurnsOptions): Promise<TranscriptScan> {
  return new Promise((resolve, reject) => {
    const turns: TranscriptTurn[] = [];
    const worker = new Worker(SCAN_WORKER_SOURCE, {
      eval: true,
      workerData: {
        claudeDir: options.claudeDir,
        sinceMs: options.sinceMs,
        sessionIds: options.sessionIds,
        dedupe: options.dedupe,
      },
    });
    worker.on('message', (msg: ScanMessage) => {
      if ('turns' in msg) {
        for (const turn of msg.turns) turns.push(turn);
      } else if ('done' in msg) {
        resolve({ turns, ...msg.done });
      } else {
        reject(new Error(`transcript scan failed: ${msg.error}`));
      }
    });
    worker.on('error', reject);
    // Every message is delivered before 'exit', so this rejects only a worker that died mid-scan.
    worker.on('exit', (code) => {
      reject(new Error(`transcript scan worker exited with code ${code} before finishing`));
    });
  });
}
