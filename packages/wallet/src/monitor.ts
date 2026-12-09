// reconcile(): derive what is TRUE from the chain and write it to the journal. Never infers anything from "a transaction hash was returned" or
// "a bundler accepted it". Observed (seen at the tip, may reorg) is kept separate from finalized (the `finalized` block tag, or an explicit
// confirmation depth on chains that do not expose it, labelled as such).
import type { Address, Hex } from 'viem';
import { decodeEventLog } from 'viem';
import { entryPointAbi, readNonce, type Client } from './chain.ts';
import type { ExposureJournal } from './exposure.ts';
import { readKeyStateChecked, type ImplementationPolicy } from './implementation.ts';

export type Finality = { kind: 'tag' } | { kind: 'depth'; depth: bigint };
export interface Observation {
  userOpHash: Hex;
  included: boolean;
  /** UserOperationEvent.success: false means the rotation (validation) persisted but the execution reverted */
  executionSucceeded?: boolean;
  inclusionBlock?: bigint;
  /** the enclosing Ethereum transaction and the actual cost reported by the EntryPoint */
  txHash?: Hex; actualGasCost?: bigint; actualGasUsed?: bigint;
  /** null: the account's implementation is not a known bunker implementation, so no conclusion about key state is drawn */
  signerState: 0 | 1 | 2 | null;
  implementation: { address: Address | null; recognized: boolean; reason?: string };
  retiredObserved: boolean;
  retiredFinal: boolean;
  finalityBasis?: string;
  /** how the confirmation was established: 'tag' = the RPC's finalized block, 'depth' = a confirmation-depth heuristic (not protocol finality) */
  finalityKind?: 'tag' | 'depth';
  /** authoritative state of the replacement key at the same block (null: not interpreted) */
  replacementState?: 0 | 1 | 2 | null;
  nonceOnChain: bigint;
  /** the operation's nonce was consumed but no event for this hash exists: another operation used it */
  nonceUsedByOther: boolean;
  bundleReverted: Hex[];
  note: string[];
}


/**
 * Reconcile ONE key's exposure against the CURRENT authorization state of the account, independent of which operation (if any) retired it.
 * keys() and the implementation identity are read at the same pinned block. Under an unrecognized implementation nothing is concluded (a migration is
 * reported as such, never as a bunker retirement). A retirement that disappears (reorg, or finality that was only a depth heuristic) restores the
 * unresolved exposure status even when no inclusion event ever existed for the operation being reconciled.
 */
export async function reconcileKey(client: Client, journal: ExposureJournal, account: Address, key: Address, policy: ImplementationPolicy, finality: Finality, note: string[] = [], userOpHash?: Hex, pinnedBlock?: bigint): Promise<{ state: 0 | 1 | 2 | null; retiredObserved: boolean; retiredFinal: boolean; finalityBasis?: string; finalityKind?: 'tag' | 'depth'; implementation: { address: Address | null; recognized: boolean; reason?: string } }> {
  const latest = pinnedBlock ?? (await client.getBlockNumber());
  await journal.sync(); // decide on a FRESH view; the ledger also ignores an observation older than one already recorded
  const cur = await readKeyStateChecked(client, account, key, policy, latest);
  const led = journal.ledger();
  const k = led.keys.get(key.toLowerCase());
  const lastImpl = [...journal.store.readAll()].reverse().find((e) => e.type === 'account.implementation' && (e.data as { account?: string }).account?.toLowerCase() === account.toLowerCase())?.data as { implementation?: string; recognized?: boolean } | undefined;
  if (!lastImpl || lastImpl.implementation?.toLowerCase() !== cur.implementation.address?.toLowerCase() || lastImpl.recognized !== cur.implementation.recognized) {
    await journal.append('account.implementation', { account, address: key, implementation: cur.implementation.address, recognized: cur.implementation.recognized, reason: cur.implementation.reason });
  }
  const impl = { address: cur.implementation.address, recognized: cur.implementation.recognized, reason: cur.implementation.reason };
  if (cur.state === null) {
    note.push(`${cur.implementation.reason ?? 'implementation not recognized'}: key state is NOT interpreted. If this was an intentional migration it is not a failed rotation, but it is also not a bunker retirement and no retirement is claimed`);
    return { state: null, retiredObserved: false, retiredFinal: false, implementation: impl };
  }
  let retiredFinal = false; let finalityBasis: string | undefined; let finalityKind: 'tag' | 'depth' | undefined;
  if (cur.state === 2) {
    if (!k || k.status === 'possibly_exposed' || k.status === 'exposed_pending') await journal.append('key.retired_observed', { address: key, block: latest, userOpHash });
    try {
      let at: bigint;
      let kind: 'tag' | 'depth';
      if (finality.kind === 'tag') { const fb = await client.getBlock({ blockTag: 'finalized' }); at = fb.number!; kind = 'tag'; } else { at = latest >= finality.depth ? latest - finality.depth : 0n; kind = 'depth'; }
      const fin = await readKeyStateChecked(client, account, key, policy, at); // implementation AND state at the same (finalized) block
      if (fin.state === 2) {
        retiredFinal = true; finalityKind = kind;
        finalityBasis = kind === 'tag' ? 'state and implementation read at the finalized block tag, as reported by the RPC provider' : `state and implementation read ${finality.kind === 'depth' ? finality.depth : 0n} blocks below the tip: a confirmation-depth HEURISTIC, not protocol finality`;
        if (k?.status !== 'retired_final') await journal.append('key.retired_final', { address: key, userOpHash, basis: finalityBasis, basisKind: kind, observedAt: latest });
      } else note.push(fin.state === null ? 'at the finalized block the implementation was not a known bunker implementation' : 'retirement observed at the tip but not yet in finalized state');
    } catch (e) { note.push(`finality could not be established (${(e as Error).message.split('\n')[0]})`); }
  } else if (k && (k.status === 'retired_observed' || k.status === 'retired_final')) {
    await journal.append('key.retirement_reverted', { address: key, observedState: cur.state, block: latest });
    note.push(`a previously ${k.status === 'retired_final' ? `"final" (${k.finalBasis ?? 'unknown basis'})` : 'observed'} retirement of ${key} is NOT in the current state (key state ${cur.state}): exposure restored to unresolved`);
  }
  return { state: cur.state, retiredObserved: cur.state === 2, retiredFinal, finalityBasis, finalityKind, implementation: impl };
}

