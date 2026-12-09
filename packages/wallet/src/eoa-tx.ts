// Everything that consumes a nonce of the SUBMISSION EOA goes through here or through submit.ts's sendDirect, under ONE lock (`bunker:submit:<eoa>`) and ONE nonce policy:
//   * the transaction is signed, its EXACT serialized bytes are written to the journal (`eoa.tx.attempt` / `submit.attempt`), and only then handed to the network;
//   * the nonce is the node's pending count, but never below a nonce this journal knows to be in flight: a recorded transaction that is neither mined nor visible to the configured
//     RPC (another node, a dropped or never-relayed transaction) BLOCKS allocation instead of being silently forgotten (EoaNonceBlocked): retransmit it, replace it, or reconcile;
//   * an RPC outcome is classified: 'rejected' (the node answered with an explicit refusal), 'known' (the node already has it), or 'unknown' (anything else: it may be in the network).
//     Only an explicit refusal frees the NONCE; nothing frees an operation to get a DIFFERENT outer transaction except the explicit same-nonce replacement.
// Retransmission re-sends the stored bytes after validating them against what this wallet recorded (hash, sender, chain, nonce, destination, operation): the journal is not a way to
// broadcast an arbitrary raw transaction.
import { keccak256, parseTransaction, recoverTransactionAddress, decodeFunctionData } from 'viem';
import type { Address, Hex, LocalAccount } from 'viem';
import type { Client } from './chain.ts';
import { entryPointAbi, encodeHandleOps } from './chain.ts';
import { computeFees, type FeePolicy } from './estimate/index.ts';
import { knownOuterTxs, type ExposureJournal } from './exposure.ts';
import type { LockPort } from './locks.ts';
import { packOp } from './userop.ts';
import type { SignedUserOp } from './types.ts';

export const submitLockName = (eoa: Address): string => `bunker:submit:${eoa.toLowerCase()}`;
export class EoaNonceBlocked extends Error { constructor(m: string) { super(m); this.name = 'EoaNonceBlocked'; } }

/**
 * What the RPC SAID about a send, kept apart from what is known about the transaction's DELIVERY. Delivery is never "undelivered" once the bytes were handed to a client: an explicit refusal
 * by ONE endpoint proves nothing about another endpoint, about an earlier attempt, or about a node that accepted it and then lost the answer. So no outcome here releases a nonce.
 *  'known'    the node accepted it or already has it
 *  'rejected' the RPC answered with a RECOGNISED validation refusal (insufficient funds, gas limit above the block limit, fee below the base fee, underpriced replacement, …)
 *  'unknown'  everything else: transport failures, timeouts, internal errors, unrecognised codes/messages, "nonce too low" (our own transaction may be the one that was mined)
 */
export type SendOutcome = { kind: 'known' | 'rejected' | 'unknown'; detail: string };
const chain = (e: unknown): Array<Record<string, unknown>> => { const out: Array<Record<string, unknown>> = []; let c = e as Record<string, unknown> | undefined; for (let i = 0; c && typeof c === 'object' && i < 8; i++) { out.push(c); c = c.cause as Record<string, unknown> | undefined; } return out; };
const REFUSAL = /exceeds block gas limit|gas limit (is )?(too high|exceeds)|insufficient funds|intrinsic gas too low|max fee per gas less than block base fee|fee cap less than block base fee|(replacement )?transaction underpriced|invalid sender|invalid chain id|exceeds max init code size|oversized data/;
export function classifySendError(e: unknown): SendOutcome {
  const c = chain(e); const msg = c.map((x) => String(x.shortMessage ?? x.message ?? '')).join(' | ').toLowerCase(); const detail = String((c[0]?.shortMessage ?? c[0]?.message ?? e) as string).split('\n')[0]!;
  if (/\balready known\b|\bknown transaction\b|\balready imported\b|\balreadyknown\b/.test(msg)) return { kind: 'known', detail }; // (\b: "unknown transaction" is NOT "known transaction")
  if (/nonce too low|nonce is too low|noncetoolow/.test(msg)) return { kind: 'unknown', detail: `${detail} (the nonce was consumed: possibly by this very transaction; check for its receipt)` };
  const transportish = c.some((x) => ['HttpRequestError', 'TimeoutError', 'WebSocketRequestError', 'FetchError', 'TypeError', 'AbortError'].includes(String(x.name)));
  if (transportish) return { kind: 'unknown', detail };
  // a refusal must be an ANSWER from the node (a JSON-RPC error object with a numeric code) AND say a recognised validation reason; internal errors (-32603), server errors with other texts and anything unrecognised stay unknown
  const answered = c.some((x) => typeof x.code === 'number' && x.code !== -32603);
  return answered && REFUSAL.test(msg) ? { kind: 'rejected', detail } : { kind: 'unknown', detail };
}
/** the RPC the client talks to, origin only (never a path or key) */
export const endpointOf = (client: Client): string | undefined => { try { const u = (client as unknown as { transport?: { url?: string } }).transport?.url; return u ? new URL(u).origin : undefined; } catch { return undefined; } };

