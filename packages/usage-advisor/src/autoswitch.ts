// Auto-switch policy: WHEN to hop accounts without being asked, and WHERE to hop.
//
// Like the advisor and the timeline, this is a PURE function of a moment's usage snapshot —
// no IO, no clock reads unless the caller omits `now` — so the daemon's trigger behavior is
// fully deterministic and unit-testable. The daemon owns the side effects (actually calling
// the switch engine, cooldowns, notifying the phone); this module only decides.
//
// The policy, as specified by the owner:
//   TRIGGER — the ACTIVE account's remaining quota is low (its worst limit is at/above
//   `triggerPercent` used; the Fable-only weekly cap counts unless `fableCapTriggers` is
//   opted out). When the account's snapshot is STALE (older than `staleAfterMs`)
//   the bar tightens to `staleTriggerPercent`: usage only grows while we're blind, so a
//   stale near-limit reading is a floor, not a fact — hop before the unseen burn crosses
//   the hard cutoff and kills the session mid-work.
//   ELIGIBLE — a candidate must still have at least `minSessionHeadroomPct` of its 5h
//   session window left, must not itself already be low (otherwise the switch would
//   immediately re-trigger), must have a KNOWN future weekly reset — the weekly
//   clock is the budget, and we never hop toward an account whose budget we can't see — and
//   must not be one the operator EXCLUDED from auto-switch. That exclusion is a standing
//   choice about unattended hops only: it bars an account from being a TARGET here, while a
//   deliberate switch still reaches it and an excluded account that happens to be active is
//   still hopped away from like any other (this gate never reads the active account).
//   CHOICE — the eligible account whose WEEKLY quota resets soonest, full stop. WEEKLY is
//   the budget; the 5h window is only a gate, never a ranking key. Quota expiring soonest gets burned first, so the least is wasted.
//
// GREEDY mode (opt-in) adds a second trigger: even when the
// active account is NOT low, hop whenever some eligible account's weekly quota expires
// MATERIALLY sooner than the active one's — always burn the soonest-expiring budget. This is
// what pulls us BACK after a low-trigger hop: A hits 94%, we hop to B; once A's 5h window
// resets (its stale session limit stops counting and the 25% headroom gate reopens), A's
// sooner weekly reset makes it the greedy target again, so B's budget is spared and A's
// expiring quota gets fully burned.
//
// PREDICTED resets are ranked, but never trusted as far as reported ones. A dormant account
// publishes no reset at all, so without the caller's history-derived prediction it is not a
// candidate — which means the one account holding a full untouched allowance is exactly the one
// auto-switch cannot see. Feeding the prediction in fixes that, and the confidence gap is paid
// for in the two places it could move live work: between equal candidates the reported reset
// wins, and GREEDY (the trigger that fires while nothing is wrong) demands a wider margin before
// a prediction alone earns a hop. The low-quota trigger applies no such penalty — that hop is
// happening regardless, and a predicted candidate is strictly better than none.
//
// "Materially" is the anti-flap guarantee, and it must be a TIME MARGIN, not strict `<`:
// live-observed, the usage endpoint re-computes `resets_at` per response with sub-second
// jitter (the same nominal Wednesday-05:00 reset arrives as 04:59:59.70 on one poll and
// 05:00:00.51 on the next). Between two accounts sharing a nominal reset, raw-millisecond
// ordering therefore flips at random every poll, and strict `<` executes a hop on every
// cooldown expiry — endless ping-pong between budget-equal accounts. Within
// `greedyResetMarginMs` the budgets are the same for scheduling purposes, so greedy stays
// put and lets the active account's 5h window be used to the full; the low-quota trigger
// still rotates windows across equal accounts once the active one genuinely nears the wall.

import { humanizeDuration, roundPct } from './format.js';
import { assessAccount } from './availability.js';
import { effectiveLimits, LIMIT_NOUN, policyLimits, worstLimit } from './limits.js';
import { selectWeeklyBudget } from './weekly.js';
import type { AccountUsageInput, LimitInput } from './types.js';

