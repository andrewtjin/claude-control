import { describe, it, expect } from 'vitest';
import { decideAutoSwitch } from './autoswitch.js';
import { hasUsableHeadroom, MIN_USABLE_HEADROOM_PCT } from './availability.js';
import type { AccountUsageInput, LimitInput } from './types.js';

const NOW = Date.parse('2026-07-16T12:00:00.000Z');
const H = 60 * 60 * 1000;

function acct(
  id: string,
  overrides: Partial<AccountUsageInput> = {},
  limits: LimitInput[] = [],
): AccountUsageInput {
  return { accountId: id, label: id, active: false, quarantined: false, limits, ...overrides };
}

/** An active account past the default 94% trigger on its session limit. */
function lowActive(): AccountUsageInput {
  return acct('hot', { active: true }, [
    { kind: 'session', percent: 96, resetsAt: NOW + 2 * H },
    { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
  ]);
}

describe('decideAutoSwitch — trigger conditions', () => {
  it('does nothing when no account is active', () => {
    expect(decideAutoSwitch([acct('a'), acct('b')], NOW)).toBeNull();
  });

  it('does nothing while the active account is healthy', () => {
    const active = acct('a', { active: true }, [
      { kind: 'session', percent: 50, resetsAt: NOW + 2 * H },
    ]);
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)).toBeNull();
  });

  it('does nothing when the active account has no limit data (never act on ignorance)', () => {
    const active = acct('a', { active: true });
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)).toBeNull();
  });

  it('triggers when the session window is nearly exhausted', () => {
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    const decision = decideAutoSwitch([lowActive(), spare], NOW);
    expect(decision?.targetAccountId).toBe('b');
  });

  it('triggers when the WEEKLY cap is nearly exhausted even with a fresh session', () => {
    const active = acct('a', { active: true }, [
      { kind: 'session', percent: 5, resetsAt: NOW + 4 * H },
      { kind: 'weekly_all', percent: 95, resetsAt: NOW + 48 * H },
    ]);
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)?.targetAccountId).toBe('b');
  });

  it('holds below the 94% default trigger and fires exactly at it', () => {
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    const at = (percent: number) =>
      acct('a', { active: true }, [{ kind: 'session', percent, resetsAt: NOW + 2 * H }]);
    expect(decideAutoSwitch([at(93.9), spare], NOW)).toBeNull();
    expect(decideAutoSwitch([at(94), spare], NOW)?.targetAccountId).toBe('b');
  });

  it('ignores limits whose reset time is already past (stale window)', () => {
    // Session says 96% used but its window ended an hour ago — that percent is stale.
    const active = acct('a', { active: true }, [
      { kind: 'session', percent: 96, resetsAt: NOW - H },
      { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
    ]);
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)).toBeNull();
  });

  it('respects a custom trigger threshold', () => {
    const active = acct('a', { active: true }, [
      { kind: 'session', percent: 70, resetsAt: NOW + 2 * H },
    ]);
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)).toBeNull();
    expect(decideAutoSwitch([active, spare], NOW, { triggerPercent: 65 })?.targetAccountId).toBe(
      'b',
    );
  });
});

describe('decideAutoSwitch — candidate eligibility', () => {
  it('excludes quarantined accounts', () => {
    const spare = acct('b', { quarantined: true }, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), spare], NOW)).toBeNull();
  });

  it('excludes candidates with less than 25% of the 5h window left', () => {
    const spare = acct('b', {}, [
      { kind: 'session', percent: 80, resetsAt: NOW + 3 * H }, // only 20% left
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), spare], NOW)).toBeNull();
  });

  it('accepts a candidate at exactly the 25% headroom boundary', () => {
    const spare = acct('b', {}, [
      { kind: 'session', percent: 75, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), spare], NOW)?.targetAccountId).toBe('b');
  });

  it('treats a candidate with no open session window as having a full window', () => {
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([lowActive(), spare], NOW)?.targetAccountId).toBe('b');
  });

  it('never hops to an account that would itself immediately count as low', () => {
    const spare = acct('b', {}, [
      { kind: 'session', percent: 10, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 95, resetsAt: NOW + 24 * H }, // would re-trigger at once
    ]);
    expect(decideAutoSwitch([lowActive(), spare], NOW)).toBeNull();
  });

  it('excludes an account the operator took out of auto-switch, however good a target it is', () => {
    // The excluded account wins on every ranking key — soonest weekly reset, untouched
    // session window — so if the gate leaked it would be chosen here.
    const excluded = acct('b', { autoSwitchExcluded: true }, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 6 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), excluded], NOW)).toBeNull();
  });

  it('picks the next-best target instead of an excluded one with a sooner reset', () => {
    const excluded = acct('b', { autoSwitchExcluded: true }, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 6 * H },
    ]);
    const open = acct('c', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 30 * H }]);
    expect(decideAutoSwitch([lowActive(), excluded, open], NOW)?.targetAccountId).toBe('c');
  });

  it('still hops AWAY from an excluded account that is live — exclusion gates targets only', () => {
    const active = { ...lowActive(), autoSwitchExcluded: true };
    const spare = acct('b', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, spare], NOW)?.targetAccountId).toBe('b');
  });
});