/** The next nonce for `from`, or EoaNonceBlocked if the journal knows of an in-flight transaction the configured RPC does not show. The journal must be fresh (caller syncs under the lock). */
export async function allocateEoaNonce(client: Client, journal: ExposureJournal, from: Address, chainId: number): Promise<number> {
  const led = journal.ledger();
  const [latest, pending] = await Promise.all([client.getTransactionCount({ address: from, blockTag: 'latest' }), client.getTransactionCount({ address: from, blockTag: 'pending' })]);
  // EVERY recorded transaction whose nonce is not yet consumed on chain holds it, whatever any RPC answered: once the bytes may have left the wallet an RPC refusal does not establish that no node has them.
  // The nonce is freed only by authoritative consumption (the account's transaction count passed it), by the identical retransmission, or by an explicit same-nonce replacement.
  const inFlight = knownOuterTxs(led, from, chainId).filter((t) => t.nonce >= latest);
  if (inFlight.length) {
    const top = Math.max(...inFlight.map((t) => t.nonce));
    if (pending <= top) throw new EoaNonceBlocked(`the journal records an outer transaction of ${from} with nonce ${top} (${inFlight.find((t) => t.nonce === top)!.source}) that is not mined and that the configured RPC does not show (its pending count is ${pending}). It is not forgotten and no new transaction is created over it: ${inFlight.find((t) => t.nonce === top)!.hasRaw ? 'retransmit it (identical bytes, no unlock: wallet page → EOA transactions)' : 'it was recorded without its bytes and cannot be retransmitted'}, replace it with higher fees at the same nonce (operation transactions), or wait for/reconcile against its consumption`);
  }
  return pending;
}
export interface EoaTxRequest { client: Client; journal: ExposureJournal; eoa: LocalAccount; chainId: number; purpose: string; to: Address; data: Hex; value?: bigint; gas?: bigint; fees?: FeePolicy; locks?: LockPort }
/** Sign, journal (exact bytes, BEFORE disclosure) and send a transaction of the submission EOA that is not a handleOps for an operation (deployment, deposit, a future sweep). Returns the hash once the node accepted it. */
export async function sendEoaTx(p: EoaTxRequest): Promise<{ txHash: Hex; nonce: number }> {
  const run = async () => {
    await p.journal.sync();
    const nonce = await allocateEoaNonce(p.client, p.journal, p.eoa.address, p.chainId);
    const gas = p.gas ?? ((await p.client.estimateGas({ account: p.eoa.address, to: p.to, data: p.data, value: p.value ?? 0n })) * 12n) / 10n;
    const f = await computeFees(p.client, p.fees);
    const bal = await p.client.getBalance({ address: p.eoa.address });
    if (bal < gas * f.maxFeePerGas + (p.value ?? 0n)) throw new Error(`submission EOA ${p.eoa.address} holds ${bal} wei, below the worst-case cost of this transaction`);
    const raw = await p.eoa.signTransaction({ type: 'eip1559', chainId: p.chainId, to: p.to, data: p.data, gas, nonce, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, value: p.value ?? 0n });
    const txHash = keccak256(raw);
    // committed with the REQUIRED durability before the bytes can reach any network (a weaker write is committed but not trusted: JournalNotDurable, nothing is sent; the stored bytes can then be retransmitted)
    const endpoint = endpointOf(p.client);
    await p.journal.appendDurable('eoa.tx.attempt', { txHash, from: p.eoa.address, nonce, chainId: p.chainId, purpose: p.purpose, to: p.to, raw, value: p.value ?? 0n, dataHash: keccak256(p.data), ...(endpoint ? { endpoint } : {}) });
    try { await p.client.sendRawTransaction({ serializedTransaction: raw }); } catch (e) {
      const o = classifySendError(e);
      await p.journal.append('eoa.tx.result', { txHash, ok: o.kind === 'known', kind: o.kind === 'known' ? undefined : o.kind, detail: o.detail, ...(endpoint ? { endpoint } : {}) }).catch(() => undefined);
      if (o.kind !== 'known') throw Object.assign(new Error(`${p.purpose} transaction ${txHash} (nonce ${nonce}): ${o.kind === 'rejected' ? 'REJECTED by the RPC' : 'send FAILED with an UNKNOWN outcome: it may be in the network'}: ${o.detail}`), { outcome: o.kind, txHash });
    }
    await p.journal.append('eoa.tx.result', { txHash, ok: true, detail: 'accepted by the RPC', ...(endpoint ? { endpoint } : {}) }).catch(() => undefined);
    return { txHash, nonce };
  };
  return p.locks ? p.locks.runExclusive(submitLockName(p.eoa.address), run) : run();
}

