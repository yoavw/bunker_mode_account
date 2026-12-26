// R6b: the UNFINISHED plans of a session (plans that still hold their reservations) as something the user can SEE and act on. A session file records plans as small records (no operation, no
// signature), so after an import a reservation can exist with no plan object in the page; this module derives, from the records alone, a plain summary and the only safe action:
//   * a plan that never reached a signing request (status `reserved`, outcome `none`, no exposure record for its operation) may be DISCARDED: its replacement and additions become free again;
//   * a plan with a recorded signing attempt (intent, uncertain/declined outcome, an export for external signing) or a signature keeps its reservation and the exposure of its authority BY DESIGN: it is never
//     released here (a signature may exist outside this page; uncertainty is exposure). The user continues with another address, or with the saved operation file.
// Pure functions over the in-memory session; nothing is signed, sent or stored.
import type { Address, Hex } from 'viem';
import { allExposureEvidence, updatePlan } from '../session.ts';
import type { ExposureLevel, PlanRecord, SessionState } from '../session.ts';
import type { SessionRef } from './reserve.ts';

/** prepared: reserved, nothing was ever put in front of a signer or exported. attempted: a signing request was (or may have been) made or the operation was exported: no signature is known. signed: a signature exists. submitted: it was also submitted. */
export type UnfinishedState = 'prepared' | 'attempted' | 'signed' | 'submitted';
export interface UnfinishedPlan {
  planId: string; account: Address; authenticator: Address; replacement: Address; additions: Address[]; retirements: Address[]; userOpHash?: Hex;
  state: UnfinishedState; status: PlanRecord['status']; outcome: PlanRecord['outcome'];
  /** exposure of the authenticating authority that this plan accounts for (`null`: none) */
  exposure: ExposureLevel | null;
  /** only a plan that never reached a signing request can be discarded (and then its reservation is released) */
  canDiscard: boolean;
  /** the plan was abandoned earlier but its reservation stays (an attempt was recorded) */
  abandoned: boolean;
}
const lc = (a: string): string => a.toLowerCase();

/** does the session hold an explicit exposure record (for example "exported for external signing") for this plan's operation? Such a plan counts as attempted. */
function hasExportRecord(s: SessionState, p: PlanRecord): boolean {
  if (!p.userOpHash) return false;
  return allExposureEvidence(s).some((e) => lc(e.planHash) === lc(p.userOpHash!) && lc(e.address) === lc(p.authenticator) && e.chainId === s.chainId && lc(e.account) === lc(s.account));
}
export function unfinishedState(s: SessionState, p: PlanRecord): UnfinishedState {
  if (p.status === 'submitted' || p.status === 'included') return 'submitted';
  if (p.status === 'signed' || p.outcome === 'signed') return 'signed';
  if (p.status === 'intent-recorded' || p.outcome !== 'none' || hasExportRecord(s, p)) return 'attempted';
  return 'prepared';
}
/** the plans of THIS account that still hold reservations and are not finished (an included plan is finished). Order: the session's order. */
export function unfinishedPlans(s: SessionState): UnfinishedPlan[] {
  const out: UnfinishedPlan[] = [];
  for (const p of s.plans) {
    if (p.status === 'included') continue;
    const st = unfinishedState(s, p);
    // a plan abandoned before any attempt no longer holds anything
    if (p.abandoned && st === 'prepared') continue;
    out.push({ planId: p.planId, account: s.account, authenticator: p.authenticator, replacement: p.replacement, additions: [...p.additions], retirements: [...p.retirements], ...(p.userOpHash ? { userOpHash: p.userOpHash } : {}),
      state: st, status: p.status, outcome: p.outcome, exposure: st === 'signed' || st === 'submitted' ? 'exposed' : st === 'attempted' ? 'possibly-exposed' : null, canDiscard: st === 'prepared', abandoned: p.abandoned });
  }
  return out;
}
export type DiscardResult = 'released' | 'kept-after-attempt' | 'unknown';
/** discards an unfinished plan by id: a plan that never reached a signing request is abandoned and releases its reservations; an attempted or signed plan changes NOTHING (reservation and exposure stay in force) */
export function discardUnfinished(ref: SessionRef, planId: string): DiscardResult {
  const p = ref.state.plans.find((x) => x.planId === planId); if (!p) return 'unknown';
  if (unfinishedState(ref.state, p) !== 'prepared') return 'kept-after-attempt';
  ref.state = updatePlan(ref.state, planId, { abandoned: true }); return 'released';
}
