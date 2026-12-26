// Independent verification (R2_SPEC section 6), run before review AND immediately before signing. It trusts NOTHING the planner computed: the operation that will be hashed is taken
// from `plan.operation`, its callData is RE-DECODED and compared field by field with the plan, the userOpHash is RECOMPUTED, the plan hash is recomputed from the portable body, and
// (with a reader) the chain is read AGAIN at a fresh block: authenticator still active, replacement/additions still unused, nonce unchanged, implementation still trusted, pinned block
// still canonical, funding sufficient. Every failure is reported with a stable code; any failure aborts signing.
import type { Address, Hex } from 'viem';
import { decodeKeyState, encodeKeys } from '../abi.ts';
import { verifyChainIdentity } from '../chainIdentity.ts';
import { classifyImplementation } from '../implementation.ts';
import { ENTRYPOINT_V09 } from '../hash.ts';
import { sameAddress } from '../hex.ts';
import type { ChainReader } from '../rpc.ts';
import { computePlanHash } from './canonical.ts';
import type { PlanBody, UnsignedOperation } from './canonical.ts';
import type { ChainBinding } from '../session.ts';
import { fundingReport, maxAuthorizedFee, VERIFICATION_GAS_BOUNDS } from './gas.ts';
import type { GasSchedule } from './gas.ts';
import { decodeRecoveryCallData, operationUserOpHash, readFunding, readNonce } from './operation.ts';
import type { Plan } from './types.ts';

export type VerifyCode =
  | 'plan-hash-mismatch' | 'binding-invalid' | 'sender-mismatch' | 'operation-shape' | 'replacement-mismatch' | 'additions-mismatch' | 'retirements-mismatch' | 'replacements-record-mismatch' | 'hash-mismatch'
  | 'invariant-violated' | 'verification-gas-below-bound' | 'fee-arithmetic-mismatch'
  | 'chain-mismatch' | 'genesis-mismatch' | 'entrypoint-identity' | 'fresh-block-reorged' | 'fresh-block-unreadable' | 'fresh-block-behind' | 'pinned-block-changed' | 'authenticator-not-active' | 'stale-nonce' | 'replacement-no-longer-fresh' | 'implementation-untrusted' | 'funding-insufficient' | 'reader-required';
export interface VerifyFailure { code: VerifyCode; detail: string }
export interface VerifyCheck { id: string; ok: boolean; detail: string }
export interface VerifyOutcome {
  ok: boolean; failures: VerifyFailure[]; checks: VerifyCheck[];
  /** the userOpHash RECOMPUTED from `plan.operation`: the ONLY digest a signer may be given */
  userOpHash: Hex | null;
  /** the fresh block the chain checks were made at (null: static checks only) */
  freshBlock: { number: bigint; hash: Hex } | null;
}
const lc = (a: string): string => a.toLowerCase();
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => lc(x) === lc(b[i]!));

/** the portable body RE-BUILT from the plan object (as the exporter would write it) */
export function bodyOfPlan(plan: Plan): PlanBody {
  return { binding: plan.binding, operation: plan.operation, userOpHash: plan.userOpHash, replacements: [plan.replacement, ...plan.additions].map((r) => ({ address: r.address, method: r.method, ...(r.path !== undefined ? { path: r.path } : {}) })),
    authenticator: plan.authenticator.address, additions: plan.additions.map((a) => a.address), retirements: [...plan.retirements], pinnedBlock: plan.pinnedBlock.number, pinnedBlockHash: plan.pinnedBlock.hash };
}

