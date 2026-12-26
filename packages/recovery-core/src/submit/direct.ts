// R3 DIRECT submission: `EntryPoint.handleOps([op], beneficiary)` sent by a separate, ordinary, non-delegated EOA that pays the outer gas. The recovery authority never needs ETH and never sends a transaction.
// This is the second of the two places where the real signature leaves the application (inside the calldata of an outer transaction broadcast with a raw-transaction send). Rules:
//   * FEASIBILITY first (`checkDirectFeasibility`, usable BEFORE the recovery signature exists; it needs none and sends nothing): the EOA is not delegated, is no authority of the account and not the account/EntryPoint,
//     is funded for the WORST case (conservative gas bound x maxFeePerGas), the nonce is allocatable, the gas schedule has a validated bound (or an explicit limit). No estimation with a real signature, ever.
//     The no-code rule applies to the SUBMISSION EOA ONLY: EntryPoint v0.9's nonReentrant requires tx.origin == msg.sender and NO code at msg.sender, and a handleOps from an EIP-7702-delegated EOA was
//     observed on a real chain to be mined and REVERT with Reentrancy() (tests/recovery/e2e/r4a.test.mjs). A recovery AUTHENTICATOR is judged by its ECDSA signature and may hold code.
//   * the EXACT serialized outer bytes are verified independently (parse, sender RECOVERED, handleOps of exactly this operation) and held in the in-memory ledger BEFORE they are broadcast (and are exportable);
//   * identical retransmission re-sends those bytes without any signer; FEE REPLACEMENT keeps sender, chain, nonce, destination, value and the exact UserOperation calldata (so NO new Bunker signature is needed),
//     is verified against the previous bytes and needs the EOA's key only;
//   * NO RPC answer ever releases a nonce: only chain consumption (a receipt, or the account's transaction count passing it), the identical retransmission or an explicit same-nonce replacement move on.
import type { Address, Hex } from 'viem';
import { encodeHandleOps, encodeKeys, decodeKeyState } from '../abi.ts';
import { RecoveryError } from '../errors.ts';
import { eip7702DelegateOfCode } from '../hash.ts';
import { sameAddress } from '../hex.ts';
import { calldataGas, computeFees, handleOpsCalldata, SCHEDULE_PRAGUE } from '../plan/gas.ts';
import type { FeePolicy } from '../plan/gas.ts';
import { toPacked } from '../plan/operation.ts';
import type { UnsignedOperation } from '../plan/canonical.ts';
import { RpcError } from '../rpc.ts';
import type { ChainReader, RpcClient } from '../rpc.ts';
import type { ChainBinding } from '../session.ts';
import { assertDistinctFromAuthorities } from './directSigner.ts';
import type { OuterSigner, OuterTxFields } from './directSigner.ts';
import { inspectOuterRaw } from './ledger.ts';
import type { OuterTx, SubmissionLedger } from './ledger.ts';
import { guardBeforeSend, isReadyOperation } from './prepare.ts';
import type { ReadyOperation, SendGuard, SignedOperation } from './prepare.ts';

export const ENTRYPOINT_FIXED_OVERHEAD = 120_000n;
const tokens = (data: Hex): bigint => { let t = 0n; for (let i = 2; i < data.length; i += 2) t += data.slice(i, i + 2) === '00' ? 1n : 4n; return t; };
export class NeedExplicitOuterGas extends RecoveryError { constructor(m: string) { super('need-explicit-outer-gas', m); } }
/**
 * Conservative gas LIMIT of the outer transaction: (intrinsic incl. calldata with a worst-case signature + inner gas (verification + call + 10 000, with the 63/64 rule) + EntryPoint overhead) x 1.05,
 * and never below the EIP-7623 calldata floor. Validated for the Prague schedule only: another schedule needs an explicit limit. The signature is not needed (worst case assumed).
 */
