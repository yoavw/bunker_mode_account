// Submission of an ALREADY SIGNED operation: through a bundler or directly to the EntryPoint. Retransmitting the same signed operation, through
// another bundler or directly, needs no device and no new signature. A real signature leaves the process only here, as the actual submission
// (no estimation, no simulation request). A rejected submission is still treated as a possible exposure event (the signature was disclosed).
import { keccak256 } from 'viem';
import type { Address, Hex, LocalAccount } from 'viem';
import { ENTRYPOINT_V09, ZERO_ADDRESS, type GasSchedule } from '@bunker/core';
import { entryPointAbi, readKeyState, encodeHandleOps, type Client } from './chain.ts';
import { computeFees, outerGasBound, type FeePolicy } from './estimate/index.ts';
import type { ExposureJournal } from './exposure.ts';
import { reconcile, type Finality } from './monitor.ts';
import type { ImplementationPolicy } from './implementation.ts';
import type { LockPort } from './locks.ts';
import { allocateEoaNonce, assertCarriesOperation, classifySendError, endpointOf, submitLockName, validateStoredRaw, type SendOutcome } from './eoa-tx.ts';
import { knownOuterTxs } from './exposure.ts';
import type { OpFields, SignedUserOp } from './types.ts';
import { opHash, packOp, rpcForm } from './userop.ts';

function requireJournalled(journal: ExposureJournal, signed: SignedUserOp, chainId: number, entryPoint: Address): Hex {
  const h = opHash(signed, chainId, entryPoint);
  const rec = journal.ledger().ops.get(h);
  if (!rec?.signature || rec.signature.toLowerCase() !== signed.signature.toLowerCase()) throw new Error('this signed operation is not in the journal: only operations signed through signPrepared can be submitted (the signature must be persisted before it leaves the process)');
  return h;
}

