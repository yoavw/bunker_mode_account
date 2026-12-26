// R3 bundler submission. This is one of TWO places where a REAL signature leaves the application (the other is direct.ts): `eth_sendUserOperation` with the EXACT verified operation. Nothing else:
//   * never used for estimation or simulation (plan/bundler.ts carries only a dummy signature of an ephemeral key),
//   * only a `ReadyOperation` (prepare.ts: signature, binding, fresh chain state and session exposure verified moments ago) is accepted,
//   * the returned userOpHash is compared with the LOCALLY computed hash (a different hash is `hash-mismatch`, never treated as accepted),
//   * outcomes are kept apart: `accepted` (the bundler took it: NOT execution), `rejected` (a definite validation refusal), `uncertain` (transport failure, timeout, internal error, anything ambiguous: the
//     operation may be in the bundler's mempool; the SAME bytes can be sent again, to this or another bundler, or directly, without any signer), `hash-mismatch`. Inclusion is a different question (`bundlerStatus`, completion).
//   * the attempt is recorded in the ledger BEFORE the request leaves; the disclosure of the signature is recorded as well.
import { toHex } from 'viem';
import type { Hex } from 'viem';
import { RpcError } from '../rpc.ts';
import type { RpcClient } from '../rpc.ts';
import type { BundlerAttempt, SubmissionLedger } from './ledger.ts';
import { guardBeforeSend, isReadyOperation } from './prepare.ts';
import type { ReadyOperation, SendGuard } from './prepare.ts';
import { RecoveryError } from '../errors.ts';

/** ERC-4337 / bundler refusals that are DEFINITE answers about THIS operation (validation, signature, params); everything else is ambiguous */
const DEFINITE = new Set([-32500, -32501, -32502, -32503, -32504, -32505, -32506, -32507, -32602]);
const ALREADY_KNOWN = /already known|already in (the )?(mempool|pool)|duplicate|already exists/i;
export const userOperationJson = (op: ReadyOperation): Record<string, string> => ({ sender: op.operation.sender, nonce: toHex(op.operation.nonce), callData: op.operation.callData, callGasLimit: toHex(op.operation.callGasLimit), verificationGasLimit: toHex(op.operation.verificationGasLimit),
  preVerificationGas: toHex(op.operation.preVerificationGas), maxFeePerGas: toHex(op.operation.maxFeePerGas), maxPriorityFeePerGas: toHex(op.operation.maxPriorityFeePerGas), signature: op.signature });
export interface BundlerSendResult extends Omit<BundlerAttempt, 'state'> { state: BundlerAttempt['state'] | 'refused-before-send'; failures?: { code: string; detail: string }[]; /** the bundler already had this exact operation (identical retransmission): treated as accepted */ alreadyKnown?: boolean }

