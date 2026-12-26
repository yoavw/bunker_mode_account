// OPTIONAL bundler gas estimate (raise-only). The operation sent to the bundler carries a DUMMY signature from an ephemeral throw-away key (sign/dummy.ts): this is the only
// signature this application ever puts on a wire, and it is not from any authority. `eth_estimateUserOperationGas` is an estimation method; nothing is ever submitted (no eth_send*).
import { toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { RecoveryError } from '../errors.ts';
import { RpcClient } from '../rpc.ts';
import { assertDummySignature, dummySignature } from '../sign/dummy.ts';
import type { ChainBinding } from '../session.ts';
import type { UnsignedOperation } from './canonical.ts';
import { operationUserOpHash } from './operation.ts';

export interface BundlerEstimate { callGasLimit?: bigint; verificationGasLimit?: bigint; preVerificationGas?: bigint }
const q = (v: unknown): bigint | undefined => (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : undefined);
/** returns the bundler's numbers; the planner may only RAISE its own bounds with them */
export async function bundlerEstimate(client: RpcClient, op: UnsignedOperation, b: Pick<ChainBinding, 'chainId' | 'entryPoint'>): Promise<BundlerEstimate> {
  const hash = operationUserOpHash(op, b);
  const dummy = await dummySignature(hash);
  await assertDummySignature(hash, dummy.signature);   // the transport re-checks what it is about to send
  const json = { sender: op.sender, nonce: toHex(op.nonce), callData: op.callData, callGasLimit: toHex(op.callGasLimit), verificationGasLimit: toHex(op.verificationGasLimit), preVerificationGas: toHex(op.preVerificationGas),
    maxFeePerGas: toHex(op.maxFeePerGas), maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas), signature: dummy.signature };
  const r = await client.request('eth_estimateUserOperationGas', [json, b.entryPoint]);
  if (typeof r !== 'object' || r === null) throw new RecoveryError('bad-estimate', 'the bundler returned no estimate');
  const o = r as Record<string, unknown>;
  const out: BundlerEstimate = {}; const c = q(o.callGasLimit), v = q(o.verificationGasLimit), p = q(o.preVerificationGas);
  if (c !== undefined) out.callGasLimit = c; if (v !== undefined) out.verificationGasLimit = v; if (p !== undefined) out.preVerificationGas = p;
  return out;
}
export type { Address, Hex };