/** Knobs governing the auto-switch decision. Defaults live in this module. */
export interface AutoSwitchPolicy {
  /** The active account is "low" when its worst limit is at/above this percent used. */
  triggerPercent?: number;
  /** The tightened "low" threshold applied to an account whose snapshot is STALE (older
   *  than `staleAfterMs`). Usage only grows while we can't see it, so a stale near-limit
   *  reading must be assumed worse than it says: hop away from (and never toward) such an
   *  account earlier than the fresh-data trigger would. Clamped to never exceed
   *  `triggerPercent` — stale data can only tighten the bar, never raise it. */
  staleTriggerPercent?: number;
  /** Snapshot age at/above which an account's data counts as stale. */
  staleAfterMs?: number;
  /** Candidates must have at least this percent of the 5h session window unused. */
  minSessionHeadroomPct?: number;
  /** Also hop (even when the active account is healthy) to any eligible account whose
   *  weekly quota expires materially sooner — burn the expiring budget first. Off by
   *  default: it trades more account hops for less wasted quota. */
  greedy?: boolean;
  /** Greedy only hops when the target's weekly reset beats the active one's by MORE than
   *  this margin. Resets closer together than this count as the same budget deadline —
   *  see the module header for why raw ordering can't be trusted (per-poll jitter). */
  greedyResetMarginMs?: number;
  /** The margin greedy demands instead when the target's reset is PREDICTED rather than
   *  reported. Clamped to never fall below `greedyResetMarginMs` — a derived number can only
   *  raise the bar for an unprompted hop, never lower it. */
  greedyPredictedResetMarginMs?: number;
  /** Whether the Fable weekly cap (`weekly_scoped`) exists for this policy at all. ON by
   *  default: the sessions this daemon keeps alive mostly run Fable, so its wall is the wall.
   *  Off for an operator who mostly runs other models — the cap is then invisible to the
   *  trigger, to candidate eligibility, to the weekly ranking and to the reason text alike, so
   *  only the shared weekly budget and the 5h window move the daemon, and a Fable-capped
   *  account keeps serving everything else instead of being hopped away from. */
  fableCapTriggers?: boolean;
}

// 94: hop only when the account is genuinely near the wall — fewer premature hops, still
// ahead of the hard 100% cutoff.
export const DEFAULT_TRIGGER_PERCENT = 94;
// 85 on stale data: a snapshot that old says "at LEAST this much used" — real usage has kept
// growing unseen, and waiting for a fresh 94% that may never arrive risks riding the account
// into the hard cutoff mid-session (lost work). 15% of assumed headroom buys the hop.
export const DEFAULT_STALE_TRIGGER_PERCENT = 85;
// 15 minutes: a healthy poller refreshes every ~3, so this is several consecutive failed
// live polls — genuine blindness, not one bad cycle. Cache-served snapshots carry their own
// original stamp, so hours-old fallback data lands here immediately.
export const DEFAULT_STALE_AFTER_MS = 15 * 60_000;
export const DEFAULT_MIN_SESSION_HEADROOM_PCT = 25;
// 15 minutes: orders of magnitude above the endpoint's observed sub-second reset jitter,
// far below any reset gap that would make burn order actually matter within a week.
export const DEFAULT_GREEDY_RESET_MARGIN_MS = 15 * 60_000;
// 5 hours for a predicted reset — one full session window. The prediction is derived from an
// anchor the endpoint stopped refreshing, so a lead too small to buy even one more usable
// window is not worth spending an unprompted hop on. Wide enough to refuse hair-splitting,
// far short of the day-scale gaps that make burning the dormant account first actually matter.
export const DEFAULT_GREEDY_PREDICTED_RESET_MARGIN_MS = 5 * 60 * 60_000;

/** A concrete "switch now" verdict. `null` from `decideAutoSwitch` means "do nothing". */
export interface AutoSwitchDecision {
  targetAccountId: string;
  targetLabel: string;
  /** One human sentence explaining the hop — shipped verbatim to the phone. */
  reason: string;
}

