// Conversions between the unpacked operation fields and the packed form used for hashing and handleOps.
import { concat, toHex } from 'viem';
import type { Address, Hex } from 'viem';
import { ENTRYPOINT_V09, getUserOpHash, pack128, packAccountGasLimits, packGasFees, digestToSign, type PackedUserOperation } from '@bunker/core';
import type { OpFields } from './types.ts';

export function packOp(op: Readonly<OpFields>, signature: Hex = '0x'): PackedUserOperation {
  return {
    sender: op.sender,
    nonce: op.nonce,
    initCode: op.factory ? concat([op.factory, op.factoryData ?? '0x']) : '0x',
    callData: op.callData,
    accountGasLimits: packAccountGasLimits(op.verificationGasLimit, op.callGasLimit),
    preVerificationGas: op.preVerificationGas,
    gasFees: packGasFees(op.maxPriorityFeePerGas, op.maxFeePerGas),
    paymasterAndData: '0x',
    signature,
  };
}

/** The standard EntryPoint v0.9 EIP-712 userOpHash. The signature is not part of it. */
export function opHash(op: Readonly<OpFields>, chainId: bigint | number, entryPoint: Address = ENTRYPOINT_V09): Hex {
  return getUserOpHash({ userOp: packOp(op), chainId, entryPoint });
}

/** The JSON form used by eth_sendUserOperation / eth_estimateUserOperationGas (EntryPoint v0.9, unpacked). */
export function rpcForm(op: Readonly<OpFields>, signature: Hex): Record<string, string> {
  return {
    sender: op.sender,
    nonce: toHex(op.nonce),
    ...(op.factory ? { factory: op.factory, factoryData: op.factoryData ?? '0x' } : {}),
    callData: op.callData,
    callGasLimit: toHex(op.callGasLimit),
    verificationGasLimit: toHex(op.verificationGasLimit),
    preVerificationGas: toHex(op.preVerificationGas),
    maxFeePerGas: toHex(op.maxFeePerGas),
    maxPriorityFeePerGas: toHex(op.maxPriorityFeePerGas),
    signature,
  };
}
/**
 * The operation JSON file the independent verifier reads (the same format the CLI's `export` writes): the unpacked EntryPoint v0.9 fields, with a `signature` only when one is given.
 * A SIGNED export carries a real signature: it authorises effects that have not happened yet and is security-sensitive.
 */
export function operationJson(fields: Readonly<OpFields>, signature?: Hex): string {
  const j: Record<string, string> = { ...rpcForm(fields, signature ?? '0x') }; if (!signature) delete j.signature;
  return JSON.stringify(j, null, 2);
}
export { pack128, digestToSign };
