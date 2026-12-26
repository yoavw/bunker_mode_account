// Classification of what a plan's operation did to the key states (R0 section 8.6, R2_SPEC section 1): READ-ONLY, from keys() at one pinned block through the reader. The mandatory
// rotation happens in VALIDATION; `addKeys`/`retireKeys` happen in EXECUTION, which can revert after validation succeeded. After inclusion (or any time) this reports, per authority, what the
// chain says, whether the ROTATION is confirmed, and whether the additional changes are confirmed: `incomplete` means the rotation happened but some intended change did not
// (the authenticator is retired and the replacement active while e.g. a compromised authority is STILL ACTIVE). The account is never reported as secured by this.
// `continuationInput` turns an incomplete result into planner input for a continuation plan authenticated by the replacement (or another controllable authority).
import type { Address } from 'viem';
import type { ChainReader } from '../rpc.ts';
import { readKeyStates } from './eligibility.ts';
import type { KeyState, ReplacementChoice, ControlEvidence } from './types.ts';

export type ExecutionStatus = 'not-executed' | 'complete' | 'incomplete' | 'inconsistent' | 'unreadable';
export interface AuthorityOutcome { address: Address; role: 'authenticator' | 'replacement' | 'addition' | 'retirement'; state: KeyState | null; confirmed: boolean; note: string }
export interface ExecutionClassification {
  block: bigint; status: ExecutionStatus;
  /** the validation-time rotation: authenticator retired (2) AND replacement active (1) */
  rotation: 'confirmed' | 'not-confirmed' | 'partial' | 'unreadable';
  /** the execution-time changes (addKeys: state 1, retireKeys: state 2) */
  additional: 'confirmed' | 'not-confirmed' | 'partial' | 'none-planned' | 'unreadable';
  authorities: AuthorityOutcome[];
  remainingAdditions: Address[]; remainingRetirements: Address[];
  /** additions that are active although this operation did not (or may not) have authorized them: shown, not assumed to be ours */
  uncertainties: string[];
  statement: string;
}
const lc = (a: string): string => a.toLowerCase();