describe('decideAutoSwitch — choosing among candidates', () => {
  it('picks the candidate whose weekly quota resets soonest', () => {
    const later = acct('later', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 72 * H }]);
    const sooner = acct('sooner', {}, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 12 * H },
    ]);
    const decision = decideAutoSwitch([lowActive(), later, sooner], NOW);
    expect(decision?.targetAccountId).toBe('sooner');
  });

  it('uses the soonest across weekly_all AND weekly_scoped', () => {
    const scopedSooner = acct('scoped', {}, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 72 * H },
      { kind: 'weekly_scoped', percent: 10, resetsAt: NOW + 6 * H },
    ]);
    const plain = acct('plain', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 12 * H }]);
    expect(decideAutoSwitch([lowActive(), scopedSooner, plain], NOW)?.targetAccountId).toBe(
      'scoped',
    );
  });

  it('excludes candidates with an unknown weekly reset — the choice is BY the weekly clock', () => {
    const unknown = acct('unknown', {}, [{ kind: 'weekly_all', percent: 10 }]);
    // Unknown-only: no switch at all rather than a hop the budget rule can't justify.
    expect(decideAutoSwitch([lowActive(), unknown], NOW)).toBeNull();
    const known = acct('known', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 72 * H }]);
    expect(decideAutoSwitch([lowActive(), unknown, known], NOW)?.targetAccountId).toBe('known');
  });

  it('weekly reset time outranks session headroom — a closer reset wins even with a busier 5h window', () => {
    const freshSessionLaterReset = acct('freshSession', {}, [
      { kind: 'session', percent: 0, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 72 * H },
    ]);
    const busySessionSoonerReset = acct('busySession', {}, [
      { kind: 'session', percent: 70, resetsAt: NOW + 3 * H }, // 30% left — eligible, but worse 5h
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 12 * H },
    ]);
    expect(
      decideAutoSwitch([lowActive(), freshSessionLaterReset, busySessionSoonerReset], NOW)
        ?.targetAccountId,
    ).toBe('busySession');
  });

  it('breaks a reset-time tie on remaining weekly budget, never on the 5h window', () => {
    // Session says pick 'lessWeeklyLeft' (fresher window); the weekly budget says otherwise.
    const lessWeeklyLeft = acct('lessWeeklyLeft', {}, [
      { kind: 'session', percent: 5, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 60, resetsAt: NOW + 24 * H },
    ]);
    const moreWeeklyLeft = acct('moreWeeklyLeft', {}, [
      { kind: 'session', percent: 70, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 20, resetsAt: NOW + 24 * H },
    ]);
    expect(
      decideAutoSwitch([lowActive(), lessWeeklyLeft, moreWeeklyLeft], NOW)?.targetAccountId,
    ).toBe('moreWeeklyLeft');
  });

  it('explains the hop weekly-first in one sentence, naming the limit that fired', () => {
    const spare = acct('spare', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 13 * H }]);
    const decision = decideAutoSwitch([lowActive(), spare], NOW);
    expect(decision?.reason).toContain('hot is at 96% of its 5-hour window');
    expect(decision?.reason).toContain('spare has the soonest weekly reset');
    expect(decision?.reason).toContain('in 13h');
    expect(decision?.reason).toContain('90% weekly budget left');
  });

  it('names the weekly budget or the Fable cap when that is the limit at the wall', () => {
    const spare = acct('spare', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 13 * H }]);
    const weeklyOut = acct('hot', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 97, resetsAt: NOW + 48 * H },
    ]);
    expect(decideAutoSwitch([weeklyOut, spare], NOW)?.reason).toContain(
      'hot is at 97% of its weekly budget',
    );
    const fableOut = acct('hot', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 40, resetsAt: NOW + 48 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    expect(decideAutoSwitch([fableOut, spare], NOW)?.reason).toContain(
      'hot is at 100% of its Fable weekly cap',
    );
  });

  it('names the weekly budget, not the 5-hour window, when both are equally spent', () => {
    // The endpoint lists the 5-hour window first, so first-wins would report this account as
    // merely "at 100% of its 5-hour window" — which reads as "back in a few hours" when the
    // whole week is in fact gone.
    const spare = acct('spare', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 13 * H }]);
    const bothSpent = acct('hot', { active: true }, [
      { kind: 'session', percent: 100, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    expect(decideAutoSwitch([bothSpent, spare], NOW)?.reason).toContain(
      'hot is at 100% of its weekly budget',
    );

    // Same rule one rung down: the Fable sub-cap outranks the window, and the full budget
    // outranks the sub-cap.
    const windowAndCap = acct('hot', { active: true }, [
      { kind: 'session', percent: 100, resetsAt: NOW + 2 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    expect(decideAutoSwitch([windowAndCap, spare], NOW)?.reason).toContain(
      'hot is at 100% of its Fable weekly cap',
    );
  });

  it('returns null when every other account is ineligible', () => {
    const q = acct('q', { quarantined: true });
    expect(decideAutoSwitch([lowActive(), q], NOW)).toBeNull();
    expect(decideAutoSwitch([lowActive()], NOW)).toBeNull();
  });
});

describe('decideAutoSwitch — greedy mode', () => {
  const GREEDY = { greedy: true };

  /** A healthy active account whose weekly quota resets comfortably late. */
  function healthyActive(weeklyResetsAt = NOW + 30 * H): AccountUsageInput {
    return acct('current', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 40, resetsAt: weeklyResetsAt },
    ]);
  }

  it('is OFF by default — a healthy active account never hops toward a sooner reset', () => {
    const sooner = acct('sooner', {}, [{ kind: 'weekly_all', percent: 50, resetsAt: NOW + 7 * H }]);
    expect(decideAutoSwitch([healthyActive(), sooner], NOW)).toBeNull();
  });

  it("burns back: hops to the idle account once its 5h window has reset (the owner's A/B case)", () => {
    // B is active after a low-trigger hop away from A; A's old 94% session limit has since
    // expired (stale — ignored), leaving only its weekly, which resets well before B's.
    const b = acct('B', { active: true }, [
      { kind: 'session', percent: 15, resetsAt: NOW + 4 * H },
      { kind: 'weekly_all', percent: 30, resetsAt: NOW + 30 * H }, // resets 6PM next day
    ]);
    const a = acct('A', {}, [
      { kind: 'session', percent: 94, resetsAt: NOW - H }, // the burned window, now closed
      { kind: 'weekly_all', percent: 50, resetsAt: NOW + 7 * H }, // resets 7AM — much sooner
    ]);
    const decision = decideAutoSwitch([b, a], NOW, GREEDY);
    expect(decision?.targetAccountId).toBe('A');
    expect(decision?.reason).toContain('greedy:');
    expect(decision?.reason).toContain("A's weekly quota expires soonest");
    expect(decision?.reason).toContain('in 7h');
    expect(decision?.reason).toContain('50% weekly budget left');
    expect(decision?.reason).toContain("before B's");
  });

  it('does NOT hop back while the burned 5h window is still open (no headroom yet)', () => {
    const b = acct('B', { active: true }, [
      { kind: 'session', percent: 15, resetsAt: NOW + 4 * H },
      { kind: 'weekly_all', percent: 30, resetsAt: NOW + 30 * H },
    ]);
    const a = acct('A', {}, [
      { kind: 'session', percent: 94, resetsAt: NOW + H }, // still live — only 6% headroom
      { kind: 'weekly_all', percent: 50, resetsAt: NOW + 7 * H },
    ]);
    expect(decideAutoSwitch([b, a], NOW, GREEDY)).toBeNull();
  });

  it('stays put when the active account itself has the soonest weekly reset (anti-flap)', () => {
    const later = acct('later', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 60 * H }]);
    expect(decideAutoSwitch([healthyActive(NOW + 30 * H), later], NOW, GREEDY)).toBeNull();
  });

  it('treats a tie in reset times as "stay" — only a MATERIALLY sooner reset moves', () => {
    const sameReset = acct('twin', {}, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 30 * H },
    ]);
    expect(decideAutoSwitch([healthyActive(NOW + 30 * H), sameReset], NOW, GREEDY)).toBeNull();
  });

  it('stays put across per-poll reset jitter — sub-second ordering flips never ping-pong', () => {
    // Live-observed: the endpoint re-computes resets_at per response, so two accounts
    // sharing a nominal weekly reset arrive with sub-second skew whose ORDER flips from
    // poll to poll. Whichever side of the flip a poll lands on, greedy must stay put.
    const jitterMs = 800;
    const activeSoonerPoll = [
      healthyActive(NOW + 30 * H - jitterMs),
      acct('twin', {}, [{ kind: 'weekly_all', percent: 40, resetsAt: NOW + 30 * H + jitterMs }]),
    ];
    const twinSoonerPoll = [
      healthyActive(NOW + 30 * H + jitterMs),
      acct('twin', {}, [{ kind: 'weekly_all', percent: 40, resetsAt: NOW + 30 * H - jitterMs }]),
    ];
    expect(decideAutoSwitch(activeSoonerPoll, NOW, GREEDY)).toBeNull();
    expect(decideAutoSwitch(twinSoonerPoll, NOW, GREEDY)).toBeNull();
  });

  it('hops only past the 15-minute default margin — at the margin stays, beyond it moves', () => {
    const target = (advantageMs: number) =>
      acct('sooner', {}, [
        { kind: 'weekly_all', percent: 10, resetsAt: NOW + 30 * H - advantageMs },
      ]);
    const min = 15 * 60_000;
    expect(decideAutoSwitch([healthyActive(NOW + 30 * H), target(min)], NOW, GREEDY)).toBeNull();
    expect(
      decideAutoSwitch([healthyActive(NOW + 30 * H), target(min + 60_000)], NOW, GREEDY)
        ?.targetAccountId,
    ).toBe('sooner');
  });

  it('honors a custom greedyResetMarginMs in both directions', () => {
    const target = acct('sooner', {}, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 29 * H }, // 1h sooner than active
    ]);
    const accounts = [healthyActive(NOW + 30 * H), target];
    // A 2h margin says 1h apart is the same deadline; margin 0 restores raw ordering.
    expect(
      decideAutoSwitch(accounts, NOW, { greedy: true, greedyResetMarginMs: 2 * H }),
    ).toBeNull();
    expect(
      decideAutoSwitch(accounts, NOW, { greedy: true, greedyResetMarginMs: 0 })?.targetAccountId,
    ).toBe('sooner');
  });

  it("hops when the active account's weekly reset is unknown but a candidate's is known", () => {
    const active = acct('mystery', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 3 * H }, // no weekly limit reported
    ]);
    const known = acct('known', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    const decision = decideAutoSwitch([active, known], NOW, GREEDY);
    expect(decision?.targetAccountId).toBe('known');
    expect(decision?.reason).toContain("mystery's weekly reset is unknown");
  });

  it('still respects candidate eligibility — a sooner reset behind a low account stays put', () => {
    const nearlyBurned = acct('burned', {}, [
      { kind: 'weekly_all', percent: 95, resetsAt: NOW + 7 * H }, // sooner, but itself low
    ]);
    expect(decideAutoSwitch([healthyActive(NOW + 30 * H), nearlyBurned], NOW, GREEDY)).toBeNull();
  });

  it('never acts on an active account with no limit data, even in greedy mode', () => {
    const active = acct('blind', { active: true });
    const known = acct('known', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
    expect(decideAutoSwitch([active, known], NOW, GREEDY)).toBeNull();
  });

  it('never targets an excluded account, even when its budget expires far sooner', () => {
    // Exactly the hop greedy exists to make — a much sooner-expiring weekly budget on an idle
    // account — refused because the operator took that account out of the target pool.
    const excluded = acct('excluded', { autoSwitchExcluded: true }, [
      { kind: 'weekly_all', percent: 20, resetsAt: NOW + 2 * H },
    ]);
    expect(decideAutoSwitch([healthyActive(), excluded], NOW, GREEDY)).toBeNull();
  });

  it('greedily hops away FROM an excluded live account toward an open one', () => {
    const active = { ...healthyActive(), autoSwitchExcluded: true };
    const sooner = acct('sooner', {}, [{ kind: 'weekly_all', percent: 50, resetsAt: NOW + 7 * H }]);
    expect(decideAutoSwitch([active, sooner], NOW, GREEDY)?.targetAccountId).toBe('sooner');
  });

  it('leaves the low-quota trigger and its reason untouched when greedy is on', () => {
    const spare = acct('spare', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 13 * H }]);
    const plain = decideAutoSwitch([lowActive(), spare], NOW);
    const greedy = decideAutoSwitch([lowActive(), spare], NOW, GREEDY);
    expect(greedy).toEqual(plain);
    expect(greedy?.reason).toContain('hot is at 96% of its 5-hour window');
    expect(greedy?.reason).not.toContain('greedy:');
  });
});

