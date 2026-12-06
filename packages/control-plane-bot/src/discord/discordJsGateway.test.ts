// discordJsGateway is otherwise a live boundary (see its file header): start()/deliver() make real
// Discord API calls, so it is not unit-tested. Four deliberate exceptions live here. The first
// proves the per-session-route SERIALIZATION of deliver(), which is gateway-local state (the
// promise chain + the cardMessages map) that no pure module can hold; it exercises that
// serialization through the single `protected sinkFor` seam by returning a controllable fake sink.
// The second is pure data — it holds the pairing primer and the registered command list to each
// other. The third reads back the session-channel resolver the CONSTRUCTOR wired, so the option
// plumbing is covered without re-deriving the precedence rules already proven in
// sessionChannels.test.ts. The fourth is the inbound direction — thread messages becoming session
// input (inject, resume-by-typing, single-flight, error routing) — driven through the same
// protected seams (sinkFor, reactInThread, sendInThread, onThreadMessage) with a recording relay,
// since that loop's state (pending sends, resume guards, thread rebinds) is gateway-local too.
// None touches a real Discord connection.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GatewayIntentBits,
  InteractionContextType,
  PermissionFlagsBits,
  PermissionsBitField,
  type ButtonInteraction,
  type Channel,
  type ChatInputCommandInteraction,
  type EmbedBuilder,
  type Message,
  type ModalSubmitInteraction,
  type SendableChannels,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Envelope, EnvelopeDraft } from '@claude-control/shared-protocol';
import {
  DiscordJsGateway,
  PAIRING_PRIMER_MESSAGE,
  PRIMER_OMITTED_COMMANDS,
  commandDefinitions,
  gatewayIntents,
  missingThreadPermissionLabels,
  promptThreadTarget,
  threadingConfigured,
} from './discordJsGateway.js';
import { encodeButton, permissionButtons, sessionCardButtons } from './buttons.js';
import { encodeQuestionModal, encodeQuestionSelect } from './questionCards.js';
import { encodeReauthPasteButton } from './reauthCards.js';
import type {
  CommandResult,
  ThreadHereAction,
  ThreadHereChannelFacts,
  ThreadHereChannelHealth,
} from './commands.js';
import type { SessionThreadParent } from './sessionChannels.js';
import { PersistentThreadRegistry, type DeliveryTarget } from './threadRegistry.js';
import { SessionPlanner, type SessionRoute } from './sessionPlanner.js';
import type { CardRef } from './permissionCards.js';
import type { RelaySender } from '../relay.js';
import type { PairingService } from '../pairing.js';

/** A fake message whose `edit` is observable — a real card edit must land HERE, not become a
 *  second send. */
class FakeMessage {
  editCount = 0;
  edit(_payload: unknown): Promise<void> {
    this.editCount += 1;
    return Promise.resolve();
  }
}

/** A fake sendable channel: records every send and (optionally) gates the FIRST send on a promise
 *  the test releases, so the interleaving that used to double-post a card can be forced
 *  deterministically. Every send returns the SAME message, mirroring one live card per route. */
class FakeSink {
  readonly sends: unknown[] = [];
  readonly message = new FakeMessage();
  private release: (() => void) | undefined;
  private readonly gate = new Promise<void>((r) => {
    this.release = r;
  });
  gateFirstSend = false;

  releaseGate(): void {
    this.release?.();
  }

  async send(payload: unknown): Promise<FakeMessage> {
    this.sends.push(payload);
    if (this.gateFirstSend && this.sends.length === 1) await this.gate;
    return this.message;
  }
}

/** DiscordJsGateway with its testable seams redirected: sinkFor returns a fake sink, and the
 *  protected stop nudge is exposed so the serialization tests can fire it directly (its
 *  production caller needs a full fake Discord interaction, beside the point here). */
class TestGateway extends DiscordJsGateway {
  testSink: FakeSink | undefined;
  protected override sinkFor(_route: SessionRoute): Promise<SendableChannels | undefined> {
    return Promise.resolve(this.testSink as unknown as SendableChannels);
  }
  driveNudgeStop(route: SessionRoute): Promise<void> {
    return this.nudgeStop(route);
  }
}

const stubRelay = {
  sendToUser: () => ({ ok: true }),
  isOnline: () => true,
} as unknown as RelaySender;
const stubPairing = {} as unknown as PairingService;

function envelope(type: Envelope['type'], payload: unknown): Envelope {
  return { v: 1, id: 'id-1', ts: 0, daemonId: 'd1', type, payload } as Envelope;
}

/** Flush the microtask/macrotask queue so chained deliveries can advance to their next await. */
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

describe('DiscordJsGateway — per-session delivery is serialized', () => {
  it('two concurrently-delivered frames for one session produce ONE card send, then an edit', async () => {
    const gw = new TestGateway({ relay: stubRelay, pairing: stubPairing });
    const sink = new FakeSink();
    sink.gateFirstSend = true; // hold the card send in flight to force the interleaving
    gw.testSink = sink;

    // Fire both frames for the SAME session without awaiting the first (exactly how relay.ts calls
    // deliver from its un-awaited socket handler): status 'running' creates the card, 'done' edits.
    const pA = gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    const pB = gw.deliver(
      'u1',
      envelope('session.status', { sessionId: 's1', state: 'done', summary: 'ok' }),
    );

    // With the card send parked, the SECOND frame must not have run yet — its edit is chained behind
    // the first delivery, not racing it. Before the fix it would already have re-anchored a DUPLICATE
    // card here (sends.length ≥ 2).
    await tick();
    expect(sink.sends.length).toBe(1);

    sink.releaseGate();
    await Promise.all([pA, pB]);

    // The terminal edit found the remembered card and edited it in place; the only other send is the
    // standalone summary line — never a duplicate card.
    expect(sink.message.editCount).toBe(1);
    expect(sink.sends.length).toBe(2); // [card send, summary line send]
  });

  it('a stop nudge during an in-flight card send edits THAT card — never posts a second', async () => {
    const gw = new TestGateway({ relay: stubRelay, pairing: stubPairing });
    const sink = new FakeSink();
    sink.gateFirstSend = true; // park the card send in flight
    gw.testSink = sink;
    const route: SessionRoute = { discordUserId: 'u1', sessionId: 's1' };

    const pA = gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    // The planner marked the card posted at PLAN time, but the send itself is still parked, so
    // the card id is not yet remembered — exactly the window where an unchained nudge used to
    // hit the empty-map re-anchor branch and post a DUPLICATE card (the frozen-card shape: the
    // later send wins the map and the first card never receives another edit).
    const pB = gw.driveNudgeStop(route);

    await tick();
    expect(sink.sends.length).toBe(1); // the nudge is chained behind the delivery, not racing it

    sink.releaseGate();
    await Promise.all([pA, pB]);

    expect(sink.sends.length).toBe(1); // still exactly one card
    expect(sink.message.editCount).toBe(1); // "stopping…" landed as an edit on that card
  });

  it('/stop queues its "stopping…" nudge before the reply round trip, so the daemon\'s answer cannot overtake it', async () => {
    // The daemon answers a stop within milliseconds (idle, then done), sooner than Discord answers
    // the interaction reply. Queued after the reply, the nudge would land after `done` and the
    // planner would already have treated the idle frame as a session waiting for input.
    class StopGateway extends TestGateway {
      readonly events: string[] = [];
      slash(interaction: ChatInputCommandInteraction): Promise<void> {
        return this.onSlashCommand(interaction);
      }
      protected override nudgeStop(route: SessionRoute): Promise<void> {
        this.events.push(`nudge:${route.sessionId}`);
        return super.nudgeStop(route);
      }
    }
    const gw = new StopGateway({ relay: stubRelay, pairing: stubPairing });
    gw.testSink = new FakeSink();
    const record = (what: string) => () => {
      gw.events.push(what);
      return Promise.resolve(undefined);
    };
    const fake = {
      commandName: 'stop',
      user: { id: 'u1' },
      deferred: false,
      replied: false,
      options: { getString: () => 's1' },
      deferReply: record('defer'),
      reply: record('reply'),
      editReply: record('reply'),
      followUp: record('reply'),
    } as unknown as ChatInputCommandInteraction;

    await gw.slash(fake);

    const nudge = gw.events.indexOf('nudge:s1');
    const reply = gw.events.indexOf('reply');
    expect(nudge).toBeGreaterThanOrEqual(0);
    expect(reply).toBeGreaterThan(nudge);
  });
});

/** A fake permission-card message: exposes just enough of discord.js's `Message` shape for
 *  `applyPermissionLapse` to read (`embeds[0].toJSON()`) and mutate (`edit`). */
class FakePermissionMessage {
  editCount = 0;
  lastEditPayload: { embeds?: EmbedBuilder[]; components?: unknown[] } | undefined;
  readonly embeds: { toJSON(): Record<string, unknown> }[];

  constructor(embedData: Record<string, unknown> | undefined) {
    this.embeds = embedData !== undefined ? [{ toJSON: () => embedData }] : [];
  }

  edit(payload: { embeds?: EmbedBuilder[]; components?: unknown[] }): Promise<void> {
    this.editCount += 1;
    this.lastEditPayload = payload;
    return Promise.resolve();
  }
}

/** DiscordJsGateway with the permission-card seams exposed for testing: `seedPermissionCard`
 *  stands in for an earlier permission.request send having populated the bounded requestId->ref
 *  map, and `resolveCardMessage` is redirected to a fake message instead of a real channel/message
 *  fetch — mirroring how `TestGateway` above redirects `sinkFor` for the session-card surface. */
class PermissionTestGateway extends DiscordJsGateway {
  resolveCalls: CardRef[] = [];
  fakeMessage: FakePermissionMessage | undefined;

  seedPermissionCard(requestId: string, ref: CardRef, ownerId = 'u1'): void {
    this.permissionCards.record(requestId, ref, ownerId);
  }

  cardCount(): number {
    return this.permissionCards.size();
  }

  protected override resolveCardMessage(ref: CardRef): Promise<Message | undefined> {
    this.resolveCalls.push(ref);
    return Promise.resolve(this.fakeMessage as unknown as Message | undefined);
  }
}