/**
 * Everything the candidate gate depends on, resolved once per decision from the policy: the
 * thresholds, the stale-data tightening, which limits are visible, and the predicate itself.
 * Shared with the advisor through `isAutoSwitchCandidate`, so a greedy plan can only name an
 * account this executor would actually hop to.
 *
 * `candidateIds`, when given, restricts the hop TARGET pool to that id set — the daemon runs
 * one decision per slot (global over the shared pool, each group over its own members), and a
 * reserved account must never be chosen by the global decision, nor a foreign account by a
 * group's. It gates only where a hop may GO: the active account (the one being hopped away
 * from) is never filtered by it, so a slot can always leave its current account even when that
 * account is not in the set. Absent = no restriction (every account is a potential target),
 * so callers that predate the parameter behave exactly as before.
 */
function candidateGate(now: number, policy: AutoSwitchPolicy, candidateIds?: ReadonlySet<string>) {
  const triggerPercent = policy.triggerPercent ?? DEFAULT_TRIGGER_PERCENT;
  const minSessionHeadroomPct = policy.minSessionHeadroomPct ?? DEFAULT_MIN_SESSION_HEADROOM_PCT;
  const staleAfterMs = policy.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  // Stale data can only TIGHTEN the bar — a misconfigured stale threshold above the fresh
  // one would make blindness a reason to relax, which is never right.
  const staleTriggerPercent = Math.min(
    policy.staleTriggerPercent ?? DEFAULT_STALE_TRIGGER_PERCENT,
    triggerPercent,
  );
  /** Snapshot age, or 0 for accounts that never carried a stamp (treated as fresh). */
  const snapshotAge = (a: AccountUsageInput): number =>
    a.fetchedAtMs === undefined ? 0 : Math.max(0, now - a.fetchedAtMs);
  /** The "low" threshold this account is judged against, given its snapshot's age. */
  const lowThreshold = (a: AccountUsageInput): number =>
    snapshotAge(a) >= staleAfterMs ? staleTriggerPercent : triggerPercent;
  // Which limits the policy can see. With the Fable cap opted out, the scoped cap is invisible
  // EVERYWHERE in this decision — the trigger, candidate eligibility, the weekly ranking and
  // the reason text — never on one side only, or the daemon would hop away from a Fable-capped
  // account and refuse to hop toward an identical one, or justify a hop by a budget it was
  // told to ignore. An account that reports nothing but the cap then reports nothing at all.
  const visibleLimits = (a: AccountUsageInput): LimitInput[] => policyLimits(a.limits, policy);
  const weeklyResetAt = (a: AccountUsageInput) => weeklyBudget(visibleLimits(a), a, now)?.resetsAt;
  const isCandidate = (a: AccountUsageInput): boolean =>
    !a.active &&
    // Outside the slot's target pool: a reserved account can never be a global hop target, nor
    // a foreign account a group's — the id set is the only thing that keeps the two slots'
    // rotations from crossing. Checked before health so an ineligible-and-foreign account is
    // rejected for the honest reason.
    (candidateIds === undefined || candidateIds.has(a.accountId)) &&
    !a.quarantined &&
    !a.autoSwitchExcluded &&
    100 - sessionUsedPct(a, now) >= minSessionHeadroomPct &&
    // Never hop to an account that would itself immediately count as low — judged by ITS
    // OWN snapshot's age, so a stale near-limit candidate (whose true usage may already
    // be past the wall) is no safer a target than it would be to keep...
    (worstPercent(visibleLimits(a), now) ?? 0) < lowThreshold(a) &&
    // ...or whose weekly budget clock we can't see — the choice is BY weekly reset,
    // so an unknown reset is not a lesser candidate, it's not a candidate at all.
    weeklyResetAt(a) !== undefined;
  return { triggerPercent, snapshotAge, lowThreshold, visibleLimits, weeklyResetAt, isCandidate };
}

/** The resolved gate one decision reads (see {@link candidateGate}). */
type CandidateGate = ReturnType<typeof candidateGate>;

/** Whether `decideAutoSwitch` could pick this account as a hop target right now, under the
 *  same policy — for surfaces that describe what the executor will do (the greedy plan), so
 *  they never announce a hop the executor refuses. */