/** Static checks only (no chain access): everything that must hold for the plan object itself. */
export function verifyPlanStatic(plan: Plan): VerifyOutcome {
  const failures: VerifyFailure[] = []; const checks: VerifyCheck[] = [];
  const check = (id: string, ok: boolean, code: VerifyCode, detail: string) => { checks.push({ id, ok, detail }); if (!ok) failures.push({ code, detail }); };
  let hash: Hex | null = null;
  try {
    const b = plan.binding;
    check('binding', Number.isSafeInteger(b.chainId) && b.chainId > 0 && sameAddress(b.entryPoint, ENTRYPOINT_V09), 'binding-invalid', `chain ${b.chainId}, EntryPoint ${b.entryPoint} (only EntryPoint v0.9 is supported)`);
    check('plan-hash', computePlanHash(bodyOfPlan(plan)).toLowerCase() === plan.planHash.toLowerCase(), 'plan-hash-mismatch', 'the plan hash is recomputed from the canonical body');
    check('sender', sameAddress(plan.operation.sender, b.account), 'sender-mismatch', 'the operation sender is the account');
    hash = operationUserOpHash(plan.operation, b);
    check('user-op-hash', hash.toLowerCase() === plan.userOpHash.toLowerCase(), 'hash-mismatch', 'the userOpHash is recomputed from the operation that will be signed');
    const d = decodeRecoveryCallData(plan.operation.callData, b.account);
    if (!d.ok) check('call-shape', false, 'operation-shape', d.reason);
    else {
      check('call-shape', true, 'operation-shape', 'callData is exactly rotateAndExecute(R, [addKeys?, retireKeys?]) on the account');
      check('replacement', sameAddress(d.replacement, plan.replacement.address), 'replacement-mismatch', `callData names ${d.replacement}, the reviewed replacement is ${plan.replacement.address}`);
      check('additions', sameList(d.additions, plan.additions.map((a) => a.address)), 'additions-mismatch', 'the addKeys list equals the reviewed additions');
      check('retirements', sameList(d.retirements, plan.retirements), 'retirements-mismatch', 'the retireKeys list equals the reviewed retirements');
    }
    const body = bodyOfPlan(plan);
    check('replacement-records', body.replacements.length === 1 + body.additions.length && sameAddress(body.replacements[0]!.address, plan.replacement.address), 'replacements-record-mismatch', 'the replacement records match');
    // invariants of the rules (independent of the planner): no overlap that the contract or the lock-out rules forbid
    const R = lc(plan.replacement.address), A = lc(plan.authenticator.address); const adds = plan.additions.map((x) => lc(x.address)); const rets = plan.retirements.map(lc);
    const all = [R, ...adds]; const inv: string[] = [];
    if (R === A) inv.push('replacement equals the authenticator');
    if (new Set(all).size !== all.length) inv.push('duplicate replacement/addition'); if (new Set(rets).size !== rets.length) inv.push('duplicate retirement');
    if (rets.includes(R)) inv.push('the replacement is retired'); if (adds.some((a) => rets.includes(a))) inv.push('an addition is retired'); if (adds.includes(A)) inv.push('the authenticator is an addition');
    check('invariants', inv.length === 0, 'invariant-violated', inv.length ? inv.join('; ') : 'no overlap between authenticator, replacement, additions and retirements beyond the allowed redundancy');
    const sched = plan.gas.verification.schedule as GasSchedule | undefined;
    if (sched !== undefined) check('verification-gas', plan.operation.verificationGasLimit >= VERIFICATION_GAS_BOUNDS[sched], 'verification-gas-below-bound', `verificationGasLimit ${plan.operation.verificationGasLimit} vs the validated bound ${VERIFICATION_GAS_BOUNDS[sched]}`);
    check('fee-arithmetic', maxAuthorizedFee(plan.operation) === plan.fees.maxAuthorizedFee, 'fee-arithmetic-mismatch', 'the reviewed maximum fee equals (verification + call + preVerification gas) x maxFeePerGas');
  } catch (e) { failures.push({ code: 'operation-shape', detail: `the plan could not be verified: ${e instanceof Error ? e.message.slice(0, 160) : 'error'}` }); }
  return { ok: failures.length === 0, failures, checks, userOpHash: hash, freshBlock: null };
}

export interface FreshInput {
  binding: ChainBinding; authenticator: Address;
  /** replacement and additions: must still be in state 0 (a plan that is ALREADY executed is a different question: see submit/complete.ts) */
  fresh: readonly Address[];
  operation: UnsignedOperation;
  /** the plan's pinned block (a plan only); absent for an imported operation whose pinned block is not part of the decision */
  pinned?: { number: bigint; hash: Hex };
}
/**
 * FRESH chain checks shared by plan verification (before signing) and submission (R3, before anything is sent): chain id, GENESIS hash and canonical EntryPoint v0.9 RUNTIME identity
 * (verifyChainIdentity, at the fresh block), the pinned block (when given), authenticator still active, replacement/additions still unused, nonce, implementation, funding, and finally the
 * fresh block is re-read to detect a reorganization DURING the grouped reads. Failures are appended to `out`.
 */
