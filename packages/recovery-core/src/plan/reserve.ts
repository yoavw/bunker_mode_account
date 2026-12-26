// In-memory session handling of plans (R0 section 9, R2_SPEC section 10): reservation, intent, outcomes. The session state itself is the immutable value of recovery-core/session.ts;
// `SessionRef` is the small mutable holder of the RUNNING application (nothing is stored anywhere). The INTENT is recorded BEFORE any signer is invoked or an unsigned package is
// exported, because the application cannot know whether a signature was produced.
import type { Address, Hex } from 'viem';
import { RecoveryError } from '../errors.ts';
import { addPlan, recordExposure, SessionConflictError, updatePlan } from '../session.ts';
import type { Conflict, PlanRecord, SessionState } from '../session.ts';
import type { Plan } from './types.ts';

export interface SessionRef { state: SessionState; /** plan hashes for which the user EXPLICITLY asked to retry the identical plan (consumed by one signing attempt) */ retryAuthorized: Set<string> }
export const createSessionRef = (state: SessionState): SessionRef => ({ state, retryAuthorized: new Set() });
/** the plan id used in the session: derived from the plan hash, so the same plan is the same id everywhere */
export const planIdOf = (plan: Pick<Plan, 'planHash'>): string => `p-${plan.planHash.slice(2, 14)}`;
export const recordOf = (state: SessionState, plan: Pick<Plan, 'planHash'>): PlanRecord | undefined => state.plans.find((p) => p.planId === planIdOf(plan));

/** Reserves the plan's replacement and additions in the session (idempotent for the same plan). Exposure overrides recorded in the plan waive only the exposed-authority conflict of THOSE addresses. */
export function reservePlan(ref: SessionRef, plan: Plan): { ok: true; planId: string } | { ok: false; conflicts: Conflict[] } {
  const id = planIdOf(plan); const have = recordOf(ref.state, plan);
  if (have) return { ok: true, planId: id };
  try {
    ref.state = addPlan(ref.state, { planId: id, authenticator: plan.authenticator.address, replacement: plan.replacement.address, additions: plan.additions.map((a) => a.address), retirements: [...plan.retirements], userOpHash: plan.userOpHash },
      { allowExposed: plan.overrides.exposure.map((o) => o.address) });
    return { ok: true, planId: id };
  } catch (e) { if (e instanceof SessionConflictError) return { ok: false, conflicts: e.conflicts }; throw e; }
}
/** abandoning a plan before any intent releases its reservations; after an intent it changes nothing about exposure or reservations (see session.ts) */
export function abandon(ref: SessionRef, plan: Plan): void { const r = recordOf(ref.state, plan); if (r) ref.state = updatePlan(ref.state, r.planId, { abandoned: true }); }

/** records the INTENT (status `intent-recorded`: the authenticator is now possibly exposed) */
export function recordIntent(ref: SessionRef, plan: Plan): { ok: true } | { ok: false; conflicts: Conflict[] } {
  const r = reservePlan(ref, plan); if (!r.ok) return r;
  ref.state = updatePlan(ref.state, r.planId, { status: 'intent-recorded', userOpHash: plan.userOpHash });
  return { ok: true };
}
export function recordExportForSigning(ref: SessionRef, plan: Plan, source: string): void {
  ref.state = recordExposure(ref.state, { address: plan.authenticator.address, account: plan.binding.account, chainId: plan.binding.chainId, planHash: plan.userOpHash, kind: 'exported-for-external-signing', source: source.slice(0, 200) });
}
export type SigningResult = 'signed' | 'declined' | 'uncertain';
export function recordOutcome(ref: SessionRef, plan: Plan, outcome: SigningResult, note?: string): void {
  const id = planIdOf(plan); if (!recordOf(ref.state, plan)) throw new RecoveryError('no-intent', 'an outcome cannot be recorded before the intent');
  ref.state = outcome === 'signed' ? updatePlan(ref.state, id, { status: 'signed', outcome: 'signed' }) : updatePlan(ref.state, id, { outcome: outcome === 'declined' ? 'declined-reported' : 'uncertain' });
  if (note) { const i = ref.state.plans.findIndex((p) => p.planId === id); if (i >= 0 && !ref.state.plans[i]!.note) ref.state = { ...ref.state, plans: ref.state.plans.map((p, k) => (k === i ? { ...p, note: note.slice(0, 256) } : p)) }; }
}
/** the user explicitly asks to retry the IDENTICAL reviewed plan after a declined/uncertain outcome (never automatic). Refused for a signed plan (reuse the signed operation) or an unknown plan. */
export function retryIdentical(ref: SessionRef, planHash: Hex): { ok: true } | { ok: false; reason: 'unknown-plan' | 'already-signed' | 'no-earlier-attempt' } {
  const rec = ref.state.plans.find((p) => p.planId === `p-${planHash.slice(2, 14)}`);
  if (!rec) return { ok: false, reason: 'unknown-plan' };
  if (rec.outcome === 'signed' || rec.status === 'signed') return { ok: false, reason: 'already-signed' };
  if (rec.status === 'reserved') return { ok: false, reason: 'no-earlier-attempt' };
  ref.retryAuthorized.add(planHash.toLowerCase()); return { ok: true };
}
export const hasEarlierAttempt = (ref: SessionRef, plan: Plan): boolean => { const r = recordOf(ref.state, plan); return !!r && r.status !== 'reserved'; };
export type { Address };