describe('DiscordJsGateway — permission.lapsed', () => {
  it('edits the tracked card in place: buttons stripped, reason annotation present, original content kept', async () => {
    const gw = new PermissionTestGateway({ relay: stubRelay, pairing: stubPairing });
    gw.seedPermissionCard('req-1', { channelId: 'c1', messageId: 'm1' });
    gw.fakeMessage = new FakePermissionMessage({
      title: 'Permission requested',
      description: 'run rm -rf',
      color: 0xf1c40f,
    });

    await gw.deliver('u1', envelope('permission.lapsed', { requestId: 'req-1', reason: 'local' }));

    expect(gw.resolveCalls).toEqual([{ channelId: 'c1', messageId: 'm1' }]);
    expect(gw.fakeMessage.editCount).toBe(1);
    const payload = gw.fakeMessage.lastEditPayload;
    expect(payload?.components).toEqual([]); // every button component removed
    const editedEmbed = payload?.embeds?.[0]?.toJSON();
    expect(editedEmbed?.title).toBe('Handled at the terminal'); // reason: 'local' annotation
    expect(editedEmbed?.description).toBe('run rm -rf'); // original card content preserved
    // One-shot: the requestId is forgotten once its lapse card has been edited.
    expect(gw.cardCount()).toBe(0);
  });

  it('a different reason picks a different annotation', async () => {
    const gw = new PermissionTestGateway({ relay: stubRelay, pairing: stubPairing });
    gw.seedPermissionCard('req-2', { channelId: 'c1', messageId: 'm2' });
    gw.fakeMessage = new FakePermissionMessage({ title: 'Permission requested' });

    await gw.deliver(
      'u1',
      envelope('permission.lapsed', { requestId: 'req-2', reason: 'shutdown' }),
    );

    const editedEmbed = gw.fakeMessage.lastEditPayload?.embeds?.[0]?.toJSON();
    expect(editedEmbed?.title).toBe('Daemon stopped');
  });

  it('an unknown requestId is dropped silently: no crash, no card resolved/sent', async () => {
    const gw = new PermissionTestGateway({ relay: stubRelay, pairing: stubPairing });

    await expect(
      gw.deliver(
        'u1',
        envelope('permission.lapsed', { requestId: 'never-tracked', reason: 'expired' }),
      ),
    ).resolves.toBeUndefined();

    // Never even attempted to resolve a message — the only path to a Discord API call for this
    // envelope type — proving the drop is silent all the way through, not just error-swallowed.
    expect(gw.resolveCalls).toEqual([]);
  });
});

/** DiscordJsGateway with the question-card seams exposed, mirroring PermissionTestGateway: seed the
 *  bounded requestId→ref map that a real question.request send would have populated, and redirect
 *  the card-message resolution to a fake message — so the lapse-edit path is exercised without a
 *  real Discord connection (the send path itself is live-boundary, proven the same way permission
 *  registration is: by seeding). */
class QuestionTestGateway extends DiscordJsGateway {
  resolveCalls: CardRef[] = [];
  fakeMessage: FakePermissionMessage | undefined;

  seedQuestionCard(requestId: string, ref: CardRef, ownerId = 'u1'): void {
    this.questionCards.record(requestId, ref, ownerId);
  }

  cardCount(): number {
    return this.questionCards.size();
  }

  protected override resolveCardMessage(ref: CardRef): Promise<Message | undefined> {
    this.resolveCalls.push(ref);
    return Promise.resolve(this.fakeMessage as unknown as Message | undefined);
  }
}

describe('DiscordJsGateway — question.lapsed', () => {
  it('edits the tracked card in place: selects stripped, reason title present, content kept', async () => {
    const gw = new QuestionTestGateway({ relay: stubRelay, pairing: stubPairing });
    gw.seedQuestionCard('req-1', { channelId: 'c1', messageId: 'm1' });
    gw.fakeMessage = new FakePermissionMessage({
      title: 'Claude has a question',
      fields: [{ name: 'Color', value: 'Which color?' }],
      color: 0xf1c40f,
    });

    await gw.deliver('u1', envelope('question.lapsed', { requestId: 'req-1', reason: 'expired' }));

    expect(gw.resolveCalls).toEqual([{ channelId: 'c1', messageId: 'm1' }]);
    expect(gw.fakeMessage.editCount).toBe(1);
    const payload = gw.fakeMessage.lastEditPayload;
    expect(payload?.components).toEqual([]); // every select removed
    const editedEmbed = payload?.embeds?.[0]?.toJSON();
    expect(editedEmbed?.title).toBe('Expired — continuing without answers');
    // Original question content preserved.
    expect((editedEmbed?.fields as { value: string }[] | undefined)?.[0]?.value).toBe(
      'Which color?',
    );
    // One-shot: the requestId is forgotten once its lapse card has been edited.
    expect(gw.cardCount()).toBe(0);
  });

  it('a different reason picks a different title', async () => {
    const gw = new QuestionTestGateway({ relay: stubRelay, pairing: stubPairing });
    gw.seedQuestionCard('req-2', { channelId: 'c1', messageId: 'm2' });
    gw.fakeMessage = new FakePermissionMessage({ title: 'Claude has a question' });

    await gw.deliver('u1', envelope('question.lapsed', { requestId: 'req-2', reason: 'local' }));

    expect(gw.fakeMessage.lastEditPayload?.embeds?.[0]?.toJSON().title).toBe(
      'Answered at the terminal',
    );
  });

  it('an unknown requestId is dropped silently: no crash, no card resolved', async () => {
    const gw = new QuestionTestGateway({ relay: stubRelay, pairing: stubPairing });

    await expect(
      gw.deliver('u1', envelope('question.lapsed', { requestId: 'never', reason: 'shutdown' })),
    ).resolves.toBeUndefined();

    expect(gw.resolveCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Thread messages -> session input (the reverse direction)
// ---------------------------------------------------------------------------

/** A relay fake that records every draft and lets a test flip the daemon offline. */
function inboundFakeRelay() {
  const sent: EnvelopeDraft[] = [];
  const state = { online: true };
  const relay: RelaySender = {
    sendToUser(_userId, build) {
      if (!state.online) return { ok: false, error: 'daemon is offline' };
      const draft = build('daemon-1');
      sent.push(draft);
      return { ok: true, id: `env-${sent.length}` };
    },
    isOnline: () => state.online,
  };
  return { relay, sent, state };
}

/** Gateway with the inbound seams recording instead of calling Discord. */
class InboundTestGateway extends DiscordJsGateway {
  testSink = new FakeSink();
  readonly reactions: Array<{ threadId: string; messageId: string; emoji: string }> = [];
  readonly threadSends: Array<{ threadId: string; content: string }> = [];
  protected override sinkFor(_route: SessionRoute): Promise<SendableChannels | undefined> {
    return Promise.resolve(this.testSink as unknown as SendableChannels);
  }
  protected override reactInThread(
    threadId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    this.reactions.push({ threadId, messageId, emoji });
    return Promise.resolve();
  }
  protected override sendInThread(threadId: string, content: string): Promise<void> {
    this.threadSends.push({ threadId, content });
    return Promise.resolve();
  }
  driveThreadMessage(message: {
    author: { id: string; bot: boolean };
    channelId: string;
    channel: { isThread(): boolean };
    content: string;
    id: string;
  }): Promise<void> {
    return this.onThreadMessage(message);
  }
}

/** A thread parent whose create() mints predictable thread ids. */
function fakeThreadParent(): SessionThreadParent {
  let n = 0;
  return {
    threads: {
      create: () =>
        Promise.resolve({
          id: `t${++n}`,
          members: { add: () => Promise.resolve(undefined as unknown) },
        }),
    },
  };
}

function inboundSetup() {
  const { relay, sent, state } = inboundFakeRelay();
  const parent = fakeThreadParent();
  const gw = new InboundTestGateway({
    relay,
    pairing: stubPairing,
    sessionChannelResolver: () => Promise.resolve(parent),
  });
  return { gw, sent, state };
}

const THREAD_MSG = {
  author: { id: 'u1', bot: false },
  channelId: 't1',
  channel: { isThread: () => true },
  content: 'keep going',
  id: 'm1',
};

describe('DiscordJsGateway — thread messages become session input', () => {
  it("forwards the bound user's text to the owning session as prompt.inject", async () => {
    const { gw, sent } = inboundSetup();
    // First frame binds (u1, s1) -> thread t1 via the resolver.
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    await gw.driveThreadMessage(THREAD_MSG);
    const inject = sent.find((d) => d.type === 'prompt.inject');
    expect(inject?.payload).toEqual({
      sessionId: 's1',
      text: 'keep going',
      idempotencyKey: 'thread:m1',
    });
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm1', emoji: '📨' });
  });

  it('ignores bots, non-threads, unbound threads, and any author but the bound user', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    const before = sent.length;
    await gw.driveThreadMessage({ ...THREAD_MSG, author: { id: 'u1', bot: true } });
    await gw.driveThreadMessage({ ...THREAD_MSG, channel: { isThread: () => false } });
    await gw.driveThreadMessage({ ...THREAD_MSG, channelId: 't-not-ours' });
    await gw.driveThreadMessage({ ...THREAD_MSG, author: { id: 'intruder', bot: false } });
    expect(sent.length).toBe(before);
    expect(gw.reactions).toHaveLength(0); // ignored silently — no confirmation leaks
  });

  it('shrugs visibly at a message with no forwardable text', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    const before = sent.length;
    await gw.driveThreadMessage({ ...THREAD_MSG, content: '   ' });
    expect(sent.length).toBe(before);
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm1', emoji: '⚠️' });
  });

  it('surfaces an offline daemon in the thread instead of dropping the message', async () => {
    const { gw, state } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    state.online = false;
    await gw.driveThreadMessage(THREAD_MSG);
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm1', emoji: '⚠️' });
    expect(gw.threadSends.some((t) => t.threadId === 't1' && t.content.includes('offline'))).toBe(
      true,
    );
  });

  it('resumes an ENDED session via session.spawn and rebinds the new sessionId to the SAME thread', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'done' }));
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'and another thing', id: 'm2' });

    const spawn = sent.find((d) => d.type === 'session.spawn');
    expect(spawn?.payload).toMatchObject({
      prompt: 'and another thing',
      resumeSessionId: 's1',
      // Suffixed: ONE message can produce both an inject and a spawn (see the escalation test
      // below), and the daemon dedupes on this key.
      idempotencyKey: 'thread:m2:spawn',
    });
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm2', emoji: '🔄' });

    // The daemon spawns a NEW sessionId and echoes the requestId; the first status frame must
    // bind s2 to the same thread and announce the seam there.
    const requestId = (spawn?.payload as { requestId: string }).requestId;
    await gw.deliver(
      'u1',
      envelope('session.status', { sessionId: 's2', state: 'running', spawnRequestId: requestId }),
    );
    expect(gw.threadSends.some((t) => t.threadId === 't1' && t.content.includes('s2'))).toBe(true);

    // And the thread now steers the NEW session.
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'louder', id: 'm3' });
    const inject = sent.find((d) => d.type === 'prompt.inject');
    expect(inject?.payload).toMatchObject({ sessionId: 's2', text: 'louder' });
  });

  it('escalates a session_ended inject refusal to a resume spawn with the SAME text', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    await gw.driveThreadMessage(THREAD_MSG); // inject sent as env-1
    await gw.deliver(
      'u1',
      envelope('error', {
        code: 'session_ended',
        message: "prompt.inject: session 's1' already ended",
        relatesTo: 'env-1',
      }),
    );
    const spawn = sent.find((d) => d.type === 'session.spawn');
    expect(spawn?.payload).toMatchObject({ prompt: 'keep going', resumeSessionId: 's1' });
    // The escalation is the case that makes the suffix load-bearing: both frames are born of the
    // same Discord message, so a shared idempotency key would let the daemon drop the spawn as a
    // resend of the inject it just refused — and the typed message would vanish.
    const inject = sent.find((d) => d.type === 'prompt.inject');
    const injectKey = (inject?.payload as { idempotencyKey: string }).idempotencyKey;
    const spawnKey = (spawn?.payload as { idempotencyKey: string }).idempotencyKey;
    expect(injectKey).toBe('thread:m1');
    expect(spawnKey).not.toBe(injectKey);
  });

  it('lands any other correlated refusal in the thread, not the DMs', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    await gw.driveThreadMessage(THREAD_MSG); // inject sent as env-1
    await gw.deliver(
      'u1',
      envelope('error', {
        code: 'inject_failed',
        message: "prompt.inject: session 's1' did not accept the message (busy)",
        relatesTo: 'env-1',
      }),
    );
    expect(sent.some((d) => d.type === 'session.spawn')).toBe(false);
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm1', emoji: '❗' });
    expect(
      gw.threadSends.some((t) => t.threadId === 't1' && t.content.includes('did not accept')),
    ).toBe(true);
  });
});