/** Wait for the receipt and REQUIRE success (a reverted deployment or deposit must never be reported as done). */
export async function requireReceipt(client: Client, hash: Hex, what: string): Promise<{ blockNumber: bigint; logs: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }> }> {
  const rc = await client.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${what} transaction ${hash} was mined but REVERTED`);
  return rc as unknown as { blockNumber: bigint; logs: ReadonlyArray<{ address: Address; topics: readonly Hex[]; data: Hex }> };
}

export interface RawCheck { from: Address; to: Address; chainId: number; nonce: number; txHash: Hex; value: bigint; data: Hex }
/** Validate stored raw transaction bytes against what the journal recorded about them (and, when given, against what the CALLER independently expects). Throws with the first mismatch. */
export async function validateStoredRaw(raw: Hex, expected: { txHash: Hex; from?: Address; to: Address; chainId: number; nonce: number; /** exact calldata expected */ data?: Hex; value?: bigint; /** keccak256 of the calldata, as journalled */ dataHash?: Hex }): Promise<RawCheck> {
  if (keccak256(raw) !== expected.txHash.toLowerCase() && keccak256(raw) !== expected.txHash) throw new Error('the stored outer transaction does not hash to the recorded transaction hash');
  const tx = parseTransaction(raw);
  if (tx.chainId !== expected.chainId) throw new Error(`the stored outer transaction is for chain ${tx.chainId}, not ${expected.chainId}`);
  if (tx.nonce !== expected.nonce) throw new Error(`the stored outer transaction has nonce ${tx.nonce}, the journal recorded ${expected.nonce}`);
  if (!tx.to || tx.to.toLowerCase() !== expected.to.toLowerCase()) throw new Error(`the stored outer transaction is addressed to ${tx.to}, not ${expected.to}`);
  const data = (tx.data ?? '0x') as Hex; const value = tx.value ?? 0n;
  if (expected.data !== undefined && data.toLowerCase() !== expected.data.toLowerCase()) throw new Error('the stored transaction\'s calldata is not the expected calldata');
  if (expected.dataHash && keccak256(data) !== expected.dataHash.toLowerCase() && keccak256(data) !== expected.dataHash) throw new Error('the stored transaction\'s calldata does not match the journalled calldata hash');
  if (expected.value !== undefined && value !== expected.value) throw new Error(`the stored transaction transfers ${value} wei, expected ${expected.value}`);
  const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
  if (expected.from && from.toLowerCase() !== expected.from.toLowerCase()) throw new Error(`the stored outer transaction was signed by ${from}, not by the expected submission EOA ${expected.from}`);
  return { from, to: tx.to, chainId: tx.chainId, nonce: tx.nonce, txHash: expected.txHash, value, data };
}

/** The raw transaction must be exactly one handleOps carrying THIS signed operation. */
export function assertCarriesOperation(raw: Hex, signed: SignedUserOp): void {
  const tx = parseTransaction(raw);
  const d = decodeFunctionData({ abi: entryPointAbi, data: tx.data ?? '0x' });
  if (d.functionName !== 'handleOps') throw new Error('the stored outer transaction is not a handleOps call');
  const [ops, beneficiary] = d.args as unknown as [unknown[], Address];
  if (ops.length !== 1) throw new Error('the stored outer transaction carries more than one operation');
  if (encodeHandleOps([packOp(signed, signed.signature)], beneficiary) !== tx.data) throw new Error('the stored outer transaction does not carry exactly this signed operation');
}

/**
 * Retransmit the identical stored bytes of a recorded NON-operation EOA transaction (deployment, deposit): no unlock, no new signature, no arbitrary broadcast. Validated before sending against the
 * journal (hash, sender, chain, nonce, destination, journalled calldata hash and value) and against what the CALLER independently expects for that purpose (`expect`: for a deployment the
 * factory, the exact createAccount calldata and zero value; for a deposit the EntryPoint, depositTo(account) and the amount). A transaction that does not match is refused. The resend is journalled
 * (`eoa.tx.resend`, durably) before it is sent and its outcome is a further outcome of the same transaction: it never resolves an earlier uncertain one.
 */
export async function retransmitEoaTx(p: { client: Client; journal: ExposureJournal; txHash: Hex; chainId: number; locks?: LockPort; expect: { purpose: string; to: Address; data?: Hex; value?: bigint; from?: Address } }): Promise<SendOutcome> {
  const t0 = p.journal.ledger().eoaTxs.get(p.txHash);
  if (!t0?.raw) throw new Error('no stored bytes for this transaction (it was recorded without them): it cannot be retransmitted');
  const run = async (): Promise<SendOutcome> => {
    await p.journal.sync();
    const t = p.journal.ledger().eoaTxs.get(p.txHash)!;
    if (t.from.toLowerCase() !== t0.from.toLowerCase()) throw new Error('the recorded sender of this transaction changed while waiting for the lock: not retransmitted');
    if (t.purpose !== p.expect.purpose) throw new Error(`this transaction was recorded for "${t.purpose}", not "${p.expect.purpose}": not retransmitted`);
    if (p.expect.from && t.from.toLowerCase() !== p.expect.from.toLowerCase()) throw new Error(`this transaction was signed by ${t.from}, not by this wallet's submission EOA ${p.expect.from}: not retransmitted`);
    const chk = await validateStoredRaw(t.raw!, { txHash: t.txHash, from: t.from, to: p.expect.to, chainId: p.chainId, nonce: t.nonce, ...(p.expect.data !== undefined ? { data: p.expect.data } : {}), ...(p.expect.value !== undefined ? { value: p.expect.value } : {}), ...(t.dataHash ? { dataHash: t.dataHash } : {}) });
    if (t.value !== undefined && chk.value !== t.value) throw new Error('the stored transaction\'s value does not match the journalled value: not retransmitted');
    if (t.to.toLowerCase() !== p.expect.to.toLowerCase()) throw new Error('the recorded destination is not the expected one: not retransmitted');
    if (await p.client.getTransactionReceipt({ hash: p.txHash }).then(() => true, () => false)) return { kind: 'known', detail: 'already mined' };
    const endpoint = endpointOf(p.client);
    await p.journal.appendDurable('eoa.tx.resend', { txHash: t.txHash, ...(endpoint ? { endpoint } : {}) });
    let out: SendOutcome;
    try { await p.client.sendRawTransaction({ serializedTransaction: t.raw! }); out = { kind: 'known', detail: 'accepted by the RPC' }; } catch (e) { out = classifySendError(e); }
    await p.journal.append('eoa.tx.result', { txHash: t.txHash, ok: out.kind === 'known', kind: out.kind === 'known' ? undefined : out.kind, detail: out.detail, resend: true, ...(endpoint ? { endpoint } : {}) });
    return out;
  };
  return p.locks ? p.locks.runExclusive(submitLockName(t0.from), run) : run();
}