export function outerGasBound(op: Pick<UnsignedOperation, 'sender' | 'nonce' | 'callData' | 'verificationGasLimit' | 'callGasLimit' | 'preVerificationGas' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>, o: { schedule?: string; explicit?: bigint }): { gasLimit: bigint; basis: 'explicit' | 'conservative-bound' } {
  if (o.explicit !== undefined) { if (o.explicit <= 21_000n) throw new RecoveryError('bad-outer-gas', 'the explicit outer gas limit is below the intrinsic gas'); return { gasLimit: o.explicit, basis: 'explicit' }; }
  if (o.schedule !== SCHEDULE_PRAGUE) throw new NeedExplicitOuterGas(`the outer-gas bound is validated only for ${SCHEDULE_PRAGUE}${o.schedule ? `, not for ${o.schedule}` : ''}: give an explicit outer gas limit`);
  const data = handleOpsCalldata(op as UnsignedOperation);
  const intrinsic = 21_000n + calldataGas(data); const floor = 21_000n + 10n * tokens(data);
  const inner = ((op.verificationGasLimit + op.callGasLimit + 10_000n) * 64n + 62n) / 63n;
  const total = ((intrinsic + inner + ENTRYPOINT_FIXED_OVERHEAD) * 105n) / 100n;
  return { gasLimit: total > floor ? total : floor, basis: 'conservative-bound' };
}

export interface FeasibilityCheck { id: string; ok: boolean; detail: string }
export interface DirectFeasibility {
  ready: boolean; problems: string[]; checks: FeasibilityCheck[]; eoa: Address;
  gasLimit?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; worstCaseCost?: bigint; balance?: bigint; nonce?: number; nonceBlockedBy?: string;
}
export interface FeasibilityInput {
  reader: ChainReader; binding: ChainBinding; operation: UnsignedOperation; eoa: Address;
  /** every recovery authority the application knows of (authenticator, replacements, additions, retirements, discovered and exposed authorities) */
  authorities: Iterable<string>;
  schedule?: string; explicitOuterGas?: bigint; fees?: FeePolicy; ledger?: SubmissionLedger;
}
/** the next nonce of the EOA: never below the node's pending count, and BLOCKED while the ledger holds an outer transaction of this EOA that the chain has not consumed (never silently forgotten) */
export async function allocateOuterNonce(reader: ChainReader, eoa: Address, ledger?: SubmissionLedger): Promise<{ nonce: number; blockedBy?: OuterTx }> {
  const [latest, pending] = await Promise.all([reader.getTransactionCount(eoa, 'latest'), reader.getTransactionCount(eoa, 'pending')]);
  const held = (ledger?.outer ?? []).filter((t) => sameAddress(t.from, eoa) && BigInt(t.nonce) >= latest);
  const nonce = Number(pending);
  if (held.length) return { nonce, blockedBy: held.reduce((m, t) => (t.nonce > m.nonce ? t : m)) };
  return { nonce };
}
/**
 * Feasibility of the direct path, BEFORE any recovery signature is requested (nothing here needs a signature; nothing real is sent): sender eligibility, funding, conservative gas bound, nonce, maximum cost.
 * Re-run right before the broadcast: balance, nonce and fees are not part of the recovery signature and may change.
 */