/** Reconcile every key the journal knows about (for `status`, `reconcile` and any wallet UI refresh). */
export async function reconcileAllKeys(client: Client, journal: ExposureJournal, policy: ImplementationPolicy, finality: Finality): Promise<string[]> {
  const notes: string[] = [];
  for (const k of journal.ledger().keys.values()) if (k.account) await reconcileKey(client, journal, k.account, k.address, policy, finality, notes);
  return notes;
}

export async function reconcile(client: Client, journal: ExposureJournal, userOpHash: Hex, finality: Finality = { kind: 'tag' }, policy: ImplementationPolicy): Promise<Observation> {
  await journal.sync();
  const led = journal.ledger();
  const rec = led.ops.get(userOpHash);
  if (!rec) throw new Error(`unknown operation ${userOpHash}`);
  const prep = rec.prepared as { entryPoint: Address; blockNumber: bigint };
  const note: string[] = [];
  const latest = await client.getBlockNumber();
  const logs = await client.getLogs({ address: prep.entryPoint, event: entryPointAbi.find((x) => x.type === 'event' && x.name === 'UserOperationEvent') as never, args: { userOpHash } as never, fromBlock: prep.blockNumber > 0n ? prep.blockNumber - 1n : 0n, toBlock: latest }) as unknown as Array<{ blockNumber: bigint; transactionHash: Hex; data: Hex; topics: Hex[] }>;
  let included = false; let success: boolean | undefined; let block: bigint | undefined; let txHash: Hex | undefined; let actualGasCost: bigint | undefined; let actualGasUsed: bigint | undefined;
  const hit = logs[logs.length - 1];
  if (hit) {
    const dec = decodeEventLog({ abi: entryPointAbi, eventName: 'UserOperationEvent', data: hit.data, topics: hit.topics as [Hex, ...Hex[]] });
    included = true; success = dec.args.success; block = hit.blockNumber; txHash = hit.transactionHash; actualGasCost = dec.args.actualGasCost; actualGasUsed = dec.args.actualGasUsed;
    if (!rec.inclusion || rec.inclusion.block !== block || rec.inclusion.success !== success || rec.inclusion.actualGasCost === undefined) await journal.append('chain.included', { userOpHash, block, success, txHash, actualGasCost, actualGasUsed, observedAt: latest });
  } else if (rec.inclusion) {
    await journal.append('chain.reorged', { userOpHash, was: rec.inclusion.block, observedAt: latest });
    note.push('a previously observed inclusion is no longer on the canonical chain (reorg): back to submitted');
  }
  // the key's exposure is reconciled against the account's CURRENT authorization state, not only against this operation's inclusion event
  const ks = await reconcileKey(client, journal, rec.sender, rec.signer, policy, finality, note, userOpHash, latest);
  // nonce read pinned to the block the logs were read to
  const nonceOnChain = await readNonce(client, rec.sender, rec.nonce >> 64n, prep.entryPoint, latest);
  const nonceUsedByOther = !included && nonceOnChain > rec.nonce;
  if (nonceUsedByOther) note.push("the operation's nonce was consumed by a DIFFERENT operation; this one can no longer be included");
  let replacementState: 0 | 1 | 2 | null = null;
  if (ks.state !== null) { try { replacementState = (await readKeyStateChecked(client, rec.sender, rec.next, policy, latest)).state; } catch { replacementState = null; } }
  const bundleReverted: Hex[] = [];
  for (const a of rec.attempts) {
    const tx = (a.detail && /^0x[0-9a-f]{64}$/i.test(a.detail) ? a.detail : undefined) as Hex | undefined;
    if (!tx || included) continue;
    try { const r = await client.getTransactionReceipt({ hash: tx }); if (r.status === 'reverted') bundleReverted.push(tx); } catch { /* not mined */ }
  }
  if (bundleReverted.length && rec.status !== 'bundle_reverted' && !included) await journal.append('chain.bundle_reverted', { userOpHash, txs: bundleReverted });
  return { userOpHash, included, executionSucceeded: success, inclusionBlock: block, txHash, actualGasCost, actualGasUsed, signerState: ks.state, implementation: ks.implementation, retiredObserved: ks.retiredObserved, retiredFinal: ks.retiredFinal, finalityBasis: ks.finalityBasis, finalityKind: ks.finalityKind, replacementState, nonceOnChain, nonceUsedByOther, bundleReverted, note };
}
