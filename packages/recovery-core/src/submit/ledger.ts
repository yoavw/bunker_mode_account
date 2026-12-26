// The in-memory SUBMISSION ledger of the running application (nothing is stored anywhere): which destinations a real signature was sent to, bundler attempts and their outcomes, and the EXACT serialized
// bytes of every outer transaction (direct submission) BEFORE it is broadcast, so that identical retransmission and fee replacement are possible and the bytes can be exported (`bunker-recovery-submission/1`,
// FORMATS.md section 7). Imported bytes are never trusted: every raw transaction is parsed, its sender RECOVERED from its signature and its calldata compared with the verified operation.
import { decodeFunctionData, keccak256, parseTransaction, recoverTransactionAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { ParseError } from '../errors.ts';
import { checkNodes, decodeInput, prescan } from '../jsonlimits.ts';
import type { JsonLimits } from '../jsonlimits.ts';
import { sameAddress } from '../hex.ts';
import type { ChainBinding } from '../session.ts';
import type { SignedOperation } from './prepare.ts';
import { encodeHandleOps, entryPointAbi } from '../abi.ts';
import { toPacked } from '../plan/operation.ts';

export const SUBMISSION_FORMAT = 'bunker-recovery-submission/1';
export type BundlerState = 'accepted' | 'rejected' | 'uncertain' | 'hash-mismatch';
export interface BundlerAttempt { kind: 'bundler'; destination: string; state: BundlerState | 'attempting'; userOpHash: Hex; detail: string; rpcCode?: number }
export interface OuterTx {
  raw: Hex; txHash: Hex; from: Address; to: Address; nonce: number; chainId: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; value: bigint; data: Hex;
  /** what the RPC said when this exact transaction was broadcast (never "undelivered" after the bytes were handed to a client) */
  broadcast: { destination: string; outcome: 'accepted' | 'rejected' | 'unknown' | 'not-sent'; detail: string }[];
}
export interface Disclosure { destination: string; method: 'bundler-send' | 'raw-transaction-send' | 'external-wallet-send'; userOpHash: Hex }
/**
 * R5a, external-wallet submission: one request handed to a THIRD-PARTY wallet (an EIP-1193 transaction request). The application never sees the serialized signed outer transaction in this mode, so the record keeps what it
 * KNOWS: what was requested, what the wallet answered, and what the chain was observed to say later. `outcome`: `submitted` (the wallet returned a transaction hash: not an inclusion), `rejected-by-wallet` (the wallet reported that the user rejected the
 * request: EIP-1193 4001; NOT proof that nothing was broadcast, and the disclosure stays recorded), `ambiguous` (any other error or a timeout: the wallet may have sent the transaction), `refused-before-request` (a guard failed: nothing was requested). `resolved` is set only by a reconciliation that
 * found the operation's fate (never by an error answer).
 */
export interface ExternalAttempt {
  id: number; submitter: Address; wallet: string; request: { from: Address; to: Address; data: Hex; value: Hex; gas?: Hex };
  outcome: 'attempting' | 'submitted' | 'rejected-by-wallet' | 'ambiguous' | 'refused-before-request'; detail: string; txHash?: Hex; errorCode?: number;
  /** the head block and the submitter's pending transaction count when the request was made: bounds of the later search */
  headAtRequest?: bigint; nonceAtRequest?: bigint; /** the nonce of the wallet's transaction when it was observed (pending or mined) */ observedNonce?: bigint;
  resolved?: 'included' | 'reverted' | 'no-transaction-found' | 'replaced';
}

/** decodes and VERIFIES serialized outer-transaction bytes against the signed operation: handleOps of exactly this operation, to the bound EntryPoint, on the bound chain, sender recovered from the signature */
export async function inspectOuterRaw(raw: Hex, op: SignedOperation): Promise<{ ok: true; tx: Omit<OuterTx, 'broadcast'> } | { ok: false; reason: string }> {
  try {
    if (typeof raw !== 'string' || !/^0x02[0-9a-fA-F]+$/.test(raw) || raw.length > 20_000) return { ok: false, reason: 'not a serialized EIP-1559 transaction' };
    const tx = parseTransaction(raw as `0x02${string}`);
    if (tx.type !== 'eip1559') return { ok: false, reason: 'not an EIP-1559 transaction' };
    if (tx.chainId !== op.binding.chainId) return { ok: false, reason: `the transaction is for chain ${tx.chainId}, not ${op.binding.chainId}` };
    if (!tx.to || !sameAddress(tx.to, op.binding.entryPoint)) return { ok: false, reason: 'the transaction is not addressed to the bound EntryPoint' };
    if ((tx.value ?? 0n) !== 0n) return { ok: false, reason: 'the transaction carries value' };
    if (tx.nonce === undefined || tx.gas === undefined || tx.maxFeePerGas === undefined || tx.maxPriorityFeePerGas === undefined) return { ok: false, reason: 'the transaction lacks nonce, gas or fee fields' };
    if (tx.accessList && tx.accessList.length) return { ok: false, reason: 'the transaction carries an access list' };
    const from = await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` });
    const data = (tx.data ?? '0x') as Hex;
    // handleOps([op], beneficiary): the beneficiary is the last argument of the call; re-encode with the beneficiary found in the data and require byte equality
    const m = decodeBeneficiary(data);
    if (!m) return { ok: false, reason: 'the calldata is not handleOps' };
    if (encodeHandleOps([{ ...toPacked(op.operation, op.signature), signature: op.signature }], m).toLowerCase() !== data.toLowerCase()) return { ok: false, reason: 'the transaction does not carry exactly this signed operation (alone in handleOps)' };
    return { ok: true, tx: { raw, txHash: keccak256(raw), from, to: tx.to, nonce: tx.nonce, chainId: tx.chainId, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, value: 0n, data } };
  } catch (e) { return { ok: false, reason: `the transaction could not be parsed (${e instanceof Error ? e.message.slice(0, 100) : 'error'})` }; }
}
/** independent check that `data` is `handleOps([exactly this signed operation], beneficiary)` (byte-for-byte re-encoding); returns the beneficiary found */
export function verifyHandleOpsData(data: Hex, op: SignedOperation): { ok: true; beneficiary: Address } | { ok: false; reason: string } {
  const m = decodeBeneficiary(data);
  if (!m) return { ok: false, reason: 'the calldata is not handleOps of one operation' };
  if (encodeHandleOps([{ ...toPacked(op.operation, op.signature), signature: op.signature }], m).toLowerCase() !== data.toLowerCase()) return { ok: false, reason: 'the calldata does not carry exactly this signed operation (alone in handleOps)' };
  return { ok: true, beneficiary: m };
}
function decodeBeneficiary(data: Hex): Address | null {
  try { const d = decodeFunctionData({ abi: entryPointAbi, data }); if (d.functionName !== 'handleOps') return null; const args = d.args as readonly [readonly unknown[], Address]; return args[0].length === 1 ? args[1] : null; } catch { return null; }
}

export class SubmissionLedger {
  readonly attempts: BundlerAttempt[] = []; readonly outer: OuterTx[] = []; readonly disclosures: Disclosure[] = [];
  /** external-wallet requests (R5a): in memory only, never exported (the exported file holds only outer bytes the application itself verified) */ readonly external: ExternalAttempt[] = [];
  constructor(readonly binding: ChainBinding, readonly userOpHash: Hex) {}
  /** every disclosure of the REAL signature is recorded here (the application's own account of where it was sent) */
  disclose(d: Disclosure): void { this.disclosures.push(d); }
  newestOuter(): OuterTx | undefined { return this.outer.length ? this.outer[this.outer.length - 1] : undefined; }
  outerAt(from: string, nonce: number): OuterTx[] { return this.outer.filter((t) => sameAddress(t.from, from) && t.nonce === nonce); }
  /** adds verified bytes (BEFORE any broadcast) */
  addOuter(tx: Omit<OuterTx, 'broadcast'>): OuterTx { const have = this.outer.find((t) => t.txHash.toLowerCase() === tx.txHash.toLowerCase()); if (have) return have; const t: OuterTx = { ...tx, broadcast: [] }; this.outer.push(t); return t; }
  /** the JSON of this ledger: the exact outer bytes plus informational attempt records (never trusted on import) */
  exportJson(): string {
    return JSON.stringify({ format: SUBMISSION_FORMAT, binding: { chainId: this.binding.chainId, genesisHash: this.binding.genesisHash, entryPoint: this.binding.entryPoint, account: this.binding.account }, userOpHash: this.userOpHash,
      attempts: this.attempts.map((a) => ({ kind: a.kind, destination: a.destination, state: a.state, detail: a.detail.slice(0, 200) })), outerTransactions: this.outer.map((t) => ({ raw: t.raw })) }, null, 2);
  }
}
const LIMITS: JsonLimits = { maxBytes: 64 * 1024, maxDepth: 5, maxString: 20_000, maxNodes: 400 };
/** Strict import of an exported ledger for THIS signed operation: only outer transactions that verify (`inspectOuterRaw`) are adopted; informational attempts are dropped (never trusted). */
export async function importSubmission(input: string | Uint8Array, op: SignedOperation, opts: { /** the submission EOA the user expects: a transaction from any other sender is refused */ eoa?: Address } = {}): Promise<{ ledger: SubmissionLedger; adopted: number; refused: { index: number; reason: string }[]; senders: Address[] }> {
  const t = decodeInput(input, LIMITS.maxBytes); prescan(t, LIMITS);
  let raw: unknown; try { raw = JSON.parse(t); } catch { throw new ParseError('bad-json', 'the submission file is not valid JSON'); }
  checkNodes(raw, LIMITS);
  const o = raw as Record<string, unknown>;
  if (typeof o !== 'object' || o === null || o.format !== SUBMISSION_FORMAT) throw new ParseError('bad-format', `format must be "${SUBMISSION_FORMAT}"`);
  const b = o.binding as Record<string, unknown> | undefined;
  if (!b || b.chainId !== op.binding.chainId || String(b.genesisHash).toLowerCase() !== op.binding.genesisHash.toLowerCase() || !sameAddress(String(b.entryPoint), op.binding.entryPoint) || !sameAddress(String(b.account), op.binding.account) || String(o.userOpHash).toLowerCase() !== op.userOpHash.toLowerCase()) throw new ParseError('binding-mismatch', 'the submission file belongs to another chain, account or operation');
  if (!Array.isArray(o.outerTransactions) || o.outerTransactions.length > 16) throw new ParseError('bad-list', 'outerTransactions must be an array of at most 16');
  const ledger = new SubmissionLedger(op.binding, op.userOpHash); const refused: { index: number; reason: string }[] = []; let adopted = 0;
  for (const [i, e] of (o.outerTransactions as unknown[]).entries()) {
    const r = (e as { raw?: unknown } | null)?.raw; const v = typeof r === 'string' ? await inspectOuterRaw(r as Hex, op) : ({ ok: false, reason: 'raw is not a string' } as const);
    if (v.ok && opts.eoa && !sameAddress(v.tx.from, opts.eoa)) refused.push({ index: i, reason: `signed by ${v.tx.from}, not by the expected submission EOA ${opts.eoa}` });
    else if (v.ok) { ledger.addOuter(v.tx); adopted++; } else refused.push({ index: i, reason: v.reason });
  }
  return { ledger, adopted, refused, senders: [...new Set(ledger.outer.map((t) => t.from))] };
}
