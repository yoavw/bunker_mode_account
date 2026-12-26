// Lock-out rules (R2_SPEC section 4, rules (a)-(f)): an INDEPENDENT, stricter re-implementation of @bunker/core `checkKeyOutcome` (which is a test oracle: test/oracle/lockout.test.ts
// compares both on a shared table of cases). Pure: it simulates, over the states read from the chain, (1) the mandatory validation-time rotation and (2) the two call shapes
// of the recovery application (`addKeys` then `retireKeys`, executed in that order), then checks what remains. EVERY problem is reported, not just the first.
//   (a) at least one remaining active authority that the user can control with an evidence-backed control path, (and not exposed unless the user overrode that);
//   (b) the replacement is active in the result and is not in the retire set;
//   (c) the retire set excludes the replacement and the additions (it MAY include the authenticator: redundant and harmless, and known-compromised authorities);
//   (d) every addition is in state 0 (never authorized) and passes the address rules;
//   (e) when the user asked for an independent fallback: at least one controllable active authority OTHER than the replacement remains;
//   (f) only the call shapes of R2_SPEC section 1 (the builder constructs nothing else; verify.ts and the importer re-check the decoded calldata).
import type { Address } from 'viem';
import { ZERO_ADDRESS } from '../hex.ts';
import { strengthOf } from './types.ts';
import type { ControlEvidence, ControlStrength, KeyState, LockoutSummary, Refusal } from './types.ts';

const lc = (a: string): string => a.toLowerCase();
export interface LockoutInput {
  authenticator: Address; replacement: Address; additions: readonly Address[]; retirements: readonly Address[];
  /** keys() at one pinned block for EVERY address involved and every other enumerated authority; `null` = unreadable. A missing entry is NEVER read as state 0. */
  states: ReadonlyMap<string, KeyState | null>;
  /** control evidence by address (lower-case key): addresses without an entry are not known to be controlled */
  controls: ReadonlyMap<string, ControlEvidence>;
  /** addresses with recorded exposure that the user did NOT explicitly override */
  exposed: ReadonlySet<string>;
  requireFallback?: boolean;
}
export interface LockoutResult { refusals: Refusal[]; warnings: string[]; summary: LockoutSummary }