/** the part of a plan the classification needs: a `Plan` and a signed operation of an imported artifact both satisfy it */
export interface ClassifiablePlan { binding: { account: Address }; authenticator: { address: Address }; replacement: { address: Address }; additions: readonly { address: Address }[]; retirements: readonly Address[] }
export interface ContinuablePlan extends ClassifiablePlan { replacement: { address: Address; control: ControlEvidence }; additions: readonly { address: Address; method: ReplacementChoice['method']; path?: string; device?: 'ledger' | 'trezor'; control: ControlEvidence }[] }
export async function classifyExecution(plan: ClassifiablePlan, reader: ChainReader, block: bigint): Promise<ExecutionClassification> {
  const addrs = [plan.authenticator.address, plan.replacement.address, ...plan.additions.map((a) => a.address), ...plan.retirements];
  let st: Map<string, KeyState | null>;
  try { st = await readKeyStates(reader, plan.binding.account, addrs, block); } catch { st = new Map(); }
  const get = (a: Address): KeyState | null => st.get(lc(a)) ?? null;
  const out: AuthorityOutcome[] = []; const unc: string[] = [];
  const A = get(plan.authenticator.address), R = get(plan.replacement.address);
  out.push({ address: plan.authenticator.address, role: 'authenticator', state: A, confirmed: A === 2, note: A === 2 ? 'retired' : A === 1 ? 'STILL ACTIVE: the operation did not execute (or was replaced)' : 'unexpected state' });
  out.push({ address: plan.replacement.address, role: 'replacement', state: R, confirmed: R === 1, note: R === 1 ? 'active' : R === 0 ? 'not authorized' : 'unexpected state' });
  const remAdd: Address[] = [], remRet: Address[] = [];
  for (const a of plan.additions) { const s = get(a.address); out.push({ address: a.address, role: 'addition', state: s, confirmed: s === 1, note: s === 1 ? 'active' : s === 0 ? 'NOT authorized' : 'unexpected state' }); if (s !== 1) remAdd.push(a.address); }
  for (const r of plan.retirements) { const s = get(r); out.push({ address: r, role: 'retirement', state: s, confirmed: s === 2, note: s === 2 ? 'retired' : s === 1 ? 'STILL ACTIVE' : 'never authorized' }); if (s !== 2) remRet.push(r); }
  const unreadable = out.some((o) => o.state === null);
  const rotation: ExecutionClassification['rotation'] = A === null || R === null ? 'unreadable' : A === 2 && R === 1 ? 'confirmed' : A === 1 && R === 0 ? 'not-confirmed' : 'partial';
  const adds = out.filter((o) => o.role === 'addition'), rets = out.filter((o) => o.role === 'retirement'); const planned = adds.length + rets.length;
  const done = [...adds, ...rets].filter((o) => o.confirmed).length;
  const additional: ExecutionClassification['additional'] = [...adds, ...rets].some((o) => o.state === null) ? 'unreadable' : planned === 0 ? 'none-planned' : done === planned ? 'confirmed' : done === 0 ? 'not-confirmed' : 'partial';
  let status: ExecutionStatus;
  if (unreadable) status = 'unreadable';
  else if (rotation === 'not-confirmed') status = additional === 'confirmed' || additional === 'partial' ? 'inconsistent' : 'not-executed';
  else if (rotation === 'confirmed') status = additional === 'confirmed' || additional === 'none-planned' ? 'complete' : 'incomplete';
  else status = 'inconsistent';
  if (rotation === 'confirmed' && additional !== 'confirmed' && additional !== 'none-planned') unc.push('The rotation was confirmed but the additional changes were not all applied (the execution may have reverted after validation). Compromised authorities that were meant to be retired may STILL BE ACTIVE.');
  if (rotation !== 'confirmed') unc.push('Key states say nothing about WHO caused them: a state equal to the plan could also come from another operation.');
  for (const o of adds) if (o.state === 1 && rotation !== 'confirmed') unc.push(`${o.address} is active although the rotation is not confirmed: it may have been authorized by another operation.`);
  return { block, status, rotation, additional, authorities: out, remainingAdditions: remAdd, remainingRetirements: remRet, uncertainties: unc,
    statement: status === 'complete' ? 'The planned key states hold at this block. Undiscovered authorities cannot be excluded: this is not a claim that the account is secured.' : status === 'incomplete' ? 'INCOMPLETE: the rotation happened, some intended changes did not. A continuation plan is needed.' : status === 'not-executed' ? 'The operation has not changed any key state at this block.' : status === 'unreadable' ? 'Some key states could not be read: nothing can be concluded.' : 'The key states are inconsistent with the plan: read the per-authority notes.' };
}
/** Planner input for a CONTINUATION plan after an incomplete execution: the replacement becomes the authenticator (the user's explicit choice still applies: the caller decides whether to use it), the changes that did not happen are asked again. A NEW replacement is still required from the user. */
export function continuationInput(plan: ContinuablePlan, c: ExecutionClassification): { authenticator: { address: Address; control: ControlEvidence }; additions: ReplacementChoice[]; retirements: Address[]; alreadyActive: Address[]; note: string } {
  const stillAdd = c.authorities.filter((o) => o.role === 'addition' && o.state === 0).map((o) => o.address);
  const already = c.authorities.filter((o) => o.role === 'addition' && o.state === 1).map((o) => o.address);
  const additions: ReplacementChoice[] = plan.additions.filter((a) => stillAdd.some((x) => lc(x) === lc(a.address))).map((a) => ({ address: a.address, method: a.method, ...(a.path ? { path: a.path } : {}), ...(a.device ? { device: a.device } : {}), ...(a.method === 'pasted' ? { statedIndependentAccess: true } : {}), ...(a.method === 'generated' ? { backupVerified: a.control.kind === 'verified-backup' } : {}) }));
  const retirements = c.authorities.filter((o) => o.role === 'retirement' && o.state !== 2).map((o) => o.address);
  return { authenticator: { address: plan.replacement.address, control: { kind: plan.replacement.control.kind, ...(plan.replacement.control.detail ? { detail: plan.replacement.control.detail } : {}) } }, additions, retirements, alreadyActive: already,
    note: 'The continuation is authenticated by the earlier replacement, which retires in turn: choose a NEW replacement. Additions that are already active were not (re)authorized by this plan.' };
}