export async function sendToBundler(p: { journal: ExposureJournal; url: string; signed: SignedUserOp; chainId: number; entryPoint?: Address; fetchImpl?: typeof fetch }): Promise<{ ok: boolean; userOpHash?: Hex; error?: string; kind?: 'rejected' | 'transport' | 'mismatch' }> {
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  await p.journal.sync(); // a stale view must not decide what is submitted
  const h = requireJournalled(p.journal, p.signed, p.chainId, entryPoint);
  const channel = `bundler:${p.url}`;
  await p.journal.appendDurable('submit.attempt', { userOpHash: h, channel }); // the signature may leave only after THIS write met the durability contract
  try {
    const res = await (p.fetchImpl ?? fetch)(p.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendUserOperation', params: [rpcForm(p.signed, p.signed.signature), entryPoint] }) });
    const j = (await res.json()) as { result?: Hex; error?: { message: string; code?: number } };
    if (j.error) { await p.journal.append('submit.result', { userOpHash: h, channel, ok: false, kind: 'rejected', detail: `rejected: ${j.error.message}` }); return { ok: false, kind: 'rejected', error: j.error.message }; }
    if (j.result && j.result.toLowerCase() !== h.toLowerCase()) { await p.journal.append('submit.result', { userOpHash: h, channel, ok: false, kind: 'mismatch', detail: `bundler returned a different hash ${j.result}` }); return { ok: false, kind: 'mismatch', error: `bundler returned hash ${j.result}, expected ${h}` }; }
    await p.journal.append('submit.result', { userOpHash: h, channel, ok: true, detail: 'accepted by the bundler (not an inclusion)' });
    return { ok: true, userOpHash: h };
  } catch (e) {
    // the request may or may not have reached the bundler: the signature is assumed disclosed
    await p.journal.append('submit.result', { userOpHash: h, channel, ok: false, kind: 'transport', detail: `transport error: ${(e as Error).message}` });
    return { ok: false, kind: 'transport', error: (e as Error).message };
  }
}

export interface DirectReadiness { ready: boolean; problems: string[]; outerGasLimit?: bigint; worstCaseCost?: bigint; eoa?: Address; balance?: bigint }
/**
 * Feasibility of the DIRECT path, established BEFORE a bunker signature is requested (nothing here needs, or could use, a signature: the calldata
 * bound assumes a worst-case 65-byte signature). Checks: a usable submission EOA, a supported outer-gas bound for the gas schedule (or an explicit limit),
 * a computable fee, and a conservative funding check (gas limit × the maxFeePerGas the outer transaction would use). The outer nonce, fees and the balance
 * are re-read right before the actual submission; they are not part of the bunker signature and may change. Does not guarantee future conditions.
 */
export async function checkDirectReadiness(p: { client: Client; op: Readonly<OpFields>; eoaAddress: Address | null; schedule: GasSchedule; beneficiary?: Address; fees?: FeePolicy; explicitOuterGas?: bigint }): Promise<DirectReadiness> {
  const problems: string[] = [];
  if (!p.eoaAddress) problems.push('no usable submission EOA (none configured, or its key could not be unlocked)');
  let gasLimit: bigint | undefined;
  try { gasLimit = outerGasBound(p.op, { schedule: p.schedule, beneficiary: p.beneficiary ?? p.eoaAddress ?? undefined, explicit: p.explicitOuterGas }).gasLimit; } catch (e) { problems.push((e as Error).message); }
  let worst: bigint | undefined; let balance: bigint | undefined;
  try {
    const f = await computeFees(p.client, p.fees);
    if (gasLimit !== undefined) worst = gasLimit * f.maxFeePerGas;
    if (p.eoaAddress) balance = await p.client.getBalance({ address: p.eoaAddress });
    if (worst !== undefined && balance !== undefined && balance < worst) problems.push(`submission EOA ${p.eoaAddress} holds ${balance} wei but a conservative outer transaction can cost up to ${worst} wei (gas limit ${gasLimit} × maxFeePerGas ${f.maxFeePerGas}); fund it first`);
  } catch (e) { problems.push(`could not establish outer transaction fees or the EOA balance: ${(e as Error).message.split('\n')[0]}`); }
  return { ready: problems.length === 0, problems, outerGasLimit: gasLimit, worstCaseCost: worst, eoa: p.eoaAddress ?? undefined, balance };
}

export interface DirectResult { sent: boolean; txHash?: Hex; skipped?: string; outerGas?: bigint; outerNonce?: number; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }
export async function sendDirect(p: {
  client: Client; journal: ExposureJournal; eoa: LocalAccount; signed: SignedUserOp; chainId: number; entryPoint?: Address; schedule: GasSchedule;
  beneficiary?: Address; fees?: FeePolicy; explicitOuterGas?: bigint; finality?: Finality; implementations: ImplementationPolicy;
  /** replace this outer transaction of ours: same nonce, fees bumped by at least 12.5% */
  replaceOuter?: { nonce: number; /** ignored: the bump is computed from the journal under the lock (kept so existing callers still compile) */ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
  /** explicit outer fees (testing and manual control; e.g. a deliberately low first attempt that must be replaced). Not part of the bunker signature. */
  feeOverride?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint };
  /** serialises direct submission per submission EOA across contexts (the EOA's nonce is shared state): without it two contexts could send two different outer transactions */
  locks?: LockPort;
}): Promise<DirectResult> {
  if (p.locks) return p.locks.runExclusive(submitLockName(p.eoa.address), () => sendDirectLocked(p));
  return sendDirectLocked(p);
}
async function sendDirectLocked(p: Parameters<typeof sendDirect>[0]): Promise<DirectResult> {
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  await p.journal.sync(); // under the lock: what other contexts did (including an outer transaction for this very operation) is visible before anything is sent
  const h = requireJournalled(p.journal, p.signed, p.chainId, entryPoint);
  // re-check before every (re)send: an operation already included, or a signer already retired, turns this into a no-op
  const obs = await reconcile(p.client, p.journal, h, p.finality, p.implementations);
  if (obs.included) return { sent: false, skipped: `already included (${obs.executionSucceeded ? 'execution succeeded' : 'execution reverted, rotation persisted'})` };
  if (obs.nonceUsedByOther) return { sent: false, skipped: 'the nonce was consumed by a different operation' };
  const signerState = await readKeyState(p.client, p.signed.sender, p.journal.ledger().ops.get(h)!.signer);
  if (signerState !== 1) return { sent: false, skipped: `the signing key is no longer active (state ${signerState})` };

  // ONE outer transaction per operation. ANY earlier direct attempt that created an outer transaction (sent, rejected, or sent with an unknown result: a transport error is not proof
  // that the RPC did not receive it) blocks the creation of a different one. The only ways forward are `retransmitDirect` (the identical bytes, no unlock) and the explicit
  // same-nonce replacement (`replaceOuter`, needs the unlocked EOA). This is what prevents two contexts, two retransmissions or an uncertain result from producing two outer transactions.
  const prev = [...(p.journal.ledger().ops.get(h)?.attempts ?? [])].reverse().find((a) => a.channel === 'direct' && a.outer);
  if (!p.replaceOuter && prev?.outer) return { sent: false, skipped: existingOuterText(prev.outer, prev.ok, prev.kind) };
  const beneficiary = p.beneficiary ?? p.eoa.address;
  const { gasLimit } = outerGasBound(p.signed, { schedule: p.schedule, beneficiary, explicit: p.explicitOuterGas });
  const f = await computeFees(p.client, p.fees);
  let maxFeePerGas = p.feeOverride?.maxFeePerGas ?? f.maxFeePerGas; let maxPriorityFeePerGas = p.feeOverride?.maxPriorityFeePerGas ?? f.maxPriorityFeePerGas;
  let nonce: number;
  if (p.replaceOuter) {
    // ALL of this is decided HERE, under the EOA lock, on the journal just re-read: the caller's nonce and fee snapshot are only a request and are never trusted.
    nonce = p.replaceOuter.nonce;
    const led = p.journal.ledger(); const mine = (led.ops.get(h)?.attempts ?? []).filter((a) => a.channel === 'direct' && a.outer).map((a) => a.outer!);
    const target = mine.filter((o) => o.nonce === nonce);
    if (!target.length) return { sent: false, skipped: `nonce ${nonce} does not belong to a recorded outer transaction of this operation: nothing is replaced` };
    if (target.some((o) => o.from && o.from.toLowerCase() !== p.eoa.address.toLowerCase())) return { sent: false, skipped: `the outer transaction at nonce ${nonce} was sent by ${target.find((o) => o.from)!.from}, not by this submission EOA ${p.eoa.address}: nothing is replaced` };
    // Ownership is ESTABLISHED, never inferred from metadata: every recorded outer transaction at this nonce must carry its stored bytes, which must hash to the recorded hash, be this chain's handleOps of THIS operation,
    // and recover (from the signature itself) to this submission EOA. The ownership rule is therefore: the sender is whoever the stored signed bytes recover to. A recorded `from` is never sufficient (a record whose `from` disagrees with its bytes is refused) and its absence alone is not a refusal (valid bytes establish the sender); a record WITHOUT stored bytes cannot be replaced or retransmitted from here, only reconciled.
    for (const o of target) {
      if (!o.raw) return { sent: false, skipped: `the outer transaction ${o.txHash} at nonce ${nonce} has no stored bytes in the journal (an older record): its sender cannot be established, so it is not replaced` };
      try { await validateStoredRaw(o.raw, { txHash: o.txHash, from: p.eoa.address, to: entryPoint, chainId: p.chainId, nonce }); assertCarriesOperation(o.raw, p.signed); }
      catch (e) { return { sent: false, skipped: `the outer transaction ${o.txHash} at nonce ${nonce} could not be shown to be this submission EOA's handleOps for this operation (${(e as Error).message}): nothing is replaced` }; }
    }
    if (target.some((o) => (o.chainId ?? p.chainId) !== p.chainId)) return { sent: false, skipped: 'the recorded outer transaction is for another chain: nothing is replaced' };
    const mineHashes = new Set(mine.map((o) => o.txHash));
    const foreign = knownOuterTxs(led, p.eoa.address, p.chainId).find((t) => t.nonce === nonce && !mineHashes.has(t.txHash));
    if (foreign) return { sent: false, skipped: `nonce ${nonce} is also held by another recorded transaction of this EOA (${foreign.source}, ${foreign.txHash}): nothing is replaced` };
    // a replacement only makes sense while its nonce is still unused on chain; once consumed, the outer transaction (or another) was mined: reconcile instead
    const used = await p.client.getTransactionCount({ address: p.eoa.address, blockTag: 'latest' });
    if (used > nonce) return { sent: false, skipped: `outer nonce ${nonce} is already consumed on chain (the account's transaction count is ${used}): the outer transaction, or another one, was mined. Reconcile instead of replacing` };
    // the bump is based on the HIGHEST fees recorded at this nonce (the latest replacement included), never on the caller's possibly stale numbers
    const top = { max: target.reduce((m, o) => (o.maxFeePerGas > m ? o.maxFeePerGas : m), 0n), tip: target.reduce((m, o) => (o.maxPriorityFeePerGas > m ? o.maxPriorityFeePerGas : m), 0n) };
    const bump = (v: bigint) => (v * 1125n + 999n) / 1000n;
    if (maxFeePerGas < bump(top.max)) maxFeePerGas = bump(top.max);
    if (maxPriorityFeePerGas < bump(top.tip)) maxPriorityFeePerGas = bump(top.tip);
  } else nonce = await allocateEoaNonce(p.client, p.journal, p.eoa.address, p.chainId); // never below a recorded in-flight nonce of ANY of this EOA's transactions
  const balance = await p.client.getBalance({ address: p.eoa.address });
  const need = gasLimit * maxFeePerGas;
  if (balance < need) throw new Error(`submission EOA ${p.eoa.address} balance ${balance} wei is below the worst-case cost ${need} wei of the outer transaction (gas limit ${gasLimit})`);
  const data = encodeHandleOps([packOp(p.signed, p.signed.signature)], beneficiary);
  const serialized = await p.eoa.signTransaction({ type: 'eip1559', chainId: p.chainId, to: entryPoint, data, gas: gasLimit, nonce, maxFeePerGas, maxPriorityFeePerGas, value: 0n });
  const txHash = keccak256(serialized);
  // the EXACT bytes are committed to the journal BEFORE the transaction can reach any network; if this write fails nothing is sent
  // durably (the contract of THIS write), before anything can leave the wallet; a weaker write is committed but not trusted: JournalNotDurable, nothing sent, the stored bytes can be retransmitted
  await p.journal.appendDurable('submit.attempt', { userOpHash: h, channel: 'direct', txHash, outerNonce: nonce, gas: gasLimit, maxFeePerGas, maxPriorityFeePerGas, raw: serialized, from: p.eoa.address, to: entryPoint, chainId: p.chainId, ...(endpointOf(p.client) ? { endpoint: endpointOf(p.client) } : {}) });
  const outcome = await sendRaw(p.client, p.journal, h, serialized, txHash);
  if (outcome.kind === 'known') return { sent: true, txHash, outerGas: gasLimit, outerNonce: nonce, maxFeePerGas, maxPriorityFeePerGas };
  throw Object.assign(new Error(`${outcome.kind === 'rejected' ? 'the RPC REFUSED the outer transaction' : 'sending the outer transaction FAILED with an UNKNOWN outcome (it may be in the network)'}: ${outcome.detail}`), { outcome: outcome.kind, txHash });
}

const existingOuterText = (o: { txHash: Hex; nonce: number; raw?: Hex }, ok: boolean | undefined, kind: string | undefined): string =>
  `an outer transaction for this operation already exists (${o.txHash}, nonce ${o.nonce}; ${ok ? 'accepted by the RPC' : ok === false ? (kind === 'rejected' ? 'refused by the RPC' : 'send FAILED with an UNKNOWN outcome: it may be in the network') : 'result not recorded: it may have been sent'}); a different one is not created. ` +
  (o.raw ? 'Retransmit the identical transaction (no unlock needed), reconcile, or replace it with higher fees at the same nonce' : 'It was recorded WITHOUT its serialized bytes (an older journal), so it can neither be retransmitted nor replaced from this wallet (without its bytes the sender cannot be established): reconcile to see whether it was mined');

/** Send stored bytes and record the classified outcome. A 'known' outcome (accepted, or the node already has it) is recorded as ok. */
async function sendRaw(client: Client, journal: ExposureJournal, h: Hex, raw: Hex, txHash: Hex): Promise<SendOutcome> {
  let outcome: SendOutcome;
  try { await client.sendRawTransaction({ serializedTransaction: raw }); outcome = { kind: 'known', detail: txHash }; } catch (e) { outcome = classifySendError(e); }
  // the RPC may have accepted it and the process may die HERE, before the result is recorded: the attempt (with its bytes) is already in the journal, so a restart retransmits the same bytes
  const ep = endpointOf(client);
  await journal.append('submit.result', outcome.kind === 'known' ? { userOpHash: h, channel: 'direct', ok: true, detail: txHash, ...(ep ? { endpoint: ep } : {}) } : { userOpHash: h, channel: 'direct', ok: false, kind: outcome.kind, detail: `send failed: ${outcome.detail}`, ...(ep ? { endpoint: ep } : {}) });
  return outcome;
}

/**
 * Retransmit the IDENTICAL outer transaction recorded for this operation (after a restart, a crash between recording and sending, or an unknown outcome). No bunker signature, no device, and NO unlock of
 * the submission EOA: the bytes were signed before. Before sending, the stored bytes are validated against the journal (hash, sender, chain, nonce, destination EntryPoint, and that they carry exactly
 * this signed operation). Nothing is created: a journal entry without stored bytes (older journals) cannot be retransmitted.
 */
export async function retransmitDirect(p: { client: Client; journal: ExposureJournal; signed: SignedUserOp; chainId: number; entryPoint?: Address; locks?: LockPort; expectedEoa?: Address; finality?: Finality; implementations: ImplementationPolicy }): Promise<DirectResult & { outcome?: 'known' | 'rejected' | 'unknown' }> {
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  await p.journal.sync();
  const h0 = requireJournalled(p.journal, p.signed, p.chainId, entryPoint);
  const first = [...(p.journal.ledger().ops.get(h0)?.attempts ?? [])].reverse().find((a) => a.channel === 'direct' && a.outer);
  if (!first?.outer) return { sent: false, skipped: 'no outer transaction was ever created for this operation' };
  if (!first.outer.raw) return { sent: false, skipped: existingOuterText(first.outer, first.ok, first.kind) };
  const from = first.outer.from;
  if (!from) return { sent: false, skipped: 'the stored outer transaction does not record its sender: it cannot be validated, so it is not retransmitted' };
  if (p.expectedEoa && from.toLowerCase() !== p.expectedEoa.toLowerCase()) return { sent: false, skipped: `the stored outer transaction was signed by ${from}, not by this wallet's submission EOA ${p.expectedEoa}: not retransmitted` };
  const run = async (): Promise<DirectResult & { outcome?: 'known' | 'rejected' | 'unknown' }> => {
    await p.journal.sync();
    const h = requireJournalled(p.journal, p.signed, p.chainId, entryPoint);
    const obs = await reconcile(p.client, p.journal, h, p.finality, p.implementations);
    if (obs.included) return { sent: false, skipped: 'already included' };
    if (obs.nonceUsedByOther) return { sent: false, skipped: 'the nonce was consumed by a different operation' };
    const cur = [...(p.journal.ledger().ops.get(h)?.attempts ?? [])].reverse().find((a) => a.channel === 'direct' && a.outer)!.outer!; // the NEWEST outer transaction (a replacement supersedes the original)
    if (!cur.raw) return { sent: false, skipped: existingOuterText(cur, undefined, undefined) };
    // the lock was chosen from the FIRST sender we saw; after re-reading under it, the newest transaction must still belong to that sender (a replacement signed by another key would be guarded by another lock)
    if (!cur.from || cur.from.toLowerCase() !== from.toLowerCase()) return { sent: false, skipped: `the newest outer transaction of this operation was sent by ${cur.from ?? '(unrecorded)'}, not by ${from} whose lock is held: not retransmitted; run it again` };
    if (p.expectedEoa && cur.from.toLowerCase() !== p.expectedEoa.toLowerCase()) return { sent: false, skipped: `the newest outer transaction was signed by ${cur.from}, not by this wallet's submission EOA ${p.expectedEoa}: not retransmitted` };
    if (cur.chainId !== undefined && cur.chainId !== p.chainId) return { sent: false, skipped: `the stored outer transaction is for chain ${cur.chainId}, not ${p.chainId}` };
    await validateStoredRaw(cur.raw, { txHash: cur.txHash, from: cur.from, to: cur.to ?? entryPoint, chainId: p.chainId, nonce: cur.nonce });
    if ((cur.to ?? entryPoint).toLowerCase() !== entryPoint.toLowerCase()) return { sent: false, skipped: 'the stored outer transaction is not addressed to the configured EntryPoint' };
    assertCarriesOperation(cur.raw, p.signed);
    const mined = await p.client.getTransactionReceipt({ hash: cur.txHash }).then(() => true, () => false);
    if (mined) return { sent: false, skipped: `the outer transaction ${cur.txHash} is already mined: reconcile to see the operation's result` };
    await p.journal.appendDurable('submit.attempt', { userOpHash: h, channel: 'direct', retransmit: true, txHash: cur.txHash, outerNonce: cur.nonce, gas: cur.gas, maxFeePerGas: cur.maxFeePerGas, maxPriorityFeePerGas: cur.maxPriorityFeePerGas, raw: cur.raw, from: cur.from, to: cur.to ?? entryPoint, chainId: p.chainId, ...(endpointOf(p.client) ? { endpoint: endpointOf(p.client) } : {}) });
    const outcome = await sendRaw(p.client, p.journal, h, cur.raw, cur.txHash);
    return { sent: outcome.kind === 'known', txHash: cur.txHash, outerNonce: cur.nonce, outcome: outcome.kind, ...(outcome.kind === 'known' ? {} : { skipped: `${outcome.kind === 'rejected' ? 'the RPC REFUSED the identical transaction' : 'the retransmission FAILED with an unknown outcome'}: ${outcome.detail}` }) };
  };
  return p.locks ? p.locks.runExclusive(submitLockName(from), run) : run();
}
export { entryPointAbi, ZERO_ADDRESS };