describe('decideAutoSwitch — stale snapshots', () => {
  const MIN = 60_000;

  /** An active account whose weekly reads `percent` as of `fetchedAtMs`. */
  function activeAt(percent: number, fetchedAtMs?: number): AccountUsageInput {
    return acct('backup', { active: true, ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}) }, [
      { kind: 'weekly_all', percent, resetsAt: NOW + 48 * H },
    ]);
  }
  const freshSpare = () =>
    acct('spare', { fetchedAtMs: NOW }, [
      { kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H },
    ]);

  it('hops preemptively when the weekly is near the wall on hours-old data', () => {
    // The incident this block pins: the active account read 93% — under the 94% trigger —
    // but that snapshot was 2h old; real usage crossed 100% unseen and the session died.
    const decision = decideAutoSwitch([activeAt(93, NOW - 2 * H), freshSpare()], NOW);
    expect(decision?.targetAccountId).toBe('spare');
    expect(decision?.reason).toContain(
      'backup is at 93% of its weekly budget on usage data 2h old',
    );
    expect(decision?.reason).toContain('hopping preemptively');
    expect(decision?.reason).toContain('spare has the soonest weekly reset');
  });

  it('still holds at 93% when the data is fresh — the normal trigger governs', () => {
    expect(decideAutoSwitch([activeAt(93, NOW)], NOW)).toBeNull();
    expect(decideAutoSwitch([activeAt(93, NOW), freshSpare()], NOW)).toBeNull();
  });

  it('treats a snapshot with no timestamp as fresh (older callers never see the derate)', () => {
    expect(decideAutoSwitch([activeAt(93), freshSpare()], NOW)).toBeNull();
  });

  it('applies the stale bar exactly at the 15-minute default age, not a second before', () => {
    const spare = freshSpare();
    expect(decideAutoSwitch([activeAt(93, NOW - 15 * MIN + 1000), spare], NOW)).toBeNull();
    expect(decideAutoSwitch([activeAt(93, NOW - 15 * MIN), spare], NOW)?.targetAccountId).toBe(
      'spare',
    );
  });

  it('holds below the 85% default stale trigger even on very old data', () => {
    const spare = freshSpare();
    expect(decideAutoSwitch([activeAt(84.9, NOW - 12 * H), spare], NOW)).toBeNull();
    expect(decideAutoSwitch([activeAt(85, NOW - 12 * H), spare], NOW)?.targetAccountId).toBe(
      'spare',
    );
  });

  it('keeps the plain fresh-data phrasing when the hop would have fired anyway', () => {
    // At/above the normal trigger the derate explains nothing — stale or not, the reason
    // must not imply the hop hinged on data age.
    const decision = decideAutoSwitch([activeAt(96, NOW - 2 * H), freshSpare()], NOW);
    expect(decision?.targetAccountId).toBe('spare');
    expect(decision?.reason).toContain(
      'backup is at 96% of its weekly budget — spare has the soonest',
    );
    expect(decision?.reason).not.toContain('preemptively');
  });

  it('never hops TO a candidate that is only healthy on stale data', () => {
    // 88% is eligible on fresh data (under the 94% bar) but NOT on a 2h-old snapshot —
    // its true usage may already be past the wall, making it no refuge at all.
    const staleSpare = acct('staleSpare', { fetchedAtMs: NOW - 2 * H }, [
      { kind: 'weekly_all', percent: 88, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), staleSpare], NOW)).toBeNull();
    const freshTwin = acct('freshTwin', { fetchedAtMs: NOW }, [
      { kind: 'weekly_all', percent: 88, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), freshTwin], NOW)?.targetAccountId).toBe('freshTwin');
  });

  it('honors custom staleTriggerPercent and staleAfterMs knobs', () => {
    const accounts = [activeAt(75, NOW - 10 * MIN), freshSpare()];
    expect(decideAutoSwitch(accounts, NOW)).toBeNull();
    expect(
      decideAutoSwitch(accounts, NOW, { staleTriggerPercent: 70, staleAfterMs: 5 * MIN })
        ?.targetAccountId,
    ).toBe('spare');
  });

  it('clamps the stale trigger to the fresh one — blindness can only tighten the bar', () => {
    // A misconfigured stale threshold ABOVE triggerPercent must not make stale data a
    // reason to tolerate MORE usage than fresh data would.
    const decision = decideAutoSwitch([activeAt(82, NOW - 2 * H), freshSpare()], NOW, {
      triggerPercent: 80,
      staleTriggerPercent: 90,
    });
    expect(decision?.targetAccountId).toBe('spare');
  });
});