export function isAutoSwitchCandidate(
  account: AccountUsageInput,
  now = Date.now(),
  policy: AutoSwitchPolicy = {},
): boolean {
  return candidateGate(now, policy).isCandidate(account);
}

/** Options that shape a single decision beyond the policy knobs. */
export interface DecideAutoSwitchOptions {
  /** Restrict hop TARGETS to this id set (the slot's own pool: shared accounts for global,
   *  the group's members for a group). The active account is never filtered by it, so a slot
   *  can always leave its current account. Absent = no restriction. */
  candidateIds?: ReadonlySet<string>;
  /** The slot's PREFERRED accounts (a folder rule's included accounts): the decision is then
   *  tiered (see {@link decideAutoSwitch}). Absent = one flat pool, exactly as before. */
  preferredIds?: ReadonlySet<string>;
}

/**
 * Decide whether to auto-switch, and to which account. Returns `null` unless ALL of:
 * an active account exists, a trigger fires (its remaining quota is low, or greedy mode
 * spots a sooner-expiring weekly budget elsewhere), and at least one eligible candidate
 * exists. Limits whose reset time is already past are ignored everywhere — their
 * percents describe a window that no longer exists (stale cached snapshots routinely
 * carry them).
 *
 * `opts.candidateIds` restricts hop targets to a slot's own pool; see `candidateGate`.
 *
 * With `opts.preferredIds` the pool is TIERED, which is how a folder rule's slot uses its own
 * included accounts first and the shared pool it inherits only as a fallback:
 *   - on a preferred account, the slot rotates among the preferred ones exactly as a flat pool
 *     would (greedy included); it falls back to the rest only on the low-quota trigger, when no
 *     preferred account is a candidate. Greedy never leaves the preferred tier: a sooner weekly
 *     reset on an inherited account is no reason to stop using the folder's own accounts;
 *   - off the preferred tier (in fallback), the slot RETURNS to the best preferred candidate as
 *     soon as there is one, whatever the active account's numbers say; until then it rotates
 *     among the rest as a flat pool would.
 * A candidate is judged by the same gate in every tier, so a return never lands on an account
 * the low-quota trigger would hop straight back off.
 */
export function decideAutoSwitch(
  accounts: AccountUsageInput[],
  now = Date.now(),
  policy: AutoSwitchPolicy = {},
  opts: DecideAutoSwitchOptions = {},
): AutoSwitchDecision | null {
  const preferred = opts.preferredIds;
  if (preferred === undefined) return decideWithin(accounts, now, policy, opts.candidateIds);

  const active = accounts.find((a) => a.active);
  if (!active) return null;
  const allowed = (id: string): boolean =>
    opts.candidateIds === undefined || opts.candidateIds.has(id);
  const ids = accounts.map((a) => a.accountId).filter(allowed);
  const preferredTargets = new Set(ids.filter((id) => preferred.has(id)));
  const fallbackTargets = new Set(ids.filter((id) => !preferred.has(id)));

  if (!preferred.has(active.accountId)) {
    return (
      decideReturn(accounts, active, now, policy, preferredTargets) ??
      decideWithin(accounts, now, policy, fallbackTargets)
    );
  }
  return (
    decideWithin(accounts, now, policy, preferredTargets) ??
    // Past the trigger alone a folder keeps its own account: a hop moves its open sessions.
    (staysHome(active, now, policy)
      ? null
      : decideWithin(accounts, now, { ...policy, greedy: false }, fallbackTargets))
  );
}

function staysHome(active: AccountUsageInput, now: number, policy: AutoSwitchPolicy): boolean {
  // A stale snapshot cannot show the wall arriving, so the usual stale trigger decides.
  const staleAfterMs = policy.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const stale = active.fetchedAtMs !== undefined && now - active.fetchedAtMs >= staleAfterMs;
  return !stale && assessAccount(active, now, policy).usable;
}

/**
 * The tiered decision's way back: off the preferred tier, hop to the best preferred candidate as
 * soon as one exists, ranked like any other choice (see {@link rankCandidates}). `null` while no
 * preferred account is a candidate.
 */