export async function checkDirectFeasibility(p: FeasibilityInput): Promise<DirectFeasibility> {
  const checks: FeasibilityCheck[] = []; const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail });
  const out: DirectFeasibility = { ready: false, problems: [], checks, eoa: p.eoa };
  const b = p.binding;
  if (sameAddress(p.eoa, b.account) || sameAddress(p.eoa, b.entryPoint)) add('eoa-identity', false, 'the submission EOA is the account or the EntryPoint'); else add('eoa-identity', true, 'the submission EOA is neither the account nor the EntryPoint');
  try { assertDistinctFromAuthorities(p.eoa, p.authorities); add('eoa-not-authority', true, 'the submission EOA is not a known recovery authority'); } catch (e) { add('eoa-not-authority', false, (e as Error).message); }
  try {
    const code = await p.reader.getCode(p.eoa, 'latest');
    if (code === '0x') add('eoa-code', true, 'the submission EOA has no code (a plain, non-delegated account)');
    else if (eip7702DelegateOfCode(code)) add('eoa-code', false, 'the submission EOA is EIP-7702 DELEGATED: EntryPoint v0.9 handleOps reverts for a caller that has code (observed on a real chain: Reentrancy(), tests/recovery/e2e/r4a.test.mjs); use a plain EOA');
    else add('eoa-code', false, 'the submission address holds contract code: it is not an EOA');
  } catch (e) { add('eoa-code', false, `its code could not be read (${(e as Error).message.slice(0, 80)})`); }
  try {
    const st = decodeKeyState(await p.reader.call(b.account, encodeKeys(p.eoa), 'latest'));
    add('eoa-not-account-key', st === 0, st === 0 ? 'the submission EOA has never been an authority of this account' : `the submission EOA is (or was) an authority of the account (state ${st}): it must be a different key`);
  } catch (e) { add('eoa-not-account-key', false, `keys(eoa) could not be read (${(e as Error).message.slice(0, 80)})`); }
  let gasLimit: bigint | undefined;
  try { gasLimit = outerGasBound(p.operation, { ...(p.schedule !== undefined ? { schedule: p.schedule } : {}), ...(p.explicitOuterGas !== undefined ? { explicit: p.explicitOuterGas } : {}) }).gasLimit; add('gas-bound', true, `conservative outer gas limit ${gasLimit}`); out.gasLimit = gasLimit; }
  catch (e) { add('gas-bound', false, (e as Error).message); }
  try {
    const head = await p.reader.getBlock('latest'); let tip: bigint | undefined; try { tip = await p.reader.maxPriorityFeePerGas(); } catch { tip = undefined; }
    const f = computeFees(head.baseFeePerGas ?? 1_000_000_000n, tip, p.fees); out.maxFeePerGas = f.maxFeePerGas; out.maxPriorityFeePerGas = f.maxPriorityFeePerGas;
    const bal = await p.reader.getBalance(p.eoa, 'latest'); out.balance = bal;
    if (gasLimit !== undefined) { out.worstCaseCost = gasLimit * f.maxFeePerGas; add('funding', bal >= out.worstCaseCost, bal >= out.worstCaseCost ? `balance ${bal} covers the worst-case outer cost ${out.worstCaseCost} (gas limit ${gasLimit} x maxFeePerGas ${f.maxFeePerGas})` : `the submission EOA holds ${bal} wei but the worst-case outer cost is ${out.worstCaseCost} wei: fund it first`); }
  } catch (e) { add('funding', false, `fees or balance could not be established (${(e as Error).message.slice(0, 100)})`); }
  try {
    const n = await allocateOuterNonce(p.reader, p.eoa, p.ledger); out.nonce = n.nonce;
    if (n.blockedBy) { out.nonceBlockedBy = n.blockedBy.txHash; add('nonce', false, `the ledger holds an outer transaction ${n.blockedBy.txHash} (nonce ${n.blockedBy.nonce}) that the chain has not consumed: retransmit it or replace it at the same nonce; a different transaction is never created over it`); }
    else add('nonce', true, `outer nonce ${n.nonce}`);
  } catch (e) { add('nonce', false, `the nonce could not be read (${(e as Error).message.slice(0, 80)})`); }
  out.problems = checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`); out.ready = out.problems.length === 0; return out;
}

// ---- RPC outcome classification -------------------------------------------------------------------------------------------------------
export type SendOutcome = { kind: 'accepted' | 'rejected' | 'unknown'; detail: string };
const KNOWN = /already known|known transaction|already imported|alreadyknown/i;
const REFUSAL = /exceeds block gas limit|gas limit (is )?(too high|exceeds)|insufficient funds|intrinsic gas too low|max fee per gas less than block base fee|fee cap less than block base fee|(replacement )?transaction underpriced|invalid sender|invalid chain id|oversized data/i;
/** What the RPC SAID, never what happened to the transaction: no outcome here releases a nonce. `rejected` needs an ANSWER with a recognised validation reason; everything else (transport, timeout, 5xx, -32603, "nonce too low") is `unknown`. */
export function classifySend(e: unknown): SendOutcome {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof RpcError && (e.kind === 'rpc' || e.kind === 'range-limit')) {
    if (KNOWN.test(msg)) return { kind: 'accepted', detail: `the node already has it (${msg.slice(0, 100)})` };
    if (/nonce too low/i.test(msg)) return { kind: 'unknown', detail: `${msg.slice(0, 100)} (the nonce was consumed: possibly by this very transaction; look for its receipt)` };
    if (e.rpcCode !== undefined && e.rpcCode !== -32603 && REFUSAL.test(msg)) return { kind: 'rejected', detail: msg.slice(0, 160) };
  }
  return { kind: 'unknown', detail: `${msg.slice(0, 160)}` };
}
const lockedEoas = new Set<string>();
async function withEoa<T>(eoa: Address, f: () => Promise<T>): Promise<T | { state: 'busy'; detail: string }> {
  const k = eoa.toLowerCase(); if (lockedEoas.has(k)) return { state: 'busy', detail: 'another direct submission action of this submission EOA is in progress' };
  lockedEoas.add(k); try { return await f(); } finally { lockedEoas.delete(k); }
}
export type DirectState = 'accepted' | 'rejected' | 'unknown' | 'refused' | 'busy' | 'already-mined';
export interface DirectResult { state: DirectState; detail: string; txHash?: Hex; raw?: Hex; nonce?: number; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gas?: bigint; failures?: { code: string; detail: string }[]; feasibility?: DirectFeasibility;
  /** always false: an RPC answer never releases a nonce */ nonceReleased: false }
const refuse = (detail: string, extra: Partial<DirectResult> = {}): DirectResult => ({ state: 'refused', detail, nonceReleased: false, ...extra });

async function broadcast(chainRpc: RpcClient, ledger: SubmissionLedger, tx: OuterTx, op: SignedOperation): Promise<DirectResult> {
  ledger.disclose({ destination: chainRpc.label, method: 'raw-transaction-send', userOpHash: op.userOpHash });
  let out: SendOutcome;
  try { const r = await chainRpc.request('eth_sendRawTransaction', [tx.raw]); out = typeof r === 'string' && r.toLowerCase() === tx.txHash.toLowerCase() ? { kind: 'accepted', detail: 'accepted by the RPC (not an inclusion)' } : { kind: 'unknown', detail: `the RPC returned ${String(r).slice(0, 80)} instead of the transaction hash ${tx.txHash}` }; }
  catch (e) { out = classifySend(e); }
  tx.broadcast.push({ destination: chainRpc.label, outcome: out.kind, detail: out.detail });
  return { state: out.kind, detail: out.detail, txHash: tx.txHash, raw: tx.raw, nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, gas: tx.gas, nonceReleased: false };
}

/** every outer field of the independently decoded bytes compared with what was intended (R4a: including maxPriorityFeePerGas, value, destination and chain); returns the differing fields */
export function outerFieldDifferences(tx: Pick<OuterTx, 'from' | 'chainId' | 'to' | 'nonce' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas' | 'value' | 'data'>, want: OuterTxFields, signer: Address): string[] {
  const d: string[] = [];
  if (!sameAddress(tx.from, signer)) d.push('sender'); if (tx.chainId !== want.chainId) d.push('chain'); if (!sameAddress(tx.to, want.to)) d.push('destination'); if (tx.nonce !== want.nonce) d.push('nonce');
  if (tx.gas !== want.gas) d.push('gas'); if (tx.maxFeePerGas !== want.maxFeePerGas) d.push('maxFeePerGas'); if (tx.maxPriorityFeePerGas !== want.maxPriorityFeePerGas) d.push('maxPriorityFeePerGas');
  if (tx.value !== want.value) d.push('value'); if (tx.data.toLowerCase() !== want.data.toLowerCase()) d.push('calldata');
  return d;
}
/**
 * The final guard (R4a): the relevant checks run AGAIN after the outer transaction is signed, independently verified and held in memory, as close to the broadcast as practical. When it fails the signed bytes stay in the ledger
 * (inspectable / exportable, recorded as `not-sent`) and nothing is broadcast. Defense in depth only: the race between this check and inclusion remains.
 */
async function guardedBroadcast(op: ReadyOperation, guard: SendGuard, chainRpc: RpcClient, ledger: SubmissionLedger, tx: OuterTx): Promise<DirectResult> {
  const g = await guardBeforeSend(op, guard);
  if (!g.ok) { tx.broadcast.push({ destination: chainRpc.label, outcome: 'not-sent', detail: 'the final guard failed after signing: not broadcast' }); return refuse('the final guard after signing failed: the signed outer transaction is kept (exportable) but NOT broadcast', { failures: g.failures, txHash: tx.txHash, raw: tx.raw, nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, gas: tx.gas }); }
  return broadcast(chainRpc, ledger, tx, op);
}
const dataOf = (op: SignedOperation, beneficiary: Address): Hex => encodeHandleOps([{ ...toPacked(op.operation, op.signature) }], beneficiary);

export interface DirectOptions { schedule?: string; explicitOuterGas?: bigint; fees?: FeePolicy; beneficiary?: Address; authorities: Iterable<string> }
/** Creates ONE outer transaction for the operation, holds its bytes in the ledger, broadcasts it. Refused while the ledger already holds an outer transaction for it (retransmit or replace instead). */
export async function submitDirect(op: ReadyOperation, signer: OuterSigner, chainRpc: RpcClient, reader: ChainReader, ledger: SubmissionLedger, guard: SendGuard, o: DirectOptions): Promise<DirectResult> {
  if (!isReadyOperation(op)) throw new RecoveryError('not-ready', 'only an operation that passed prepareSubmission can be submitted');
  const r = await withEoa(signer.address, async (): Promise<DirectResult> => {
    const g = await guardBeforeSend(op, guard); if (!g.ok) return refuse('the operation no longer passes the checks required before submission', { failures: g.failures });
    if (ledger.newestOuter()) return refuse('an outer transaction for this operation already exists in the session: retransmit the identical bytes, or replace it with higher fees at the same nonce; a different one is never created', { txHash: ledger.newestOuter()!.txHash });
    const feas = await checkDirectFeasibility({ reader, binding: op.binding, operation: op.operation, eoa: signer.address, authorities: o.authorities, ...(o.schedule !== undefined ? { schedule: o.schedule } : {}), ...(o.explicitOuterGas !== undefined ? { explicitOuterGas: o.explicitOuterGas } : {}), ...(o.fees ? { fees: o.fees } : {}), ledger });
    if (!feas.ready) return refuse(`direct submission is not feasible: ${feas.problems.join('; ')}`, { feasibility: feas });
    const fields: OuterTxFields = { chainId: op.binding.chainId, to: op.binding.entryPoint, data: dataOf(op, o.beneficiary ?? signer.address), nonce: feas.nonce!, gas: feas.gasLimit!, maxFeePerGas: feas.maxFeePerGas!, maxPriorityFeePerGas: feas.maxPriorityFeePerGas!, value: 0n };
    const raw = await signer.signOuter(fields);
    const v = await inspectOuterRaw(raw, op);
    if (!v.ok) return refuse(`the signed outer transaction failed independent verification (${v.reason}): nothing was broadcast`);
    const diff = outerFieldDifferences(v.tx, fields, signer.address);
    if (diff.length) return refuse(`the signed outer transaction differs from the intended one (${diff.join('; ')}): nothing was broadcast`);
    const held = ledger.addOuter(v.tx);          // the EXACT bytes are held BEFORE they can reach any network
    return guardedBroadcast(op, guard, chainRpc, ledger, held);
  });
  return 'nonceReleased' in r ? r : { state: 'busy', detail: r.detail, nonceReleased: false };
}

/** the outer transaction mined? (receipt by hash); `consumed`: the EOA's transaction count passed the nonce without OUR receipt (a different transaction used the nonce) */
export async function outerStatus(reader: ChainReader, ledger: SubmissionLedger, tx: OuterTx): Promise<{ state: 'mined-success' | 'mined-reverted' | 'pending-or-unknown' | 'nonce-consumed-by-other'; txHash?: Hex; detail: string }> {
  for (const t of ledger.outerAt(tx.from, tx.nonce)) {
    const rc = await reader.getTransactionReceipt(t.txHash);
    if (rc) return { state: rc.status === 1 ? 'mined-success' : 'mined-reverted', txHash: t.txHash, detail: rc.status === 1 ? 'the outer transaction was mined successfully (the operation outcome is a separate question)' : 'the outer transaction was mined and REVERTED' };
  }
  const latest = await reader.getTransactionCount(tx.from, 'latest');
  if (latest > BigInt(tx.nonce)) return { state: 'nonce-consumed-by-other', detail: `the account's transaction count (${latest}) passed nonce ${tx.nonce} without a receipt of any recorded transaction: another transaction used the nonce` };
  return { state: 'pending-or-unknown', detail: 'no receipt yet: the transaction is pending, not delivered or dropped' };
}

