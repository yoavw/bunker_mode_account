// ERC-4337 v0.9 PackedUserOperation packing and userOpHash.
// Ported from the pinned EntryPoint v0.9.0 sources (eth-infinitism/account-abstraction b36a1ed):
//   UserOperationLib.encode/hash, Helpers.paymasterDataKeccak, Eip7702Support, EntryPoint.getUserOpHash.
// Cross-checked against the REAL contract by contracts/test/UserOpHashVectors.t.sol on shared vectors.
import { concat, encodeAbiParameters, hexToBigInt, keccak256, numberToHex, pad, size, slice, stringToHex, toHex, isHex } from 'viem';
import type { Address, Hex } from 'viem';

export const ENTRYPOINT_V09: Address = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';
export const ENTRYPOINT_V09_DOMAIN = { name: 'ERC4337', version: '1' } as const;

export interface PackedUserOperation {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex; // bytes32: verificationGasLimit(16) || callGasLimit(16)
  preVerificationGas: bigint;
  gasFees: Hex;          // bytes32: maxPriorityFeePerGas(16) || maxFeePerGas(16)
  paymasterAndData: Hex;
  signature: Hex;
}

export const PACKED_USEROP_TYPEHASH: Hex = keccak256(stringToHex('PackedUserOperation(address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData)'));
export const PAYMASTER_SIG_MAGIC: Hex = '0x22e325a297439656'; // keccak("PaymasterSignature")[:8]
const PAYMASTER_DATA_OFFSET = 52;
const PAYMASTER_SUFFIX_LEN = 10; // 8 magic + 2 length
const MIN_PAYMASTER_DATA_WITH_SUFFIX_LEN = PAYMASTER_DATA_OFFSET + PAYMASTER_SUFFIX_LEN;
const U128 = (1n << 128n) - 1n;

export function pack128(high: bigint, low: bigint): Hex {
  if (high < 0n || high > U128 || low < 0n || low > U128) throw new RangeError('value does not fit uint128');
  return pad(numberToHex((high << 128n) | low), { size: 32 });
}
export function unpack128(packed: Hex): [bigint, bigint] {
  if (size(packed) !== 32) throw new RangeError('packed value must be 32 bytes');
  const v = hexToBigInt(packed);
  return [v >> 128n, v & U128];
}
/** accountGasLimits = verificationGasLimit || callGasLimit */
export const packAccountGasLimits = (verificationGasLimit: bigint, callGasLimit: bigint): Hex => pack128(verificationGasLimit, callGasLimit);
/** gasFees = maxPriorityFeePerGas || maxFeePerGas */
export const packGasFees = (maxPriorityFeePerGas: bigint, maxFeePerGas: bigint): Hex => pack128(maxPriorityFeePerGas, maxFeePerGas);

/** Length of a paymaster signature appended to paymasterAndData (0 if none). Throws like the contract on a bad length. */
export function paymasterSignatureLength(pmd: Hex): number {
  const len = size(pmd);
  if (len < MIN_PAYMASTER_DATA_WITH_SUFFIX_LEN) return 0;
  if (slice(pmd, len - 8, len).toLowerCase() !== PAYMASTER_SIG_MAGIC) return 0;
  const sigLen = Number(hexToBigInt(slice(pmd, len - PAYMASTER_SUFFIX_LEN, len - 8)));
  if (sigLen > len - MIN_PAYMASTER_DATA_WITH_SUFFIX_LEN) throw new RangeError(`InvalidPaymasterSignatureLength(${len}, ${sigLen})`);
  return sigLen;
}

/** keccak over paymasterAndData, excluding a trailing paymaster signature but keeping its magic (not signed by the user). */
export function paymasterDataKeccak(pmd: Hex): Hex {
  const sigLen = paymasterSignatureLength(pmd);
  if (sigLen === 0) return keccak256(pmd);
  return keccak256(concat([slice(pmd, 0, size(pmd) - (sigLen + PAYMASTER_SUFFIX_LEN)), PAYMASTER_SIG_MAGIC]));
}

const EIP7702_INITCODE_MARKER_20: Hex = `0x7702${'00'.repeat(18)}`;

/** EIP-7702 initCode marker: first 20 bytes are 0x7702 left-aligned and zero padded. */
export function isEip7702InitCode(initCode: Hex): boolean {
  if (size(initCode) < 2) return false;
  const first20 = size(initCode) >= 20 ? slice(initCode, 0, 20) : pad(initCode, { size: 20, dir: 'right' });
  return first20.toLowerCase() === EIP7702_INITCODE_MARKER_20;
}

export interface HashParams {
  userOp: Omit<PackedUserOperation, 'signature'> & { signature?: Hex };
  entryPoint?: Address;
  chainId: bigint | number;
  /**
   * Required only if `initCode` is an EIP-7702 marker: the delegate address currently in the sender's code
   * (`0xef0100 || delegate`). The EntryPoint reads it from chain state; we cannot, so the caller supplies it.
   */
  eip7702Delegate?: Address;
}

export function initCodeHash(initCode: Hex, eip7702Delegate?: Address): Hex {
  if (!isEip7702InitCode(initCode)) return keccak256(initCode);
  if (!eip7702Delegate) throw new Error('initCode is an EIP-7702 marker: eip7702Delegate (from the sender code) is required');
  return size(initCode) <= 20 ? keccak256(eip7702Delegate) : keccak256(concat([eip7702Delegate, slice(initCode, 20)]));
}

export function domainSeparator(chainId: bigint | number, entryPoint: Address = ENTRYPOINT_V09): Hex {
  const typeHash = keccak256(stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
    [typeHash, keccak256(stringToHex(ENTRYPOINT_V09_DOMAIN.name)), keccak256(stringToHex(ENTRYPOINT_V09_DOMAIN.version)), BigInt(chainId), entryPoint],
  ));
}

export function userOpStructHash(op: HashParams['userOp'], eip7702Delegate?: Address): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }],
    [PACKED_USEROP_TYPEHASH, op.sender, op.nonce, initCodeHash(op.initCode, eip7702Delegate), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, paymasterDataKeccak(op.paymasterAndData)],
  ));
}

/** EntryPoint v0.9 `getUserOpHash`: EIP-712 digest. The `signature` field is NOT part of it. */
export function getUserOpHash(p: HashParams): Hex {
  if (!isHex(p.userOp.callData) || !isHex(p.userOp.initCode) || !isHex(p.userOp.paymasterAndData)) throw new TypeError('hex fields required');
  return keccak256(concat(['0x1901', domainSeparator(p.chainId, p.entryPoint), userOpStructHash(p.userOp, p.eip7702Delegate)]));
}

export const emptyUserOp = (sender: Address): PackedUserOperation => ({
  sender, nonce: 0n, initCode: '0x', callData: '0x', accountGasLimits: pack128(0n, 0n), preVerificationGas: 0n, gasFees: pack128(0n, 0n), paymasterAndData: '0x', signature: '0x',
});
export { toHex };
