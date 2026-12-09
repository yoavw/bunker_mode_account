// Independent computation of the EntryPoint v0.9 userOpHash. TWO separate paths must agree:
//   (A) viem's generic EIP-712 `hashTypedData` over the PackedUserOperation type;
//   (B) a hand-written struct-hash + domain-separator computation with plain keccak256 and ABI encoding.
// Written from the EntryPoint v0.9.0 source and EIP-712; it imports nothing from the wallet or core packages.
import { concat, encodeAbiParameters, hashTypedData, hexToBigInt, keccak256, pad, size, slice, stringToHex, toHex } from 'viem';
import type { Address, Hex } from 'viem';

export interface PackedOp {
  sender: Address; nonce: bigint; initCode: Hex; callData: Hex;
  accountGasLimits: Hex; preVerificationGas: bigint; gasFees: Hex; paymasterAndData: Hex;
  signature?: Hex;
}
export const DEFAULT_ENTRYPOINT: Address = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
const PAYMASTER_SIG_MAGIC = '0x22e325a297439656';

const TYPEHASH_STR = 'PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)';

/** the part of paymasterAndData that the user signs (a trailing paymaster signature is excluded, its magic kept) */
function paymasterSigned(pmd: Hex): Hex {
  const len = size(pmd);
  if (len < 62 || slice(pmd, len - 8, len).toLowerCase() !== PAYMASTER_SIG_MAGIC) return pmd;
  const sigLen = Number(hexToBigInt(slice(pmd, len - 10, len - 8)));
  if (sigLen > len - 62) throw new Error('invalid paymaster signature length');
  if (sigLen === 0) return pmd; // EntryPoint v0.9: an empty paymaster signature is hashed as part of the whole field
  return concat([slice(pmd, 0, len - (sigLen + 10)), PAYMASTER_SIG_MAGIC]);
}
export const isEip7702InitCode = (ic: Hex): boolean => size(ic) >= 2 && slice(pad(ic, { size: 20, dir: 'right' }), 0, 20).toLowerCase() === `0x7702${'00'.repeat(18)}`;

export function hashViaTypedData(op: PackedOp, chainId: bigint | number, entryPoint: Address): Hex {
  return hashTypedData({
    domain: { name: 'ERC4337', version: '1', chainId: BigInt(chainId), verifyingContract: entryPoint },
    types: { PackedUserOperation: [
      { name: 'sender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'initCode', type: 'bytes' }, { name: 'callData', type: 'bytes' },
      { name: 'accountGasLimits', type: 'bytes32' }, { name: 'preVerificationGas', type: 'uint256' }, { name: 'gasFees', type: 'bytes32' }, { name: 'paymasterAndData', type: 'bytes' },
    ] },
    primaryType: 'PackedUserOperation',
    message: { sender: op.sender, nonce: op.nonce, initCode: op.initCode, callData: op.callData, accountGasLimits: op.accountGasLimits, preVerificationGas: op.preVerificationGas, gasFees: op.gasFees, paymasterAndData: paymasterSigned(op.paymasterAndData) },
  });
}

export function domainSeparatorManual(chainId: bigint | number, entryPoint: Address): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [keccak256(stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(stringToHex('ERC4337')), keccak256(stringToHex('1')), BigInt(chainId), entryPoint],
  ));
}
export function structHashManual(op: PackedOp): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [keccak256(stringToHex(TYPEHASH_STR)), op.sender, op.nonce, keccak256(op.initCode), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(paymasterSigned(op.paymasterAndData))],
  ));
}
export function hashManual(op: PackedOp, chainId: bigint | number, entryPoint: Address): Hex {
  return keccak256(concat(['0x1901', domainSeparatorManual(chainId, entryPoint), structHashManual(op)]));
}

export interface HashResult { userOpHash: Hex; domainSeparator: Hex; structHash: Hex; agree: boolean; viaTypedData: Hex; viaManual: Hex }
export function userOpHash(op: PackedOp, chainId: bigint | number, entryPoint: Address = DEFAULT_ENTRYPOINT): HashResult {
  const a = hashViaTypedData(op, chainId, entryPoint); const b = hashManual(op, chainId, entryPoint);
  return { userOpHash: b, domainSeparator: domainSeparatorManual(chainId, entryPoint), structHash: structHashManual(op), agree: a.toLowerCase() === b.toLowerCase(), viaTypedData: a, viaManual: b };
}

// ---- unpacked / packed input forms -----------------------------------------------------------------------------------------------
const u128 = (hi: bigint, lo: bigint): Hex => pad(toHex((hi << 128n) | lo), { size: 32 });
const big = (v: unknown): bigint => (typeof v === 'bigint' ? v : BigInt(v as string | number));
/** accepts the bundler JSON form (unpacked, v0.7+) or the packed form; throws on anything else */
export function parseOperation(j: Record<string, unknown>): PackedOp {
  if ('accountGasLimits' in j) {
    return { sender: j.sender as Address, nonce: big(j.nonce), initCode: (j.initCode as Hex) ?? '0x', callData: j.callData as Hex, accountGasLimits: j.accountGasLimits as Hex, preVerificationGas: big(j.preVerificationGas), gasFees: j.gasFees as Hex, paymasterAndData: (j.paymasterAndData as Hex) ?? '0x', signature: j.signature as Hex | undefined };
  }
  for (const k of ['sender', 'nonce', 'callData', 'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas']) if (j[k] === undefined) throw new Error(`missing field ${k}`);
  if (j.paymaster !== undefined && j.paymaster !== null && String(j.paymaster) !== '0x0000000000000000000000000000000000000000') throw new Error('operations with a paymaster are not supported by this verifier (the Bunker Mode wallet never builds them)');
  return {
    sender: j.sender as Address, nonce: big(j.nonce),
    initCode: j.factory ? concat([j.factory as Hex, (j.factoryData as Hex) ?? '0x']) : '0x',
    callData: j.callData as Hex, accountGasLimits: u128(big(j.verificationGasLimit), big(j.callGasLimit)),
    preVerificationGas: big(j.preVerificationGas), gasFees: u128(big(j.maxPriorityFeePerGas), big(j.maxFeePerGas)), paymasterAndData: '0x', signature: j.signature as Hex | undefined,
  };
}
export const unpackGas = (p: Hex): { high: bigint; low: bigint } => ({ high: hexToBigInt(slice(p, 0, 16)), low: hexToBigInt(slice(p, 16, 32)) });