/** Identical retransmission of the NEWEST stored outer bytes (no signer, no key, no new signature of any kind). Refused when the bytes no longer verify, when a receipt exists, or when the nonce was used otherwise. */
export async function retransmitDirect(op: ReadyOperation, chainRpc: RpcClient, reader: ChainReader, ledger: SubmissionLedger, guard: SendGuard): Promise<DirectResult> {
  if (!isReadyOperation(op)) throw new RecoveryError('not-ready', 'only an operation that passed prepareSubmission can be submitted');
  const cur = ledger.newestOuter(); if (!cur) return refuse('no outer transaction was created for this operation: nothing to retransmit');
  const r = await withEoa(cur.from, async (): Promise<DirectResult> => {
    const v = await inspectOuterRaw(cur.raw, op); if (!v.ok || v.tx.txHash.toLowerCase() !== cur.txHash.toLowerCase()) return refuse(`the stored bytes no longer verify as this operation's outer transaction (${v.ok ? 'hash changed' : v.reason})`);
    const st = await outerStatus(reader, ledger, cur);
    if (st.state === 'mined-success' || st.state === 'mined-reverted') return { state: 'already-mined', detail: st.detail, ...(st.txHash ? { txHash: st.txHash } : {}), nonceReleased: false };
    if (st.state === 'nonce-consumed-by-other') return refuse(st.detail);
    const g = await guardBeforeSend(op, guard); if (!g.ok) return refuse('the operation no longer passes the checks required before submission', { failures: g.failures });
    return broadcast(chainRpc, ledger, cur, op);
  });
  return 'nonceReleased' in r ? r : { state: 'busy', detail: r.detail, nonceReleased: false };
}