export function evaluateLockout(i: LockoutInput): LockoutResult {
  const refusals: Refusal[] = []; const warnings: string[] = [];
  const add = (r: Refusal) => { if (!refusals.some((x) => x.code === r.code && x.role === r.role && lc(x.address ?? '') === lc(r.address ?? ''))) refusals.push(r); };
  const st = new Map<string, KeyState | 3>();   // 3 = unknown (matches no rule)
  const base = new Map<string, KeyState | null>([...i.states].map(([k, v]) => [lc(k), v]));
  const controls = new Map<string, ControlEvidence>([...i.controls].map(([k, v]) => [lc(k), v]));
  const exposed = new Set([...i.exposed].map(lc));
  const before = (a: Address): KeyState | null | undefined => base.get(lc(a));
  const get = (a: Address): KeyState | 3 => { const v = st.get(lc(a)); return v === undefined ? 3 : v; };
  for (const [k, v] of base) st.set(k, v === null ? 3 : v);
  const need = (a: Address, role: Refusal['role']) => {
    const v = before(a);
    if (v === undefined || v === null) add({ code: 'state-unreadable', role, address: a, detail: `no authoritative keys() result for ${a}: a missing state is never read as state 0` });
  };
  const { authenticator: A, replacement: R } = i;

  // (1) the mandatory rotation, as the contract does it in validation
  need(A, 'authenticator'); need(R, 'replacement');
  if (before(A) !== undefined && before(A) !== null && before(A) !== 1) add({ code: 'authenticator-not-active', role: 'authenticator', address: A, detail: `the authenticating authority ${A} is not active (state ${before(A)}): the account would reject its signature` });
  if (lc(R) === ZERO_ADDRESS) add({ code: 'address-zero', role: 'replacement', address: R, detail: 'the replacement is the zero address' });
  else if (lc(R) === lc(A)) add({ code: 'address-is-authenticator', role: 'replacement', address: R, detail: 'the replacement equals the authenticating authority' });
  else if (before(R) !== undefined && before(R) !== null && before(R) !== 0) add({ code: 'address-not-fresh', role: 'replacement', address: R, detail: `the replacement ${R} is not in state 0 (state ${before(R)}): the contract refuses it` });
  if (exposed.has(lc(R))) add({ code: 'address-exposed', role: 'replacement', address: R, detail: `the replacement ${R} has recorded exposure; state 0 is necessary but not sufficient` });
  st.set(lc(A), 2); st.set(lc(R), 1);

  // (d) additions: addKeys executes first (shape order of R2_SPEC section 1); a duplicate or an address that is not in state 0 makes the whole execution revert
  const seen = new Set<string>([lc(R)]);
  for (const a of i.additions) {
    need(a, 'addition');
    if (lc(a) === ZERO_ADDRESS) { add({ code: 'address-zero', role: 'addition', address: a, detail: 'an addition is the zero address (addKeys would revert)' }); continue; }
    if (lc(a) === lc(A)) { add({ code: 'address-is-authenticator', role: 'addition', address: a, detail: `the addition ${a} is the authenticating authority (state 2 after the rotation: addKeys would revert)` }); continue; }
    if (seen.has(lc(a))) { add({ code: 'address-duplicate', role: 'addition', address: a, detail: `${a} appears more than once among the replacement and additions (addKeys would revert)` }); continue; }
    seen.add(lc(a));
    const v = before(a);
    if (v !== undefined && v !== null && v !== 0) add({ code: 'address-not-fresh', role: 'addition', address: a, detail: `the addition ${a} is not in state 0 (state ${v}): addKeys would revert and undo the whole execution` });
    else if (v === 0) { if (exposed.has(lc(a))) add({ code: 'address-exposed', role: 'addition', address: a, detail: `the addition ${a} has recorded exposure` }); st.set(lc(a), 1); }
  }
  // (c) retirements: retireKeys is idempotent and moves 0/1/2 to 2; the replacement and the additions may not be retired by the same plan
  const retSeen = new Set<string>(); const addSet = new Set(i.additions.map(lc));
  for (const r of i.retirements) {
    if (lc(r) === ZERO_ADDRESS) { add({ code: 'address-zero', role: 'retirement', address: r, detail: 'the retire list contains the zero address' }); continue; }
    need(r, 'retirement');
    if (retSeen.has(lc(r))) add({ code: 'retire-duplicate', role: 'retirement', address: r, detail: `${r} is listed twice among the retirements` });
    retSeen.add(lc(r));
    if (lc(r) === lc(R)) add({ code: 'retire-replacement', role: 'retirement', address: r, detail: `the retire set contains the replacement ${r}: it would not be active after the operation` });
    else if (addSet.has(lc(r))) add({ code: 'retire-addition', role: 'retirement', address: r, detail: `the retire set contains the addition ${r}: the plan would authorize and retire the same authority` });
    else if (lc(r) === lc(A)) warnings.push(`${r} is the authenticating authority: retiring it again is redundant (the mandatory rotation already retires it)`);
    else if (before(r) === 0) warnings.push(`${r} is in state 0 (never authorized on this account): retiring it permanently forbids authorizing it later`);
    st.set(lc(r), 2);
  }
  // (b) the replacement survives
  if (lc(R) !== ZERO_ADDRESS && get(R) !== 1 && !refusals.some((x) => x.code === 'retire-replacement')) add({ code: 'replacement-not-active-after', role: 'replacement', address: R, detail: `the replacement ${R} would not be active after this operation (state ${get(R)})` });

  // (a) / (e) what remains
  const active = [...st.entries()].filter(([, v]) => v === 1).map(([k]) => k);
  const controllable = active.filter((a) => controls.has(a) && !exposed.has(a));
  if (controllable.length === 0) add({ code: 'no-controllable-authority', role: 'plan', detail: active.length === 0 ? 'no authority would remain active' : `${active.length} authority(ies) would remain active but none of them has an evidence-backed control path that is also free of recorded exposure: the account could be locked out (this application cannot recover an account from a seed alone)` });
  else if (i.requireFallback && controllable.filter((a) => a !== lc(R)).length === 0) add({ code: 'no-independent-fallback', role: 'plan', detail: 'an independent fallback was requested, but no controllable active authority other than the replacement would remain' });
  const unknownActive = active.filter((a) => !controls.has(a));
  if (unknownActive.length > 0) warnings.push(`${unknownActive.length} authority(ies) would remain active without a known control path: ${unknownActive.join(', ')}`);

  const rank: Record<ControlStrength, number> = { verified: 0, pending: 1, claimed: 2 };
  const ctl = controllable.map((a) => { const e = controls.get(a)!; return { address: a as Address, kind: e.kind, strength: strengthOf(e) }; });
  const assurance: LockoutSummary['assurance'] = ctl.length === 0 ? 'claimed' : ctl.reduce<ControlStrength>((best, c) => (rank[c.strength] < rank[best] ? c.strength : best), 'claimed');
  return { refusals, warnings, summary: {
    activeAfter: active as Address[], controllableAfter: ctl, assurance,
    finalStates: [...st.entries()].filter(([, v]) => v !== 3).map(([address, state]) => ({ address: address as Address, state: state as 0 | 1 | 2 })).sort((x, y) => (x.address < y.address ? -1 : 1)),
    securedClaim: false, note: 'This is the state among the authorities this application examined. Undiscovered authorities cannot be excluded: the account is NOT claimed to be secured.' } };
}