export async function freshChainChecks(reader: ChainReader, i: FreshInput, out: VerifyOutcome): Promise<void> {
  const fail = (code: VerifyCode, detail: string) => { out.failures.push({ code, detail }); out.checks.push({ id: code, ok: false, detail }); out.ok = false; };
  const pass = (id: string, detail: string) => out.checks.push({ id, ok: true, detail });
  const b = i.binding; const account = b.account;
  try {
    if ((await reader.chainId()) !== BigInt(b.chainId)) { fail('chain-mismatch', 'the reader is connected to another chain than the plan'); return; }
    pass('chain-id', 'eth_chainId equals the plan binding');
    let head: { number: bigint; hash: Hex };
    try { const h = await reader.getBlock('latest'); head = { number: h.number, hash: h.hash }; } catch (e) { fail('fresh-block-unreadable', `the latest block could not be read: ${e instanceof Error ? e.message.slice(0, 100) : 'error'}`); return; }
    out.freshBlock = head;
    if (i.pinned && head.number < i.pinned.number) fail('fresh-block-behind', `the latest block ${head.number} is behind the plan's pinned block ${i.pinned.number}`);
    else pass('fresh-block', `fresh block ${head.number}`);
    // genesis hash and the canonical EntryPoint runtime code, at the fresh block (the shared chain-identity verifier; no factory: the account is judged through its implementation below)
    const idr = await verifyChainIdentity(reader, { expectedChainId: b.chainId, genesisHash: b.genesisHash, entryPoint: b.entryPoint, block: head.number });
    for (const c of idr.checks) {
      if (c.id === 'genesis-hash') { if (c.status === 'pass') pass('genesis-hash', c.detail); else fail('genesis-mismatch', `chain identity: ${c.detail}`); }
      if (c.id === 'entrypoint-code') { if (c.status === 'pass') pass('entrypoint-runtime', c.detail); else fail('entrypoint-identity', `EntryPoint identity: ${c.detail}`); }
    }
    if (i.pinned) {
      try { const pinned = await reader.getBlock(i.pinned.number); if (pinned.hash.toLowerCase() !== i.pinned.hash.toLowerCase()) fail('pinned-block-changed', 'the pinned block of the plan is no longer the canonical block at that height (reorganization): the plan rests on replaced state'); else pass('pinned-block', 'the pinned block hash is unchanged'); }
      catch (e) { fail('fresh-block-unreadable', `the pinned block could not be re-read: ${e instanceof Error ? e.message.slice(0, 100) : 'error'}`); }
    }
    const n = head.number;
    const addrs: Address[] = [i.authenticator, ...i.fresh];
    const res = await reader.callMany(addrs.map((a) => ({ to: account, data: encodeKeys(a) })), n);
    const st = res.map((r) => (r.ok ? decodeKeyState(r.value) : null));
    if (st[0] === 1) pass('authenticator-active', `the authenticator is ACTIVE at block ${n}`); else fail('authenticator-not-active', `the authenticator ${i.authenticator} is not active at the fresh block ${n} (state ${st[0] ?? 'unreadable'})`);
    st.slice(1).forEach((s, k) => { const a = addrs[k + 1]!; if (s === 0) pass(`fresh-${a}`, `${a} is still in state 0`); else fail('replacement-no-longer-fresh', `${a} is no longer in state 0 at block ${n} (state ${s ?? 'unreadable'})`); });
    const nonce = await readNonce(reader, b.entryPoint, account, n);
    if (nonce === i.operation.nonce) pass('nonce', `the EntryPoint nonce (lane 0) is still ${nonce}`); else fail('stale-nonce', `the EntryPoint nonce is ${nonce}, the operation was built for ${i.operation.nonce}: another operation was included`);
    const impl = await classifyImplementation(reader, account, n);
    if (impl.classification === 'trusted-current') pass('implementation', 'the account implementation is still a recognized build'); else fail('implementation-untrusted', `the account implementation is classified "${impl.classification}" at block ${n}`);
    const f = await readFunding(reader, b.entryPoint, account, n); const fr = fundingReport(f.deposit, f.balance, maxAuthorizedFee(i.operation));
    if (fr.sufficient) pass('funding', `deposit ${f.deposit} + balance ${f.balance} cover the maximum fee ${fr.maxFee}`); else fail('funding-insufficient', `deposit ${f.deposit} and balance ${f.balance} do not cover the maximum fee ${fr.maxFee} (short by ${fr.shortfall})`);
    // the fresh block must STILL be canonical after the grouped reads (a reorganization during the verification invalidates what was just read)
    try { const again = await reader.getBlock(n); if (again.hash.toLowerCase() !== head.hash.toLowerCase()) fail('fresh-block-reorged', `block ${n} changed its hash while the chain state was being read (reorganization): everything read from it is void; verify again`); else pass('fresh-block-canonical', `block ${n} kept its hash after the grouped reads`); }
    catch (e) { fail('fresh-block-unreadable', `the fresh block could not be re-read after the grouped reads: ${e instanceof Error ? e.message.slice(0, 100) : 'error'}`); }
  } catch (e) { fail('fresh-block-unreadable', `the chain could not be read: ${e instanceof Error ? e.message.slice(0, 160) : 'error'}`); }
}

/** Static checks plus a FRESH read of the chain through the reader (see `freshChainChecks`). Without a reader only the static checks run, and `requireFresh` makes that a failure. */
export async function verifyPlan(plan: Plan, reader?: ChainReader, opts: { requireFresh?: boolean } = {}): Promise<VerifyOutcome> {
  const out = verifyPlanStatic(plan);
  if (!reader) { if (opts.requireFresh) { out.ok = false; out.failures.push({ code: 'reader-required', detail: 'a fresh chain read is required before signing' }); } return out; }
  await freshChainChecks(reader, { binding: plan.binding, authenticator: plan.authenticator.address, fresh: [plan.replacement.address, ...plan.additions.map((a) => a.address)], operation: plan.operation, pinned: plan.pinnedBlock }, out);
  out.ok = out.failures.length === 0; return out;
}