function decideReturn(
  accounts: AccountUsageInput[],
  active: AccountUsageInput,
  now: number,
  policy: AutoSwitchPolicy,
  preferredTargets: ReadonlySet<string>,
): AutoSwitchDecision | null {
  const gate = candidateGate(now, policy, preferredTargets);
  const target = rankCandidates(accounts.filter(gate.isCandidate), gate, now)[0];
  if (target === undefined) return null;
  return {
    targetAccountId: target.accountId,
    targetLabel: target.label,
    reason:
      `${target.label} can take work again — back from ${active.label} ` +
      `(${targetBudgetText(target, gate, now)})`,
  };
}

/**
 * Order eligible candidates best first. Soonest weekly reset wins — weekly is the budget. On the
 * same reset moment a REPORTED reset outranks a predicted one (live work goes to the account
 * whose clock we can actually see), then the account with MORE weekly budget remaining (the
 * larger expiring asset), then label so the decision is deterministic. The 5h window
 * deliberately never ranks. Every candidate has a known weekly reset: the gate requires one.
 */
function rankCandidates(
  candidates: AccountUsageInput[],
  gate: CandidateGate,
  now: number,
): AccountUsageInput[] {
  const { weeklyResetAt } = gate;
  const weeklyUsedPct = (a: AccountUsageInput) =>
    weeklyBudget(gate.visibleLimits(a), a, now)?.percent ?? 0;
  const weeklyPredicted = (a: AccountUsageInput) =>
    weeklyBudget(gate.visibleLimits(a), a, now)?.predicted ?? false;
  return [...candidates].sort((a, b) => {
    const resetDelta = (weeklyResetAt(a) as number) - (weeklyResetAt(b) as number);
    if (resetDelta !== 0) return resetDelta;
    const confidenceDelta = Number(weeklyPredicted(a)) - Number(weeklyPredicted(b));
    if (confidenceDelta !== 0) return confidenceDelta;
    const weeklyDelta = weeklyUsedPct(a) - weeklyUsedPct(b);
    if (weeklyDelta !== 0) return weeklyDelta;
    return a.label.localeCompare(b.label);
  });
}

/** "in 2d 3h (predicted), 60% weekly budget left": the chosen target's budget as every reason
 *  states it. The reason ships verbatim to the phone, so a derived reset is labelled there too —
 *  a switch card must never present a prediction as something the endpoint reported. */
function targetBudgetText(target: AccountUsageInput, gate: CandidateGate, now: number): string {
  const budget = weeklyBudget(gate.visibleLimits(target), target, now);
  const reset = gate.weeklyResetAt(target) as number;
  return (
    `in ${humanizeDuration(reset - now)}${budget?.predicted === true ? ' (predicted)' : ''}, ` +
    `${roundPct(100 - (budget?.percent ?? 0))}% weekly budget left`
  );
}

/** One flat-pool decision: the policy as the module header describes it, over the targets
 *  `candidateIds` allows. */
