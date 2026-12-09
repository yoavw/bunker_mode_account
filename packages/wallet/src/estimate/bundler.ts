// Remote estimation through a bundler: the ONLY remote call in estimate/ that takes an operation, and it accepts nothing but an EstimationUserOp
// whose signature recovers to a registered ephemeral key. The result may only RAISE the conservative local values.
import { toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ENTRYPOINT_V09 } from '@bunker/core';
import { keysSlot } from '../chain.ts';
import { rpcForm } from '../userop.ts';
import { assertDummySignature } from './dummy.ts';
import type { EstimationUserOp } from '../types.ts';

export interface BundlerEstimate { callGasLimit?: bigint; verificationGasLimit?: bigint; preVerificationGas?: bigint }

export async function bundlerEstimate(p: { url: string; op: EstimationUserOp; chainId: bigint | number; dummy: Address; account: Address; next: Address; entryPoint?: Address; fetchImpl?: typeof fetch }): Promise<BundlerEstimate> {
  const entryPoint = p.entryPoint ?? ENTRYPOINT_V09;
  await assertDummySignature(p.op, p.chainId, entryPoint); // throws RealSignatureDisclosureError BEFORE any network I/O
  // the dummy key is made an active signer by a state override (it exists nowhere on-chain); the replacement is not marked: its state-0 check must be real
  const override = { [p.account]: { stateDiff: { [keysSlot(p.dummy)]: toHex(1, { size: 32 }) } } };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_estimateUserOperationGas', params: [rpcForm(p.op, p.op.signature), entryPoint, override] });
  const res = await (p.fetchImpl ?? fetch)(p.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const j = (await res.json()) as { result?: Record<string, Hex>; error?: { message: string } };
  if (j.error || !j.result) throw new Error(`bundler estimate failed: ${j.error?.message ?? 'no result'}`);
  const n = (x?: Hex) => (x === undefined ? undefined : BigInt(x));
  return { callGasLimit: n(j.result.callGasLimit), verificationGasLimit: n(j.result.verificationGasLimit), preVerificationGas: n(j.result.preVerificationGas) };
}
