// The SHARED table of lock-out cases: used by plan.lockout.test.ts (expected refusal codes of the independent implementation) and by oracle/lockout.test.ts (decision compared with
// @bunker/core `checkKeyOutcome`). `stricter`: the recovery rules refuse a case the wallet check accepts (R2_SPEC section 4 is stricter); `oursOnly`: a rule the wallet check lacks.
import { getAddress } from 'viem';
import type { Address } from 'viem';
import { addr } from './helpers.ts';
import { evaluateLockout } from '../src/plan/lockout.ts';
import type { ControlEvidence } from '../src/plan/types.ts';

export const L = { A: getAddress(addr(0xa11ce001)), B: getAddress(addr(0xb0b00002)), C: getAddress(addr(0xc0ffee03)), X: getAddress(addr(0xf1ab1e01)), Y: getAddress(addr(0xf1ab1e02)), Z: getAddress(addr(0xf1ab1e03)), R: getAddress(addr(0xe5ca1e04)), U: getAddress(addr(0xdeadbeef)), ZERO: getAddress(addr(0)) } as const;
type N = keyof typeof L;
export interface LockCase {
  name: string; auth?: N; repl: N; adds?: N[]; rets?: N[];
  /** keys() by name; a name missing here has NO state (never read as 0) */
  states: Partial<Record<N, 0 | 1 | 2>>;
  /** addresses with a control path (the replacement and additions are listed explicitly) */
  controlled: N[]; exposed?: N[];
  refuse: boolean; codes?: string[]; stricter?: boolean; oursOnly?: boolean; requireFallback?: boolean;
}
export const LOCK_CASES: LockCase[] = [
  { name: 'plain rotation, B stays active and controlled', repl: 'R', states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: false },
  { name: 'retire everything: the replacement and the other authority', repl: 'R', rets: ['B', 'R'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['retire-replacement'] },
  { name: 'retire the replacement', repl: 'R', rets: ['R'], states: { A: 1, R: 0 }, controlled: ['R'], refuse: true, codes: ['retire-replacement'] },
  { name: 'no controllable authority remains (nothing controlled)', repl: 'R', states: { A: 1, B: 1, R: 0 }, controlled: [], refuse: true, codes: ['no-controllable-authority'] },
  { name: 'only unknown authorities remain (B active but not controlled; the replacement is not controlled)', repl: 'R', rets: [], states: { A: 1, B: 1, C: 1, R: 0 }, controlled: ['A'], refuse: true, codes: ['no-controllable-authority'] },
  { name: 'the replacement is controlled but exposed: not usable', repl: 'R', states: { A: 1, R: 0 }, controlled: ['R'], exposed: ['R'], refuse: true, codes: ['address-exposed', 'no-controllable-authority'] },
  { name: 'the only controlled remaining authority is exposed', repl: 'R', states: { A: 1, B: 1, R: 0 }, controlled: ['B'], exposed: ['B'], refuse: true, codes: ['no-controllable-authority'] },
  { name: 'authenticator retired', repl: 'R', states: { A: 2, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['authenticator-not-active'] },
  { name: 'authenticator never authorized', repl: 'R', states: { A: 0, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['authenticator-not-active'] },
  { name: 'replacement is the zero address', repl: 'ZERO', states: { A: 1, B: 1 }, controlled: ['B'], refuse: true, codes: ['address-zero'] },
  { name: 'replacement is active', repl: 'B', states: { A: 1, B: 1 }, controlled: ['B'], refuse: true, codes: ['address-not-fresh'] },
  { name: 'replacement is retired', repl: 'C', states: { A: 1, B: 1, C: 2 }, controlled: ['B', 'C'], refuse: true, codes: ['address-not-fresh'] },
  { name: 'replacement is the authenticator', repl: 'A', states: { A: 1, B: 1 }, controlled: ['B'], refuse: true, codes: ['address-is-authenticator'] },
  { name: 'additions are fine and controlled', repl: 'R', adds: ['X', 'Y'], states: { A: 1, B: 1, R: 0, X: 0, Y: 0 }, controlled: ['B', 'R', 'X'], refuse: false },
  { name: 'duplicate additions', repl: 'R', adds: ['X', 'X'], states: { A: 1, B: 1, R: 0, X: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-duplicate'] },
  { name: 'addition equals the replacement', repl: 'R', adds: ['R'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-duplicate'] },
  { name: 'addition equals the authenticator', repl: 'R', adds: ['A'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-is-authenticator'] },
  { name: 'addition is active (state 1)', repl: 'R', adds: ['B'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-not-fresh'] },
  { name: 'addition is retired (state 2)', repl: 'R', adds: ['C'], states: { A: 1, B: 1, C: 2, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-not-fresh'] },
  { name: 'addition is the zero address', repl: 'R', adds: ['ZERO'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-zero'] },
  { name: 'addition is exposed', repl: 'R', adds: ['X'], states: { A: 1, B: 1, R: 0, X: 0 }, controlled: ['B', 'R'], exposed: ['X'], refuse: true, codes: ['address-exposed'] },
  { name: 'retire an unknown address (never mentioned by any log, state 0 read from the chain): allowed', repl: 'R', rets: ['U'], states: { A: 1, B: 1, R: 0, U: 0 }, controlled: ['B', 'R'], refuse: false },
  { name: 'retire a never-authorized address (0 -> 2): allowed', repl: 'R', rets: ['X'], states: { A: 1, B: 1, R: 0, X: 0 }, controlled: ['B', 'R'], refuse: false },
  { name: 'retire the authenticator again: harmless', repl: 'R', rets: ['A'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: false },
  { name: 'retire a known compromised authority and keep the controlled one', repl: 'R', rets: ['B'], states: { A: 1, B: 1, R: 0 }, controlled: ['R'], refuse: false },
  { name: 'retire an already retired authority (idempotent)', repl: 'R', rets: ['C'], states: { A: 1, B: 1, C: 2, R: 0 }, controlled: ['B', 'R'], refuse: false },
  { name: 'retire an address whose state is unknown (no keys() result): never read as 0', repl: 'R', rets: ['U'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['state-unreadable'] },
  { name: 'the authenticator has no state at all', repl: 'R', states: { B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['state-unreadable'] },
  { name: 'retire the zero address', repl: 'R', rets: ['ZERO'], states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['address-zero'] },
  { name: 'retire an addition (authorize and retire the same authority)', repl: 'R', adds: ['X'], rets: ['X'], states: { A: 1, B: 1, R: 0, X: 0 }, controlled: ['B', 'R'], refuse: true, codes: ['retire-addition'], stricter: true },
  { name: 'duplicate retirements (idempotent on chain, refused as sloppy)', repl: 'R', rets: ['B', 'B'], states: { A: 1, B: 1, R: 0 }, controlled: ['R'], refuse: true, codes: ['retire-duplicate'], stricter: true },
  { name: 'many changes at once, still valid', repl: 'R', adds: ['X', 'Y', 'Z'], rets: ['B', 'C', 'U'], states: { A: 1, B: 1, C: 2, R: 0, X: 0, Y: 0, Z: 0, U: 0 }, controlled: ['R', 'X'], refuse: false },
  { name: 'unknown active authorities remain next to a controlled one: allowed with a warning', repl: 'R', states: { A: 1, B: 1, C: 1, R: 0 }, controlled: ['R'], refuse: false },
  { name: 'an independent fallback was requested but only the replacement is controlled', repl: 'R', states: { A: 1, B: 1, R: 0 }, controlled: ['R'], refuse: true, codes: ['no-independent-fallback'], oursOnly: true, requireFallback: true },
  { name: 'an independent fallback was requested and B is controlled', repl: 'R', states: { A: 1, B: 1, R: 0 }, controlled: ['B', 'R'], refuse: false, requireFallback: true },
];
export const a = (n: N): Address => L[n];

export function runLockout(c: LockCase) {
  const states = new Map(Object.entries(c.states).map(([k, v]) => [L[k as keyof typeof L].toLowerCase(), v as 0 | 1 | 2]));
  const controls = new Map<string, ControlEvidence>(c.controlled.map((k) => [L[k].toLowerCase(), { kind: 'imported-key' as const }]));
  return evaluateLockout({ authenticator: a(c.auth ?? 'A'), replacement: a(c.repl), additions: (c.adds ?? []).map(a), retirements: (c.rets ?? []).map(a), states, controls, exposed: new Set((c.exposed ?? []).map((k) => L[k].toLowerCase())), ...(c.requireFallback ? { requireFallback: true } : {}) });
}