describe('decideAutoSwitch — dormant accounts and predicted resets', () => {
  const GREEDY = { greedy: true };

  /** A dormant account: its weekly window closed, so the endpoint publishes NO reset for it
   *  and it reports 0% used — a full untouched allowance with no visible clock. */
  function dormant(id: string, predictedResetAt?: number): AccountUsageInput {
    return acct(id, predictedResetAt !== undefined ? { predictedResetAt } : {}, [
      { kind: 'weekly_all', percent: 0 },
    ]);
  }

  it('cannot see a dormant account at all without a prediction', () => {
    // The whole reason the prediction is wired in: an unknown weekly clock disqualifies an
    // account outright, so the one holding a FULL allowance is the one that never gets used.
    expect(decideAutoSwitch([lowActive(), dormant('idle')], NOW)).toBeNull();
  });

  it('hops to the dormant account once its reset is predicted', () => {
    const decision = decideAutoSwitch([lowActive(), dormant('idle', NOW + 20 * H)], NOW);
    expect(decision?.targetAccountId).toBe('idle');
    expect(decision?.reason).toContain('100% weekly budget left');
    // The card the phone shows must not present the derived reset as an endpoint reading.
    expect(decision?.reason).toContain('in 20h (predicted)');
  });

  it('prefers the dormant account holding the most headroom among equal deadlines', () => {
    const half = acct('half', { predictedResetAt: NOW + 20 * H }, [
      { kind: 'weekly_all', percent: 55 },
    ]);
    const full = dormant('full', NOW + 20 * H);
    expect(decideAutoSwitch([lowActive(), half, full], NOW)?.targetAccountId).toBe('full');
  });

  it('sends live work to the REPORTED reset when a prediction ties it', () => {
    const reported = acct('reported', {}, [
      { kind: 'weekly_all', percent: 0, resetsAt: NOW + 20 * H },
    ]);
    const predicted = dormant('predicted', NOW + 20 * H);
    // Both hold a full allowance and expire at the same moment; confidence breaks the tie.
    expect(decideAutoSwitch([lowActive(), predicted, reported], NOW)?.targetAccountId).toBe(
      'reported',
    );
  });

  it('refuses a stale prediction — a reset already past is not a clock', () => {
    expect(decideAutoSwitch([lowActive(), dormant('idle', NOW - H)], NOW)).toBeNull();
  });

  it('never invents a clock for an account with no history to predict from', () => {
    // No predictedResetAt at all: it stays ineligible rather than being treated as "resets now".
    const decision = decideAutoSwitch(
      [lowActive(), dormant('no-history'), dormant('predictable', NOW + 20 * H)],
      NOW,
    );
    expect(decision?.targetAccountId).toBe('predictable');
  });

  it('greedy demands a wider margin of a prediction than of a reported reset', () => {
    const activeReset = NOW + 30 * H;
    const active = acct('current', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 40, resetsAt: activeReset },
    ]);
    const leadOf = (ms: number) => dormant('idle', activeReset - ms);
    // A 1h lead clears the 15m reported margin but not the 5h predicted one: nothing is wrong
    // with the active account, so an unprompted hop must not turn on a hair's difference.
    expect(decideAutoSwitch([active, leadOf(1 * H)], NOW, GREEDY)).toBeNull();
    const moved = decideAutoSwitch([active, leadOf(9 * H)], NOW, GREEDY);
    expect(moved?.targetAccountId).toBe('idle');
    expect(moved?.reason).toContain('greedy:');
  });

  it('never lets the predicted margin fall below the reported one', () => {
    const activeReset = NOW + 30 * H;
    const active = acct('current', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: 40, resetsAt: activeReset },
    ]);
    const target = dormant('idle', activeReset - 3 * H);
    // Configured looser than the reported margin, the prediction is still held to the wider
    // bar — a derived number can only raise what an unprompted hop must prove.
    expect(
      decideAutoSwitch([active, target], NOW, {
        greedy: true,
        greedyResetMarginMs: 6 * H,
        greedyPredictedResetMarginMs: 0,
      }),
    ).toBeNull();
  });

  it('will not greedily hop on a prediction alone when the active clock is invisible', () => {
    // No weekly limit on the active account, so there is no margin for the prediction to
    // clear. A REPORTED reset may still take that hop; a derived one may not.
    const blindActive = acct('mystery', { active: true }, [
      { kind: 'session', percent: 20, resetsAt: NOW + 3 * H },
    ]);
    expect(decideAutoSwitch([blindActive, dormant('idle', NOW + 20 * H)], NOW, GREEDY)).toBeNull();
    const reported = acct('known', {}, [
      { kind: 'weekly_all', percent: 0, resetsAt: NOW + 20 * H },
    ]);
    expect(decideAutoSwitch([blindActive, reported], NOW, GREEDY)?.targetAccountId).toBe('known');
  });

  it('still refuses a predicted candidate that is itself already low', () => {
    const burned = acct('burned', { predictedResetAt: NOW + 2 * H }, [
      { kind: 'weekly_all', percent: 96 },
    ]);
    expect(decideAutoSwitch([lowActive(), burned], NOW)).toBeNull();
  });

  it('still refuses a quarantined account however much budget it is predicted to hold', () => {
    const jailed = acct('jailed', { quarantined: true, predictedResetAt: NOW + 2 * H }, [
      { kind: 'weekly_all', percent: 0 },
    ]);
    expect(decideAutoSwitch([lowActive(), jailed], NOW)).toBeNull();
  });
});