describe('gatewayIntents — privileged intents only when threads are configured', () => {
  it('keeps the pre-thread non-privileged set for a DM-only deployment', () => {
    expect(gatewayIntents(false)).toEqual([GatewayIntentBits.Guilds]);
  });
  it('adds GuildMessages + MessageContent only for a threaded deployment', () => {
    expect(gatewayIntents(true)).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ]);
  });
});

describe('DiscordJsGateway — resume is single-flight per thread', () => {
  it('queues a second message behind an in-flight resume instead of forking a second session', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'done' }));
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'continue', id: 'm1' });
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'and also X', id: 'm2' });

    expect(sent.filter((d) => d.type === 'session.spawn')).toHaveLength(1);
    expect(gw.reactions).toContainEqual({ threadId: 't1', messageId: 'm2', emoji: '📨' });

    // The rebind delivers the queued text into the RESUMED session, in order.
    const spawn = sent.find((d) => d.type === 'session.spawn');
    const requestId = (spawn?.payload as { requestId: string }).requestId;
    await gw.deliver(
      'u1',
      envelope('session.status', { sessionId: 's2', state: 'running', spawnRequestId: requestId }),
    );
    const inject = sent.find((d) => d.type === 'prompt.inject');
    expect(inject?.payload).toMatchObject({ sessionId: 's2', text: 'and also X' });
  });

  it('releases the single-flight guard when the spawn fails, so the next message retries', async () => {
    const { gw, sent } = inboundSetup();
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'done' }));
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'continue', id: 'm1' });
    const firstSpawnEnvelope = `env-${sent.length}`; // the spawn was the latest send
    await gw.deliver(
      'u1',
      envelope('error', {
        code: 'spawn_failed',
        message: 'session.spawn: no account available',
        relatesTo: firstSpawnEnvelope,
      }),
    );
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'try again', id: 'm2' });
    expect(sent.filter((d) => d.type === 'session.spawn')).toHaveLength(2);
  });
});

describe('DiscordJsGateway — rebind survives lost in-memory state via resumedFrom', () => {
  it('binds a resumed session to its origin thread with NO pending entry (restart / external resume)', async () => {
    const { gw, sent } = inboundSetup();
    // s1 lives in thread t1; the bot then "forgets" everything in-memory about a resume it
    // never saw (e.g. it restarted after the spawn went out, or the user ran /run resume).
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'done' }));
    await gw.deliver(
      'u1',
      envelope('session.status', {
        sessionId: 's2',
        state: 'starting',
        spawnRequestId: 'r-unknown-to-this-bot',
        resumedFrom: 's1',
      }),
    );
    expect(gw.threadSends.some((t) => t.threadId === 't1' && t.content.includes('s2'))).toBe(true);
    // The thread now steers the resumed session.
    await gw.driveThreadMessage({ ...THREAD_MSG, content: 'go on', id: 'm9' });
    const inject = sent.find((d) => d.type === 'prompt.inject');
    expect(inject?.payload).toMatchObject({ sessionId: 's2', text: 'go on' });
  });
});

/** The post-pairing primer is the first thing a new user reads, and it is a hand-written list of
 *  a surface declared somewhere else — the shape that goes stale without anyone noticing, because
 *  nothing fails when it does. These tests are what fails: they tie the primer to the registered
 *  commands in both directions, so neither adding nor removing a command can leave it wrong. Pure
 *  data on both sides — no Discord connection is involved. */