function decideWithin(
  accounts: AccountUsageInput[],
  now: number,
  policy: AutoSwitchPolicy,
  candidateIds: ReadonlySet<string> | undefined,
): AutoSwitchDecision | null {
  const gate = candidateGate(now, policy, candidateIds);
  const { triggerPercent, snapshotAge, lowThreshold, visibleLimits, weeklyResetAt } = gate;

  const active = accounts.find((a) => a.active);
  if (!active) return null;

  const weeklyPredicted = (a: AccountUsageInput) =>
    weeklyBudget(visibleLimits(a), a, now)?.predicted ?? false;

  // No limit data at all means we know nothing — never act on ignorance.
  const activeLimit = worstLimit(visibleLimits(active), now);
  if (activeLimit === undefined) return null;
  const activeWorst = activeLimit.percent;
  // The reason ships to the phone and the audit trail verbatim: it names WHICH limit fired,
  // since "97% used" alone cannot tell a full Fable cap from a spent weekly budget.
  const activeWall = `${roundPct(activeWorst)}% of its ${LIMIT_NOUN[activeLimit.kind]}`;

  const target = rankCandidates(accounts.filter(gate.isCandidate), gate, now)[0];
  if (target === undefined) return null;
  const targetReset = weeklyResetAt(target) as number;
  const targetBudget = targetBudgetText(target, gate, now);

  // Primary trigger: the active account is nearly out of quota. On a stale snapshot the
  // tightened threshold applies; a hop that ONLY the derate explains says so in its reason
  // (the fresh-data phrasing would claim a certainty the numbers don't have).
  if (activeWorst >= lowThreshold(active)) {
    const reason =
      activeWorst < triggerPercent
        ? `${active.label} is at ${activeWall} on usage data ` +
          `${humanizeDuration(snapshotAge(active))} old — hopping preemptively — ` +
          `${target.label} has the soonest weekly reset (${targetBudget})`
        : `${active.label} is at ${activeWall} — ${target.label} has the ` +
          `soonest weekly reset (${targetBudget})`;
    return { targetAccountId: target.accountId, targetLabel: target.label, reason };
  }

  // Greedy trigger: the active account is fine, but someone else's weekly budget expires
  // MATERIALLY sooner (beyond the anti-flap margin) — burn that first. An active account with
  // NO known weekly reset does not outrank a REPORTED expiry (its budget clock is invisible,
  // so any observed expiry is "sooner").
  if (policy.greedy) {
    const baseMarginMs = policy.greedyResetMarginMs ?? DEFAULT_GREEDY_RESET_MARGIN_MS;
    const targetPredicted = weeklyPredicted(target);
    // A predicted target has to clear the wider bar. Clamped upward, mirroring the stale-data
    // trigger: a derived number can only tighten what an unprompted hop must prove.
    const marginMs = targetPredicted
      ? Math.max(
          baseMarginMs,
          policy.greedyPredictedResetMarginMs ?? DEFAULT_GREEDY_PREDICTED_RESET_MARGIN_MS,
        )
      : baseMarginMs;
    const activeReset = weeklyResetAt(active);
    // With no reset on the active account there is no margin to clear, so a prediction has
    // nothing to prove itself against — and greedy would be moving live work on a derived
    // number alone. Only a reported reset may hop into that blind spot; the low-quota trigger
    // above still reaches a predicted candidate when the active account actually runs down.
    const decisive =
      activeReset === undefined ? !targetPredicted : targetReset < activeReset - marginMs;
    if (decisive) {
      const reason =
        `greedy: ${target.label}'s weekly quota expires soonest (${targetBudget})` +
        (activeReset === undefined
          ? ` while ${active.label}'s weekly reset is unknown`
          : ` — ${humanizeDuration(activeReset - targetReset)} before ${active.label}'s`);
      return { targetAccountId: target.accountId, targetLabel: target.label, reason };
    }
  }

  return null;
}

/** The binding constraint's percent — max percent used across the live limits. `undefined`
 *  when nothing usable was reported: for the trigger that means "never act on ignorance", for
 *  a candidate "nothing known to be low". */
function worstPercent(limits: LimitInput[], now: number): number | undefined {
  return worstLimit(limits, now)?.percent;
}

/** Percent of the 5h session window used. No live session limit = no open window = 0. */
function sessionUsedPct(account: AccountUsageInput, now: number): number {
  const session = effectiveLimits(account.limits, now).find((l) => l.kind === 'session');
  return session?.percent ?? 0;
}

/** The account's weekly budget — percent used, next reset, and whether that reset is the
 *  caller's history-derived prediction — by the one fleet-wide rule (see weekly.ts), so the
 *  executor targets the same limit the Plan and Pacing lines describe. Takes the limits the
 *  policy may see rather than reading `account.limits` itself, for the same reason as
 *  `worstPercent`: with the Fable cap opted out it must never rank by, or describe, that cap.
 *  `undefined` when no visible weekly limit exists at all — such an account is never a
 *  candidate (eligibility requires a known weekly reset). */
function weeklyBudget(limits: LimitInput[], account: AccountUsageInput, now: number) {
  return selectWeeklyBudget(limits, now, account.predictedResetAt);
}