describe('hasUsableHeadroom', () => {
  it('a quarantined account never has usage left, whatever its numbers say', () => {
    const jailed = acct('q', { quarantined: true }, [{ kind: 'weekly_all', percent: 0 }]);
    expect(hasUsableHeadroom(jailed, NOW)).toBe(false);
  });

  it('no limit data at all counts as usable — unknown is not exhausted', () => {
    expect(hasUsableHeadroom(acct('fresh'), NOW)).toBe(true);
  });

  it('judges by the WORST live limit, holding exactly at the exhausted bar', () => {
    const at = (percent: number) =>
      acct('a', {}, [
        { kind: 'session', percent: 10, resetsAt: NOW + 2 * H },
        { kind: 'weekly_all', percent, resetsAt: NOW + 48 * H },
      ]);
    expect(hasUsableHeadroom(at(100 - MIN_USABLE_HEADROOM_PCT), NOW)).toBe(true);
    expect(hasUsableHeadroom(at(100 - MIN_USABLE_HEADROOM_PCT + 0.5), NOW)).toBe(false);
    expect(hasUsableHeadroom(at(100), NOW)).toBe(false);
  });

  it('ignores an exhausted limit whose window already ended', () => {
    // 100% used, but that window closed an hour ago — the account is rested, not exhausted.
    const rested = acct('a', {}, [{ kind: 'session', percent: 100, resetsAt: NOW - H }]);
    expect(hasUsableHeadroom(rested, NOW)).toBe(true);
  });
});