export async function submitToBundler(op: ReadyOperation, bundler: RpcClient, ledger: SubmissionLedger, guard: SendGuard): Promise<BundlerSendResult> {
  if (!isReadyOperation(op)) throw new RecoveryError('not-ready', 'only an operation that passed prepareSubmission can be submitted');
  if (ledger.userOpHash.toLowerCase() !== op.userOpHash.toLowerCase()) throw new RecoveryError('ledger-mismatch', 'the ledger belongs to another operation');
  const g = await guardBeforeSend(op, guard);   // the relevant checks AGAIN, immediately before the signature can leave
  if (!g.ok) return { kind: 'bundler', destination: bundler.label, state: 'refused-before-send', userOpHash: op.userOpHash, detail: 'the operation no longer passes the checks required before submission: nothing was sent', failures: g.failures };
  const attempt: BundlerAttempt = { kind: 'bundler', destination: bundler.label, state: 'attempting', userOpHash: op.userOpHash, detail: 'request about to be sent' };
  ledger.attempts.push(attempt); ledger.disclose({ destination: bundler.label, method: 'bundler-send', userOpHash: op.userOpHash });
  const done = (state: BundlerAttempt['state'], detail: string, extra: Partial<BundlerSendResult> = {}): BundlerSendResult => { attempt.state = state; attempt.detail = detail; if (extra.rpcCode !== undefined) attempt.rpcCode = extra.rpcCode; return { ...attempt, ...extra } as BundlerSendResult; };
  try {
    const r = await bundler.request('eth_sendUserOperation', [userOperationJson(op), op.binding.entryPoint]);
    if (typeof r !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(r)) return done('uncertain', 'the bundler answered with something that is not a user operation hash: the operation may or may not have been taken');
    if (r.toLowerCase() !== op.userOpHash.toLowerCase()) return done('hash-mismatch', `the bundler returned hash ${r}, the locally computed hash is ${op.userOpHash}: this is NOT treated as accepted`);
    return done('accepted', 'accepted by the bundler (not an inclusion, not an execution)');
  } catch (e) {
    if (e instanceof RpcError && (e.kind === 'rpc' || e.kind === 'range-limit')) {   // (the client files messages containing "limit" under range-limit: still an ANSWER from the bundler)
      if (ALREADY_KNOWN.test(e.message)) return done('accepted', 'the bundler already holds this exact operation (identical retransmission)', { alreadyKnown: true, ...(e.rpcCode !== undefined ? { rpcCode: e.rpcCode } : {}) });
      if (e.rpcCode !== undefined && DEFINITE.has(e.rpcCode)) return done('rejected', `rejected by the bundler: ${e.message}`, { rpcCode: e.rpcCode });
      return done('uncertain', `the bundler answered with an error that does not establish a refusal (${e.message}): the operation may still be pending`, e.rpcCode !== undefined ? { rpcCode: e.rpcCode } : {});
    }
    return done('uncertain', `the request failed in transport or the answer was unusable (${e instanceof Error ? e.message.slice(0, 160) : 'error'}): the bundler may have received it`);
  }
}

export type BundlerStatus =
  | { state: 'unknown'; detail: string }
  | { state: 'pending'; detail: string }
  | { state: 'included-reported'; transactionHash: Hex; blockHash: Hex | null; success: boolean | null; detail: string }
  | { state: 'unavailable'; detail: string };
const h32 = (v: unknown): Hex | null => (typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? (v as Hex) : null);
/** What the bundler SAYS about an operation (read-only queries). Inclusion reported here is a hint, never proof: completion verification reads the chain itself. */
export async function bundlerStatus(userOpHash: Hex, bundler: RpcClient): Promise<BundlerStatus> {
  try {
    const rc = await bundler.request('eth_getUserOperationReceipt', [userOpHash]);
    if (rc !== null && rc !== undefined) {
      const o = rc as { receipt?: { transactionHash?: unknown; blockHash?: unknown }; success?: unknown; userOpHash?: unknown };
      const th = h32(o?.receipt?.transactionHash);
      if (th && (o.userOpHash === undefined || h32(o.userOpHash)?.toLowerCase() === userOpHash.toLowerCase())) return { state: 'included-reported', transactionHash: th, blockHash: h32(o.receipt?.blockHash), success: typeof o.success === 'boolean' ? o.success : null, detail: 'the bundler reports the operation as included (to be verified on chain)' };
      return { state: 'unavailable', detail: 'the bundler returned a malformed receipt' };
    }
    const by = await bundler.request('eth_getUserOperationByHash', [userOpHash]).catch(() => undefined);
    return by === null || by === undefined ? { state: 'unknown', detail: 'the bundler does not know this operation (never received, dropped, or not indexed yet)' } : { state: 'pending', detail: 'the bundler knows the operation and reports no inclusion yet' };
  } catch (e) { return { state: 'unavailable', detail: `the bundler could not be queried (${e instanceof Error ? e.message.slice(0, 120) : 'error'})` }; }
}