describe('pairing primer', () => {
  /** Command names the primer mentions. Matches the `/name` opening a backticked command
   *  reference then drops the two leading punctuation chars, so option placeholders (`<prompt>`)
   *  and surrounding prose are ignored. The hyphen is part of a NAME, not a separator: the primer
   *  separates a command from its gloss with an em dash, so without it a hyphenated command reads
   *  as a phantom shorter command that is registered nowhere. */
  const mentioned = new Set(
    (PAIRING_PRIMER_MESSAGE.match(/`\/[a-z-]+/g) ?? []).map((token) => token.slice(2)),
  );
  const registered = new Set(commandDefinitions().map((c) => c.name));

  it('mentions no command that is not registered', () => {
    expect([...mentioned].filter((name) => !registered.has(name))).toEqual([]);
  });

  it('mentions every registered command except the documented omissions', () => {
    const unmentioned = [...registered].filter(
      (name) => !mentioned.has(name) && !PRIMER_OMITTED_COMMANDS.has(name),
    );
    expect(unmentioned).toEqual([]);
  });

  it('omits only commands that still exist', () => {
    // The reverse drift: deleting a command must retire its omission entry too, or the set
    // quietly excuses a name nothing would have mentioned anyway.
    expect([...PRIMER_OMITTED_COMMANDS].filter((name) => !registered.has(name))).toEqual([]);
  });

  it('reads a hyphenated command name as one name', () => {
    // The extraction regex is the only thing standing between "the primer is checked" and "the
    // primer is checked for every command whose name happens to be one word".
    expect(mentioned.has('thread-here')).toBe(true);
    expect(mentioned.has('thread')).toBe(false);
  });

  it('fits in one Discord message', () => {
    // Discord rejects a body over 2000 characters and sendPrimer posts this in a single send, so
    // an over-long primer fails as a DM the user never sees rather than truncating.
    expect(PAIRING_PRIMER_MESSAGE.length).toBeLessThanOrEqual(2000);
  });
});

// Constructor wiring for session-channel routing. The precedence rules themselves live in
// sessionChannels.test.ts; what is unproven there is that each option actually REACHES the
// factory — a spread into the wrong key would leave the operator on DMs with nothing logged.
describe('DiscordJsGateway session channel wiring', () => {
  const USER = '111111111111111111';
  const OTHER = '222222222222222222';

  /** Exposes the constructor-wired resolver (see its `protected` note in the gateway). */
  class ResolverProbe extends DiscordJsGateway {
    resolver(): ((id: string) => Promise<unknown>) | undefined {
      return this.sessionChannelResolver;
    }
  }
  const build = (extra: Partial<ConstructorParameters<typeof DiscordJsGateway>[0]>) =>
    new ResolverProbe({
      relay: stubRelay,
      pairing: stubPairing,
      token: 'not-used-without-start',
      ...extra,
    });

  it('builds a resolver from the shared channel id alone', () => {
    expect(build({ sessionChannelId: '333333333333333333' }).resolver()).toBeDefined();
  });

  it('builds a resolver from a per-user map alone', () => {
    const byUser = new Map([[USER, '333333333333333333']]);
    expect(build({ sessionChannelsByUser: byUser }).resolver()).toBeDefined();
  });

  // The mixed deployment, end to end through the real constructor: a mapped user resolves to a
  // channel (the fetch fails against no client, which is fine — reaching the fetch at all is the
  // proof), while an unmapped user short-circuits to undefined and lands on the DM fallback.
  it('routes only mapped users toward a channel when no shared fallback is set', async () => {
    const resolve = build({
      sessionChannelsByUser: new Map([[USER, '333333333333333333']]),
    }).resolver();
    expect(await resolve?.(OTHER)).toBeUndefined();
    await expect(Promise.resolve(resolve?.(USER))).rejects.toThrow();
  });

  it('lets an explicit resolver override both the map and the shared channel id', async () => {
    const sentinel = {
      threads: {
        create: () =>
          Promise.resolve({ id: 't', members: { add: () => Promise.resolve(undefined) } }),
      },
    };
    const resolve = build({
      sessionChannelResolver: () => Promise.resolve(sentinel),
      sessionChannelsByUser: new Map([[USER, '333333333333333333']]),
      sessionChannelId: '444444444444444444',
    }).resolver();
    expect(await resolve?.(USER)).toBe(sentinel);
    expect(await resolve?.(OTHER)).toBe(sentinel);
  });
});

// `/thread-here` through the real command path. The decision tree and every reply string are proven
// in commands.test.ts and the precedence in sessionChannels.test.ts; what only the gateway can hold
// is the ORDER — that nothing is written until both preflight stages pass — and the wiring that
// makes a pin reach the resolver without a restart. The three live adapters (read the invoking
// channel, probe it, inspect a pinned channel) are redirected through their `protected` seams, the
// same way `sinkFor` is above; they are the untested boundary, and deliberately thin.
describe('DiscordJsGateway — /thread-here', () => {
  const USER = '111111111111111111';
  const OTHER = '222222222222222222';
  const CHANNEL = '333333333333333333';
  const OTHER_CHANNEL = '444444444444444444';

  const dirs: string[] = [];
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'thread-here-'));
    dirs.push(dir);
    return dir;
  }
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  /** A channel every preflight accepts; each test spoils only what it is about. */
  const USABLE: ThreadHereChannelFacts = {
    inGuild: true,
    botInGuild: true,
    channelResolved: true,
    isThread: false,
    isGuildText: true,
    missingPermissions: [],
  };

  /** The only two things `onThreadHere` itself reads off the interaction: who ran it, and where. */
  function fakeInteraction(discordUserId: string, channelId: string): ChatInputCommandInteraction {
    return {
      user: { id: discordUserId },
      channelId,
    } as unknown as ChatInputCommandInteraction;
  }

  /** The gateway with its three `/thread-here` live seams replaced by controllable stand-ins, plus
   *  readers for what was actually persisted and where the resolver now points. */
  class ThreadHereGateway extends DiscordJsGateway {
    facts: ThreadHereChannelFacts = USABLE;
    probeResult: { ok: true } | { ok: false; detail: string } = { ok: true };
    probeCalls = 0;
    health: ThreadHereChannelHealth = { kind: 'ok' };
    /** What the health seam was asked about — the wiring, not the rendering. */
    readonly healthCalls: Array<{ channelId: string; discordUserId: string }> = [];
    /** Fires as the (slow, live) probe runs, so a test can observe what happened BEFORE it. */
    onProbe: (() => void) | undefined;

    protected override gatherThreadHereFacts(
      _interaction: ChatInputCommandInteraction,
    ): Promise<ThreadHereChannelFacts> {
      return Promise.resolve(this.facts);
    }

    protected override probeThreadHere(
      _interaction: ChatInputCommandInteraction,
    ): Promise<{ ok: true } | { ok: false; detail: string }> {
      this.probeCalls += 1;
      this.onProbe?.();
      return Promise.resolve(this.probeResult);
    }

    protected override inspectChannelHealth(
      channelId: string,
      discordUserId: string,
    ): Promise<ThreadHereChannelHealth> {
      this.healthCalls.push({ channelId, discordUserId });
      return Promise.resolve(this.health);
    }

    /** The real dispatch path, including the acknowledgement discipline `run` skips. */
    slash(interaction: ChatInputCommandInteraction): Promise<void> {
      return this.onSlashCommand(interaction);
    }

    run(
      discordUserId: string,
      action: ThreadHereAction,
      channelId = CHANNEL,
    ): Promise<CommandResult> {
      return this.onThreadHere(fakeInteraction(discordUserId, channelId), discordUserId, action);
    }

    loadPins(): Promise<void> {
      return this.sessionChannelPins.load();
    }

    pinOf(discordUserId: string): unknown {
      return this.sessionChannelPins.get(discordUserId);
    }

    resolveFor(discordUserId: string): Promise<unknown> | undefined {
      return this.sessionChannelResolver?.(discordUserId);
    }
  }

  async function gateway(
    extra: Partial<ConstructorParameters<typeof DiscordJsGateway>[0]> = {},
  ): Promise<ThreadHereGateway> {
    return new ThreadHereGateway({
      relay: stubRelay,
      pairing: stubPairing,
      token: 'not-used-without-start',
      stateDir: await tempDir(),
      ...extra,
    });
  }

  function textOf(result: CommandResult): string {
    if (result.kind === 'text') return result.text;
    if (result.kind === 'error') return result.message;
    throw new Error('expected a text or error reply');
  }

  it('registers /thread-here for both guild and DM contexts', () => {
    const definition = commandDefinitions().find((c) => c.name === 'thread-here');
    expect(definition).toBeDefined();
    // clear and show must work from a DM; pin needs to REJECT there with guidance rather than be
    // invisible, which it cannot do if the command is not offered in that context.
    expect(definition?.contexts).toContain(InteractionContextType.BotDM);
    expect(definition?.contexts).toContain(InteractionContextType.Guild);
  });

  it('pins the invoking channel for the invoking user only', async () => {
    const gw = await gateway();
    const result = await gw.run(USER, 'pin');

    expect(textOf(result)).toContain(`<#${CHANNEL}>`);
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
    // The command carries no user option and keys solely off the invoking id, so another user's
    // routing is untouched — structurally, not by a check.
    expect(gw.pinOf(OTHER)).toBeUndefined();
  });

  it('persists nothing when the permission preflight fails', async () => {
    const gw = await gateway();
    gw.facts = { ...USABLE, missingPermissions: ['Manage Threads'] };

    const result = await gw.run(USER, 'pin');
    expect(result.kind).toBe('error');
    expect(textOf(result)).toContain('Manage Threads');
    expect(textOf(result)).toContain('Nothing was changed.');
    expect(gw.pinOf(USER)).toBeUndefined();
    // Not even attempted: a channel whose bits are already wrong should not cost a live call.
    expect(gw.probeCalls).toBe(0);
  });

  // The half a permission check cannot see — a thread ceiling, a rate limit, an overwrite subtlety,
  // or a user-installed app whose reported permissions are a fixed baseline.
  it('persists nothing when the live thread probe fails', async () => {
    const gw = await gateway();
    gw.probeResult = { ok: false, detail: 'Missing Permissions' };

    const result = await gw.run(USER, 'pin');
    expect(result.kind).toBe('error');
    expect(textOf(result)).toContain('Missing Permissions');
    expect(textOf(result)).toContain('Nothing was changed.');
    expect(gw.pinOf(USER)).toBeUndefined();
  });

  it('pins only after a thread was actually created and the user admitted', async () => {
    const gw = await gateway();
    await gw.run(USER, 'pin');
    expect(gw.probeCalls).toBe(1);
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  // Permissions get revoked after the fact, so "already pinned" is only worth saying once the
  // channel has been rechecked — and a revoked permission must turn a no-op re-pin into a refusal.
  it('rechecks a re-pin of the same channel instead of short-circuiting on the stored value', async () => {
    const gw = await gateway();
    await gw.run(USER, 'pin');

    const again = await gw.run(USER, 'pin');
    expect(textOf(again)).toContain('rechecked');
    expect(gw.probeCalls).toBe(2);

    gw.probeResult = { ok: false, detail: 'Missing Permissions' };
    const broken = await gw.run(USER, 'pin');
    expect(broken.kind).toBe('error');
    // The earlier pin stands: a failed recheck refuses, it does not un-pin.
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  it('names the previous channel when a pin moves', async () => {
    const gw = await gateway();
    await gw.run(USER, 'pin', OTHER_CHANNEL);
    const moved = await gw.run(USER, 'pin', CHANNEL);
    expect(textOf(moved)).toContain(`<#${CHANNEL}> instead of <#${OTHER_CHANNEL}>`);
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  it('clears to DMs from a DM without any channel check', async () => {
    const gw = await gateway({ sessionChannelId: OTHER_CHANNEL });
    // Everything a pin would need is missing — which is the point: the way out must not require
    // standing in a usable channel.
    gw.facts = { ...USABLE, inGuild: false, botInGuild: false, channelResolved: false };

    const result = await gw.run(USER, 'clear');
    expect(result.kind).toBe('text');
    expect(textOf(result)).toContain(`instead of <#${OTHER_CHANNEL}>`);
    expect(gw.probeCalls).toBe(0);
    expect(gw.pinOf(USER)).toEqual({ kind: 'dm' });
  });

  // Recording a choice that changes nothing today is the whole point: an operator who later sets
  // CCTL_SESSION_CHANNEL_ID must not sweep up a user who explicitly asked for DMs, while the user
  // who happened to pin-then-clear stays put. Same visible action, same future.
  it('records the DM choice even on a deployment with no channel to override', async () => {
    const dir = await tempDir();
    const gw = await gateway({ stateDir: dir });
    const result = await gw.run(USER, 'clear');
    expect(result.kind).toBe('text');
    expect(textOf(result)).toContain('your DMs');
    expect(gw.pinOf(USER)).toEqual({ kind: 'dm' });

    // And that record survives the operator edit it exists to defend against.
    const later = new ThreadHereGateway({
      relay: stubRelay,
      pairing: stubPairing,
      token: 'not-used-without-start',
      stateDir: dir,
      sessionChannelId: OTHER_CHANNEL,
    });
    await later.loadPins();
    expect(await later.resolveFor(USER)).toBeUndefined();
    // Everyone who never expressed a choice still follows the new deployment channel.
    await expect(Promise.resolve(later.resolveFor(OTHER))).rejects.toThrow();
  });

  it('reports a second clear as a no-op once the DM choice is recorded', async () => {
    const gw = await gateway({ sessionChannelId: OTHER_CHANNEL });
    await gw.run(USER, 'clear');
    const again = await gw.run(USER, 'clear');
    expect(textOf(again)).toContain('already go to your DMs');
  });

  // The integration this whole change exists for: command → store → resolver, with no restart in
  // between, on a deployment that configures no session channels at all.
  it('honours a pin made by the command through the constructor-wired resolver', async () => {
    const gw = await gateway();
    // Before the pin this deployment routes everyone to DMs.
    expect(await gw.resolveFor(USER)).toBeUndefined();

    await gw.run(USER, 'pin');

    // The resolver now reaches for the pinned channel: the fetch fails against no client, which is
    // fine — reaching the fetch at all is the proof that the pin was consulted.
    await expect(Promise.resolve(gw.resolveFor(USER))).rejects.toThrow();
    // And only for the user who pinned.
    expect(await gw.resolveFor(OTHER)).toBeUndefined();
  });

  it("a cleared pin beats the deployment's own channel", async () => {
    const gw = await gateway({ sessionChannelId: OTHER_CHANNEL });
    await gw.run(USER, 'clear');
    expect(await gw.resolveFor(USER)).toBeUndefined();
    // Everyone else still follows the deployment channel.
    await expect(Promise.resolve(gw.resolveFor(OTHER))).rejects.toThrow();
  });

  it('keeps a user with no config and no pin on DMs', async () => {
    const gw = await gateway();
    // A resolver now always exists (it has to, or a first pin could not take effect until a
    // restart), and answering `undefined` for everyone is what the gateway reads as "DM this user"
    // — the same outcome the pure-DM deployment always had.
    expect(await gw.resolveFor(USER)).toBeUndefined();
  });

  it('reports where output goes, its source, and a pinned channel that has become unusable', async () => {
    const gw = await gateway({ sessionChannelId: OTHER_CHANNEL });
    const deployment = await gw.run(USER, 'show');
    expect(textOf(deployment)).toContain("this deployment's default");

    await gw.run(USER, 'pin');
    gw.health = { kind: 'missing-permissions', missing: ['Manage Threads'] };
    const broken = await gw.run(USER, 'show');
    expect(textOf(broken)).toContain(`<#${CHANNEL}>`);
    expect(textOf(broken)).toContain('Manage Threads');
    // The pin is NOT auto-cleared by a channel going bad — a transient outage must not silently
    // discard a setting the user chose — so the reply has to say where output is landing meanwhile.
    expect(textOf(broken)).toContain('your DMs');
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  it('a pin survives a restart', async () => {
    const dir = await tempDir();
    const first = new ThreadHereGateway({
      relay: stubRelay,
      pairing: stubPairing,
      token: 'not-used-without-start',
      stateDir: dir,
    });
    await first.run(USER, 'pin');

    // A brand-new gateway over the same state dir, loaded the way start() loads it.
    const second = new ThreadHereGateway({
      relay: stubRelay,
      pairing: stubPairing,
      token: 'not-used-without-start',
      stateDir: dir,
    });
    await second.loadPins();
    expect(second.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  // The store goes to real trouble to make a failed write reportable (the memory mutation is rolled
  // back inside the queued unit, and record() returns the un-swallowed promise). What only the
  // gateway can hold is that the trouble is USED: a write that never reached disk must answer with
  // an error, not a confirmation of a setting that would vanish on restart.
  it('reports a failed write as an error rather than a confirmation', async () => {
    const dir = await tempDir();
    // A directory where the state file belongs makes the rename fail for real, without mocking the
    // writer — the same idiom sessionChannelPins.test.ts uses.
    await mkdir(join(dir, 'session-channel-pins.json'));
    const gw = await gateway({ stateDir: dir, sessionChannelId: OTHER_CHANNEL });

    const pinned = await gw.run(USER, 'pin');
    expect(pinned.kind).toBe('error');
    expect(textOf(pinned)).toContain('could not save');
    expect(textOf(pinned)).toContain('Nothing was changed.');
    // Rolled back in memory too, so the resolver never acts on a pin that is not on disk.
    expect(gw.pinOf(USER)).toBeUndefined();

    // The revocation path makes the same promise and has to keep it the same way.
    const cleared = await gw.run(USER, 'clear');
    expect(cleared.kind).toBe('error');
    expect(textOf(cleared)).toContain('could not save');
    expect(gw.pinOf(USER)).toBeUndefined();
  });

  // Every other command here answers synchronously; this one reads a channel, mints a probe thread,
  // admits the user, deletes it and persists before it can say anything. Discord gives an
  // unacknowledged interaction three seconds, and overrunning it shows "The application did not
  // respond" over a pin that DID persist — so the acknowledgement has to come first, and the answer
  // has to arrive as an edit of it.
  it('acknowledges the interaction before any of the slow work', async () => {
    const gw = await gateway();
    const events: string[] = [];
    const interaction = {
      commandName: 'thread-here',
      user: { id: USER },
      channelId: CHANNEL,
      deferred: false,
      options: { getString: () => null },
      deferReply: () => {
        events.push('defer');
        interaction.deferred = true;
        return Promise.resolve(undefined);
      },
      editReply: (payload: { content?: string }) => {
        events.push(`edit:${payload.content ?? ''}`);
        return Promise.resolve(undefined);
      },
      reply: () => {
        events.push('reply');
        return Promise.resolve(undefined);
      },
    };
    gw.onProbe = () => events.push('probe');

    await gw.slash(interaction as unknown as ChatInputCommandInteraction);

    expect(events[0]).toBe('defer');
    expect(events[1]).toBe('probe');
    // Delivered by editing the acknowledgement: `reply` on a deferred interaction is refused by
    // Discord, which would leave the user watching the thinking indicator with the pin already made.
    expect(events).not.toContain('reply');
    expect(events[2]).toContain(`<#${CHANNEL}>`);
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });

  // The diagnostic only earns its keep if it can name the likeliest cause, which is the user's own
  // access rather than the bot's: the bot creates the thread, then ADDS the user to it, and that
  // second half fails alone when someone leaves the server or loses sight of the channel.
  it('asks after the invoking user when checking a pinned channel, not just the bot', async () => {
    const gw = await gateway();
    await gw.run(USER, 'pin');
    gw.health = { kind: 'user-cannot-access' };

    const status = await gw.run(USER, 'show');
    expect(gw.healthCalls).toContainEqual({ channelId: CHANNEL, discordUserId: USER });
    expect(textOf(status)).toContain(`<#${CHANNEL}>`);
    expect(textOf(status)).toContain('cannot see that channel');
    expect(textOf(status)).toContain('your DMs');
    // Still not auto-cleared: a user who rejoins gets their channel back without re-pinning.
    expect(gw.pinOf(USER)).toEqual({ kind: 'channel', channelId: CHANNEL });
  });
});

// Constraint that needs no code and would be lost by an innocent-looking refactor: a session's
// delivery target is decided once, on its first frame, so moving your channel never moves a session
// that is already streaming.
describe('DiscordJsGateway — a running session keeps its thread', () => {
  const USER = '111111111111111111';

  /** Drives `ensureTarget` directly — the real path costs a live channel fetch, and what is under
   *  test is how OFTEN the resolver is consulted, not what it returns. */
  class EnsureTargetGateway extends DiscordJsGateway {
    drive(route: SessionRoute): Promise<DeliveryTarget> {
      return this.ensureTarget(route);
    }
    drain(): Promise<void> {
      return this.settledDeliveryTargets();
    }
  }

  it('leaves a session already bound to a thread on that thread after a pin change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'thread-here-ensure-'));
    let gw: EnsureTargetGateway | undefined;
    try {
      let channelId = 'channel-one';
      let resolverCalls = 0;
      gw = new EnsureTargetGateway({
        relay: stubRelay,
        pairing: stubPairing,
        token: 'not-used-without-start',
        stateDir: dir,
        sessionChannelResolver: () => {
          resolverCalls += 1;
          return Promise.resolve({
            threads: {
              create: () =>
                Promise.resolve({
                  id: `thread-in-${channelId}`,
                  members: { add: () => Promise.resolve(undefined) },
                }),
            },
          });
        },
      });
      const route: SessionRoute = { discordUserId: USER, sessionId: 's1' };

      expect(await gw.drive(route)).toEqual({ kind: 'thread', threadId: 'thread-in-channel-one' });
      expect(resolverCalls).toBe(1);

      // The user moves their channel mid-session.
      channelId = 'channel-two';
      expect(await gw.drive(route)).toEqual({ kind: 'thread', threadId: 'thread-in-channel-one' });
      // Never re-resolved: the registry entry short-circuits, which is the whole mechanism.
      expect(resolverCalls).toBe(1);

      // A NEW session follows the change.
      const next = await gw.drive({ discordUserId: USER, sessionId: 's2' });
      expect(next).toEqual({ kind: 'thread', threadId: 'thread-in-channel-two' });
      expect(resolverCalls).toBe(2);
    } finally {
      // ensureTarget persists write-behind; removing the dir under an in-flight temp+rename
      // fails with ENOTEMPTY, so the teardown drains first.
      await gw?.drain();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('promptThreadTarget', () => {
  const THREADED = (sessionId: string): DeliveryTarget | undefined =>
    sessionId === 's1' ? { kind: 'thread', threadId: 't1' } : undefined;

  const question = envelope('question.request', {
    requestId: 'q1',
    sessionId: 's1',
    questions: [{ question: 'Which color?', header: 'Color', options: [], multiSelect: false }],
  });

  it('sends a question into the thread its session already lives in', () => {
    expect(promptThreadTarget(question, THREADED)).toBe('t1');
  });

  // A permission prompt interrupts the same conversation for the same reason, and shares the
  // whole code path — routing one and not the other would split the surface in half.
  it('sends a permission prompt to the same place', () => {
    const permission = envelope('permission.request', {
      requestId: 'p1',
      sessionId: 's1',
      tool: 'Bash',
      summary: 'run tests',
    });
    expect(promptThreadTarget(permission, THREADED)).toBe('t1');
  });

  it('falls back to the DM for a session with no thread of its own', () => {
    // An interactive session never opens one, so this is the common case, not an edge.
    expect(promptThreadTarget(question, () => undefined)).toBeUndefined();
  });

  it('honours a route that has already been pinned to the DM', () => {
    expect(promptThreadTarget(question, () => ({ kind: 'dm' }))).toBeUndefined();
  });

  // The lookup must never be consulted for a frame that is not a prompt: session output has its
  // own threaded path, and answering a thread id here would route it twice.
  it('does not route a non-prompt envelope, and does not even look one up', () => {
    let looked = 0;
    const counted = (sessionId: string): DeliveryTarget | undefined => {
      looked += 1;
      return THREADED(sessionId);
    };
    const status = envelope('session.status', { sessionId: 's1', state: 'waiting_input' });
    expect(promptThreadTarget(status, counted)).toBeUndefined();
    expect(looked).toBe(0);
  });
});

describe('missingThreadPermissionLabels', () => {
  const ALL = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.CreatePrivateThreads,
    PermissionFlagsBits.SendMessagesInThreads,
    PermissionFlagsBits.ManageThreads,
    PermissionFlagsBits.AddReactions,
  ];

  it('reports nothing missing when every thread permission is granted', () => {
    expect(missingThreadPermissionLabels(new PermissionsBitField(ALL))).toEqual([]);
  });

  // The non-obvious one, and the reason the preflight exists: session threads are created with
  // `invitable: false`, so admitting the user needs Manage Threads. Without it the create succeeds
  // and the add throws, and delivery lands on DMs with only a log line to show for it.
  it('names Manage Threads when only that one is missing', () => {
    const granted = ALL.filter((flag) => flag !== PermissionFlagsBits.ManageThreads);
    expect(missingThreadPermissionLabels(new PermissionsBitField(granted))).toEqual([
      'Manage Threads',
    ]);
  });

  // A relayed message's receipt is a reaction, so without this grant the relay works and simply
  // looks ignored — the quietest failure on the surface, and the one worth naming out loud.
  it('names Add Reactions when only that one is missing', () => {
    const granted = ALL.filter((flag) => flag !== PermissionFlagsBits.AddReactions);
    expect(missingThreadPermissionLabels(new PermissionsBitField(granted))).toEqual([
      'Add Reactions',
    ]);
  });

  it('reports them in fix order when several are missing', () => {
    expect(missingThreadPermissionLabels(new PermissionsBitField([]))).toEqual([
      'View Channel',
      'Create Private Threads',
      'Send Messages in Threads',
      'Manage Threads',
      'Add Reactions',
    ]);
  });

  // No computed permission set at all is unknown, not granted — reporting "nothing missing" there
  // would pin a channel on the strength of an absence.
  it('treats an absent permission set as everything missing', () => {
    expect(missingThreadPermissionLabels(null)).toHaveLength(ALL.length);
  });
});

// ---------------------------------------------------------------------------
// Card ownership: seeing a card is not the same as being able to answer it
// ---------------------------------------------------------------------------

/** A relay fake that records WHO each frame was addressed to — the whole point of the ownership
 *  guard is that a stranger's tap must not reach the stranger's own daemon. */
function addressedFakeRelay() {
  const sent: { userId: string; draft: EnvelopeDraft }[] = [];
  const relay: RelaySender = {
    sendToUser(userId, build) {
      sent.push({ userId, draft: build(`daemon-for-${userId}`) });
      return { ok: true, id: `env-${sent.length}` };
    },
    isOnline: () => true,
  };
  return { relay, sent };
}

/** A sendable channel whose messages carry the ids `deliver` records a card by. */
class FakeCardSink {
  readonly sends: unknown[] = [];
  send(payload: unknown): Promise<{ channelId: string; id: string }> {
    this.sends.push(payload);
    return Promise.resolve({ channelId: 'c1', id: `m${this.sends.length}` });
  }
}

/** Where a tap happened, which is the second thing the ownership guard consults: a guild channel
 *  the thread registry can name, or a DM (`guildId: null`). The default is a guild channel nothing
 *  knows about — the one case that has to stay allow-and-log. */
interface FakeLocation {
  guildId: string | null;
  channelId: string | null;
}
const UNKNOWN_CHANNEL: FakeLocation = { guildId: 'g1', channelId: 'c-unknown' };

/** Everything one component interaction does, recorded. Covers the three shapes the handlers take
 *  (button, select, modal submit) because the ownership guard is identical across them. */
class FakeInteraction {
  readonly replies: { content?: string }[] = [];
  readonly updates: unknown[] = [];
  readonly followUps: unknown[] = [];
  readonly fields: { getTextInputValue: () => string };
  readonly guildId: string | null;
  readonly channelId: string | null;
  deferrals = 0;
  modals = 0;
  constructor(
    readonly user: { id: string },
    readonly customId: string,
    readonly values: string[] = [],
    text = '',
    location: FakeLocation = UNKNOWN_CHANNEL,
  ) {
    this.fields = { getTextInputValue: () => text };
    this.guildId = location.guildId;
    this.channelId = location.channelId;
  }
  reply(payload: { content?: string }): Promise<void> {
    this.replies.push(payload);
    return Promise.resolve();
  }
  update(payload: unknown): Promise<void> {
    this.updates.push(payload);
    return Promise.resolve();
  }
  followUp(payload: unknown): Promise<void> {
    this.followUps.push(payload);
    return Promise.resolve();
  }
  deferUpdate(): Promise<void> {
    this.deferrals += 1;
    return Promise.resolve();
  }
  showModal(): Promise<void> {
    this.modals += 1;
    return Promise.resolve();
  }
}

/** The gateway with its card sink faked, so a real permission/question card can be DELIVERED (which
 *  is what records its owner) and then tapped through the real interaction routing. */
class CardAuthGateway extends DiscordJsGateway {
  readonly sink = new FakeCardSink();
  protected override cardSink(): Promise<SendableChannels> {
    return Promise.resolve(this.sink as unknown as SendableChannels);
  }
  /** An executed Stop nudges the session card through the delivery path; keep that off a real
   *  Discord connection without letting it change what the tap itself did. */
  protected override sinkFor(): Promise<SendableChannels | undefined> {
    return Promise.resolve(this.sink as unknown as SendableChannels);
  }
  /** What `start()` does with the persisted thread map, without logging in — the half of a
   *  restart that SURVIVES while the in-memory card registries do not. */
  loadThreads(): Promise<void> {
    return this.threadReg.load();
  }
  driveButton(interaction: FakeInteraction): Promise<void> {
    return this.onButton(interaction as unknown as ButtonInteraction);
  }
  driveSelect(interaction: FakeInteraction): Promise<void> {
    return this.onQuestionSelect(interaction as unknown as StringSelectMenuInteraction);
  }
  driveModal(interaction: FakeInteraction): Promise<void> {
    return this.onQuestionModal(interaction as unknown as ModalSubmitInteraction);
  }
  /** Still live, still the same owner — what "untouched" means from this side. */
  permissionOwner(requestId: string): string | undefined {
    return this.permissionCards.ownerOf(requestId);
  }
  questionOwner(requestId: string): string | undefined {
    return this.questionCards.ownerOf(requestId);
  }
}

const OWNER = 'owner-1';
const STRANGER = 'stranger-2';

const permissionEnvelope = envelope('permission.request', {
  requestId: 'p1',
  sessionId: 's1',
  tool: 'Bash',
  summary: 'run the tests',
});

const questionEnvelope = envelope('question.request', {
  requestId: 'q1',
  sessionId: 's1',
  questions: [
    {
      question: 'Which color?',
      header: 'Color',
      options: [{ label: 'red' }, { label: 'blue' }],
      multiSelect: false,
    },
  ],
});

describe('DiscordJsGateway — only the card owner can answer it', () => {
  /** The real buttons off the real card, so a test taps exactly what a reader taps. */
  const row = permissionButtons({ requestId: 'p1' })[0] ?? [];
  const approveId = row[0]?.customId ?? '';
  /** The first tap of the destructive session-scope Deny: it only SWAPS the row, but that swap is
   *  still an edit of the owner's message. */
  const denySessionId = row[2]?.customId ?? '';

  /** State dirs for the restart cases below, which need a thread map that outlives one gateway. */
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function delivered(kind: 'permission' | 'question') {
    const { relay, sent } = addressedFakeRelay();
    const gw = new CardAuthGateway({ relay, pairing: stubPairing });
    await gw.deliver(OWNER, kind === 'permission' ? permissionEnvelope : questionEnvelope);
    return { gw, sent };
  }

  it("refuses a stranger's Approve: no frame, no edit, card still the owner's", async () => {
    const { gw, sent } = await delivered('permission');
    const tap = new FakeInteraction({ id: STRANGER }, approveId);

    await gw.driveButton(tap);

    expect(tap.replies[0]?.content).toBe("This card isn't yours.");
    expect(tap.updates).toEqual([]); // the owner's buttons were not stripped
    expect(sent).toEqual([]); // nothing reached the stranger's daemon
    expect(gw.permissionOwner('p1')).toBe(OWNER); // still live, still theirs
  });

  it("refuses a stranger's FIRST tap of a two-tap Deny, before the row is swapped", async () => {
    const { gw, sent } = await delivered('permission');
    const tap = new FakeInteraction({ id: STRANGER }, denySessionId);

    await gw.driveButton(tap);

    expect(tap.replies[0]?.content).toBe("This card isn't yours.");
    expect(tap.updates).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('lets the owner approve: the frame goes to THEIR daemon and the buttons are stripped', async () => {
    const { gw, sent } = await delivered('permission');
    const tap = new FakeInteraction({ id: OWNER }, approveId);

    await gw.driveButton(tap);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.userId).toBe(OWNER);
    expect(sent[0]?.draft.type).toBe('permission.response');
    expect(tap.updates).toEqual([{ components: [] }]);
  });

  it("refuses a stranger's select without touching the owner's accumulated answers", async () => {
    const { gw, sent } = await delivered('question');
    const selectId = encodeQuestionSelect('q1', 0);

    // The stranger picks 'blue' (option index 1) — refused, and NOT recorded.
    const strangerTap = new FakeInteraction({ id: STRANGER }, selectId, ['1']);
    await gw.driveSelect(strangerTap);
    expect(strangerTap.replies[0]?.content).toBe("This card isn't yours.");
    expect(sent).toEqual([]);
    expect(gw.questionOwner('q1')).toBe(OWNER);

    // The owner then answers 'red' (index 0), completing the card: their own answer is what gets
    // relayed, which is how we know the stranger's pick never entered the shared collector.
    const ownerTap = new FakeInteraction({ id: OWNER }, selectId, ['0']);
    await gw.driveSelect(ownerTap);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.userId).toBe(OWNER);
    expect(sent[0]?.draft.payload).toMatchObject({
      requestId: 'q1',
      answers: [{ question: 'Which color?', selected: ['red'] }],
    });
  });

  it("refuses a stranger's Other-modal submit", async () => {
    const { gw, sent } = await delivered('question');
    const submit = new FakeInteraction(
      { id: STRANGER },
      encodeQuestionModal('q1', 0),
      [],
      'something else',
    );

    await gw.driveModal(submit);

    expect(submit.replies[0]?.content).toBe("This card isn't yours.");
    expect(sent).toEqual([]);
    expect(gw.questionOwner('q1')).toBe(OWNER);
  });

  // A card this process has no record of (evicted at the FIFO bound, or sent before a restart),
  // tapped somewhere nothing can attribute either, has no owner to compare against. Refusing there
  // would make live cards unanswerable by the person they were sent to — the failure the guard
  // exists to prevent — so an unattributable tap stays allowed.
  it('does not refuse a tap on a card it has no record of', async () => {
    const { relay, sent } = addressedFakeRelay();
    const gw = new CardAuthGateway({ relay, pairing: stubPairing });

    const tap = new FakeInteraction({ id: OWNER }, approveId);
    await gw.driveButton(tap);

    expect(tap.replies.map((r) => r.content)).not.toContain("This card isn't yours.");
    expect(sent).toHaveLength(1);
  });

  // The in-memory card registries do not survive a restart, and the cards in the thread do. Before
  // the thread registry was consulted, that meant every outstanding card in a shared thread went
  // back to being answerable by any member of it the moment the bot came back.
  describe('after a restart has forgotten who each card belongs to', () => {
    /** The persisted state a restart finds: the session thread t1 is the OWNER's. Written through
     *  the real registry, which is what `ensureTarget` writes to before the restart. */
    async function restartedWithOwnersThread() {
      const dir = await mkdtemp(join(tmpdir(), 'card-auth-'));
      dirs.push(dir);
      const persisted = new PersistentThreadRegistry(dir);
      await persisted.load();
      await persisted.record(OWNER, 's1', { kind: 'thread', threadId: 't1' });

      const { relay, sent } = addressedFakeRelay();
      const gw = new CardAuthGateway({ relay, pairing: stubPairing, stateDir: dir });
      await gw.loadThreads();
      // The card itself is gone from memory — that is what "restart" means here.
      expect(gw.permissionOwner('p1')).toBeUndefined();
      return { gw, sent };
    }

    const IN_THREAD = { guildId: 'g1', channelId: 't1' };

    it('still refuses a stranger in the session thread', async () => {
      const { gw, sent } = await restartedWithOwnersThread();
      const tap = new FakeInteraction({ id: STRANGER }, approveId, [], '', IN_THREAD);

      await gw.driveButton(tap);

      expect(tap.replies[0]?.content).toBe("This card isn't yours.");
      expect(tap.updates).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('still lets the thread owner answer', async () => {
      const { gw, sent } = await restartedWithOwnersThread();
      const tap = new FakeInteraction({ id: OWNER }, approveId, [], '', IN_THREAD);

      await gw.driveButton(tap);

      expect(tap.replies.map((r) => r.content)).not.toContain("This card isn't yours.");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.userId).toBe(OWNER);
    });

    it('lets whoever tapped in a DM answer — a DM card is theirs by construction', async () => {
      const { gw, sent } = await restartedWithOwnersThread();
      const tap = new FakeInteraction({ id: STRANGER }, approveId, [], '', {
        guildId: null,
        channelId: 'dm-2',
      });

      await gw.driveButton(tap);

      expect(tap.replies.map((r) => r.content)).not.toContain("This card isn't yours.");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.userId).toBe(STRANGER);
    });
  });

  // Stop is the loudest control on the shared surface: it ships on the session card, which lives
  // in the session's own thread. Guarded only on approve/deny, a thread member could arm it,
  // confirm it, strip the owner's controls with the `update` each phase performs, and send the
  // stop to their own daemon.
  describe('the session card is as guarded as the permission card', () => {
    const stopArmed = sessionCardButtons({ sessionId: 's1', stoppable: true })[0]?.[0]?.customId;
    const stopConfirm = encodeButton({
      action: 'stop',
      phase: 'confirm',
      scope: 'na',
      ts: 0,
      id: 's1',
    });
    const IN_THREAD = { guildId: 'g1', channelId: 't1' };

    async function ownersSessionThread() {
      const dir = await mkdtemp(join(tmpdir(), 'card-auth-stop-'));
      dirs.push(dir);
      const persisted = new PersistentThreadRegistry(dir);
      await persisted.load();
      await persisted.record(OWNER, 's1', { kind: 'thread', threadId: 't1' });

      const { relay, sent } = addressedFakeRelay();
      const gw = new CardAuthGateway({
        relay,
        pairing: stubPairing,
        stateDir: dir,
        // `resolveTap` ages a Confirm against its arm timestamp; a fixed clock keeps the second
        // tap inside the window without the test depending on wall time.
        clock: () => 0,
      });
      await gw.loadThreads();
      return { gw, sent };
    }

    it("refuses a stranger's FIRST Stop tap, leaving the owner's controls on the card", async () => {
      const { gw, sent } = await ownersSessionThread();
      const tap = new FakeInteraction({ id: STRANGER }, stopArmed ?? '', [], '', IN_THREAD);

      await gw.driveButton(tap);

      expect(tap.replies[0]?.content).toBe("This card isn't yours.");
      // No Confirm/Cancel swapped in: the owner's card still reads "Stop session".
      expect(tap.updates).toEqual([]);
      expect(sent).toEqual([]);
    });

    it("refuses a stranger's CONFIRMED Stop: no frame, no card edit", async () => {
      const { gw, sent } = await ownersSessionThread();
      const tap = new FakeInteraction({ id: STRANGER }, stopConfirm, [], '', IN_THREAD);

      await gw.driveButton(tap);

      expect(tap.replies[0]?.content).toBe("This card isn't yours.");
      expect(tap.updates).toEqual([]);
      expect(sent).toEqual([]);
    });

    it("refuses a stranger's Paste-code tap on the owner's re-auth card, showing no modal", async () => {
      // The re-auth card is the one card with no registry behind it; where it sits (the owner's
      // thread) is what names its owner, and a stranger must not be handed the login modal.
      const { gw, sent } = await ownersSessionThread();
      const tap = new FakeInteraction(
        { id: STRANGER },
        encodeReauthPasteButton('rq1'),
        [],
        '',
        IN_THREAD,
      );

      await gw.driveButton(tap);

      expect(tap.replies[0]?.content).toBe("This card isn't yours.");
      expect(tap.modals).toBe(0);
      expect(sent).toEqual([]);
    });

    it('shows the thread owner the Paste-code modal', async () => {
      const { gw } = await ownersSessionThread();
      const tap = new FakeInteraction(
        { id: OWNER },
        encodeReauthPasteButton('rq1'),
        [],
        '',
        IN_THREAD,
      );

      await gw.driveButton(tap);

      expect(tap.modals).toBe(1);
      expect(tap.replies).toEqual([]);
    });

    it('lets the session thread owner arm and confirm their own Stop', async () => {
      const { gw, sent } = await ownersSessionThread();

      const arm = new FakeInteraction({ id: OWNER }, stopArmed ?? '', [], '', IN_THREAD);
      await gw.driveButton(arm);
      expect(arm.updates).toHaveLength(1); // the Confirm/Cancel pair swapped in

      const confirm = new FakeInteraction({ id: OWNER }, stopConfirm, [], '', IN_THREAD);
      await gw.driveButton(confirm);

      expect(sent).toHaveLength(1);
      expect(sent[0]?.userId).toBe(OWNER);
      expect(sent[0]?.draft.type).toBe('session.stop');
    });
  });
});

describe('DiscordJsGateway — a prompt card always reaches the user somehow', () => {
  it('delivers an over-long permission summary as a clamped card rather than nothing', async () => {
    const { relay } = addressedFakeRelay();
    const gw = new CardAuthGateway({ relay, pairing: stubPairing });

    await expect(
      gw.deliver(
        OWNER,
        envelope('permission.request', {
          requestId: 'p-big',
          sessionId: 's1',
          tool: 'Bash',
          summary: 'y'.repeat(5_000),
        }),
      ),
    ).resolves.toBeUndefined();

    // Something was actually sent, with the card and its buttons on it.
    expect(gw.sink.sends).toHaveLength(1);
    const payload = gw.sink.sends[0] as { embeds?: unknown[]; components?: unknown[] };
    expect(payload.embeds).toHaveLength(1);
    expect(payload.components?.length).toBeGreaterThan(0);
    // And the card is answerable: its owner was recorded, so a later tap resolves.
    expect(gw.permissionOwner('p-big')).toBe(OWNER);
  });

  it('falls back to a plain-text notice when the card cannot be delivered at all', async () => {
    const { relay } = addressedFakeRelay();
    /** A gateway whose card sink always fails — standing in for any render or send failure. */
    class BrokenSinkGateway extends CardAuthGateway {
      readonly notices: string[] = [];
      protected override cardSink(): Promise<SendableChannels> {
        return Promise.reject(new Error('channel is on fire'));
      }
      protected override notifyUndeliverableCard(
        discordUserId: string,
        env: Envelope,
      ): Promise<void> {
        this.notices.push(`${discordUserId}:${env.type}`);
        return Promise.resolve();
      }
    }
    const gw = new BrokenSinkGateway({ relay, pairing: stubPairing });

    await expect(gw.deliver(OWNER, permissionEnvelope)).resolves.toBeUndefined();

    // The user is told a session is waiting on them; silence would read as the daemon being dead.
    expect(gw.notices).toEqual([`${OWNER}:permission.request`]);
  });
});

// ---------------------------------------------------------------------------
// A thread never falls through to an older session
// ---------------------------------------------------------------------------

describe('DiscordJsGateway — a demoted session keeps its thread', () => {
  /** The clock every gateway in this suite reads, so a test can step past the probe backoff
   *  instead of waiting it out. */
  let now = 1_000_000;

  /** A gateway whose thread channel can be made unsendable mid-session — what a transient
   *  permission loss looks like to `sinkFor`, exercised through the real demotion path rather than
   *  a seeded registry entry. `fetchChannelById` (not `fetchThreadChannel`) is the seam, so the
   *  real "is this sendable?" step — including what it does with a REJECTED fetch — is under test
   *  rather than stubbed out. */
  class DemotableGateway extends DiscordJsGateway {
    sendable = true;
    /** Make the fetch REJECT rather than answer "not sendable" — a deleted thread, which
     *  discord.js reports by throwing and not by returning null. */
    rejectFetch = false;
    fetches = 0;
    readonly thread = new FakeSink();
    readonly dm = new FakeSink();
    protected override fetchChannelById(): Promise<Channel | null> {
      this.fetches += 1;
      if (this.rejectFetch) return Promise.reject(new Error('Unknown Channel'));
      return Promise.resolve({
        isSendable: () => this.sendable,
        send: (payload: unknown) => this.thread.send(payload),
      } as unknown as Channel);
    }
    protected override fetchDmChannel(): Promise<SendableChannels> {
      return Promise.resolve(this.dm as unknown as SendableChannels);
    }
    protected override reactInThread(): Promise<void> {
      return Promise.resolve();
    }
    protected override sendInThread(): Promise<void> {
      return Promise.resolve();
    }
    driveThreadMessage(message: {
      author: { id: string; bot: boolean };
      channelId: string;
      channel: { isThread(): boolean };
      content: string;
      id: string;
    }): Promise<void> {
      return this.onThreadMessage(message);
    }
  }

  /** s1 runs and ends in thread t1; s2 is its resume, bound to the SAME thread — the ordinary
   *  shape of a thread that has outlived one session. */
  async function twoSessionsInOneThread() {
    now = 1_000_000;
    const { relay, sent } = addressedFakeRelay();
    const parent = fakeThreadParent();
    const gw = new DemotableGateway({
      relay,
      pairing: stubPairing,
      clock: () => now,
      sessionChannelResolver: () => Promise.resolve(parent),
    });
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'running' }));
    await gw.deliver('u1', envelope('session.status', { sessionId: 's1', state: 'done' }));
    await gw.deliver(
      'u1',
      envelope('session.status', {
        sessionId: 's2',
        state: 'running',
        spawnRequestId: 'r1',
        resumedFrom: 's1',
      }),
    );
    return { gw, sent };
  }

  const TYPED = {
    author: { id: 'u1', bot: false },
    channelId: 't1',
    channel: { isThread: () => true },
    content: 'keep going',
    id: 'm9',
  };

  it('steers a typed reply to the NEWEST session even after it is demoted to DM delivery', async () => {
    const { gw, sent } = await twoSessionsInOneThread();

    // The thread stops being sendable: the next frame for s2 demotes it to DM delivery.
    gw.sendable = false;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'waiting_input' }));
    expect(gw.dm.sends.length).toBeGreaterThan(0); // the demotion really happened

    await gw.driveThreadMessage(TYPED);

    // s1 has ENDED, so steering it would not merely reach the wrong session — it would RESUME it.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.draft.type).toBe('prompt.inject');
    expect(sent[0]?.draft.payload).toMatchObject({ sessionId: 's2', text: 'keep going' });
  });

  it('returns to the thread once it is sendable again', async () => {
    const { gw } = await twoSessionsInOneThread();
    gw.sendable = false;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'waiting_input' }));
    const dmSends = gw.dm.sends.length;
    const threadSends = gw.thread.sends.length;

    gw.sendable = true;
    // Past the probe backoff: a thread that just failed is taken at its word for a window, so the
    // re-attach happens on the first frame that is allowed to ask again.
    now += 60_001;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'orphaned' }));

    expect(gw.thread.sends.length).toBeGreaterThan(threadSends); // back in the thread
    expect(gw.dm.sends.length).toBe(dmSends); // and not also in the DM
  });

  it('delivers to the DM when the thread fetch REJECTS, instead of dropping the frame', async () => {
    const { gw } = await twoSessionsInOneThread();
    const threadSends = gw.thread.sends.length;

    // A deleted thread: discord.js has no null path for it, `channels.fetch` simply throws. That
    // throw used to escape the delivery sink and the frame was logged and lost.
    gw.rejectFetch = true;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'waiting_input' }));

    expect(gw.dm.sends.length).toBeGreaterThan(0);
    expect(gw.thread.sends.length).toBe(threadSends);
  });

  it('does not re-fetch a failing thread on every frame', async () => {
    const { gw } = await twoSessionsInOneThread();
    gw.rejectFetch = true;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'waiting_input' }));
    const afterDemotion = gw.fetches;

    // Three more frames inside the backoff window: each still lands in the DM, none costs a fetch.
    const dmSends = gw.dm.sends.length;
    for (const state of ['running', 'waiting_input', 'running'] as const) {
      await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state }));
    }
    expect(gw.fetches).toBe(afterDemotion);
    expect(gw.dm.sends.length).toBeGreaterThan(dmSends);
  });

  it('routes a prompt card the same way the session frames go', async () => {
    const { gw } = await twoSessionsInOneThread();
    // Demote s2, then let the thread recover WITHOUT another session.status to re-record it: the
    // registry still says `dm`, and the thread's own state line still says the card is here.
    gw.sendable = false;
    await gw.deliver('u1', envelope('session.status', { sessionId: 's2', state: 'waiting_input' }));
    gw.sendable = true;
    now += 60_001;

    const threadSends = gw.thread.sends.length;
    const dmSends = gw.dm.sends.length;
    await gw.deliver(
      'u1',
      envelope('permission.request', {
        requestId: 'p9',
        sessionId: 's2',
        tool: 'Bash',
        summary: 'run the tests',
      }),
    );

    expect(gw.thread.sends.length).toBeGreaterThan(threadSends);
    expect(gw.dm.sends.length).toBe(dmSends);
  });
});