/** the minimum fee bump a node accepts for a same-nonce replacement (12.5%, rounded up) */
export const bumped = (v: bigint): bigint => (v * 1125n + 999n) / 1000n;
/** Independent check that `next` replaces `prev`: same sender (recovered from the bytes), chain, nonce, destination, value, calldata and gas limit; both fee fields raised by at least 12.5% */
export function verifyOuterReplacement(prev: Pick<OuterTx, 'from' | 'chainId' | 'nonce' | 'to' | 'value' | 'data' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>, next: Pick<OuterTx, 'from' | 'chainId' | 'nonce' | 'to' | 'value' | 'data' | 'gas' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>, top?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): { ok: boolean; problems: string[] } {
  const p: string[] = [];
  if (!sameAddress(prev.from, next.from)) p.push('the replacement is signed by another sender'); if (prev.chainId !== next.chainId) p.push('the chain differs'); if (prev.nonce !== next.nonce) p.push('the nonce differs');
  if (!sameAddress(prev.to, next.to)) p.push('the destination differs'); if (prev.value !== next.value) p.push('the value differs'); if (prev.data.toLowerCase() !== next.data.toLowerCase()) p.push('the calldata (the exact UserOperation) differs');
  if (prev.gas !== next.gas) p.push('the gas limit differs');
  const base = top ?? prev;
  if (next.maxFeePerGas < bumped(base.maxFeePerGas)) p.push('maxFeePerGas is not raised by at least 12.5%'); if (next.maxPriorityFeePerGas < bumped(base.maxPriorityFeePerGas)) p.push('maxPriorityFeePerGas is not raised by at least 12.5%');
  return { ok: p.length === 0, problems: p };
}
/**
 * Same-nonce FEE replacement of the newest outer transaction: needs the submission EOA's key, NOT the recovery authority: the UserOperation (and its signature) are untouched. Ownership is established from the stored
 * bytes (recovered sender must be this signer), the nonce must be unconsumed, the bump is computed from the HIGHEST fees recorded at that nonce, and the result is verified against the previous bytes before it is held and broadcast.
 */
