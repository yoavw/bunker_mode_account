// Wallet-side key-outcome safety check (decision D10 resolved, 2026-12-07). The contract keeps no active-key counter and does not stop a
// call list from retiring every signing key; THIS check is the mandatory protection in the standard wallet and recovery workflows.
// It simulates the expected key states after (1) the mandatory validation-time rotation, then (2) every self-call of the execution in order.
// It is a wallet safety check, not a guarantee: arbitrary application calls, upgrades, concurrent operations and unknown signing
// authorities can make the real outcome unpredictable (reported as `unpredictable`, never silently ignored).
import { toFunctionSelector } from 'viem';
import type { Address, Hex } from 'viem';
import { decodeAddKeys, decodeRetireKeys, type Call, ZERO_ADDRESS } from './rotation.ts';

export type KeyState = 0 | 1 | 2;
export interface KeyOutcomeInput {
  account: Address;
  /** the signer that authenticates (retired by validation) */
  signer: Address;
  /** the replacement signer authorised by validation */
  next: Address;
  /** authoritative on-chain `keys(address)` results (read from the chain by the caller) for EVERY address involved: the signer, `next`, and every address in an addKeys/retireKeys call. A missing entry is a blocking problem; it is never read as state 0 (eligible). */
  states: ReadonlyMap<string, KeyState> | Record<string, KeyState>;
  /** addresses whose private keys THIS wallet can derive and use (e.g. derived from the user's seed): needed so that "some address is active" is not mistaken for "I can still sign" */
  controlled: readonly Address[];
  /** addresses whose public key may already be exposed (pending/unresolved signed operations, other chains' use of the same key, previously signed data) */
  exposed?: readonly Address[];
  calls: readonly Call[];
}
export interface KeyOutcome {
  finalStates: Map<string, KeyState>;
  /** blocking problems: the standard workflows refuse to prepare or sign the operation */
  problems: string[];
  /** addresses whose authoritative state was required but absent from the input */
  missingStates: string[];
  /** non-blocking, shown prominently */
  warnings: string[];
  /** true when some call could change signing authority in a way this check cannot model (upgrade, nested execution, unknown self-call) */
  unpredictable: boolean;
}

const lc = (a: string) => a.toLowerCase();
const SEL_UPGRADE = toFunctionSelector('upgradeToAndCall(address,bytes)');
const SEL_EXECUTE = toFunctionSelector('execute(address,uint256,bytes)');
const SEL_BATCH = toFunctionSelector('executeBatch((address,uint256,bytes)[])');
/** functions of the account that do not touch signing authority; any other call of the account to itself is reported as unanalysed, not assumed harmless */
const KNOWN_HARMLESS_SELF = new Set<string>([toFunctionSelector('addSignedHash(bytes32)'), toFunctionSelector('addDeposit()')]);

export function checkKeyOutcome(i: KeyOutcomeInput): KeyOutcome {
  const st = new Map<string, KeyState>();
  const entries = i.states instanceof Map ? [...i.states.entries()] : Object.entries(i.states);
  for (const [k, v] of entries) st.set(lc(k), v);
  const problems: string[] = [];
  const missing = new Set<string>();
  // an absent entry is NOT state 0: it is reported and the address is treated as ineligible (state 3 = unknown, matches no rule)
  const get = (a: string): KeyState | 3 => {
    const v = st.get(lc(a));
    if (v === undefined) {
      if (lc(a) !== ZERO_ADDRESS) missing.add(lc(a));
      return 3;
    }
    return v;
  };
  const warnings: string[] = [];
  let unpredictable = false;
  const exposed = new Set((i.exposed ?? []).map(lc));
  const controlled = new Set(i.controlled.map(lc));

  // (1) mandatory rotation (validation): the same rules as the contract
  if (get(i.signer) !== 1) problems.push(`signer ${i.signer} is not active on-chain (state ${get(i.signer)})`);
  if (lc(i.next) === ZERO_ADDRESS) problems.push('replacement signer is the zero address');
  else if (get(i.next) !== 0) problems.push(`replacement signer ${i.next} is not in state 0 (state ${get(i.next)})`);
  if (exposed.has(lc(i.next))) problems.push(`replacement signer ${i.next} may already be exposed; its on-chain state 0 is necessary but not sufficient`);
  if (!controlled.has(lc(i.next))) warnings.push(`replacement signer ${i.next} is not controlled by this wallet`);
  st.set(lc(i.signer), 2);
  st.set(lc(i.next), 1);

  // (2) execution, in order; an atomic batch that fails is undone as a whole, so every failing-by-rule call is a problem (the operation would revert)
  i.calls.forEach((c, n) => {
    const self = lc(c.target) === lc(i.account);
    if (!self) return; // a call to another address cannot change key state: retireKeys/addKeys are self-only
    const sel = c.data.slice(0, 10).toLowerCase();
    const add = decodeAddKeys(c.data as Hex);
    const ret = decodeRetireKeys(c.data as Hex);
    if (add) {
      for (const k of add) {
        if (lc(k) === ZERO_ADDRESS) problems.push(`call ${n}: addKeys with the zero address would revert the execution`);
        else if (get(k) !== 0) problems.push(`call ${n}: addKeys(${k}) would revert: key is in state ${get(k)}`);
        else if (exposed.has(lc(k))) problems.push(`call ${n}: addKeys(${k}) refused: that key may already be exposed`);
        else st.set(lc(k), 1);
        if (!controlled.has(lc(k))) warnings.push(`call ${n}: added key ${k} is not controlled by this wallet`);
      }
    } else if (ret) {
      for (const k of ret) {
        if (lc(k) === ZERO_ADDRESS) problems.push(`call ${n}: retireKeys lists the zero address`);
        else get(k); // the state is required (recorded as missing if absent) even though retireKeys is idempotent
        st.set(lc(k), 2);
      }
    } else if (sel === SEL_UPGRADE) {
      unpredictable = true;
      warnings.push(`call ${n}: implementation upgrade: the account's later behaviour and key rules are no longer those of the bunker implementation`);
    } else if (sel === SEL_EXECUTE || sel === SEL_BATCH) {
      unpredictable = true;
      warnings.push(`call ${n}: nested execution is not analysed`);
    } else if (c.data.length > 2 && !KNOWN_HARMLESS_SELF.has(sel)) {
      unpredictable = true;
      warnings.push(`call ${n}: unrecognised call to the account itself (${sel}) is not analysed`);
    }
  });

  // (3) the user must retain a usable key they actually control, and the replacement must survive
  if (lc(i.next) !== ZERO_ADDRESS && get(i.next) !== 1) problems.push(`the replacement signer ${i.next} would not be active after this operation (state ${get(i.next)}): accidental retirement`);
  const usable = [...st.entries()].filter(([a, v]) => v === 1 && controlled.has(a) && !exposed.has(a));
  if (usable.length === 0) problems.push('no active, unexposed signing key controlled by this wallet would remain: the account could be locked out');
  const activeUnknown = [...st.entries()].filter(([a, v]) => v === 1 && !controlled.has(a));
  if (activeUnknown.length > 0) warnings.push(`${activeUnknown.length} active key(s) are not controlled by this wallet: ${activeUnknown.map(([a]) => a).join(', ')}`);
  for (const a of missing) problems.push(`no authoritative keys() result supplied for ${a}: missing state is never treated as state 0 (eligible)`);
  return { finalStates: st, problems, missingStates: [...missing], warnings, unpredictable };
}