// ---------------------------------------------------------------------------
// Copy that matches where the card lands, and whether replies are read at all
// ---------------------------------------------------------------------------

describe('session copy agrees with where prompts go and whether replies are read', () => {
  it('points at the card where the card actually is — the thread, not the DMs', () => {
    // A prompt for a session that has a thread is routed INTO that thread, and stream mode is
    // chosen only for a session that HAS one — so the line and the card share a surface.
    const permission = envelope('permission.request', {
      requestId: 'p1',
      sessionId: 's1',
      tool: 'Bash',
      summary: 'run tests',
    });
    expect(promptThreadTarget(permission, () => ({ kind: 'thread', threadId: 't1' }))).toBe('t1');

    const plan = new SessionPlanner().onStatus(
      { discordUserId: 'u1', sessionId: 's1' },
      { sessionId: 's1', state: 'waiting_permission' },
      0,
      'stream',
    );
    const line = plan.ops.find((op) => op.kind === 'sendMessage' && op.content !== undefined);
    const content = line?.kind === 'sendMessage' ? (line.content ?? '') : '';
    expect(content).toContain('card');
    expect(content).not.toMatch(/DM/i);
  });

  // The planner's flag and the privileged intent are two faces of one deployment fact; deriving
  // both from `threadingConfigured` is what keeps them from drifting.
  it('reads replies exactly when the deployment asks for the MessageContent intent', () => {
    const threaded = { sessionChannelId: '123' };
    const dmOnly = {};
    expect(threadingConfigured(threaded)).toBe(true);
    expect(gatewayIntents(threadingConfigured(threaded))).toContain(
      GatewayIntentBits.MessageContent,
    );
    expect(threadingConfigured(dmOnly)).toBe(false);
    expect(gatewayIntents(threadingConfigured(dmOnly))).not.toContain(
      GatewayIntentBits.MessageContent,
    );
  });
});