export async function replaceOuterFees(op: ReadyOperation, signer: OuterSigner, chainRpc: RpcClient, reader: ChainReader, ledger: SubmissionLedger, guard: SendGuard, fees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<DirectResult> {
  if (!isReadyOperation(op)) throw new RecoveryError('not-ready', 'only an operation that passed prepareSubmission can be submitted');
  const prev = ledger.newestOuter(); if (!prev) return refuse('no outer transaction exists for this operation: nothing to replace');
  const r = await withEoa(signer.address, async (): Promise<DirectResult> => {
    const v = await inspectOuterRaw(prev.raw, op); if (!v.ok) return refuse(`the stored outer transaction does not verify (${v.reason}): nothing is replaced`);
    if (!sameAddress(v.tx.from, signer.address)) return refuse(`the stored outer transaction was signed by ${v.tx.from}, not by this submission EOA ${signer.address}: it cannot be replaced from here`);
    const st = await outerStatus(reader, ledger, prev);
    if (st.state !== 'pending-or-unknown') return refuse(st.detail);
    const g = await guardBeforeSend(op, guard); if (!g.ok) return refuse('the operation no longer passes the checks required before submission', { failures: g.failures });
    const same = ledger.outerAt(prev.from, prev.nonce);
    const top = { maxFeePerGas: same.reduce((m, t) => (t.maxFeePerGas > m ? t.maxFeePerGas : m), 0n), maxPriorityFeePerGas: same.reduce((m, t) => (t.maxPriorityFeePerGas > m ? t.maxPriorityFeePerGas : m), 0n) };
    let maxFee = fees?.maxFeePerGas ?? bumped(top.maxFeePerGas); let tip = fees?.maxPriorityFeePerGas ?? bumped(top.maxPriorityFeePerGas);
    if (maxFee < bumped(top.maxFeePerGas)) maxFee = bumped(top.maxFeePerGas); if (tip < bumped(top.maxPriorityFeePerGas)) tip = bumped(top.maxPriorityFeePerGas);
    if (tip > maxFee) maxFee = tip;
    const bal = await reader.getBalance(signer.address, 'latest'); if (bal < prev.gas * maxFee) return refuse(`the submission EOA holds ${bal} wei, below the worst-case cost ${prev.gas * maxFee} of the replacement`);
    const intended: OuterTxFields = { chainId: prev.chainId, to: prev.to, data: prev.data, nonce: prev.nonce, gas: prev.gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, value: 0n };
    const raw = await signer.signOuter(intended);
    const nv = await inspectOuterRaw(raw, op); if (!nv.ok) return refuse(`the replacement failed independent verification (${nv.reason}): nothing was broadcast`);
    const diff = outerFieldDifferences(nv.tx, intended, signer.address);
    if (diff.length) return refuse(`the signed replacement differs from the intended one (${diff.join('; ')}): nothing was broadcast`);
    const rep = verifyOuterReplacement(v.tx, nv.tx, top); if (!rep.ok) return refuse(`the replacement does not preserve the original transaction (${rep.problems.join('; ')}): nothing was broadcast`);
    const held = ledger.addOuter(nv.tx);
    return guardedBroadcast(op, guard, chainRpc, ledger, held);
  });
  return 'nonceReleased' in r ? r : { state: 'busy', detail: r.detail, nonceReleased: false };
}