describe('decideAutoSwitch — the Fable weekly cap (weekly_scoped)', () => {
  /** An active account whose ONLY exhausted limit is the Fable-tier weekly sub-cap. */
  function fableCapped(): AccountUsageInput {
    return acct('fabled', { active: true }, [
      { kind: 'session', percent: 10, resetsAt: NOW + 4 * H },
      { kind: 'weekly_all', percent: 40, resetsAt: NOW + 48 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
  }
  const spare = () =>
    acct('spare', {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);

  it('counts a full Fable cap as the wall by default', () => {
    expect(decideAutoSwitch([fableCapped(), spare()], NOW)?.targetAccountId).toBe('spare');
    expect(
      decideAutoSwitch([fableCapped(), spare()], NOW, { fableCapTriggers: true })?.targetAccountId,
    ).toBe('spare');
  });

  it('stays put on a full Fable cap alone when the cap is opted out of the trigger', () => {
    expect(decideAutoSwitch([fableCapped(), spare()], NOW, { fableCapTriggers: false })).toBeNull();
  });

  it('still hops on the shared weekly budget or the session window with the cap opted out', () => {
    const weeklyLow = acct('fabled', { active: true }, [
      { kind: 'session', percent: 10, resetsAt: NOW + 4 * H },
      { kind: 'weekly_all', percent: 95, resetsAt: NOW + 48 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    expect(
      decideAutoSwitch([weeklyLow, spare()], NOW, { fableCapTriggers: false })?.targetAccountId,
    ).toBe('spare');
    const sessionLow = acct('fabled', { active: true }, [
      { kind: 'session', percent: 96, resetsAt: NOW + 2 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    expect(
      decideAutoSwitch([sessionLow, spare()], NOW, { fableCapTriggers: false })?.targetAccountId,
    ).toBe('spare');
  });

  // The same rule on both sides: an account the daemon would not hop AWAY from over its Fable
  // cap must also be one it is willing to hop TOWARD.
  it('applies the opt-out to candidate eligibility as well as to the trigger', () => {
    const cappedSpare = acct('capped', {}, [
      { kind: 'weekly_all', percent: 20, resetsAt: NOW + 24 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 24 * H },
    ]);
    expect(decideAutoSwitch([lowActive(), cappedSpare], NOW)).toBeNull();
    expect(
      decideAutoSwitch([lowActive(), cappedSpare], NOW, { fableCapTriggers: false })
        ?.targetAccountId,
    ).toBe('capped');
  });

  it('treats a snapshot carrying only the Fable cap as no data at all once opted out', () => {
    const onlyScoped = acct('fabled', { active: true }, [
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    // With the cap counted it is a plain 100%-used trigger; without it there is nothing known.
    expect(decideAutoSwitch([onlyScoped, spare()], NOW)?.targetAccountId).toBe('spare');
    expect(decideAutoSwitch([onlyScoped, spare()], NOW, { fableCapTriggers: false })).toBeNull();
  });

  // The opt-out must reach the ranking and the reason as well as the trigger: a candidate whose
  // only weekly limit is the ignored cap has no visible weekly clock, so it is not a candidate —
  // rather than being chosen and then described by the very cap the policy was told to ignore
  // ("0% weekly budget left").
  it('never ranks or describes a candidate by the ignored cap', () => {
    const scopedOnly = acct('scoped', {}, [
      { kind: 'session', percent: 0, resetsAt: NOW + 3 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 6 * H },
    ]);
    expect(
      decideAutoSwitch([lowActive(), scopedOnly], NOW, { fableCapTriggers: false }),
    ).toBeNull();
    // With a visible weekly budget beside it, the reason quotes THAT budget, never the cap.
    const both = acct('both', {}, [
      { kind: 'weekly_all', percent: 20, resetsAt: NOW + 24 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 6 * H },
    ]);
    const decision = decideAutoSwitch([lowActive(), both], NOW, { fableCapTriggers: false });
    expect(decision?.targetAccountId).toBe('both');
    expect(decision?.reason).toContain('80% weekly budget left');
    // The reset quoted is the shared weekly limit's (a day out), not the cap's six hours.
    expect(decision?.reason).toContain('in 1d');
  });
});

describe('decideAutoSwitch — candidate id restriction', () => {
  // The active account low-triggers; two spares are eligible. The restriction decides which
  // (if any) may be the target — the slot's own pool, never the whole fleet.
  function spare(id: string): AccountUsageInput {
    return acct(id, {}, [{ kind: 'weekly_all', percent: 10, resetsAt: NOW + 24 * H }]);
  }

  it('chooses only from the id set when one is given', () => {
    const accounts = [lowActive(), spare('member'), spare('outsider')];
    // Unrestricted, the sort tie-breaks on label: 'member' < 'outsider'.
    expect(decideAutoSwitch(accounts, NOW)?.targetAccountId).toBe('member');
    // Restricted to the outsider, it is the only allowed target.
    expect(
      decideAutoSwitch(accounts, NOW, {}, { candidateIds: new Set(['outsider']) })?.targetAccountId,
    ).toBe('outsider');
  });

  it('does nothing when the only eligible candidates are outside the id set', () => {
    // A reserved account must never be chosen by the global decision even when it is the only
    // healthy spare — the global pool (here just the active shared account) excludes it.
    const accounts = [lowActive(), spare('reserved')];
    expect(decideAutoSwitch(accounts, NOW, {}, { candidateIds: new Set(['hot']) })).toBeNull();
  });

  it('an empty id set allows no target (do nothing)', () => {
    const accounts = [lowActive(), spare('a'), spare('b')];
    expect(decideAutoSwitch(accounts, NOW, {}, { candidateIds: new Set() })).toBeNull();
  });

  it('never restricts the account being hopped away from', () => {
    // The active account is not in the set, but the slot can still LEAVE it: the restriction
    // gates targets only. A two-member group hops inside itself even though the wider fleet
    // holds healthier accounts.
    const active = acct('m1', { active: true }, [
      { kind: 'session', percent: 96, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
    ]);
    const member = spare('m2');
    const foreign = spare('global-healthy');
    const decision = decideAutoSwitch(
      [active, member, foreign],
      NOW,
      {},
      { candidateIds: new Set(['m1', 'm2']) },
    );
    expect(decision?.targetAccountId).toBe('m2');
  });

  it('undefined id set behaves exactly as before (no restriction)', () => {
    const accounts = [lowActive(), spare('a')];
    expect(decideAutoSwitch(accounts, NOW, {}, {})?.targetAccountId).toBe('a');
    expect(decideAutoSwitch(accounts, NOW)?.targetAccountId).toBe('a');
  });
});

describe('decideAutoSwitch — a tiered pool (a folder rule: included accounts first)', () => {
  // `inc*` are the folder's own included accounts, `sh*` the shared accounts it inherits.
  const healthy = (id: string, weeklyPct: number, resetInH: number, active = false) =>
    acct(id, { active }, [
      { kind: 'session', percent: 10, resetsAt: NOW + 3 * H },
      { kind: 'weekly_all', percent: weeklyPct, resetsAt: NOW + resetInH * H },
    ]);
  const spent = (id: string, active = false) =>
    acct(id, { active }, [
      { kind: 'session', percent: 99, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
    ]);
  const tiers = (preferred: string[], candidates?: string[]) => ({
    preferredIds: new Set(preferred),
    ...(candidates !== undefined ? { candidateIds: new Set(candidates) } : {}),
  });

  it('a low included account hops to another included one before any inherited account', () => {
    // The inherited account resets far sooner, which would win in a flat pool.
    const accounts = [spent('inc1', true), healthy('inc2', 30, 100), healthy('sh1', 30, 5)];
    const decision = decideAutoSwitch(accounts, NOW, {}, tiers(['inc1', 'inc2']));
    expect(decision?.targetAccountId).toBe('inc2');
  });

  it('falls back to the inherited pool only when no included account is a candidate', () => {
    const accounts = [
      spent('inc1', true),
      spent('inc2'),
      healthy('sh1', 30, 60),
      healthy('sh2', 30, 20),
    ];
    const decision = decideAutoSwitch(accounts, NOW, {}, tiers(['inc1', 'inc2']));
    // Among the inherited accounts, the usual ranking: soonest weekly reset.
    expect(decision?.targetAccountId).toBe('sh2');
  });

  it('stays on its own account past the trigger while it can still take work', () => {
    // 96% of the 5h window, fresh: the inherited account is healthier, but the folder stays home.
    const accounts = [
      acct('inc1', { active: true, fetchedAtMs: NOW }, [
        { kind: 'session', percent: 96, resetsAt: NOW + 2 * H },
        { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
      ]),
      healthy('sh1', 10, 20),
    ];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']))).toBeNull();
    // A flat pool hops on the same numbers.
    expect(decideAutoSwitch(accounts, NOW)?.targetAccountId).toBe('sh1');
  });

  it('leaves its own account at the stale trigger when its snapshot cannot show the wall', () => {
    const accounts = [
      acct('inc1', { active: true, fetchedAtMs: NOW - 20 * 60_000 }, [
        { kind: 'session', percent: 90, resetsAt: NOW + 2 * H },
        { kind: 'weekly_all', percent: 50, resetsAt: NOW + 48 * H },
      ]),
      healthy('sh1', 10, 20),
    ];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']))?.targetAccountId).toBe('sh1');
  });

  it('counts a full Fable cap as the wall exactly while the cap counts', () => {
    const fableOut = acct('inc1', { active: true }, [
      { kind: 'session', percent: 10, resetsAt: NOW + 2 * H },
      { kind: 'weekly_all', percent: 60, resetsAt: NOW + 48 * H },
      { kind: 'weekly_scoped', percent: 100, resetsAt: NOW + 48 * H },
    ]);
    const accounts = [fableOut, healthy('sh1', 10, 20)];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']))?.targetAccountId).toBe('sh1');
    expect(
      decideAutoSwitch(accounts, NOW, { fableCapTriggers: false }, tiers(['inc1'])),
    ).toBeNull();
    // Past the trigger but short of the cap: home still serves Fable.
    const fableNear = acct('inc1', { active: true }, [
      { kind: 'weekly_all', percent: 60, resetsAt: NOW + 48 * H },
      { kind: 'weekly_scoped', percent: 95, resetsAt: NOW + 48 * H },
    ]);
    expect(
      decideAutoSwitch([fableNear, healthy('sh1', 10, 20)], NOW, {}, tiers(['inc1'])),
    ).toBeNull();
  });

  it('greedy never leaves the included tier for a sooner-resetting inherited account', () => {
    const accounts = [healthy('inc1', 30, 100, true), healthy('sh1', 10, 5)];
    expect(decideAutoSwitch(accounts, NOW, { greedy: true }, tiers(['inc1']))).toBeNull();
    // ...while in a flat pool the same numbers are a greedy hop.
    expect(decideAutoSwitch(accounts, NOW, { greedy: true })?.targetAccountId).toBe('sh1');
  });

  it('greedy still rotates WITHIN the included tier', () => {
    const accounts = [healthy('inc1', 30, 100, true), healthy('inc2', 30, 5), healthy('sh1', 1, 1)];
    expect(
      decideAutoSwitch(accounts, NOW, { greedy: true }, tiers(['inc1', 'inc2']))?.targetAccountId,
    ).toBe('inc2');
  });

  it('returns to an included account as soon as one can take work, however healthy the fallback', () => {
    const accounts = [healthy('inc1', 40, 100), healthy('sh1', 1, 2, true)];
    const decision = decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']));
    expect(decision?.targetAccountId).toBe('inc1');
    expect(decision?.reason).toContain('inc1 can take work again — back from sh1');
  });

  it('does not return to an included account the gate would hop straight back off', () => {
    // 95% weekly: at the trigger, so not a candidate; the slot stays on the inherited account.
    const nearlyOut = acct('inc1', {}, [
      { kind: 'weekly_all', percent: 95, resetsAt: NOW + 30 * H },
    ]);
    const accounts = [nearlyOut, healthy('sh1', 20, 50, true)];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']))).toBeNull();
  });

  it('in fallback with no included candidate, rotates among the inherited accounts', () => {
    const accounts = [spent('inc1'), spent('sh1', true), healthy('sh2', 30, 40)];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1']))?.targetAccountId).toBe('sh2');
  });

  it('never targets an account outside candidateIds, in either tier', () => {
    // inc2 and sh1 are live in other slots, so neither is a candidate here.
    const accounts = [
      spent('inc1', true),
      healthy('inc2', 30, 10),
      healthy('sh1', 30, 10),
      healthy('sh2', 30, 60),
    ];
    const decision = decideAutoSwitch(accounts, NOW, {}, tiers(['inc1', 'inc2'], ['inc1', 'sh2']));
    expect(decision?.targetAccountId).toBe('sh2');
    // And with nothing allowed in fallback either, it stays put.
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1', 'inc2'], ['inc1']))).toBeNull();
  });

  it('honors the exclusion flag the caller sets per account in both tiers', () => {
    // The caller expresses "inclusion overrides the global exclusion" by clearing the flag on
    // included accounts; an inherited excluded account keeps it and is never a target.
    const excludedShared = { ...healthy('sh1', 10, 5), autoSwitchExcluded: true };
    const accounts = [spent('inc1', true), spent('inc2'), excludedShared];
    expect(decideAutoSwitch(accounts, NOW, {}, tiers(['inc1', 'inc2']))).toBeNull();
    const included = { ...healthy('inc2', 30, 50), autoSwitchExcluded: false };
    expect(
      decideAutoSwitch(
        [spent('inc1', true), included, excludedShared],
        NOW,
        {},
        tiers(['inc1', 'inc2']),
      )?.targetAccountId,
    ).toBe('inc2');
  });

  it('does nothing with no active account', () => {
    expect(decideAutoSwitch([healthy('inc1', 10, 10)], NOW, {}, tiers(['inc1']))).toBeNull();
  });
});