// `/quiet` through the real command path, and the planner fed the daemon's quiet flag. The reply
// strings and the old-daemon gate are proven in commands.test.ts and the planner's quiet path in
// sessionPlanner.test.ts; what only the gateway holds is the round trip (defer, send, match the
// daemon's answer back by requestId) and reading the cached snapshot per session frame.
describe('DiscordJsGateway — /quiet', () => {
  const USER = '111111111111111111';

  class QuietGateway extends TestGateway {
    slash(interaction: ChatInputCommandInteraction): Promise<void> {
      return this.onSlashCommand(interaction);
    }
  }

  /** A relay whose sends are recorded and, for settings.quiet.set, answered by `answer` the way the
   *  daemon would: a result frame delivered back through the gateway. */
  function quietRelay(answer?: (draft: EnvelopeDraft) => Envelope | undefined) {
    const sent: EnvelopeDraft[] = [];
    let gw: QuietGateway | undefined;
    const relay = {
      sendToUser: (_user: string, build: (daemonId: string) => EnvelopeDraft) => {
        const draft = build('d1');
        sent.push(draft);
        const reply = answer?.(draft);
        // Delivered on a later turn, like a frame arriving over the relay socket.
        if (reply !== undefined) setTimeout(() => void gw?.deliver(USER, reply), 0);
        return { ok: true, id: 'sent-1' };
      },
      isOnline: () => true,
    } as unknown as RelaySender;
    return {
      sent,
      make(): QuietGateway {
        gw = new QuietGateway({ relay, pairing: stubPairing });
        return gw;
      },
    };
  }

  const snapshot = (quiet?: boolean) =>
    envelope('settings.snapshot', {
      startedAtMs: 1,
      settings: [
        { name: 'discord quiet', value: quiet === false ? 'off' : 'on', source: 'default' },
      ],
      ...(quiet !== undefined ? { quiet } : {}),
    });

  function interaction(action: string) {
    const events: string[] = [];
    const fake = {
      commandName: 'quiet',
      user: { id: USER },
      deferred: false,
      options: { getString: () => action },
      deferReply: () => {
        events.push('defer');
        fake.deferred = true;
        return Promise.resolve(undefined);
      },
      editReply: (payload: { content?: string }) => {
        events.push(`edit:${payload.content ?? ''}`);
        return Promise.resolve(undefined);
      },
      reply: (payload: { content?: string }) => {
        events.push(`reply:${payload.content ?? ''}`);
        return Promise.resolve(undefined);
      },
    };
    return { fake: fake as unknown as ChatInputCommandInteraction, events };
  }

  it('registers /quiet with a required on/off/show action, in guilds and DMs', () => {
    const definition = commandDefinitions().find((c) => c.name === 'quiet');
    expect(definition?.contexts).toContain(InteractionContextType.BotDM);
    expect(definition?.contexts).toContain(InteractionContextType.Guild);
    const option = definition?.options?.[0] as
      { name: string; required?: boolean; choices?: { value: string }[] } | undefined;
    expect(option?.name).toBe('action');
    expect(option?.required).toBe(true);
    expect(option?.choices?.map((c) => c.value)).toEqual(['on', 'off', 'show']);
  });

  it('defers, asks the daemon, and edits in its answer', async () => {
    const r = quietRelay((draft) =>
      draft.type === 'settings.quiet.set'
        ? envelope('settings.quiet.result', {
            requestId: draft.payload.requestId,
            ok: true,
            quiet: draft.payload.quiet,
            message: 'Quiet mode is now off.',
          })
        : undefined,
    );
    const gw = r.make();
    await gw.deliver(USER, snapshot(true));
    const { fake, events } = interaction('off');
    await gw.slash(fake);

    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ type: 'settings.quiet.set', payload: { quiet: false } });
    expect(events[0]).toBe('defer');
    expect(events[1]).toMatch(/^edit:Quiet mode is now off\. Discord gets every card/);
    expect(events).toHaveLength(2);
  });

  it('answers a daemon from before quiet mode without sending it anything', async () => {
    const r = quietRelay();
    const gw = r.make();
    await gw.deliver(USER, snapshot(undefined));
    const { fake, events } = interaction('on');
    await gw.slash(fake);

    expect(r.sent).toEqual([]);
    expect(events).toEqual([
      'defer',
      expect.stringMatching(/^edit:Error: .*too old for quiet mode/),
    ]);
  });

  it('refuses a change while too many are waiting, without sending it', async () => {
    // A relay that never answers: every wait stays open, as for daemons gone quiet after the send.
    const r = quietRelay();
    const gw = r.make();
    await gw.deliver(USER, snapshot(true));
    for (let i = 0; i < 16; i += 1) void gw.slash(interaction('off').fake);
    await vi.waitFor(() => expect(r.sent).toHaveLength(16));

    const { fake, events } = interaction('off');
    await gw.slash(fake);
    // The daemon was never asked, so the reply telling the user to retry is the truth.
    expect(r.sent).toHaveLength(16);
    expect(events).toEqual(['defer', expect.stringMatching(/^edit:Error: Too many requests/)]);
  });

  it('answers `show` straight from the cached snapshot', async () => {
    const r = quietRelay();
    const gw = r.make();
    await gw.deliver(USER, snapshot(false));
    const { fake, events } = interaction('show');
    await gw.slash(fake);

    expect(r.sent).toEqual([]);
    expect(events).toEqual([expect.stringMatching(/^reply:Quiet mode is off/)]);
  });

  it('drops a result nobody is waiting for instead of DMing it', async () => {
    const gw = quietRelay().make();
    const sink = new FakeSink();
    gw.testSink = sink;
    await gw.deliver(
      USER,
      envelope('settings.quiet.result', {
        requestId: 'stale',
        ok: true,
        quiet: true,
        message: 'x',
      }),
    );
    expect(sink.sends).toEqual([]);
  });

  it('feeds the cached quiet flag to the planner: a quiet session posts only its reply', async () => {
    const gw = quietRelay().make();
    const sink = new FakeSink();
    gw.testSink = sink;
    await gw.deliver(USER, snapshot(true));
    const route = { sessionId: 's-quiet' };
    await gw.deliver(USER, envelope('session.status', { ...route, state: 'running' }));
    await gw.deliver(
      USER,
      envelope('session.output', {
        ...route,
        seq: 0,
        kind: 'summary',
        text: 'Session complete: done',
        truncated: false,
      }),
    );
    await gw.deliver(USER, envelope('session.status', { ...route, state: 'done' }));

    // No live card and no summary embed: one line, the final reply, led by its session's id.
    expect(sink.sends).toEqual([{ content: '`s-quiet` 📝 Session complete: done' }]);
  });

  it('keeps the old surface for a daemon that reports quiet mode off', async () => {
    const gw = quietRelay().make();
    const sink = new FakeSink();
    gw.testSink = sink;
    await gw.deliver(USER, snapshot(false));
    await gw.deliver(USER, envelope('session.status', { sessionId: 's-loud', state: 'running' }));
    // The live card is posted, as before quiet mode existed.
    expect(sink.sends).toHaveLength(1);
  });

  it('plans a frame under the quiet mode it was sent with, not the newer snapshot', async () => {
    // A reconnect writes the current snapshot (quiet off) ahead of rows queued while quiet was on.
    const gw = quietRelay().make();
    const sink = new FakeSink();
    gw.testSink = sink;
    await gw.deliver(USER, snapshot(false));
    const route = { sessionId: 's-replay' };
    const reply = 'x'.repeat(2_500);
    await gw.deliver(USER, envelope('session.status', { ...route, state: 'running', quiet: true }));
    await gw.deliver(
      USER,
      envelope('session.output', {
        ...route,
        seq: 0,
        kind: 'summary',
        text: reply,
        truncated: false,
        quiet: true,
      }),
    );

    // No live card, and the reply arrives whole across messages instead of clamped to one.
    const posted = (sink.sends as Array<{ content?: string }>).map((s) => s.content ?? '');
    expect(posted.length).toBeGreaterThan(1);
    expect(posted.join('').split('x').length - 1).toBe(reply.length);
  });

  it('posts the live card for a frame sent with quiet off, even after quiet came on', async () => {
    const gw = quietRelay().make();
    const sink = new FakeSink();
    gw.testSink = sink;
    await gw.deliver(USER, snapshot(true));
    await gw.deliver(
      USER,
      envelope('session.status', { sessionId: 's-older', state: 'running', quiet: false }),
    );
    // The one send is the card itself: an embed, not a quiet text line.
    expect(sink.sends).toHaveLength(1);
    expect((sink.sends[0] as { content?: string }).content).toBeUndefined();
  });
});
